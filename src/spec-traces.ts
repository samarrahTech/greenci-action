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
/** Apart from the specs, and removed after the run: a sign-in trace holds the password it typed. */
const SIGN_IN_RESULTS_DIR = path.join('test-results', 'greenci-sign-in');

/** What a Playwright run needs so that its traces can be collected. */
export interface TracedRun {
  reporter?: string;
  args: string[];
  env: Record<string, string>;
  /** Call it when Playwright has ended. */
  done: () => void;
}

/** The traces to upload, by spec. Null while the traces of this run are not uploaded. */
let collected: Map<string, string[]> | null = null;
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
  if (!collected) return null;
  return [...collected].flatMap(([spec, traces]) => {
    if (traces.length === 0 || !isSetup(spec)) return traces;
    core.info(
      `🔐 ${traces.length} trace file(s) of a setup file stay on the runner: they can hold a password`
    );
    return [];
  });
}

/** Its trace holds the password that was typed. */
function isSetup(spec: string): boolean {
  return /\.setup\./.test(path.basename(spec)) || dependencies.has(realPathOrSelf(spec));
}

function emptyFolder(workDir: string, folder: string): void {
  const dir = path.join(workDir, folder);
  assertNoLinks(workDir, dir);
  fs.rmSync(dir, { recursive: true, force: true });
}

/** For a run of the sign-in. Undefined while traces are not collected. */
export function traceSignIn(workDir: string): TracedRun | undefined {
  if (!collected) return undefined;
  return {
    args: [`--output=${SIGN_IN_RESULTS_DIR}`],
    env: {},
    done: () => {
      try {
        emptyFolder(workDir, SIGN_IN_RESULTS_DIR);
      } catch (err) {
        core.warning(
          `${SIGN_IN_RESULTS_DIR} was not removed and can hold a password: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    },
  };
}

/** For a run of one spec. A second run of the same spec replaces the traces of the first. */
export function traceSpec(
  workDir: string,
  config: ActionConfig,
  spec: string
): TracedRun | undefined {
  const traces = collected;
  if (!traces) return undefined;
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
      traces.set(spec, tracesInReport(report, spec, path.join(workDir, folder)));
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
 * Its run can include files that the spec depends on: their traces are deleted,
 * because workflows keep this folder as an artifact.
 */
function tracesInReport(report: string, spec: string, resultsDir: string): string[] {
  const real = realPathOrSelf(spec);
  const root = realPathOrSelf(resultsDir);
  const tracesOf = (suite: ReportSuite, all: boolean): string[] => [
    ...(suite.specs ?? [])
      .flatMap((entry) => entry.tests ?? [])
      .filter((test) => all || test.status === 'unexpected' || test.status === 'flaky')
      .flatMap((test) => test.results ?? [])
      .flatMap((result) => result.attachments ?? [])
      .filter((file) => file.name === 'trace' && typeof file.path === 'string')
      .map((file) => file.path as string)
      // A test can attach any file under any name. Playwright before 1.32 numbers a second trace.
      .filter((file) => /^trace(-\d+)?\.zip$/.test(path.basename(file)))
      .filter((file) => isInsideRoot(root, file))
      // Playwright can know the workspace by another path.
      .map((file) => path.join(resultsDir, path.relative(root, realPathOrSelf(file)))),
    ...(suite.suites ?? []).flatMap((inner) => tracesOf(inner, all)),
  ];
  try {
    const { config, suites } = JSON.parse(fs.readFileSync(report, 'utf-8')) as {
      config: { rootDir: string };
      suites: ReportSuite[];
    };
    const own: string[] = [];
    for (const suite of suites) {
      const file = realPathOrSelf(path.resolve(config.rootDir, suite.file ?? ''));
      if (file === real) {
        own.push(...tracesOf(suite, false));
        continue;
      }
      dependencies.add(file);
      for (const trace of tracesOf(suite, true)) fs.rmSync(trace, { force: true });
    }
    return own;
  } catch {
    core.info('📦 No readable Playwright report for this file, so no trace of it is uploaded');
    return [];
  }
}
