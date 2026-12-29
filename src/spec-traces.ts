import * as core from '@actions/core';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ActionConfig } from './types';
import { isInsideRoot, realPathOrSelf } from './safe-paths';

/**
 * Collects the traces of a run with several specs. Playwright empties its
 * output folder on every start, and it starts once per spec, so in the repo's
 * own folder only the last spec's traces were left to upload.
 *
 * Every spec gets its own folder, in the runner's temporary folder and never
 * in the workspace: workflows keep test-results as an artifact, and what a
 * sign-in typed is in its trace and in Playwright's error-context.md. Which
 * files are a sign-in is only known when the last spec has run.
 *
 * Accepted limits:
 * - test-results holds nothing of these runs, the dashboard has the traces.
 * - A cancelled job leaves the files in the temporary folder, which GitHub's
 *   runner empties.
 */
interface Collection {
  dir: string;
  /** By the real path of the spec. */
  traces: Map<string, string[]>;
  /** Files that ran because a spec depends on them, such as a sign-in under any name. */
  dependencies: Set<string>;
}

/** What a Playwright run needs so that its traces can be collected. */
export interface TracedRun {
  output: string;
  reporter?: string;
  args: string[];
  env: Record<string, string>;
  /** Call it when Playwright has ended. */
  done: () => void;
}

/** Null while the traces of this run are not uploaded. */
let collection: Collection | null = null;

/**
 * Collect the traces of the specs that run from here on. Only with an API key
 * and a project, which an upload needs: without them the repo's own output
 * folder stays in use.
 */
export function startSpecTraces(config: ActionConfig): void {
  removeSpecResults();
  if (!config.apiKey || !config.projectId) return;
  try {
    const parent = realPathOrSelf(process.env.RUNNER_TEMP || os.tmpdir());
    const dir = fs.mkdtempSync(path.join(parent, 'greenci-playwright-'));
    collection = { dir, traces: new Map(), dependencies: new Set() };
  } catch (err) {
    core.warning(`Traces are not uploaded: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * The trace files of the failing and flaky tests, and the folder their names
 * start from; null when they are not to be uploaded. Never those of a sign-in.
 */
export function specTraces(): { dir: string; files: string[] } | null {
  if (!collection) return null;
  const { dir, traces, dependencies } = collection;
  const files = [...traces]
    .filter(([file]) => !/\.setup\./.test(path.basename(file)) && !dependencies.has(file))
    .flatMap(([, found]) => found);
  return { dir: path.join(dir, 'specs'), files };
}

/** Call it when the traces are uploaded. */
export function removeSpecResults(): void {
  const dir = collection?.dir;
  collection = null;
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    core.warning(`${dir} was not removed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** For a run of the sign-in, whose traces are not wanted. Undefined while traces are not collected. */
export function traceSignIn(): TracedRun | undefined {
  if (!collection) return undefined;
  const output = path.join(collection.dir, 'sign-in');
  return { output, args: [`--output=${output}`], env: {}, done: () => {} };
}

/** For a run of one spec. A second run of the same spec replaces the traces of the first. */
export function traceSpec(
  workDir: string,
  config: ActionConfig,
  spec: string
): TracedRun | undefined {
  if (!collection) return undefined;
  const { dir, traces, dependencies } = collection;
  const name = path.relative(path.resolve(workDir, config.testDir), spec);
  const output = path.join(dir, 'specs', name);
  const report = path.join(dir, 'report.json');
  return {
    output,
    reporter: 'line,json',
    args: [`--output=${output}`],
    env: { PLAYWRIGHT_JSON_OUTPUT_FILE: report, PLAYWRIGHT_JSON_OUTPUT_NAME: report },
    done: () => {
      const file = realPathOrSelf(spec);
      const result = readReport(report, file, output);
      traces.set(file, result.traces);
      for (const other of result.dependencies) dependencies.add(other);
      // The next run must not be read from this report.
      fs.rmSync(report, { force: true });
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
 * The traces Playwright reports for the failing and flaky tests of the spec,
 * and the other files in its run, which the spec depends on.
 */
function readReport(
  report: string,
  spec: string,
  output: string
): { traces: string[]; dependencies: string[] } {
  const tracesOf = (suite: ReportSuite): string[] => [
    ...(suite.specs ?? [])
      .flatMap((entry) => entry.tests ?? [])
      .filter((test) => test.status === 'unexpected' || test.status === 'flaky')
      .flatMap((test) => test.results ?? [])
      .flatMap((result) => result.attachments ?? [])
      // A test can attach any file under any name. Playwright before 1.32 numbers a second trace.
      .filter((file) => file.name === 'trace' && typeof file.path === 'string')
      .map((file) => file.path as string)
      .filter((file) => /^trace(-\d+)?\.zip$/.test(path.basename(file)))
      // With preserveOutput: 'never' Playwright has deleted them.
      .filter((file) => isInsideRoot(output, file) && fs.existsSync(file)),
    ...(suite.suites ?? []).flatMap(tracesOf),
  ];
  try {
    const { config, suites } = JSON.parse(fs.readFileSync(report, 'utf-8')) as {
      config: { rootDir: string };
      suites: ReportSuite[];
    };
    const fileOf = (suite: ReportSuite) =>
      realPathOrSelf(path.resolve(config.rootDir, suite.file ?? ''));
    return {
      traces: suites.filter((suite) => fileOf(suite) === spec).flatMap(tracesOf),
      dependencies: suites.map(fileOf).filter((file) => file !== spec),
    };
  } catch {
    core.info('📦 No readable Playwright report for this file, so no trace of it is uploaded');
    return { traces: [], dependencies: [] };
  }
}
