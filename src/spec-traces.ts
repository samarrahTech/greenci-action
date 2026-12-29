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
/** Apart from the specs, and removed after the run, like all that a sign-in leaves (see removeSignIn). */
const SIGN_IN_RESULTS_DIR = path.join('test-results', 'greenci-sign-in');

/** What a Playwright run needs so that its traces can be collected. */
export interface TracedRun {
  reporter?: string;
  args: string[];
  env: Record<string, string>;
  /** Call it when Playwright has ended. */
  done: () => void;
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
 * Remove what a sign-in left. The typed password is in its trace, and as text
 * in Playwright's error-context.md; workflows keep test-results as an artifact.
 */
function removeSignIn(workDir: string, folder: string): void {
  try {
    emptyFolder(workDir, folder);
  } catch (err) {
    core.warning(
      `${folder} was not removed and can hold a password: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/** For a run of the sign-in. Undefined while traces are not collected. */
export function traceSignIn(workDir: string): TracedRun | undefined {
  if (!collected) return undefined;
  return {
    args: [`--output=${SIGN_IN_RESULTS_DIR}`],
    env: {},
    done: () => removeSignIn(workDir, SIGN_IN_RESULTS_DIR),
  };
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
  // Not in the workspace: the report quotes the output of the tests.
  const reportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'greenci-report-'));
  const report = path.join(reportDir, 'report.json');
  return {
    reporter: 'line,json',
    args: [`--output=${folder}`],
    env: { PLAYWRIGHT_JSON_OUTPUT_FILE: report, PLAYWRIGHT_JSON_OUTPUT_NAME: report },
    done: () => {
      const real = realPathOrSelf(spec);
      runs.set(real, { folder, traces: tracesInReport(report, real, workDir, folder) });
      for (const [file, run] of runs) {
        if (!/\.setup\./.test(path.basename(file)) && !dependencies.has(file)) continue;
        if (fs.existsSync(path.join(workDir, run.folder)))
          core.info('🔐 Removed the Playwright output of a sign-in file: it can hold a password');
        removeSignIn(workDir, run.folder);
        run.traces = [];
      }
      try {
        fs.rmSync(reportDir, { recursive: true, force: true });
      } catch (err) {
        core.warning(`${reportDir} was not removed: ${err instanceof Error ? err.message : err}`);
      }
    },
  };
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

/**
 * The traces Playwright reports for the failing and flaky tests of the spec.
 * Its run can include files that the spec depends on, such as a sign-in. Then
 * only the folders of the spec's own tests stay, and none when the report
 * cannot tell which those are.
 */
function tracesInReport(report: string, spec: string, workDir: string, folder: string): string[] {
  const resultsDir = path.join(workDir, folder);
  const root = realPathOrSelf(resultsDir);
  const filesOf = (suite: ReportSuite, onlyFailed: boolean): { name?: string; path: string }[] => [
    ...(suite.specs ?? [])
      .flatMap((entry) => entry.tests ?? [])
      .filter((test) => !onlyFailed || test.status === 'unexpected' || test.status === 'flaky')
      .flatMap((test) => test.results ?? [])
      .flatMap((result) => result.attachments ?? [])
      .flatMap(({ name, path: file }) =>
        typeof file === 'string' && isInsideRoot(root, file)
          ? // Playwright can know the workspace by another path.
            [{ name, path: path.relative(root, realPathOrSelf(file)) }]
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
    if (own.length < suites.length) {
      for (const suite of suites) if (fileOf(suite) !== spec) dependencies.add(fileOf(suite));
      const keep = new Set(
        own.flatMap((suite) => filesOf(suite, false)).map((file) => file.path.split(path.sep)[0])
      );
      for (const entry of fs.existsSync(resultsDir) ? fs.readdirSync(resultsDir) : [])
        if (!keep.has(entry)) removeSignIn(workDir, path.join(folder, entry));
    }
    return (
      own
        .flatMap((suite) => filesOf(suite, true))
        // A test can attach any file under any name. Playwright before 1.32 numbers a second trace.
        .filter(
          (file) => file.name === 'trace' && /^trace(-\d+)?\.zip$/.test(path.basename(file.path))
        )
        .map((file) => path.join(resultsDir, file.path))
        // With preserveOutput: 'never' Playwright has deleted them.
        .filter((file) => fs.existsSync(file))
    );
  } catch {
    core.info('📦 No readable Playwright report for this file, so its output is not kept');
    removeSignIn(workDir, folder);
    return [];
  }
}
