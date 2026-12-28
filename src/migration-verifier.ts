import * as core from '@actions/core';
import * as fs from 'fs';
import * as path from 'path';
import {
  ActionConfig,
  ChangeContext,
  GeneratedTest,
  ILLMClient,
  MigrationReport,
  MigrationResult,
  MigrationRun,
  SuspectedBug,
  TestResult,
} from './types';
import {
  ensurePlaywright,
  ensurePlaywrightConfig,
  ensureAuthSession,
  runTests,
  appDownResults,
  type SessionRenewal,
} from './test-runner';
import { healFailedTests, type HealingOutcome } from './self-healer';
import { AUTH_FAILURE_REASON, type AuthFailureKind } from './auth-scaffold';
import { emptyChangeContext } from './context-builder';
import { assembleRequirements } from './requirements';
import { hasConvertedSpec, isExisting } from './migration-reporter';
import { assertNoLinks } from './safe-paths';

const MAX_RUN_ERROR = 1_000;

/**
 * Run each converted spec once against the app and send the ones that fail
 * through the self-healer, as generate and bootstrap do: at most max-retries
 * heals each, a suspected app bug is flagged and not healed, and nothing is
 * healed when the app does not answer. A heal that passes replaces the
 * converted file on disk; every other file keeps its converted code. What
 * gets committed does not change: every converted file. A file that was already
 * at a target is run too, but never healed, so the report and the outputs of a
 * later run still cover what an earlier run converted. A failure to set up
 * Playwright leaves the files without a run result.
 */
export async function runConvertedSpecs(
  report: MigrationReport,
  config: ActionConfig,
  workDir: string,
  llmClient: ILLMClient
): Promise<void> {
  const files = report.files.filter((f) => hasConvertedSpec(f) || (isExisting(f) && f.code));
  if (files.length === 0) return;

  try {
    await verify(files, config, workDir, llmClient);
  } catch (err) {
    // A run that breaks must not stop the commit or the comment, and must not
    // leave a half-healed file behind to be committed: put back each file's
    // code as the report has it (converted, or healed once a heal passed).
    for (const f of files) {
      delete f.run;
      restore(workDir, f.target, f.code);
    }
    core.warning(
      `Could not run the converted specs (${err instanceof Error ? err.message : err}); the report shows them as not run`
    );
  }
}

async function verify(
  files: MigrationReport['files'],
  config: ActionConfig,
  workDir: string,
  llmClient: ILLMClient
): Promise<void> {
  await ensurePlaywright(workDir);
  ensurePlaywrightConfig(workDir, config.baseUrl, config.testDir);

  const testRoot = path.resolve(workDir, config.testDir);
  const specs: GeneratedTest[] = files.map((f) => ({
    filename: path.relative(testRoot, path.resolve(workDir, f.target)),
    code: f.code,
    description: '',
    confidence: f.confidence,
  }));

  let session: SessionRenewal | undefined;
  const auth = specs.some((t) => t.code.includes('storageState'))
    ? await ensureAuthSession(workDir, config)
    : undefined;
  if (auth?.status === 'ok') session = { rotates: false, stopped: false };

  core.info(`🏃 Running ${specs.length} converted spec(s) once to verify them...`);
  const initial =
    auth?.status === 'unreachable'
      ? appDownResults(specs, auth)
      : await runTests(specs, config, workDir, session);

  const failing = initial
    .map((result, i) => ({ i, test: specs[i], result }))
    .filter(({ result }) => !result.passed);

  // The healer skips a result that says nothing answered (it logs each one),
  // so an app that is down spends no heal requests here. One call per spec:
  // each heal request carries that spec's own Cypress original.
  let healing: HealingOutcome | undefined;
  if (failing.length > 0) {
    if (config.maxRetries > 0)
      core.info(`🔧 Sending ${failing.length} failing converted spec(s) to the self-healer...`);
    healing = { healed: [], results: [], attempts: [], suspectedBugs: [], authBlocked: [] };
    for (const { i, test, result } of failing) {
      const one = await healFailedTests(
        [{ test, result }],
        healContext(files[i]),
        // No attempts still tells an app that is down or a sign-in block apart.
        isExisting(files[i]) ? { ...config, maxRetries: 0 } : config,
        llmClient,
        workDir,
        undefined,
        session
      );
      healing.healed.push(...one.healed);
      healing.results.push(...one.results);
      healing.attempts.push(...one.attempts);
      healing.suspectedBugs.push(...one.suspectedBugs);
      healing.authBlocked.push(...one.authBlocked);
    }
  }

  const runs: MigrationRun[] = initial.map(() => ({ outcome: 'passed' }));
  failing.forEach(({ i, test }, j) => {
    const result = healing?.results[j] ?? initial[i];
    const attempts = healing?.attempts[j] ?? 0;
    const healed = result.passed
      ? healing?.healed.find((h) => h.filename === result.filename)
      : undefined;
    // The commit takes the file on disk: a heal counts only if that is it
    // (writeTests skips a write its path checks refuse, and the rerun then
    // ran the converted file).
    if (healed && readOrNull(workDir, files[i].target) === healed.code) {
      files[i].code = healed.code;
      runs[i] = { outcome: 'healed', attempts };
      return;
    }
    // Only a healed spec keeps what the healer wrote; the rest go back to
    // the converted code, which is what gets committed.
    restore(workDir, files[i].target, files[i].code);
    // Once a heal was sent, the healer's last result is about its own
    // rewrite, which is not committed: report the converted spec's failure.
    let reported = attempts > 0 ? initial[i] : result;
    let signIn = healing?.authBlocked.find((a) => a.filename === test.filename)?.kind;
    // As bootstrap does: the sign-in pass knows the setup ran and failed; the
    // per-spec classifier only sees the missing session file.
    if (signIn === 'setup-not-run' && auth?.status === 'failed') {
      signIn = 'setup-failed';
      reported = {
        ...reported,
        error: [auth.output, reported.error].filter(Boolean).join('\n\nThis spec:\n'),
      };
    }
    runs[i] = describeFailure({
      result: reported,
      attempts,
      bug: healing?.suspectedBugs.find((b) => b.filename === test.filename),
      signIn,
      wentDown: attempts > 0 ? result.unreachable : undefined,
    });
  });
  runs.forEach((r, i) => (files[i].run = r));

  const count = (o: MigrationRun['outcome']) => runs.filter((r) => r.outcome === o).length;
  core.info(
    `🏃 Converted specs: ${count('passed')} passed first time, ${count('healed')} healed, ` +
      `${count('failing')} still failing, ${count('app-bug')} suspected app bug, ${count('not-run')} not run`
  );
}

/**
 * The heal context for one converted spec: its Cypress original, sent as a
 * requirements block, so a heal keeps testing what the Cypress spec tested
 * (the heal prompts say never to change an assertion against requirements).
 */
function healContext({ source, original }: MigrationResult): ChangeContext {
  const context = emptyChangeContext('migrate: specs converted from Cypress to Playwright');
  if (original?.trim()) {
    context.requirements = assembleRequirements([
      {
        label:
          `Cypress original of this spec (${source.replace(/[\r\n]+/g, ' ')}): the failing test was converted from it. ` +
          'A fix must keep checking what it checks: the same pages, actions and assertions',
        text: original.trim(),
      },
    ]).text;
  }
  return context;
}

/** What to do about each sign-in block, after its reason. */
const SIGN_IN_NEXT: Record<AuthFailureKind, string> = {
  'missing-session': 'Set them so GreenCI can sign in.',
  'setup-not-run': 'Is auth.setup.ts wired into your Playwright config?',
  'setup-failed': 'Its output is below.',
};

/**
 * `result` carries the converted spec's own failure: the committed file is
 * the converted one, so that is the error worth reading.
 */
function describeFailure(f: {
  result: TestResult;
  attempts: number;
  bug?: SuspectedBug;
  signIn?: AuthFailureKind;
  /** The app stopped answering during a heal rerun, so healing stopped. */
  wentDown?: string;
}): MigrationRun {
  const { result, attempts, bug, signIn, wentDown } = f;
  const cut = (text: string | undefined) => (text ?? '').slice(0, MAX_RUN_ERROR);
  if (bug) {
    // A verdict on a later attempt may have judged an earlier heal's rewrite
    // (not committed) rather than the converted spec: say when it came, so
    // the reasoning and the error under it are not read as one failure.
    const later =
      attempts > 1
        ? `On heal attempt ${attempts}; it may describe an earlier heal's rewrite, which is not committed: `
        : '';
    return {
      outcome: 'app-bug',
      attempts,
      reasoning: cut(later + bug.reasoning),
      error: cut(result.error),
    };
  }
  // Nothing answered before any heal was tried: the spec was never checked.
  if (result.unreachable !== undefined && attempts === 0) {
    return { outcome: 'not-run', error: cut(result.error) };
  }
  let note = '';
  if (signIn) note = `${AUTH_FAILURE_REASON[signIn]}. ${SIGN_IN_NEXT[signIn]} Not healed.`;
  else if (wentDown !== undefined)
    note = `Nothing answered at ${wentDown || 'the app'} during a heal rerun, so healing stopped. The converted spec's failure:`;
  return {
    outcome: 'failing',
    attempts,
    error: cut(note ? `${note}\n\n${result.error ?? ''}` : result.error),
  };
}

function readOrNull(workDir: string, target: string): string | null {
  try {
    return fs.readFileSync(path.resolve(workDir, target), 'utf-8');
  } catch {
    return null;
  }
}

/** Put a file back to the given code if a heal left something else there. */
function restore(workDir: string, target: string, code: string): void {
  if (readOrNull(workDir, target) === code) return;
  try {
    // The specs have run by now and could have put a link there.
    assertNoLinks(workDir, path.resolve(workDir, target));
    fs.writeFileSync(path.resolve(workDir, target), code, 'utf-8');
  } catch (err) {
    core.warning(
      `Could not put back the converted ${target} (${err instanceof Error ? err.message : err})`
    );
  }
}
