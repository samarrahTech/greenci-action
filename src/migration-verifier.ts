import * as core from '@actions/core';
import * as path from 'path';
import { ActionConfig, GeneratedTest, MigrationReport } from './types';
import {
  ensurePlaywright,
  ensurePlaywrightConfig,
  ensureAuthSession,
  runTests,
  appDownResults,
  type SessionRenewal,
} from './test-runner';

const MAX_RUN_ERROR = 1_000;

/**
 * Run each converted spec once against the app, so the migration report says
 * which ones actually pass instead of leaving it to the reviewer. Report only:
 * nothing is healed, and what gets committed does not change. A failure to
 * set up Playwright leaves the files without a run result.
 */
export async function runConvertedSpecs(
  report: MigrationReport,
  config: ActionConfig,
  workDir: string
): Promise<void> {
  const files = report.files.filter((f) => f.status !== 'failed');
  if (files.length === 0) return;

  try {
    await verify(files, config, workDir);
  } catch (err) {
    // Report only: a run that breaks must not stop the commit or the comment.
    for (const f of files) delete f.run;
    core.warning(
      `Could not run the converted specs (${err instanceof Error ? err.message : err}); the report shows them as not run`
    );
  }
}

async function verify(
  files: MigrationReport['files'],
  config: ActionConfig,
  workDir: string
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
  const results =
    auth?.status === 'unreachable'
      ? appDownResults(specs, auth)
      : await runTests(specs, config, workDir, session);
  results.forEach((r, i) => {
    files[i].run = r.passed
      ? { passed: true }
      : { passed: false, error: (r.error ?? '').slice(0, MAX_RUN_ERROR) };
  });
  const passed = results.filter((r) => r.passed).length;
  core.info(`🏃 ${passed}/${results.length} converted spec(s) passed`);
}
