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
 * sign-in typed is in its trace and in Playwright's error-context.md.
 *
 * Accepted limits:
 * - test-results holds nothing of these runs, the dashboard has the traces.
 * - A repo with another outputDir finds that folder missing if a test writes
 *   there itself.
 * - A cancelled job leaves the files in the temporary folder, which GitHub's
 *   runner empties.
 */
interface Collection {
  dir: string;
  /** By the real path of the spec. */
  traces: Map<string, string[]>;
}

/**
 * Writes the names of the projects that another one needs, such as a sign-in,
 * next to itself. Playwright's own report does not have them, and what ran
 * together with a spec does not tell when the spec cannot be loaded.
 */
const NEEDED_PROJECTS = 'needed-projects.json';
const NEEDED_PROJECTS_REPORTER = `module.exports = class {
  onBegin(config) {
    const needed = config.projects.flatMap((p) => [...(p.dependencies ?? []), p.teardown]);
    require('fs').writeFileSync(__dirname + '/${NEEDED_PROJECTS}', JSON.stringify(needed));
  }
};
`;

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
export function startSpecTraces(workDir: string, config: ActionConfig): void {
  removeSpecResults();
  if (!config.apiKey || !config.projectId) return;
  try {
    const parent = realPathOrSelf(process.env.RUNNER_TEMP || os.tmpdir());
    const dir = fs.mkdtempSync(path.join(parent, 'greenci-playwright-'));
    fs.writeFileSync(path.join(dir, 'projects.cjs'), NEEDED_PROJECTS_REPORTER);
    collection = { dir, traces: new Map() };
  } catch (err) {
    core.warning(`Traces are not uploaded: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  try {
    // A test can write into Playwright's usual folder, which is there in the repo's own runs.
    fs.mkdirSync(path.join(workDir, 'test-results'), { recursive: true });
  } catch {
    // Then such a test says so.
  }
}

/**
 * The trace files of the failing and flaky tests, and the folder their names
 * start from; null when they are not to be uploaded. Never those of a sign-in.
 */
export function specTraces(): { dir: string; files: string[] } | null {
  if (!collection) return null;
  return { dir: path.join(collection.dir, 'specs'), files: [...collection.traces.values()].flat() };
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
  const { dir, traces } = collection;
  const name = path.relative(path.resolve(workDir, config.testDir), spec);
  const output = path.join(dir, 'specs', name);
  const report = path.join(dir, 'report.json');
  return {
    output,
    reporter: `line,json,${path.join(dir, 'projects.cjs')}`,
    args: [`--output=${output}`],
    env: { PLAYWRIGHT_JSON_OUTPUT_FILE: report, PLAYWRIGHT_JSON_OUTPUT_NAME: report },
    done: () => {
      const file = realPathOrSelf(spec);
      const needed = path.join(dir, NEEDED_PROJECTS);
      traces.set(file, tracesInReport(report, needed, file, output));
      // The next run must not be read from these.
      for (const read of [report, needed]) fs.rmSync(read, { force: true });
    },
  };
}

interface ReportTest {
  projectName?: string;
  status?: string;
  results?: { attachments?: { name?: string; path?: string }[] }[];
}

interface ReportSuite {
  file?: string;
  suites?: ReportSuite[];
  specs?: { tests?: ReportTest[] }[];
}

/**
 * The traces Playwright reports for the failing and flaky tests of the spec.
 * None for a sign-in: a setup file by its name, or a file of a project that
 * another one needs.
 */
function tracesInReport(report: string, needed: string, spec: string, output: string): string[] {
  const testsOf = (suite: ReportSuite): ReportTest[] => [
    ...(suite.specs ?? []).flatMap((entry) => entry.tests ?? []),
    ...(suite.suites ?? []).flatMap(testsOf),
  ];
  try {
    const { config, suites } = JSON.parse(fs.readFileSync(report, 'utf-8')) as {
      config: { rootDir: string };
      suites: ReportSuite[];
    };
    const neededProjects = JSON.parse(fs.readFileSync(needed, 'utf-8')) as string[];
    const tests = suites
      // Its run can include files that the spec depends on.
      .filter((suite) => realPathOrSelf(path.resolve(config.rootDir, suite.file ?? '')) === spec)
      .flatMap(testsOf);
    if (
      /\.setup\./.test(path.basename(spec)) ||
      tests.some((test) => neededProjects.includes(test.projectName ?? ''))
    ) {
      core.info('🔐 A sign-in can be in the trace of this file, so no trace of it is uploaded');
      return [];
    }
    return (
      tests
        .filter((test) => test.status === 'unexpected' || test.status === 'flaky')
        .flatMap((test) => test.results ?? [])
        .flatMap((result) => result.attachments ?? [])
        // A test can attach any file under any name. Playwright before 1.32 numbers a second trace.
        .filter((file) => file.name === 'trace' && typeof file.path === 'string')
        .map((file) => file.path as string)
        .filter((file) => /^trace(-\d+)?\.zip$/.test(path.basename(file)))
        // With preserveOutput: 'never' Playwright has deleted them.
        .filter((file) => isInsideRoot(output, file) && fs.existsSync(file))
    );
  } catch {
    core.info('📦 No readable Playwright report for this file, so no trace of it is uploaded');
    return [];
  }
}
