import * as core from '@actions/core';
import * as exec from '@actions/exec';
import * as fs from 'fs';
import * as path from 'path';
import { StringDecoder } from 'string_decoder';
import { ActionConfig, GeneratedTest, TestResult } from './types';
import {
  resolveTestPath,
  assertStaysInRepo,
  isInsideRoot,
  realPathOrSelf,
  prepareTestFile,
  ALLOWED_SUFFIX,
} from './safe-paths';
import type { RenamedTest } from './existing-tests';
import { buildTestEnv } from './test-env';
import { traceSignIn, traceSpec, type TracedRun } from './spec-traces';
import { cut } from './text';
import { hidePasswordFields, hidePasswordInFolders, hideTestPassword } from './hide-password';
import {
  AUTH_SETUP_FILENAME,
  STORAGE_STATE_PATH,
  authSetupPath,
  hasTestCredentials,
} from './auth-scaffold';
import { unreachableResult, unreachableThroughout } from './unreachable';
import {
  q,
  findPlaywrightConfig,
  writeBaseUrlOverride,
  baseUrlOverrideSource,
  removeBaseUrlOverride,
  specFilter,
  fileFilter,
  BASE_URL_OVERRIDE_CONFIGS,
} from './playwright-config';

// Tests and callers reach these through the runner.
export {
  baseUrlOverrideSource,
  removeBaseUrlOverride,
  specFilter,
  fileFilter,
  BASE_URL_OVERRIDE_CONFIGS,
};

/**
 * Zero-test repos (the bootstrap audience) usually have neither
 * @playwright/test nor browsers installed. Install what's missing so the
 * first run works out of the box. Returns true if anything was installed.
 */
export async function ensurePlaywright(workDir: string): Promise<boolean> {
  let installed = false;

  const hasPackage = fs.existsSync(path.join(workDir, 'node_modules', '@playwright', 'test'));
  if (!hasPackage) {
    core.info(
      '📦 @playwright/test not found in this repo — installing (not saved to package.json)...'
    );
    await exec.exec(
      'npm',
      ['install', '--no-save', '--no-audit', '--no-fund', '@playwright/test'],
      {
        cwd: workDir,
        silent: true,
      }
    );
    installed = true;
  }

  // `--with-deps` runs apt every time, even when the browser is already
  // cached, and has ranged from ~1 to ~10 minutes on GitHub-hosted runners.
  // If Chromium already launches, the system libraries are there: skip apt,
  // but still run the plain install, which returns in seconds when the
  // browser is cached and fetches anything else Playwright needs (ffmpeg).
  if (await chromiumLaunches(workDir)) {
    core.info('🌐 Chromium already launches — skipping system dependency install');
    await exec.exec('npx', ['playwright', 'install', 'chromium'], { cwd: workDir, silent: true });
    return installed;
  }

  // Pure runner time: log it so a slow run is attributable at a glance.
  const started = Date.now();
  core.info('🌐 Ensuring Chromium is installed for Playwright...');
  await exec.exec('npx', ['playwright', 'install', '--with-deps', 'chromium'], {
    cwd: workDir,
    silent: true,
  });
  core.info(`🌐 Chromium ready (${Math.round((Date.now() - started) / 1000)}s)`);

  return installed;
}

/**
 * Can @playwright/test launch Chromium right now? A ~1s probe that decides
 * whether the multi-minute install step is needed. Any failure (missing
 * browser, missing system library, timeout) means "install".
 */
const CHROMIUM_PROBE =
  "require('@playwright/test').chromium.launch({ timeout: 15000 })" +
  '.then((b) => b.close())' +
  // Print the launch error: without it the log can only say "no output".
  '.then(() => process.exit(0), (e) => { console.error(String(e).split("\\n")[0]); process.exit(1); })';

export async function chromiumLaunches(workDir: string): Promise<boolean> {
  let stderr = '';
  try {
    const code = await exec.exec('node', ['-e', CHROMIUM_PROBE], {
      cwd: workDir,
      silent: true,
      ignoreReturnCode: true,
      listeners: { stderr: (data: Buffer) => (stderr += data.toString()) },
    });
    if (code === 0) return true;
  } catch (err) {
    stderr = err instanceof Error ? err.message : String(err);
  }
  // Say why, or a cache that never takes effect looks like GreenCI ignoring it.
  const reason = stderr.split('\n').find((l) => l.trim()) ?? 'no output';
  core.info(`🌐 Chromium launch check failed (${reason.trim().slice(0, 200)}) — installing`);
  return false;
}

/** How the generated config can start the app for a local run. */
export interface DevServerHint {
  /** e.g. `npm run dev` */
  command: string;
}

/**
 * Best-effort guess at the command that starts the app, from package.json
 * scripts and the lockfile. Null when there is nothing to guess from — the
 * generated config then explains what to add instead of guessing wrong.
 */
export function detectDevServer(workDir: string): DevServerHint | null {
  let scripts: Record<string, unknown> = {};
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(workDir, 'package.json'), 'utf-8'));
    if (pkg && typeof pkg.scripts === 'object' && pkg.scripts) scripts = pkg.scripts;
  } catch {
    return null;
  }
  const script = ['dev', 'start', 'serve', 'preview'].find((s) => typeof scripts[s] === 'string');
  if (!script) return null;

  const has = (f: string) => fs.existsSync(path.join(workDir, f));
  const runner = has('pnpm-lock.yaml')
    ? 'pnpm'
    : has('yarn.lock')
      ? 'yarn'
      : has('bun.lockb') || has('bun.lock')
        ? 'bun'
        : 'npm';
  // `npm start` is special-cased by npm; everything else needs `run`.
  const command =
    runner === 'npm' && script !== 'start' ? `npm run ${script}` : `${runner} ${script}`;
  return { command };
}

/**
 * Source of the minimal config GreenCI writes (and shows in the PR body).
 * The webServer block is what makes `npx playwright test` work on a laptop:
 * without it, a local run fails with ECONNREFUSED unless the app happens to
 * be up. It is gated on `!process.env.CI`: in CI the app is already running
 * (the action sets CI=true for every Playwright run), and Playwright only
 * treats a 2xx/3xx/400-403 root response as "already up" — an app whose `/`
 * is a 404 would otherwise make every spec file spawn a second server.
 *
 * `devServer` null: nothing to start was found, say so in a comment.
 * `devServer` undefined: nobody looked (PR-body fallback) — no comment.
 */
export function playwrightConfigSource(opts: {
  baseUrl: string;
  testDir: string;
  withAuthSetup?: boolean;
  devServer?: DevServerHint | null;
}): string {
  const projects = opts.withAuthSetup
    ? `
  projects: [
    { name: 'setup', testMatch: /auth\\.setup\\.ts/ },
    { name: 'chromium', dependencies: ['setup'] },
  ],`
    : '';

  let webServer = '';
  if (opts.devServer) {
    webServer = `
  // Local runs: start the app if nothing is listening on baseURL yet. Skipped
  // in CI, where the app is started by the workflow before the tests run.
  // Adjust the command if your app starts differently.
  webServer: process.env.CI
    ? undefined
    : {
        command: ${q(opts.devServer.command)},
        url: ${q(opts.baseUrl)},
        reuseExistingServer: true,
        timeout: 120_000,
      },`;
  } else if (opts.devServer === null) {
    webServer = `
  // No start script was found in package.json, so local runs expect the app
  // to already be listening on baseURL. To let Playwright start it, add:
  //   webServer: { command: '<your start command>', url: ${q(opts.baseUrl)}, reuseExistingServer: true },`;
  }

  return `import { defineConfig } from '@playwright/test';

// Generated by GreenCI for this run. Add your own playwright.config.ts to customize.
export default defineConfig({
  testDir: ${q(opts.testDir)},${projects}
  use: {
    baseURL: ${q(opts.baseUrl)},
    trace: 'retain-on-failure',
  },${webServer}
});
`;
}

// One run, one process: say it once, not once per spec file.
let overrideAnnounced = false;

/**
 * A repo that brings its own Playwright config decides baseURL there, which
 * silently beat the `base-url` input: a run pointed at a preview deployment
 * tested whatever the config named (usually localhost) and failed with
 * ECONNREFUSED. When the workflow sets `base-url`, write a config that wraps
 * the repo's and return its name for `--config`. Returns null when there is
 * nothing to override: the input was left unset, or the only config is the
 * one GreenCI generated, which already uses the input.
 *
 * The file is rewritten on every call so a leftover from an earlier run (a
 * reused workspace, a renamed config) can never be the one Playwright loads.
 * If it cannot be written, the run continues on the repo's own config.
 */
export function ensureBaseUrlOverride(workDir: string, config: ActionConfig): string | null {
  if (!config.baseUrlExplicit) return null;
  const configFile = findPlaywrightConfig(workDir);
  if (!configFile) return null;

  try {
    const name = writeBaseUrlOverride(workDir, configFile);
    if (name && !overrideAnnounced) {
      overrideAnnounced = true;
      core.info(
        `⚙️ base-url is set: tests use ${config.baseUrl} with the rest of ${configFile} unchanged`
      );
    }
    return name;
  } catch (err) {
    core.warning(
      `Could not apply base-url over ${configFile} (${err instanceof Error ? err.message : String(err)}); ` +
        `tests run against the baseURL in ${configFile}`
    );
    return null;
  }
}

/**
 * Without a Playwright config, relative page.goto('/...') calls fail because
 * there is no baseURL. If the repo has no config, write a minimal one so the
 * generated tests run. Returns the source it wrote (callers show it to the
 * customer or commit it), or null when the repo already had a config or a link
 * would take the file out of the repository.
 *
 * `devServer`: pass `detectDevServer(workDir)` when the file is for the
 * customer (bootstrap); `undefined` for a run-only config nobody will see.
 */
export function ensurePlaywrightConfig(
  workDir: string,
  baseUrl: string,
  testDir: string,
  withAuthSetup = false,
  devServer?: DevServerHint | null
): string | null {
  if (findPlaywrightConfig(workDir)) return null;

  const config = playwrightConfigSource({ baseUrl, testDir, withAuthSetup, devServer });
  const file = path.join(workDir, 'playwright.config.ts');
  try {
    assertStaysInRepo(workDir, file);
  } catch (err) {
    core.warning(
      `No Playwright config was written: ${err instanceof Error ? err.message : String(err)}. ` +
        `Tests run without ${baseUrl} as their base URL`
    );
    return null;
  }
  fs.writeFileSync(file, config, 'utf-8');
  core.info(
    `⚙️ No Playwright config found — wrote a minimal playwright.config.ts (baseURL: ${baseUrl}` +
      (devServer
        ? `, local webServer: ${devServer.command})`
        : devServer === null
          ? ', no start script in package.json for a local webServer)'
          : ')')
  );
  return config;
}

/**
 * One Playwright invocation for a single file, with the action's credentials
 * stripped from the child environment (test-env.ts). Both the suite run and the
 * sign-in pass go through here so the env invariant lives in one place.
 */
export async function runPlaywrightFile(
  filter: string,
  workDir: string,
  config: ActionConfig,
  env: NodeJS.ProcessEnv = process.env,
  traced?: TracedRun
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  // A character can be split between two chunks.
  const [out, err] = [new StringDecoder(), new StringDecoder()];
  const overrideConfig = ensureBaseUrlOverride(workDir, config);
  const args = ['playwright', 'test', filter, `--reporter=${traced?.reporter ?? 'line'}`];
  if (overrideConfig) args.push(`--config=${overrideConfig}`);
  if (traced) args.push(...traced.args);
  try {
    const exitCode = await exec.exec('npx', args, {
      cwd: workDir,
      // Model-authored code runs here — see test-env.ts. Never spread
      // process.env directly into this call.
      env: buildTestEnv(env, {
        BASE_URL: config.baseUrl,
        CI: 'true',
        ...traced?.env,
      }),
      silent: true,
      listeners: {
        stdout: (data) => {
          stdout += out.write(data);
        },
        stderr: (data) => {
          stderr += err.write(data);
        },
      },
      ignoreReturnCode: true,
    });
    return {
      exitCode,
      stdout: hideTestPassword(stdout, env),
      stderr: hideTestPassword(stderr, env),
    };
  } finally {
    traced?.done();
  }
}

export type AuthSessionStatus =
  'ok' | 'skipped' | 'not-wired' | 'failed' | 'no-session-file' | 'unreachable';
export interface AuthSessionResult {
  status: AuthSessionStatus;
  /** Playwright output, for the failed / not-wired / no-session-file / unreachable cases. */
  output?: string;
  /** For 'unreachable': the address nothing answered at. */
  origin?: string;
}

function readSetupSource(workDir: string, config: ActionConfig): string {
  try {
    return fs.readFileSync(authSetupPath(workDir, config.testDir), 'utf-8');
  } catch {
    return '';
  }
}

/**
 * The sign-in setup found nothing answering at the app's address. Running
 * the specs would only repeat that once per file, and the authenticated ones
 * would fail on a missing session and be reported as a credentials problem.
 * Give every test the one true reason instead, without running it.
 */
export function appDownResults(tests: GeneratedTest[], auth: AuthSessionResult): TestResult[] {
  return tests.map((t) =>
    unreachableResult(
      {
        filename: t.filename,
        passed: false,
        duration: 0,
        error: (auth.output ?? '').substring(0, 1200),
      },
      auth.origin ?? ''
    )
  );
}

/**
 * Playwright's own "nothing matched the filter" error, at line start, so a
 * setup (or the app it drives) merely printing those words is not mistaken
 * for it.
 */
export const NO_TESTS_FOUND = /^\s*Error: No tests found/im;

/**
 * Run the sign-in setup. The pipeline writes it to <testDir>/auth.setup.ts,
 * so that one file is matched by its whole path first: the end-anchored form
 * also ran packages/x/e2e/auth.setup.ts in a monorepo, and a failure there
 * was reported as this sign-in failing.
 *
 * When that file is absent, or the repo's config does not collect it (the
 * repo wires a setup kept elsewhere, the test dir is a symlink), the
 * end-anchored form runs instead, as before.
 */
export async function runAuthSetup(
  workDir: string,
  config: ActionConfig,
  env: NodeJS.ProcessEnv = process.env
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const expected = authSetupPath(workDir, config.testDir);
  if (fs.existsSync(expected)) {
    const filter = specFilter(workDir, expected);
    const run = await runPlaywrightFile(filter, workDir, config, env, traceSignIn());
    const notCollected = run.exitCode !== 0 && NO_TESTS_FOUND.test(`${run.stdout}\n${run.stderr}`);
    if (!notCollected) return run;
    core.info(
      `🔐 This repo's Playwright config does not run ${config.testDir}/${AUTH_SETUP_FILENAME}; looking for ${AUTH_SETUP_FILENAME} elsewhere`
    );
  }
  const filter = fileFilter(AUTH_SETUP_FILENAME);
  return runPlaywrightFile(filter, workDir, config, env, traceSignIn());
}

/**
 * Sign in before the suite runs. Specs are executed one file at a time
 * (see runTests), so Playwright project dependencies only produce the session
 * file when the customer's own config routes THAT spec through a project that
 * depends on the setup. A repo that already had a config (TME-web: authed specs
 * listed by name) never wrote playwright/.auth/user.json for a newly generated
 * spec, which then failed with ENOENT and was reported as "add the secrets".
 * Running the setup file explicitly makes the session exist regardless of how
 * the config is wired; the setup's own session reuse keeps a second run cheap.
 */
export async function ensureAuthSession(
  workDir: string,
  config: ActionConfig,
  env: NodeJS.ProcessEnv = process.env
): Promise<AuthSessionResult> {
  if (!hasTestCredentials(env)) {
    core.info(
      '🔐 TEST_USER_EMAIL / TEST_USER_PASSWORD not set — authenticated specs will be reported as needing credentials'
    );
    return { status: 'skipped' };
  }

  core.info(`🔐 Signing in via ${AUTH_SETUP_FILENAME} so authenticated specs have a session...`);
  const { exitCode, stdout, stderr } = await runAuthSetup(workDir, config, env);
  const output = hidePasswordInFolders([stdout, stderr].filter(Boolean).join('\n'));

  if (exitCode !== 0) {
    if (NO_TESTS_FOUND.test(output)) {
      core.warning(
        `⚠️ No Playwright project in this repo's config runs ${AUTH_SETUP_FILENAME} — authenticated specs cannot get a session (see PR instructions)`
      );
      return { status: 'not-wired', output };
    }
    // A dead app fails the sign-in first, and every authenticated spec after
    // it for want of a session. Reported as a sign-in problem, that sent
    // people to check credentials that were fine. The setup file's own source
    // goes in so an address it spells out itself (an identity provider, a
    // hard-coded port) is not blamed on base-url.
    const down = unreachableThroughout(output, readSetupSource(workDir, config));
    if (down) {
      core.warning(
        `🔌 The login setup could not reach the app: nothing answered at ${down}. No spec is run`
      );
      core.info(`   Setup output:\n${output.substring(0, 800)}`);
      return { status: 'unreachable', origin: down, output };
    }
    core.warning(
      `❌ The login setup (${AUTH_SETUP_FILENAME}) could not sign in — authenticated specs will be reported as blocked`
    );
    core.info(`   Setup output:\n${output.substring(0, 800)}`);
    return { status: 'failed', output };
  }
  // Exit 0 is not proof of a session: a kept customer setup may save
  // elsewhere, or skip on a condition of its own. The file is the contract.
  if (!fs.existsSync(path.join(workDir, STORAGE_STATE_PATH))) {
    core.warning(
      `⚠️ ${AUTH_SETUP_FILENAME} finished without writing ${STORAGE_STATE_PATH} — authenticated specs cannot get a session (see PR instructions)`
    );
    return { status: 'no-session-file', output };
  }
  core.info('✅ Signed in — session saved for the authenticated specs');
  return { status: 'ok' };
}

/**
 * Apps that rotate refresh tokens treat a rotated token presented again as
 * stolen and revoke the whole session. Every spec loads the same saved
 * session, so after one spec has rotated the token the next one replays a
 * dead token and is logged out, heal reruns included. Most apps do not rotate,
 * and signing in before every spec would cost them logins (and login rate
 * limits) for nothing, so runTests finds out by experiment: an authenticated
 * spec that fails looking signed out is re-run once with a fresh sign-in, and
 * if that passes the app rotates and every later authenticated spec signs in
 * first. A renewal
 * that fails puts the earlier session back and stops renewing for the run, so
 * a login endpoint that is rate-limiting the run is not hit again.
 */
export interface SessionRenewal {
  /** A fresh sign-in turned a failure into a pass: sign in before every authenticated spec. */
  rotates: boolean;
  /** A renewal failed; reuse the earlier session from here on. */
  stopped: boolean;
}

/** The spec loads a saved session file (an inline storageState object, such as an empty one for a logged-out spec, does not count). */
function loadsSavedSession(code: string): boolean {
  return /storageState\s*:\s*['"`]/.test(code);
}

/** The failure looks like the session was gone: sent to the sign-in page, or a 401. */
export function looksSignedOut(error: string | undefined): boolean {
  return !!error && (/\/(log-?in|sign-?in)\b/i.test(error) || /\b401\b/.test(error));
}

async function renewSession(
  workDir: string,
  config: ActionConfig,
  session: SessionRenewal
): Promise<boolean> {
  const sessionFile = path.join(workDir, STORAGE_STATE_PATH);
  const previous = `${sessionFile}.prev`;
  let movedAside = false;
  let output: string;
  try {
    // Move the session aside so the setup's own session reuse cannot apply.
    if (fs.existsSync(sessionFile)) {
      fs.renameSync(sessionFile, previous);
      movedAside = true;
    }
    const run = await runAuthSetup(workDir, config);
    output = hidePasswordInFolders([run.stdout, run.stderr].filter(Boolean).join('\n'));
    if (run.exitCode === 0 && fs.existsSync(sessionFile)) {
      try {
        fs.rmSync(previous, { force: true });
      } catch {
        // The new session is in place; a leftover .prev file is harmless.
      }
      return true;
    }
  } catch (err) {
    output = err instanceof Error ? err.message : String(err);
  }
  session.stopped = true;
  core.warning(
    `⚠️ Signing in again via ${AUTH_SETUP_FILENAME} failed — the rest of this run reuses the earlier session`
  );
  core.info(`   Setup output:\n${output.substring(0, 800)}`);
  try {
    if (movedAside) fs.renameSync(previous, sessionFile);
  } catch (err) {
    core.warning(
      `Could not restore the earlier session: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  return false;
}

/**
 * Bootstrap must never rewrite a test the customer already has. The guard
 * lives at write time, against the filesystem, so it holds for every path
 * that reaches writeTests (generation, healing) and for files the prompt's
 * existing-tests list never saw (large files, other extensions). A file this
 * run wrote (`owned`) may be rewritten — that is how healing works.
 */
export interface ProtectExisting {
  /** Absolute paths written by this run; rewriting those is fine. */
  owned: Set<string>;
  /** Collisions with files that were already in the repo, for the PR body. */
  renamed: RenamedTest[];
}

function bootstrapName(relative: string, taken: (candidate: string) => boolean): string {
  const m = relative.match(ALLOWED_SUFFIX);
  const ext = m ? m[0] : '';
  const stem = relative.slice(0, relative.length - ext.length);
  let candidate = `${stem}-bootstrap${ext}`;
  for (let n = 2; taken(candidate); n++) candidate = `${stem}-bootstrap-${n}${ext}`;
  return candidate;
}

export async function writeTests(
  tests: GeneratedTest[],
  workDir: string,
  testDir: string = 'e2e',
  protect?: ProtectExisting
): Promise<string[]> {
  const writtenFiles: string[] = [];
  // resolveTestPath strips one leading test-dir. For a file in a folder of the
  // same name inside it, keep the first one, or the name leads to another file.
  const named = (relative: string) =>
    relative.startsWith(`${testDir}/`) ? `${testDir}/${relative}` : relative;

  for (const test of tests) {
    if (protect) {
      let resolved;
      try {
        resolved = resolveTestPath(workDir, testDir, test.filename);
      } catch {
        resolved = undefined; // the loop below reports and skips it
      }
      if (resolved && fs.existsSync(resolved.absolute) && !protect.owned.has(resolved.absolute)) {
        const root = path.resolve(workDir, testDir);
        const to = bootstrapName(resolved.relative, (c) => fs.existsSync(path.join(root, c)));
        core.warning(
          `✋ ${resolved.relative} already exists in this repo — writing the generated test as ${to} instead of overwriting it`
        );
        protect.renamed.push({ from: resolved.relative, to });
        test.filename = named(to);
      }
    }

    // The filename is model output and the model reads the PR diff, so it is
    // attacker-reachable — resolve it under the test dir or drop this test.
    // Skipping rather than throwing keeps one poisoned suggestion from failing
    // a run that has other, legitimate tests in it.
    let resolved;
    try {
      resolved = resolveTestPath(workDir, testDir, test.filename);
    } catch (err) {
      core.warning(err instanceof Error ? err.message : String(err));
      continue;
    }
    // Write the normalised name back so every downstream consumer (runTests,
    // the commit step, PR reporting) works from the value we validated.
    test.filename = named(resolved.relative);
    const filePath = resolved.absolute;

    // Filesystem-level containment.
    // See safe-paths.ts: the lexical check alone is symlink-blind.
    try {
      prepareTestFile(workDir, testDir, filePath);
    } catch (err) {
      core.warning(err instanceof Error ? err.message : String(err));
      continue;
    }

    const isUpdate = fs.existsSync(filePath);
    fs.writeFileSync(filePath, test.code, 'utf-8');
    protect?.owned.add(filePath);
    writtenFiles.push(filePath);
    core.info(`${isUpdate ? '♻️ Updated' : '✨ Created'} test: ${test.filename}`);
  }

  return writtenFiles;
}

const MAX_PAGE_SNAPSHOT = 8_000;
const MAX_SNAPSHOT_LINE = 300;
const MIN_TREE_BUDGET = 1_000;

/**
 * The accessibility tree says what was on the page but not which page. On
 * TME-web the healer blamed "/expenses" for a 404 that belonged to
 * /businesses/{id}/expenses/new. Playwright's error context has no URL, but
 * it does show the test source with the failing line marked, so report the
 * last page.goto the test made before that line. A hint, not the address
 * bar: the app may have redirected since, and the wording says so.
 *
 * Says nothing rather than something wrong:
 * - it reads only the lines of the failing test (it stops at the test(...)
 *   that opens it), so a goto from an earlier test in the file is not used;
 * - the failing line itself is skipped: a goto that failed did not arrive;
 * - comment lines are skipped, and the target must be one whole string
 *   literal, so `'/a/' + id` or a template with ${...} gives no hint.
 */
function lastNavigation(testSource: string | undefined): string | undefined {
  if (!testSource) return undefined;
  const lines = testSource.split('\n');
  const failing = lines.findIndex((l) => /^>\s*\d+\s*\|/.test(l));
  if (failing === -1) return undefined;
  for (let i = failing - 1; i >= 0; i--) {
    const code = lines[i].replace(/^\s*\d+\s*\|/, '');
    if (/^\s*(\/\/|\*|\/\*)/.test(code)) continue;
    const gotos = [...code.matchAll(/\.goto\(\s*(['"`])([^'"`$]*)\1\s*[,)]/g)];
    const target = gotos.pop()?.[2];
    if (target !== undefined) {
      return `Last page.goto in the test before the failing line: ${cut(target, 200)} (the app may have redirected since)`;
    }
    // The line that opens the failing test: nothing above it belongs to it.
    if (/\b(test|it)(\.\w+)*\s*\(/.test(code)) return undefined;
  }
  return undefined;
}

/**
 * When a spec fails, Playwright saves the page's accessibility tree to
 * error-context.md and prints "Error Context: <path>". That is the page the
 * spec actually reached: signed in, past client-side redirects, on routes
 * with ids no journey names. Bootstrap's own page capture is an anonymous
 * fetch of the journey paths, so without this the healer guesses the roles
 * and labels of every page behind login.
 *
 * One labelled block per failed test of this spec: retries print one path
 * each, so the last attempt wins, and a file filter that also matched another
 * spec does not get that spec's page in here. The printed paths come from
 * output model-written code can also print to, so only an error-context.md
 * inside the repo or this run's output folder is read. What leaves the runner is its snapshot section
 * (or the tree that stands in for it, see assertionSnapshot)
 * and, when the test source shows one, the target of the test's last
 * page.goto before the failing line (see lastNavigation). Passwords are taken
 * out of the snapshot, not out of what the test source says.
 * The result is at most MAX_PAGE_SNAPSHOT characters.
 */
export function readPageSnapshot(
  output: string,
  workDir: string,
  specFile?: string,
  /** Playwright's output folder for this run, when it is not in the repo. */
  outputDir?: string
): string | undefined {
  // Playwright dims this line when FORCE_COLOR is set in the workflow.
  // eslint-disable-next-line no-control-regex
  const plain = output.replace(/\x1b\[[0-9;]*m/g, '');
  const byTest = new Map<
    string,
    { name: string; folder: string; tree: string; navigation?: string }
  >();
  for (const [, rel] of plain.matchAll(/^\s*Error Context:\s*(\S*error-context\.md)\s*$/gm)) {
    // Playwright prints it relative to the real path of its working directory.
    const file = path.resolve(realPathOrSelf(workDir), rel);
    if (path.basename(file) !== 'error-context.md') continue;
    if (![workDir, outputDir].some((root) => root && isInsideRoot(root, file))) continue;
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const sections = headingSections(text);
    const info = sections.get('Test info');
    const location = info?.match(/^- Location:\s*(\S+?):\d+/m)?.[1];
    if (specFile && location && !sameSpec(workDir, location, specFile)) continue;
    const tree = (sections.get('Page snapshot') ?? assertionSnapshot(sections.get('Error details')))
      ?.replace(/^```\w*\s*$/gm, '')
      .trim();
    if (!tree) continue;
    // Playwright names the result folder <spec>-<test>-<project>, so it tells
    // the same test in chromium apart from the same test in firefox. Keyed by
    // name alone, one project's page silently replaced the other's.
    const folder = path.basename(path.dirname(file)).replace(/-retry\d+$/, '');
    const name = hidePasswordInFolders(
      hideTestPassword(info?.match(/^- Name:\s*(.+)$/m)?.[1].trim() ?? folder),
      process.env,
      false
    );
    // a later retry replaces the earlier attempt's page
    byTest.set(`${name}\u0000${folder}`, {
      name,
      folder: hidePasswordInFolders(folder, process.env, false),
      tree: hideTestPassword(hidePasswordFields(tree)),
      navigation: lastNavigation(sections.get('Test source')),
    });
  }
  if (byTest.size === 0) return undefined;
  // The usual multi-project failure shows the same page in every browser.
  // Send it once: each extra copy takes budget from the other tests' pages.
  const entries = [...byTest.values()].filter(
    (e, i, all) => all.findIndex((o) => o.name === e.name && o.tree === e.tree) === i
  );
  const labelled = entries.length > 1;
  const repeated = new Set(entries.map((e) => e.name).filter((n, i, all) => all.indexOf(n) !== i));
  // The navigation line sits with the header, outside fitSnapshot, which
  // would otherwise drop it first on a large page. Name and folder are cut
  // separately so a long test name cannot push the project off the header.
  const headers = entries.map((e) => {
    const label = repeated.has(e.name)
      ? `${cut(e.name, 150)} (${cut(e.folder, 45)})`
      : cut(e.name, 200);
    return (labelled ? `# ${label}\n` : '') + (e.navigation ? `${e.navigation}\n` : '');
  });
  // Headers come out of the budget first, but every tree keeps a usable share.
  const budget = Math.max(
    MIN_TREE_BUDGET,
    Math.floor(
      (MAX_PAGE_SNAPSHOT - headers.join('').length - 2 * (entries.length - 1)) / entries.length
    )
  );
  const blocks = entries.map((e, i) => headers[i] + fitSnapshot(e.tree, budget));
  return cut(blocks.join('\n\n'), MAX_PAGE_SNAPSHOT);
}

/**
 * Recent Playwright writes no "Page snapshot" section for some failed expect()
 * calls: a yaml tree follows the error instead. For a matcher that found its
 * element, that tree is only the element, so it counts as the page only when
 * no element was found, it was hidden, or the page itself was asserted on. A
 * tree with another error after it may be from an earlier soft assertion, so it
 * is left out.
 */
function assertionSnapshot(details: string | undefined): string | undefined {
  const text = details?.trimEnd() ?? '';
  const start = text.lastIndexOf('\n```yaml\n');
  if (start < 0 || !text.endsWith('\n```')) return undefined;
  const tree = text.slice(start + '\n```yaml\n'.length, -'\n```'.length);
  if (/^```/m.test(tree)) return undefined;
  const before = text.slice(0, start);
  const error = before.slice(before.lastIndexOf('```\nError: '));
  // Anchored, so that page text and received strings do not count.
  const wholePage =
    /^Error: element\(s\) not found$|^Received: +hidden$|^(Error: )?expect\(page\)\./m;
  return wholePage.test(error) ? tree : undefined;
}

/**
 * The spec Playwright reports is the one this run is for. Location is
 * relative to the Playwright root, which is usually the repo, so compare
 * whole paths and fall back to the path suffix.
 */
function sameSpec(workDir: string, location: string, specFile: string): boolean {
  const spec = path.resolve(workDir, specFile);
  return (
    path.resolve(workDir, location) === spec || spec.endsWith(path.sep + path.normalize(location))
  );
}

/** "# heading" sections of error-context.md, ignoring headings inside code fences (quoted page text). */
function headingSections(text: string): Map<string, string> {
  const sections = new Map<string, string>();
  let fence: string | null = null;
  let current: string | null = null;
  let body: string[] = [];
  const flush = () => {
    if (current !== null && !sections.has(current)) sections.set(current, body.join('\n'));
  };
  for (const line of text.split('\n')) {
    const marker = line.match(/^(`{3,})/)?.[1];
    if (marker && (fence === null || marker.length >= fence.length))
      fence = fence === null ? marker : null;
    const heading = fence === null && !marker ? line.match(/^# (.+?)\s*$/)?.[1] : undefined;
    if (heading) {
      flush();
      current = heading;
      body = [];
    } else {
      body.push(line);
    }
  }
  flush();
  return sections;
}

/**
 * Fit a tree into budget characters. A failing locator usually points into a
 * dialog (portaled after main) or into main, while header and nav come first
 * in document order, so when the tree is too long: dialogs first, then main,
 * then the rest. Overlong lines (a paragraph of terms, a long URL) are
 * shortened so one line cannot push everything after it out.
 */
function fitSnapshot(tree: string, budget: number): string {
  const lines = tree
    .split('\n')
    .map((l) => (l.length > MAX_SNAPSHOT_LINE ? `${cut(l, MAX_SNAPSHOT_LINE)}…` : l));
  if (lines.join('\n').length <= budget) return lines.join('\n');

  // Priority order: each dialog subtree, then main's, then every other line.
  const priority: number[] = [];
  const seen = new Set<number>();
  const add = (i: number) => {
    if (seen.has(i)) return;
    seen.add(i);
    priority.push(i);
  };
  for (const re of [/^\s*- (?:alert)?dialog\b/, /^\s*- main\b/]) {
    lines.forEach((line, start) => {
      if (!re.test(line)) return;
      const indent = line.search(/\S/);
      add(start);
      for (let i = start + 1; i < lines.length && lines[i].search(/\S/) > indent; i++) add(i);
    });
  }
  lines.forEach((_, i) => add(i));

  const marker = '\n… (truncated)';
  const kept: number[] = [];
  let size = 0;
  for (const i of priority) {
    if (size + lines[i].length + 1 > budget - marker.length) break;
    kept.push(i);
    size += lines[i].length + 1;
  }
  // Back in document order, so nesting still reads as a tree.
  return (
    kept
      .sort((a, b) => a - b)
      .map((i) => lines[i])
      .join('\n') + marker
  );
}

async function runSpec(
  test: GeneratedTest,
  filePath: string,
  config: ActionConfig,
  workDir: string
): Promise<TestResult> {
  const startTime = Date.now();

  try {
    const traced = traceSpec(workDir, config, filePath);
    const { exitCode, stdout, stderr } = await runPlaywrightFile(
      specFilter(workDir, filePath),
      workDir,
      config,
      process.env,
      traced
    );

    const duration = Date.now() - startTime;
    const passed = exitCode === 0;

    if (passed) {
      core.info(`✅ ${test.filename} passed (${duration}ms)`);
    } else {
      core.warning(`❌ ${test.filename} failed (${duration}ms)`);
      // Log stderr first (usually has the real error), then stdout
      const errorOutput = hidePasswordInFolders([stderr, stdout].filter(Boolean).join('\n'));
      const errorSnippet = errorOutput.substring(0, 800);
      if (errorSnippet) {
        core.info(`   Error output:\n${errorSnippet}`);
      }
    }
    if (passed) {
      return {
        filename: test.filename,
        passed,
        duration,
        stdout: hidePasswordInFolders(stdout),
      };
    }
    // Read before the folder names in the output are changed.
    const pageSnapshot = config.sendPageSnapshot
      ? readPageSnapshot(
          `${stdout}\n${stderr}`,
          workDir,
          path.relative(workDir, filePath),
          traced?.output
        )
      : undefined;
    return {
      filename: test.filename,
      passed,
      duration,
      error: hidePasswordInFolders(stderr || stdout),
      stdout: hidePasswordInFolders(stdout),
      pageSnapshot,
    };
  } catch (error) {
    const duration = Date.now() - startTime;
    core.warning(`❌ ${test.filename} errored: ${error}`);
    return {
      filename: test.filename,
      passed: false,
      duration,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function runTests(
  tests: GeneratedTest[],
  config: ActionConfig,
  workDir: string,
  session?: SessionRenewal
): Promise<TestResult[]> {
  const results: TestResult[] = [];

  for (const test of tests) {
    // Independent of writeTests' check: a test can reach runTests without
    // having been written this run (healed reruns, callers we don't control).
    let filePath: string;
    try {
      filePath = resolveTestPath(workDir, config.testDir, test.filename).absolute;
    } catch (err) {
      core.warning(err instanceof Error ? err.message : String(err));
      results.push({
        filename: test.filename,
        passed: false,
        duration: 0,
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    const authed = session !== undefined && !session.stopped && loadsSavedSession(test.code);
    if (authed && session.rotates) await renewSession(workDir, config, session);
    let result = await runSpec(test, filePath, config, workDir);
    if (
      authed &&
      !result.passed &&
      looksSignedOut(`${result.error ?? ''}\n${result.stdout ?? ''}`) &&
      !session.rotates &&
      !session.stopped
    ) {
      core.info(
        `🔐 ${test.filename}: signing in again and re-running it once, in case the shared session was revoked`
      );
      if (await renewSession(workDir, config, session)) {
        result = await runSpec(test, filePath, config, workDir);
        if (result.passed) {
          session.rotates = true;
          core.info(
            '🔐 It passed with a fresh session, so this app rotates sessions: each authenticated spec now signs in first'
          );
        }
      }
    }
    results.push(result);
  }

  return results;
}

export function cleanupTests(filePaths: string[]): void {
  for (const filePath of filePaths) {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  }
}
