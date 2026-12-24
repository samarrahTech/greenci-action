import * as core from '@actions/core';
import {
  ActionConfig,
  ChangeContext,
  GeneratedTest,
  ILLMClient,
  SuspectedBug,
  TestResult,
} from './types';
import { runTests, writeTests, type ProtectExisting, type SessionRenewal } from './test-runner';
import { classifyAuthFailure, hasTestCredentials, type AuthFailureKind } from './auth-scaffold';
import { lintAssertions } from './assertion-lint';
import { unreachableOrigin, unreachableResult } from './unreachable';

export interface HealingOutcome {
  healed: GeneratedTest[];
  /**
   * One per input failure, in input order: the healed run, or the failure as
   * it stands. The file on disk is the version that result ran: the healed
   * test, else the last rewrite that ran (or the input test, when none did).
   */
  results: TestResult[];
  /** Heal requests made for each input failure, in input order (0 when none was sent). */
  attempts: number[];
  suspectedBugs: SuspectedBug[];
  /** Failures caused by auth (missing session, or a setup that couldn't sign
   *  in) — deterministically classified, never sent to the LLM healer. */
  authBlocked: { filename: string; error?: string; kind: AuthFailureKind }[];
}

export async function healFailedTests(
  failedTests: { test: GeneratedTest; result: TestResult }[],
  context: ChangeContext,
  config: ActionConfig,
  llmClient: ILLMClient,
  workDir: string,
  protect?: ProtectExisting,
  session?: SessionRenewal
): Promise<HealingOutcome> {
  const healed: GeneratedTest[] = [];
  const results: TestResult[] = [];
  const attempts: number[] = [];
  const suspectedBugs: SuspectedBug[] = [];
  const authBlocked: { filename: string; error?: string; kind: AuthFailureKind }[] = [];

  for (const { test, result } of failedTests) {
    // Every path through this loop pushes exactly one result; attempts stays
    // aligned with it, and is counted up only when a heal request goes out.
    attempts.push(0);
    // Nothing answered at the app's address: no edit to the test can fix
    // that, so do not spend heal calls on it. Checked before the auth
    // classifier, which would otherwise read a dead app as a sign-in problem.
    // The sign-in setup may already have found the app down and marked every
    // result; those carry their message already.
    if (result.unreachable !== undefined) {
      results.push(result);
      continue;
    }
    const down = unreachableOrigin(result.error, test.code);
    if (down) {
      core.warning(`🔌 ${test.filename}: nothing answered at ${down} — skipping heal`);
      results.push(unreachableResult(result, down));
      continue;
    }

    // Auth walls are not selector bugs: a heal cannot conjure a session, so
    // don't spend LLM calls on them — route to the credentials instructions.
    const authKind = classifyAuthFailure(result.error, { hasCredentials: hasTestCredentials() });
    if (authKind) {
      const why: Record<AuthFailureKind, string> = {
        'missing-session': `🔐 ${test.filename} needs login credentials — skipping heal (see PR instructions)`,
        'setup-not-run': `🔐 ${test.filename}: credentials are set but no session file existed when this spec ran — skipping heal`,
        'setup-failed': `🔐 ${test.filename} blocked: the login setup ran but could not sign in — skipping heal`,
      };
      core.warning(why[authKind]);
      authBlocked.push({ filename: test.filename, error: result.error, kind: authKind });
      results.push(result);
      continue;
    }

    let currentTest = test;
    let currentResult = result;
    // What the next heal request is told went wrong. Starts as the real
    // failure; a rejected heal appends its reason here, never to
    // currentResult, which is what the PR reports if nothing heals.
    let healError = result.error || 'Unknown error';
    let wasHealed = false;
    // Healing ended before maxRetries attempts were spent (suspected app bug,
    // app down, a write refused), so the "after N attempts" line would be wrong.
    let stoppedEarly = false;

    for (let attempt = 1; attempt <= config.maxRetries; attempt++) {
      core.info(`🔧 Self-healing ${test.filename} (attempt ${attempt}/${config.maxRetries})`);
      attempts[attempts.length - 1] = attempt;
      // Set while this attempt's rewrite is on disk but has no result yet.
      let unran = false;

      try {
        const healedTest = await llmClient.healTest(
          {
            test: currentTest,
            error: healError,
            pageSnapshot: currentResult.pageSnapshot,
            attempt,
            context,
          },
          config
        );

        // The healer classified this as a likely real app regression: do not
        // rewrite the test to pass around it — surface it instead.
        if (healedTest.verdict?.classification === 'app-bug-suspected') {
          core.warning(
            `🚨 ${test.filename}: possible app regression, not healing — ${healedTest.verdict.reasoning}`
          );
          suspectedBugs.push({
            filename: test.filename,
            reasoning: healedTest.verdict.reasoning,
            error: currentResult.error,
          });
          stoppedEarly = true;
          break;
        }

        // A heal rewrites THIS file: the API's filename echo is not trusted,
        // or a renamed bootstrap spec could come back under the customer's
        // original name and overwrite it.
        healedTest.filename = currentTest.filename;

        // The cheapest way to make a failing test pass is to delete what it
        // asserts. A heal that leaves nothing falsifiable is not a fix; keep
        // the current version and tell the next attempt why this one lost.
        const lint = lintAssertions(healedTest.code);
        if (!lint.ok) {
          core.warning(`🚫 ${test.filename}: heal attempt ${attempt} rejected — ${lint.reason}`);
          healError = `${healError}\n\nGreenCI rejected the previous fix because ${lint.reason}. Keep a real assertion about the page.`;
          continue;
        }
        // writeTests skips a file its path checks refuse; running anyway
        // would rerun the old file and could count its pass as this heal.
        // The path is the same on every attempt, so stop rather than retry.
        const written = await writeTests([healedTest], workDir, config.testDir, protect);
        if (written.length === 0) {
          core.warning(`🚫 ${test.filename}: the healed test could not be written — stopping heal`);
          stoppedEarly = true;
          break;
        }
        unran = true;
        const [healedResult] = await runTests([healedTest], config, workDir, session);
        unran = false;

        if (healedResult.passed) {
          core.info(`✅ ${test.filename} healed on attempt ${attempt}`);
          healed.push(healedTest);
          results.push(healedResult);
          wasHealed = true;
          break;
        }

        // The app went away between runs: stop, another heal cannot help.
        const wentDown = unreachableOrigin(healedResult.error, healedTest.code);
        if (wentDown) {
          core.warning(
            `🔌 ${test.filename}: nothing answered at ${wentDown} on the rerun — stopping heal`
          );
          currentResult = unreachableResult(healedResult, wentDown);
          stoppedEarly = true;
          break;
        }

        currentTest = healedTest;
        // A rerun that broke before the page loaded leaves no snapshot; the
        // last page seen is still the best evidence for the next attempt.
        currentResult = {
          ...healedResult,
          pageSnapshot: healedResult.pageSnapshot ?? currentResult.pageSnapshot,
        };
        healError = healedResult.error || 'Unknown error';
      } catch (error) {
        core.warning(`Self-healing attempt ${attempt} failed: ${error}`);
        // Put back the version currentResult ran (see HealingOutcome.results).
        if (unran) await putBack(currentTest, workDir, config.testDir, protect);
      }
    }

    if (!wasHealed) {
      if (!stoppedEarly && config.maxRetries > 0) {
        core.warning(`❌ ${test.filename} could not be healed after ${config.maxRetries} attempts`);
      }
      results.push(currentResult);
    }
  }

  return { healed, results, attempts, suspectedBugs, authBlocked };
}

async function putBack(
  test: GeneratedTest,
  workDir: string,
  testDir: string,
  protect?: ProtectExisting
): Promise<void> {
  try {
    await writeTests([{ ...test }], workDir, testDir, protect);
  } catch (err) {
    core.warning(
      `Could not put back ${test.filename}: ${err instanceof Error ? err.message : err}`
    );
  }
}
