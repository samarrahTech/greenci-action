import * as core from '@actions/core';
import {
  ActionConfig,
  ChangeContext,
  GeneratedTest,
  GenerateResult,
  HealVerdict,
  ILLMClient,
  SelfHealRequest,
} from './types';
import { AnthropicClient } from './providers/anthropic';
import { OpenAIClient } from './providers/openai';
import { cut } from './text';

const MIGRATION_PROMPT = `You are an expert at migrating Cypress E2E tests to Playwright.
You will receive:
1. The original Cypress test source code
2. A static (regex-based) conversion attempt

Your job:
- Fix any conversion errors in the static conversion
- Improve selectors to use accessible Playwright locators (getByRole, getByLabel, getByText) where appropriate
- Ensure proper async/await on all Playwright actions
- Replace any remaining cy.* commands with Playwright equivalents
- Handle custom Cypress commands by inlining their likely behavior or adding TODO comments
- Ensure proper Playwright test structure (test.describe, test, fixtures)
- Add proper imports from '@playwright/test'
- Return ONLY the complete converted Playwright test file code, no explanations.`;

export function createLLMClient(config: ActionConfig): ILLMClient {
  switch (config.llmProvider) {
    case 'greenci':
      return new GreenCIClient();
    case 'anthropic':
      return new AnthropicClient();
    case 'openai':
      return new OpenAIClient();
    case 'bedrock':
    case 'azure-openai':
    case 'ollama':
      // Do NOT silently fall back to the hosted API: users choosing their own
      // provider often do so for data-privacy reasons, and their code must not
      // leave their environment without an explicit opt-in.
      throw new Error(
        `LLM provider '${config.llmProvider}' is not supported yet. ` +
          `Use 'greenci' (hosted), or BYO-LLM with 'anthropic' or 'openai'.`
      );
    default:
      throw new Error(`Unknown LLM provider: ${config.llmProvider}`);
  }
}

/**
 * Most diff a heal request carries. Heals repeat per failing test and per
 * attempt, so they get less than generate (which the API caps at 100 KB).
 */
export const MAX_HEAL_DIFF = 30_000;

/**
 * The PR diff for a heal request, cut at a line break when long. Without it
 * the hosted healer is asked whether the change broke the app while seeing
 * only file names: the API defaults `diff` to '' (BYO-LLM heals already
 * include it, see buildHealPrompt).
 */
export function healDiff(context: ChangeContext): string | undefined {
  const diff = (context.modifiedFiles ?? [])
    .map((f) => f.patch || '')
    .filter(Boolean)
    .join('\n');
  if (!diff) return undefined;
  if (diff.length <= MAX_HEAL_DIFF) return diff;
  const lineEnd = diff.lastIndexOf('\n', MAX_HEAL_DIFF);
  // One huge line: cut by length (cut never splits a surrogate pair, which
  // the provider rejects).
  const head = lineEnd > 0 ? diff.slice(0, lineEnd) : cut(diff, MAX_HEAL_DIFF);
  return `${head}\n… (diff truncated)`;
}

/** Where the API attributes usage (GC-252): the repository, and project-id when set. */
function attribution(config: ActionConfig): { repository?: string; projectId?: string } {
  return { repository: config.repository, projectId: config.projectId };
}

const loggedApiWarnings = new Set<string>();
/** Most API warnings one run logs, across all calls. */
export const MAX_API_WARNINGS = 5;

/** Tests only: start a fresh run's warning log. */
export function resetApiWarnings(): void {
  loggedApiWarnings.clear();
}

/**
 * The API's `warnings` (for example a project-id that is not on this account),
 * each logged once per run: heal calls repeat per test and attempt.
 */
export function logApiWarnings(data: unknown): void {
  const warnings = (data as { warnings?: unknown } | null)?.warnings;
  if (!Array.isArray(warnings)) return;
  // Filter and de-duplicate before the cap, so junk entries cannot crowd out a real one.
  const fresh = [
    ...new Set(warnings.filter((w): w is string => typeof w === 'string' && w.trim() !== '')),
  ].filter((w) => !loggedApiWarnings.has(w));
  for (const w of fresh) {
    if (loggedApiWarnings.size >= MAX_API_WARNINGS) return;
    loggedApiWarnings.add(w);
    core.warning(`GreenCI API: ${w.slice(0, 500)}`);
  }
}

/** Longest error body parsed for warnings. The API's own error bodies are far smaller. */
export const MAX_ERROR_JSON = 100_000;

/**
 * Log the warnings of an error answer and return the start of its body for
 * diagnostics. Never throws, whatever the body is.
 */
async function readErrorBody(response: Response): Promise<string> {
  let body: string;
  try {
    body = await response.text();
  } catch {
    return '';
  }
  if (body.length <= MAX_ERROR_JSON) {
    try {
      logApiWarnings(JSON.parse(body));
    } catch {
      // Not JSON, for example a proxy's HTML page: no warnings to log.
    }
  }
  return body.slice(0, 300);
}

class GreenCIClient implements ILLMClient {
  async migrateTest(
    cypressSource: string,
    staticConversion: string,
    config: ActionConfig
  ): Promise<string> {
    core.info('Calling GreenCI API for migration refinement');

    const response = await fetch(`${config.greenCIApiUrl}/v1/migrate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        cypressSource,
        staticConversion,
        model: config.llmModel || undefined,
        prompt: MIGRATION_PROMPT,
      }),
    });
    if (!response.ok) {
      await readErrorBody(response);
      throw new Error(`GreenCI migrate API returned ${response.status}`);
    }

    const data = (await response.json()) as { code: string };
    logApiWarnings(data);
    return data.code;
  }

  async generateTests(context: ChangeContext, config: ActionConfig): Promise<GenerateResult> {
    core.info(`Calling GreenCI API at ${config.greenCIApiUrl}/v1/generate`);

    try {
      // Build diff from patches
      const diff = context.modifiedFiles
        .map((f) => f.patch || '')
        .filter(Boolean)
        .join('\n');

      const post = () =>
        fetch(`${config.greenCIApiUrl}/v1/generate`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${config.apiKey}`,
          },
          body: JSON.stringify({
            context: {
              diff,
              changedFiles: context.modifiedFiles.map((f) => f.filename),
              routes: context.routes.map((r) => r.path),
              components: context.components.map((c) => c.name),
              apis: context.apiEndpoints.map((e) => `${e.method} ${e.path}`),
              existingTests: context.existingTests,
              requirements: context.requirements,
            },
            config: {
              baseUrl: config.baseUrl,
              testDir: config.testDir,
              model: config.llmModel || undefined,
              ...attribution(config),
            },
          }),
        });

      // 502 NO_TESTS_GENERATED means the model answered without usable test
      // code (a real decline is a 200 with `skipped`). That is usually a
      // one-off, so retry once. If it repeats, report it on the PR instead of
      // failing the caller's CI: the PR did nothing wrong.
      let response = await post();
      for (let attempt = 1; !response.ok; attempt++) {
        const body = await readErrorBody(response);
        const noTests = response.status === 502 && body.includes('NO_TESTS_GENERATED');
        if (noTests && attempt === 1) {
          core.info('GreenCI API returned no usable test code; retrying once.');
          response = await post();
          continue;
        }
        if (noTests) {
          return { tests: [], generationError: 'the model returned no usable test code twice' };
        }
        throw new Error(
          `GreenCI test generation failed (HTTP ${response.status})${body ? `: ${body}` : ''}. ` +
            `Check that your greenci-api-key is valid and your plan has remaining quota. No tests were generated.`
        );
      }

      const data = (await response.json()) as {
        tests: GeneratedTest[];
        skipped?: { reason?: string };
      };
      logApiWarnings(data);
      if (data.tests.length === 0 && data.skipped?.reason) {
        return { tests: [], skippedReason: data.skipped.reason };
      }
      return { tests: data.tests };
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('GreenCI test generation failed')) {
        throw error;
      }
      throw new Error(
        `GreenCI API call failed: ${error instanceof Error ? error.message : error}. No tests were generated.`,
        { cause: error }
      );
    }
  }

  async bootstrapTests(
    journeys: string[],
    pages: { url: string; html: string }[],
    config: ActionConfig,
    existingTests?: string[]
  ): Promise<GeneratedTest[]> {
    core.info(
      `Calling GreenCI API at ${config.greenCIApiUrl}/v1/bootstrap (${journeys.length} journeys, ${pages.length} pages)`
    );

    try {
      const response = await fetch(`${config.greenCIApiUrl}/v1/bootstrap`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify({
          context: { journeys, pages, existingTests },
          config: {
            baseUrl: config.baseUrl,
            testDir: config.testDir,
            model: config.llmModel || undefined,
            ...attribution(config),
          },
        }),
      });

      if (!response.ok) {
        const body = await readErrorBody(response);
        throw new Error(
          `GreenCI bootstrap failed (HTTP ${response.status})${body ? `: ${body}` : ''}. ` +
            `Check that your greenci-api-key is valid and your plan has remaining quota. No tests were generated.`
        );
      }

      const data = (await response.json()) as { tests: GeneratedTest[] };
      logApiWarnings(data);
      return data.tests;
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('GreenCI bootstrap failed')) {
        throw error;
      }
      throw new Error(
        `GreenCI API call failed: ${error instanceof Error ? error.message : error}. No tests were generated.`,
        { cause: error }
      );
    }
  }

  async healTest(request: SelfHealRequest, config: ActionConfig): Promise<GeneratedTest> {
    core.info(`Calling GreenCI API for self-healing (attempt ${request.attempt})`);

    try {
      const response = await fetch(`${config.greenCIApiUrl}/v1/heal`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify({
          test: request.test,
          error: request.error,
          pageSnapshot: request.pageSnapshot,
          attempt: request.attempt,
          // Flatten to strings, exactly as the generate call above does. The
          // API declares these as string arrays; routes/components/apiEndpoints
          // are arrays of objects in ChangeContext, so passing them raw made
          // every heal request fail schema validation with
          // "Expected string, received object".
          context: {
            diff: healDiff(request.context),
            changedFiles: request.context.modifiedFiles?.map((f) => f.filename) ?? [],
            routes: request.context.routes?.map((r) => r.path) ?? [],
            components: request.context.components?.map((c) => c.name) ?? [],
            apiEndpoints: request.context.apiEndpoints?.map((e) => `${e.method} ${e.path}`) ?? [],
            summary: request.context.summary,
            requirements: request.context.requirements,
          },
          // Attribution only. No model: hosted heals keep the API's own default
          // model, as they always have.
          config: attribution(config),
        }),
      });

      if (!response.ok) {
        const body = await readErrorBody(response);
        throw new Error(`GreenCI heal API returned ${response.status}${body ? `: ${body}` : ''}`);
      }

      const data = (await response.json()) as { test: GeneratedTest; verdict?: HealVerdict };
      logApiWarnings(data);
      return { ...data.test, verdict: data.verdict };
    } catch (error) {
      // Surface the failure to the self-healing loop; retrying the identical
      // failing test would waste retry attempts and hide the API problem.
      throw error instanceof Error ? error : new Error(String(error), { cause: error });
    }
  }
}
