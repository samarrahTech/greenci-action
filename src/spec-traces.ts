import * as core from '@actions/core';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ActionConfig } from './types';
import { assertNoLinks, isInsideRoot, realPathOrSelf } from './safe-paths';

/**
 * The Playwright output of this run's specs, one folder per spec: Playwright
 * empties its output folder on every start, and it starts once per spec, so in
 * one shared folder only the last spec's traces were left to upload. Inside
 * Playwright's default folder, which workflows keep as an artifact.
 */
export const SPEC_RESULTS_DIR = path.join('test-results', 'greenci');

/** What a Playwright run needs so that its traces can be collected. */
export interface TracedRun {
  reporter?: string;
  args: string[];
  env: Record<string, string>;
  /** Call it when Playwright has ended. */
  done: () => void;
  /** Playwright's output with the paths where the files are after done(). */
  shown?: (text: string) => string;
}

/** The traces to upload, by the real path of the spec. Null while the traces of this run are not uploaded. */
let collected: Map<string, { folder: string; traces: string[] }> | null = null;
/** Files that ran because a spec depends on them, such as a sign-in under any name. */
let dependencies = new Set<string>();

/**
 * Collect the traces of the specs that run from here on. Only with an API key
 * and a project, which an upload needs: without them, and when the folder
 * cannot be emptied safely, the repo's own output folder stays in use.
 */
export function startSpecTraces(workDir: string, config: ActionConfig): void {
  collected = null;
  dependencies = new Set();
  if (!config.apiKey || !config.projectId) return;
  try {
    // No trace of an earlier run or of the checkout may pass for one of this run.
    emptyFolder(workDir, SPEC_RESULTS_DIR);
    collected = new Map();
  } catch (err) {
    core.warning(`Traces are not uploaded: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The trace files of the failing and flaky tests, or null when they are not to be uploaded. */
export function specTraces(): string[] | null {
  return collected && [...collected.values()].flatMap(({ traces }) => traces);
}

function emptyFolder(workDir: string, folder: string): void {
  const dir = path.join(workDir, folder);
  assertNoLinks(workDir, dir);
  fs.rmSync(dir, { recursive: true, force: true });
}

/**
 * Playwright writes outside the workspace, and only what may stay is copied
 * into test-results. What a sign-in typed is in its trace, and as text in
 * Playwright's error-context.md. Removing that from the workspace afterwards
 * is too late for a cancelled job, and too early for a worker that still
 * writes when Playwright has ended, as after a globalTimeout.
 */
function outsideFolder(): { dir: string; output: string; remove: () => void } {
  const dir = fs.mkdtempSync(
    path.join(realPathOrSelf(process.env.RUNNER_TEMP || os.tmpdir()), 'greenci-playwright-')
  );
  return {
    dir,
    output: path.join(dir, 'output'),
    remove: () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (err) {
        core.warning(`${dir} was not removed: ${err instanceof Error ? err.message : err}`);
      }
    },
  };
}

/** For a run of the sign-in, whose output is not kept. Undefined while traces are not collected. */
export function traceSignIn(): TracedRun | undefined {
  if (!collected) return undefined;
  const { output, remove } = outsideFolder();
  return { args: [`--output=${output}`], env: {}, done: remove };
}

/** For a run of one spec. A second run of the same spec replaces the traces of the first. */
export function traceSpec(
  workDir: string,
  config: ActionConfig,
  spec: string
): TracedRun | undefined {
  const runs = collected;
  if (!runs) return undefined;
  const folder = path.join(
    SPEC_RESULTS_DIR,
    path.relative(path.resolve(workDir, config.testDir), spec)
  );
  const { dir, output, remove } = outsideFolder();
  const report = path.join(dir, 'report.json');
  return {
    reporter: 'line,json',
    args: [`--output=${output}`],
    env: { PLAYWRIGHT_JSON_OUTPUT_FILE: report, PLAYWRIGHT_JSON_OUTPUT_NAME: report },
    done: () => {
      const real = realPathOrSelf(spec);
      const own = ownResults(report, real, output);
      const run = { folder, traces: [] as string[] };
      runs.set(real, run);
      for (const [file, { folder: kept }] of runs)
        if (isSignIn(file)) {
          runs.set(file, { folder: kept, traces: [] });
          removeResults(workDir, kept);
        }
      if (isSignIn(real)) {
        core.info('🔐 The Playwright output of a sign-in file is not kept: it can hold a password');
      } else if (removeResults(workDir, folder)) {
        run.traces = keepResults(own, output, path.join(workDir, folder));
      }
      remove();
    },
    shown: (text) =>
      text
        .replaceAll(path.relative(realPathOrSelf(workDir), output), folder)
        .replaceAll(output, path.join(workDir, folder)),
  };
}

/** Copies the results, and returns where the traces are now. */
function keepResults(own: OwnResults, output: string, target: string): string[] {
  try {
    for (const entry of own.entries)
      fs.cpSync(path.join(output, entry), path.join(target, entry), { recursive: true });
  } catch (err) {
    core.warning(
      `Playwright's output was not kept: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  // With preserveOutput: 'never' Playwright has deleted them.
  return own.traces.map((trace) => path.join(target, trace)).filter((file) => fs.existsSync(file));
}

function isSignIn(file: string): boolean {
  return /\.setup\./.test(path.basename(file)) || dependencies.has(file);
}

function removeResults(workDir: string, folder: string): boolean {
  try {
    emptyFolder(workDir, folder);
    return true;
  } catch (err) {
    core.warning(`${folder} was not removed: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

interface ReportSuite {
  file?: string;
  suites?: ReportSuite[];
  specs?: {
    tests?: {
      status?: string;
      results?: { attachments?: { name?: string; path?: string }[] }[];
    }[];
  }[];
}

interface OwnResults {
  entries: string[];
  traces: string[];
}

/**
 * What Playwright wrote for the tests of the spec: the entries of its output
 * folder, and the traces of the failing and flaky tests in it. A run can
 * include files that the spec depends on, such as a sign-in. Then only the
 * folders of the spec's own tests count, and none when the report cannot tell
 * which those are.
 */
function ownResults(report: string, spec: string, output: string): OwnResults {
  const filesOf = (suite: ReportSuite, onlyFailed: boolean): { name?: string; path: string }[] => [
    ...(suite.specs ?? [])
      .flatMap((entry) => entry.tests ?? [])
      .filter((test) => !onlyFailed || test.status === 'unexpected' || test.status === 'flaky')
      .flatMap((test) => test.results ?? [])
      .flatMap((result) => result.attachments ?? [])
      .flatMap(({ name, path: file }) =>
        typeof file === 'string' && isInsideRoot(output, file)
          ? [{ name, path: path.relative(output, realPathOrSelf(file)) }]
          : []
      ),
    ...(suite.suites ?? []).flatMap((inner) => filesOf(inner, onlyFailed)),
  ];
  try {
    const { config, suites } = JSON.parse(fs.readFileSync(report, 'utf-8')) as {
      config: { rootDir: string };
      suites: ReportSuite[];
    };
    const fileOf = (suite: ReportSuite) =>
      realPathOrSelf(path.resolve(config.rootDir, suite.file ?? ''));
    const own = suites.filter((suite) => fileOf(suite) === spec);
    for (const suite of suites) if (fileOf(suite) !== spec) dependencies.add(fileOf(suite));
    const named = new Set(
      own.flatMap((suite) => filesOf(suite, false)).map((file) => file.path.split(path.sep)[0])
    );
    return {
      entries: (fs.existsSync(output) ? fs.readdirSync(output) : []).filter(
        (entry) => own.length === suites.length || named.has(entry)
      ),
      traces: own
        .flatMap((suite) => filesOf(suite, true))
        // A test can attach any file under any name. Playwright before 1.32 numbers a second trace.
        .filter(
          (file) => file.name === 'trace' && /^trace(-\d+)?\.zip$/.test(path.basename(file.path))
        )
        .map((file) => file.path),
    };
  } catch {
    core.info('📦 No readable Playwright report for this file, so its output is not kept');
    return { entries: [], traces: [] };
  }
}
