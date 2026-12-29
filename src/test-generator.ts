import * as core from '@actions/core';
import * as fs from 'fs';
import { resolveTestPath } from './safe-paths';
import { clipEnd } from './results-uploader';
import {
  ActionConfig,
  ChangeContext,
  ExistingSuiteReport,
  GeneratedTest,
  ILLMClient,
  TestDetail,
  TestResult,
  RunReport,
} from './types';
import {
  ensurePlaywright,
  ensurePlaywrightConfig,
  ensureAuthSession,
  runTests,
  writeTests,
  appDownResults,
  NO_TESTS_FOUND,
  type AuthSessionResult,
  type SessionRenewal,
} from './test-runner';
import { healFailedTests } from './self-healer';
import {
  readExistingTests,
  formatExistingTestsForAPI,
  listCommittedSpecs,
  fitExistingTests,
  opensRoute,
} from './existing-tests';
import { rejectTautologies } from './assertion-lint';

const MAX_TITLES = 10;
const MAX_TITLE_LENGTH = 120;

// test('...') and test.only/skip/fixme/fail/slow('...'); not test.describe,
// use or step, and not a method that happens to be called test (/re/.test(s)).
const TEST_TITLE =
  /(?<![\w$.])test(?:\.(?:only|skip|fixme|fail|slow))?\s*\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/g;

/** Decode a string literal's escapes, as Playwright would show the title. */
function unescapeTitle(raw: string): string {
  return raw.replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|.)/g, (_, e: string) => {
    if (e.startsWith('u{')) {
      const cp = parseInt(e.slice(2, -1), 16);
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    }
    if (e.length > 1) return String.fromCharCode(parseInt(e.slice(1), 16));
    return e === 'n' || e === 'r' || e === 't' ? ' ' : e;
  });
}

/**
 * The titles of a spec's tests, so a reviewer can see what each generated
 * file claims to check without opening the diff. Read from the source with a
 * regex: a title built at runtime (a variable, a template with ${...}) is
 * skipped rather than guessed.
 */
export function extractTestTitles(code: string): Omit<TestDetail, 'replacedExisting'> {
  // Commented-out tests are not tests.
  const live = code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const all: string[] = [];
  for (const m of live.matchAll(TEST_TITLE)) {
    if (m[1] === '`' && m[2].includes('${')) continue;
    const title = unescapeTitle(m[2]).trim();
    if (title) all.push(clipEnd(title, MAX_TITLE_LENGTH));
  }
  return { titles: all.slice(0, MAX_TITLES), moreTitles: Math.max(0, all.length - MAX_TITLES) };
}

/** Of two tests with one filename the later wins, as it does on disk. */
const codeByFilename = (tests: GeneratedTest[]): Record<string, string> =>
  Object.fromEntries(tests.map((t) => [t.filename, t.code]));

/**
 * Titles of the version on disk: after a heal that is the healed spec, and
 * after heals that all failed it is the last attempt, which is what the
 * reported failure ran.
 */
function detailFor(test: GeneratedTest, absolute: string, replacedExisting: boolean): TestDetail {
  let code = test.code;
  try {
    code = fs.readFileSync(absolute, 'utf-8');
  } catch {
    // keep the generated code
  }
  return { ...extractTestTitles(code), replacedExisting };
}

/**
 * The sign-in a PR run did, kept so the existing-suite run reuses it instead
 * of signing in a second time and forgetting that the app rotates sessions.
 */
export interface RunState {
  auth?: AuthSessionResult;
  session?: SessionRenewal;
}

/** Sign in once per run, when a spec about to run loads the saved session. */
async function signInOnce(
  specs: GeneratedTest[],
  config: ActionConfig,
  workDir: string,
  state: RunState
): Promise<void> {
  if (state.auth || !specs.some((t) => t.code.includes('storageState'))) return;
  state.auth = await ensureAuthSession(workDir, config);
  if (state.auth.status === 'ok') state.session = { rotates: false, stopped: false };
}

export async function generateAndRunTests(
  context: ChangeContext,
  config: ActionConfig,
  llmClient: ILLMClient,
  workDir: string,
  state: RunState = {}
): Promise<RunReport> {
  const startTime = Date.now();

  // 0. Read existing tests from testDir
  const found = readExistingTests(workDir, config.testDir);
  if (found.length > 0) {
    core.info(`📚 Found ${found.length} existing test file(s) in ${config.testDir}`);
    const { kept, left } = fitExistingTests(found, opensRoute(context.routes.map((r) => r.path)));
    if (left.length > 0) {
      core.info(
        `📚 ${left.length} existing spec(s) left out of the prompt to keep the request under the API's size limit: ${left.join(', ')}`
      );
    }
    context = { ...context, existingTests: formatExistingTestsForAPI(kept) };
  }

  // 1. Generate tests
  core.info('🧪 Generating tests...');
  const {
    tests: proposed,
    skippedReason,
    generationError,
  } = await llmClient.generateTests(context, config);
  if (skippedReason) core.notice(`GreenCI: nothing to test in this diff. ${skippedReason}`);
  if (generationError) {
    core.warning(
      `GreenCI could not generate tests for this diff (${generationError}). Skipping; re-run the job to retry.`
    );
  }
  // Drop tests with no falsifiable assertion before they reach disk (see
  // assertion-lint.ts): an always-green spec is a trust problem, not coverage.
  const { kept: generatedTests, rejected: rejectedTests } = rejectTautologies(proposed);
  for (const r of rejectedTests) {
    core.warning(`🚫 Rejected ${r.filename}: ${r.reason}`);
  }
  core.info(`Generated ${generatedTests.length} test(s)`);

  if (generatedTests.length === 0) {
    return {
      testsGenerated: 0,
      testsPassed: 0,
      testsFailed: 0,
      testsHealed: 0,
      filesChanged: context.modifiedFiles.map((f) => f.filename),
      duration: Date.now() - startTime,
      tests: [],
      committedFiles: [],
      rejectedTests,
      skippedReason,
      generationError,
    };
  }

  // Which targets already exist, before writing replaces them: the prompt
  // lets the model update a spec in place (a person's, or one GreenCI
  // committed on an earlier push), and the reviewer should know a file was
  // rewritten, not added.
  const preexisting = new Set<string>();
  for (const t of generatedTests) {
    try {
      const resolved = resolveTestPath(workDir, config.testDir, t.filename);
      if (fs.existsSync(resolved.absolute)) preexisting.add(resolved.absolute);
    } catch {
      // writeTests reports and drops it
    }
  }

  // 2. Write tests to disk. writeTests drops any test whose filename failed
  // validation, so report from what actually landed — not from what the model
  // proposed — or the PR comment claims tests that do not exist on disk.
  const writtenFiles = await writeTests(generatedTests, workDir, config.testDir);
  // Exact absolute-path membership, not basename: writeTests normalises
  // test.filename in place to the path it validated, so this is the same value
  // it pushed. Basename matching would conflate auth/login.spec.ts with
  // admin/login.spec.ts.
  const writtenSet = new Set(writtenFiles);
  const writtenTests = generatedTests.filter((t) => {
    // Resolve the same way writeTests did rather than relying on its in-place
    // normalisation of test.filename — resolveTestPath is idempotent, so this
    // matches whether or not the name has already been rewritten.
    try {
      return writtenSet.has(resolveTestPath(workDir, config.testDir, t.filename).absolute);
    } catch {
      return false;
    }
  });

  // Filled from disk once the specs are final (after healing).
  const describe = (): Record<string, TestDetail> => {
    const details: Record<string, TestDetail> = {};
    for (const t of writtenTests) {
      try {
        const absolute = resolveTestPath(workDir, config.testDir, t.filename).absolute;
        details[t.filename] = detailFor(t, absolute, preexisting.has(absolute));
      } catch {
        // not written: no detail
      }
    }
    return details;
  };

  if (writtenTests.length !== generatedTests.length) {
    core.warning(
      `${generatedTests.length - writtenTests.length} generated test(s) were rejected and not written.`
    );
  }

  // 2b. If generate-only mode, skip running tests entirely
  if (config.mode === 'generate-only') {
    core.info('📝 Generate-only mode: skipping test execution');
    return {
      testsGenerated: writtenTests.length,
      testsPassed: 0,
      testsFailed: 0,
      testsHealed: 0,
      filesChanged: context.modifiedFiles.map((f) => f.filename),
      duration: Date.now() - startTime,
      tests: writtenTests.map((t) => ({
        filename: t.filename,
        passed: true, // Treat as passed for commit purposes
        duration: 0,
      })),
      committedFiles: [],
      rejectedTests,
      testDetails: describe(),
      specCode: codeByFilename(writtenTests),
    };
  }

  // 3. Run tests (installing Playwright + a minimal config if the repo lacks them)
  await ensurePlaywright(workDir);
  // Run-only config (never shown or committed): no dev-server detection.
  ensurePlaywrightConfig(workDir, config.baseUrl, config.testDir);
  // Specs run one file at a time: give authenticated ones a session up front
  // (same reason as bootstrap — see ensureAuthSession).
  await signInOnce(writtenTests, config, workDir, state);
  const { auth, session } = state;
  core.info('🏃 Running tests...');
  const initialResults =
    auth?.status === 'unreachable'
      ? appDownResults(writtenTests, auth)
      : await runTests(writtenTests, config, workDir, session);

  // 4. Self-heal failed tests
  const failedTests = initialResults
    // Pair against writtenTests: runTests was given that array, so index i
    // refers to it. Pairing with generatedTests here would mis-associate every
    // test after a rejected one.
    .map((result, i) => ({ test: writtenTests[i], result }))
    .filter(({ result }) => !result.passed);

  let healedTests: GeneratedTest[] = [];
  let healedResults: TestResult[] = [];
  let suspectedBugs: RunReport['suspectedBugs'] = [];

  // Also with max-retries: 0. The healer then makes no heal call, but it is
  // what classifies a failure (app unreachable, needs credentials) and what
  // returns the failed result. Skipping it dropped every failed test from the
  // report, so a run with failures counted 0 failed.
  if (failedTests.length > 0) {
    if (config.maxRetries > 0)
      core.info(`🔧 Attempting to heal ${failedTests.length} failed test(s)...`);
    const healing = await healFailedTests(
      failedTests,
      context,
      config,
      llmClient,
      workDir,
      undefined,
      session
    );
    healedTests = healing.healed;
    healedResults = healing.results;
    suspectedBugs = healing.suspectedBugs;
  }

  // 5. Compile final results
  const passedInitial = initialResults.filter((r) => r.passed);
  const allResults = [...passedInitial, ...healedResults];

  const totalPassed = allResults.filter((r) => r.passed).length;
  const totalFailed = allResults.filter((r) => !r.passed).length;

  return {
    testsGenerated: writtenTests.length,
    testsPassed: totalPassed,
    testsFailed: totalFailed,
    testsHealed: healedTests.length,
    filesChanged: context.modifiedFiles.map((f) => f.filename),
    duration: Date.now() - startTime,
    tests: allResults,
    committedFiles: [], // Filled in by index.ts after commit
    healedTests,
    suspectedBugs,
    rejectedTests,
    testDetails: describe(),
    specCode: codeByFilename([...writtenTests, ...healedTests]),
  };
}

/**
 * existing-suite: run. Run the specs already committed in test-dir that this
 * run did not write (`alreadyRun`: filenames as reported in RunReport.tests),
 * so a change that breaks a committed spec shows up on the PR. Report only:
 * nothing here is healed, rewritten or committed.
 */
export async function runExistingSuite(
  config: ActionConfig,
  workDir: string,
  alreadyRun: string[],
  state: RunState = {}
): Promise<ExistingSuiteReport> {
  const skip = new Set<string>();
  for (const name of alreadyRun) {
    try {
      skip.add(resolveTestPath(workDir, config.testDir, name).absolute);
    } catch {
      // not a path under test-dir: nothing to skip
    }
  }
  const specs: GeneratedTest[] = listCommittedSpecs(workDir, config.testDir)
    // Named with the test dir in front: resolveTestPath strips one leading
    // copy of it, so a folder inside the test dir that has the same name
    // (e2e/e2e/login.spec.ts) still resolves to itself.
    .map((s) => ({
      filename: `${config.testDir}/${s.filename}`,
      code: s.code,
      description: '',
      confidence: 1,
    }))
    .filter((s) => {
      try {
        return !skip.has(resolveTestPath(workDir, config.testDir, s.filename).absolute);
      } catch {
        return false;
      }
    });

  if (specs.length === 0) {
    core.info(`🧪 existing-suite: run — no other committed specs in ${config.testDir}`);
    return { results: [], passed: 0, failed: 0 };
  }

  core.info(
    `🧪 Running ${specs.length} committed spec(s) from ${config.testDir} (existing-suite: run)`
  );
  await ensurePlaywright(workDir);
  ensurePlaywrightConfig(workDir, config.baseUrl, config.testDir);
  await signInOnce(specs, config, workDir, state);
  const { auth, session } = state;
  const ran =
    auth?.status === 'unreachable'
      ? appDownResults(specs, auth)
      : await runTests(specs, config, workDir, session);
  // A file the repo's Playwright config does not collect (testIgnore,
  // testMatch, another runner's *.test.ts) is not a failing spec.
  const notCollected = ran
    .filter((r) => !r.passed && NO_TESTS_FOUND.test(`${r.error ?? ''}\n${r.stdout ?? ''}`))
    .map((r) => r.filename);
  if (notCollected.length > 0) {
    core.info(
      `🧪 Playwright collected no tests from ${notCollected.length} file(s) in ${config.testDir}; not counted: ${notCollected.join(', ')}`
    );
  }
  const results = ran.filter((r) => !notCollected.includes(r.filename));
  const passed = results.filter((r) => r.passed).length;
  return {
    results,
    passed,
    failed: results.length - passed,
    ...(notCollected.length > 0 ? { notCollected } : {}),
  };
}
