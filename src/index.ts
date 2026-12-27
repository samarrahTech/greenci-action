import * as core from '@actions/core';
import * as path from 'path';
import { getConfig } from './config';
import { getPRContext, getChangedFiles, filterTestableFiles } from './diff-parser';
import { buildChangeContext } from './context-builder';
import { createLLMClient } from './llm-client';
import { generateAndRunTests, runExistingSuite, type RunState } from './test-generator';
import { commitTests } from './git-ops';
import { postComment, postReport } from './pr-reporter';
import { runMigration, buildMigrationReportBody } from './migrator';
import { MIGRATION_COMMENT_MARKER, hasConvertedSpec } from './migration-reporter';
import { runConvertedSpecs } from './migration-verifier';
import { uploadTraces } from './trace-uploader';
import { uploadResults } from './results-uploader';
import { runBootstrap } from './bootstrap-runner';
import { resolveTestPath } from './safe-paths';
import { removeBaseUrlOverride } from './test-runner';
import { concludeRun } from './outcome';
import { buildRequirements, readBaseRequirementsFile } from './requirements';
import type { MigrationRun, RunReport } from './types';

async function run(): Promise<void> {
  try {
    const config = getConfig();
    const token = core.getInput('github-token') || process.env.GITHUB_TOKEN || '';

    if (!token) {
      core.warning('No GitHub token provided. Commit and PR comment features will be disabled.');
    }

    // Bootstrap mode — build a foundational suite; runs from workflow_dispatch
    if (config.mode === 'bootstrap') {
      core.info('🌱 Running in bootstrap mode (foundational suite from journeys)');
      const llmClient = createLLMClient(config);
      const workDir = process.env.GITHUB_WORKSPACE || process.cwd();
      const github = await import('@actions/github');
      const outcome = await runBootstrap(config, llmClient, workDir, token, github.context.repo);

      core.setOutput('tests-generated', String(outcome.testsGenerated));
      core.setOutput('tests-passed', String(outcome.testsPassed));
      core.setOutput('tests-failed', String(outcome.testsFailed));
      if (outcome.prUrl) core.setOutput('report-url', outcome.prUrl);

      core.info(
        `🌱 Bootstrap complete: ${outcome.testsPassed}/${outcome.testsGenerated} tests passing` +
          (outcome.prUrl ? ` — PR: ${outcome.prUrl}` : '') +
          (outcome.rejected.length > 0
            ? ` — ${outcome.rejected.length} discarded as unfalsifiable (see warnings)`
            : '')
      );
      return;
    }

    // Migration mode
    if (config.mode === 'migrate') {
      core.info('🔄 Running in migration mode (Cypress → Playwright)');
      const llmClient = createLLMClient(config);
      const workDir = process.env.GITHUB_WORKSPACE || process.cwd();
      // Commit and report only if running in a PR context
      let prContext: ReturnType<typeof getPRContext> | null = null;
      try {
        prContext = getPRContext();
      } catch {
        core.info(
          'ℹ️ No PR context — skipping commit and PR comment (migration results are in the output)'
        );
      }

      const report = await runMigration(config, llmClient, workDir);
      // Runs each converted spec and heals the failing ones; a heal that
      // passes replaces the file. The commit below still takes every converted file.
      await runConvertedSpecs(report, config, workDir, llmClient);

      // Commit converted tests if auto-commit is on: every converted file,
      // needs-review ones included.
      const convertedPaths = report.files
        .filter(hasConvertedSpec)
        .map((f) => `${workDir}/${f.target}`);
      if (config.autoCommit && token && convertedPaths.length > 0 && prContext) {
        core.info('📝 Committing converted tests...');
        try {
          await commitTests(token, prContext, convertedPaths, workDir, (target) => {
            // Pushed after this run's checkout: reported like one that was in it.
            const file = report.files.find((f) => f.target === target);
            if (!file) return;
            report[file.status === 'converted' ? 'converted' : 'needsReview']--;
            file.status = 'skipped';
            file.notes = ['Target file was added to the branch during the run; left as it is'];
            delete file.run;
          });
        } catch (err) {
          // The report is the only other place the conversion shows up.
          report.commitError = err instanceof Error ? err.message : String(err);
          core.warning(`Could not commit the converted tests: ${report.commitError}`);
        }
      }

      // Post the migration report as a PR comment, or update the last run's. A
      // run that only skipped has nothing to add to the run that converted.
      if (token && prContext) {
        const onlySkipped =
          report.files.length > 0 && report.files.every((f) => f.status === 'skipped');
        const reportUrl = await postComment(
          token,
          prContext,
          buildMigrationReportBody(report),
          MIGRATION_COMMENT_MARKER,
          onlySkipped
        );
        core.setOutput('report-url', reportUrl);
      }

      // Passed: specs that passed their run, first time or once healed.
      // Failed: specs that still fail, plus files that could not be converted.
      const ran = (...o: MigrationRun['outcome'][]) =>
        report.files.filter((f) => f.run && o.includes(f.run.outcome)).length;
      const passed = ran('passed', 'healed');
      const failed = ran('failing', 'app-bug') + report.failed;
      core.setOutput('tests-generated', String(report.totalFiles));
      core.setOutput('tests-passed', String(passed));
      core.setOutput('tests-failed', String(failed));

      core.info(
        `🌱 GreenCI migration complete: ${report.converted + report.needsReview}/${report.totalFiles} files converted, ` +
          `${passed} passed their run`
      );
      return;
    }

    // 1. Get PR context
    core.info('📋 Getting PR context...');
    const prContext = getPRContext();
    core.info(`PR #${prContext.prNumber} on ${prContext.owner}/${prContext.repo}`);

    // 2. Get changed files
    core.info('📂 Fetching changed files...');
    const allFiles = await getChangedFiles(token, prContext);
    const testableFiles = filterTestableFiles(allFiles);
    core.info(`Found ${allFiles.length} changed files, ${testableFiles.length} testable`);

    // existing-suite: run still runs the committed suite when nothing testable
    // changed: a dependency or config bump can break the app too.
    const runSuite = config.existingSuite === 'run' && config.mode === 'generate';
    if (testableFiles.length === 0 && !runSuite) {
      core.info('No testable files changed. Skipping test generation.');
      core.setOutput('tests-generated', '0');
      core.setOutput('tests-passed', '0');
      core.setOutput('tests-failed', '0');
      return;
    }

    const workDir = process.env.GITHUB_WORKSPACE || process.cwd();
    const state: RunState = {};
    let report: RunReport;
    if (testableFiles.length === 0) {
      core.info(
        'No testable files changed. Skipping test generation; running the committed suite.'
      );
      report = {
        testsGenerated: 0,
        testsPassed: 0,
        testsFailed: 0,
        testsHealed: 0,
        filesChanged: [],
        duration: 0,
        tests: [],
        committedFiles: [],
        noTestableChanges: true,
      };
    } else {
      // 3. Build context
      core.info('🔍 Analyzing changes...');
      const changeContext = buildChangeContext(testableFiles);
      core.info(changeContext.summary);
      changeContext.requirements = buildRequirements({
        workDir,
        requirementsFile: config.requirementsFile,
        journeys: config.journeys,
        pr: config.prDescription ? { title: prContext.title, body: prContext.body } : undefined,
        changedFiles: allFiles,
        base: await readBaseRequirementsFile(token, prContext, workDir, config.requirementsFile),
      });

      // 4. Generate and run tests
      const llmClient = createLLMClient(config);
      report = await generateAndRunTests(changeContext, config, llmClient, workDir, state);
    }

    // 4b. The committed specs this run did not write (opt-in).
    if (runSuite) {
      report.existingSuite = await runExistingSuite(
        config,
        workDir,
        report.tests.map((t) => t.filename),
        state
      );
    }

    // 5. Commit passing tests
    if (config.autoCommit && token && report.testsPassed > 0) {
      core.info('📝 Committing passing tests...');
      const testDir = config.testDir || 'e2e';
      const passingFiles = report.tests
        .filter((t) => t.passed)
        .flatMap((t) => {
          // Last gate before commit — see safe-paths.ts.
          try {
            return [resolveTestPath(workDir, testDir, t.filename).absolute];
          } catch (err) {
            core.warning(err instanceof Error ? err.message : String(err));
            return [];
          }
        });
      core.info(`Attempting to commit ${passingFiles.length} file(s): ${passingFiles.join(', ')}`);
      const committed = await commitTests(token, prContext, passingFiles, workDir);
      report.committedFiles = committed;
    }

    // 6. Post PR comment
    if (token) {
      core.info('💬 Posting PR report...');
      const reportUrl = await postReport(token, prContext, report);
      core.setOutput('report-url', reportUrl);
    }

    // 7. Upload run results + traces to the dashboard. A run with zero tests
    // (declined, failed, or every test rejected as unfalsifiable) ran nothing;
    // recording it as 0/0 passing would read as a green run on the dashboard.
    const ranNothing = report.testsGenerated === 0;
    if (config.apiKey && !ranNothing) {
      await uploadResults(config.greenCIApiUrl, config.apiKey, prContext, report);
    }
    const projectId = config.projectId;
    if (config.apiKey && projectId) {
      const runIdStr = process.env.GITHUB_RUN_ID || 'unknown';
      const testResultsDir = path.join(workDir, 'test-results');
      await uploadTraces(
        testResultsDir,
        config.greenCIApiUrl,
        config.apiKey,
        projectId,
        runIdStr,
        config.sendPageSnapshot
      );
    }

    // 8. Set outputs
    core.setOutput('tests-generated', String(report.testsGenerated));
    core.setOutput('tests-passed', String(report.testsPassed));
    core.setOutput('tests-failed', String(report.testsFailed));
    if (report.existingSuite) {
      core.setOutput('existing-suite-passed', String(report.existingSuite.passed));
      core.setOutput('existing-suite-failed', String(report.existingSuite.failed));
    }

    concludeRun(report, config);
  } catch (error) {
    if (error instanceof Error) {
      core.setFailed(error.message);
    } else {
      core.setFailed('An unexpected error occurred');
    }
  } finally {
    removeBaseUrlOverride(process.env.GITHUB_WORKSPACE || process.cwd());
  }
}

run();
