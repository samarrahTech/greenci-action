import * as core from '@actions/core';
import * as fs from 'fs';
import * as path from 'path';
import { ActionConfig, ILLMClient, MigrationReport, MigrationResult } from './types';
import { scanCypressDirectory, parseCypressFile } from './cypress-parser';
import { convertCypressToPlaywright } from './playwright-converter';
import { buildMigrationReportBody } from './migration-reporter';
import { assertNoLinks } from './safe-paths';

const REFINEMENT_TODO =
  '// TODO: The AI refinement failed, so only the conversion rules were applied. ' +
  'To try again, delete this file and run the migration again.';

/**
 * A target file that already exists is never replaced, whoever wrote it: its
 * Cypress test is reported as skipped, with the file's code, so that the file is
 * still run and reported. Git cannot tell GreenCI's own file from one that
 * somebody edited since (an amended commit keeps GreenCI's message). So a
 * Cypress test that changes after its conversion is not converted again.
 *
 * `isOnBranch` is asked about each target that the checkout does not have. One
 * that is only on the pull request's branch is not run: the run was started, or
 * approved, for the commit in the checkout.
 */
export async function runMigration(
  config: ActionConfig,
  llmClient: ILLMClient,
  workDir: string,
  isOnBranch: (target: string) => Promise<boolean> = async () => false
): Promise<MigrationReport> {
  const startTime = Date.now();
  const cypressDir = path.resolve(workDir, config.cypressDir);

  // Before the scan: the names of the files behind a link would be reported.
  assertNoLinks(workDir, cypressDir);
  assertTargetsOutside(cypressDir, path.resolve(workDir, config.testDir), config);

  core.info(`📂 Scanning Cypress directory: ${cypressDir}`);
  const cypressFiles = scanCypressDirectory(cypressDir);

  if (cypressFiles.length === 0) {
    core.warning(`No Cypress test files found in ${cypressDir}`);
    return {
      totalFiles: 0,
      converted: 0,
      needsReview: 0,
      failed: 0,
      files: [],
      duration: Date.now() - startTime,
    };
  }

  core.info(`Found ${cypressFiles.length} Cypress test file(s)`);

  const results: MigrationResult[] = [];

  for (const filePath of cypressFiles) {
    core.info(`🔄 Converting: ${path.relative(workDir, filePath)}`);
    const { source, target } = conversionPaths(filePath, cypressDir, config.testDir, workDir);
    const taken = results.some((r) => r.target === target && r.status !== 'failed');
    const result: MigrationResult = taken
      ? {
          source,
          target,
          code: '',
          status: 'skipped',
          notes: ['Not converted: another Cypress test has the same target. Rename one of the two'],
          confidence: 0,
        }
      : await convertFile(source, target, config, llmClient, workDir, isOnBranch);
    results.push(result);

    const icon =
      result.status === 'converted' ? '✅' : result.status === 'needs-review' ? '⚠️' : '❌';
    core.info(
      result.status === 'skipped'
        ? `  ⏭️ skipped: ${result.target} already exists`
        : `  ${icon} ${result.status} (confidence: ${Math.round(result.confidence * 100)}%)`
    );
  }

  const report: MigrationReport = {
    totalFiles: cypressFiles.length,
    ...countByStatus(results),
    files: results,
    duration: Date.now() - startTime,
  };

  core.info(`\n📊 Migration Summary:`);
  core.info(`  Total: ${report.totalFiles}`);
  core.info(`  Converted: ${report.converted}`);
  core.info(`  Needs Review: ${report.needsReview}`);
  core.info(`  Failed: ${report.failed}`);
  core.info(`  Skipped: ${results.filter((r) => r.status === 'skipped').length}`);

  return report;
}

export function countByStatus(
  files: MigrationResult[]
): Pick<MigrationReport, 'converted' | 'needsReview' | 'failed'> {
  const count = (status: MigrationResult['status']) =>
    files.filter((f) => f.status === status).length;
  return {
    converted: count('converted'),
    needsReview: count('needs-review'),
    failed: count('failed'),
  };
}

/**
 * A target inside cypress-dir can be a Cypress test itself (*.spec.ts is a
 * Cypress name too), and the next run would take each converted spec for one.
 */
function assertTargetsOutside(cypressDir: string, testRoot: string, config: ActionConfig): void {
  const fromCypress = path.relative(cypressDir, testRoot);
  if (fromCypress === '..' || fromCypress.startsWith(`..${path.sep}`)) return;
  throw new Error(
    `Migrate mode cannot write to test-dir "${config.testDir}": it is cypress-dir "${config.cypressDir}" or a folder in it, ` +
      'so Cypress tests and converted specs would be mixed up. Nothing was changed. Set test-dir to a folder outside cypress-dir.'
  );
}

/** The Cypress file and its Playwright target, both from `workDir`: *.cy.ts becomes *.spec.ts. */
function conversionPaths(
  filePath: string,
  cypressDir: string,
  testDir: string,
  workDir: string
): { source: string; target: string } {
  let name = path
    .relative(cypressDir, filePath)
    .replace(/\.cy\.(ts|js)x?$/, '.spec.$1')
    .replace(/\.spec\.(ts|js)x?$/, '.spec.$1');
  // resolveTestPath, which finds the file to run and to heal, drops a leading
  // test-dir. A target that kept it (e2e/e2e/a.spec.ts) would mean one file
  // here and another one there.
  while (name.startsWith(`${testDir}/`)) name = name.slice(testDir.length + 1);
  return {
    source: path.relative(workDir, filePath),
    target: path.relative(workDir, path.resolve(workDir, testDir, name)),
  };
}

/** Writes a file that does not exist yet, and never through a link. */
function writeNew(workDir: string, targetPath: string, code: string): void {
  assertNoLinks(workDir, targetPath);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, code, { encoding: 'utf-8', flag: 'wx' });
}

async function convertFile(
  source: string,
  target: string,
  config: ActionConfig,
  llmClient: ILLMClient,
  workDir: string,
  isOnBranch: (target: string) => Promise<boolean>
): Promise<MigrationResult> {
  const filePath = path.resolve(workDir, source);
  const targetPath = path.resolve(workDir, target);

  try {
    // The content goes to the LLM and into a commit, and the pull request can
    // make either path a link to any file on the runner.
    assertNoLinks(workDir, filePath);
    assertNoLinks(workDir, targetPath);

    const inCheckout = fs.existsSync(targetPath);
    if (inCheckout || (await isOnBranch(target))) {
      return {
        source,
        target,
        code: inCheckout ? fs.readFileSync(targetPath, 'utf-8') : '',
        status: 'skipped',
        notes: [
          inCheckout
            ? 'A file is already there; not changed'
            : "On the branch, but not in this run's checkout; not changed, not run",
        ],
        confidence: 0,
      };
    }

    const fileInfo = parseCypressFile(filePath);

    // Step 1: Static conversion
    const {
      code: staticCode,
      notes,
      confidence: staticConfidence,
    } = convertCypressToPlaywright(fileInfo.rawSource);

    let finalCode = staticCode;
    let finalConfidence = staticConfidence;
    const allNotes = [...notes];

    // Step 2: LLM refinement (if available)
    if (llmClient.migrateTest) {
      try {
        core.info(`  🤖 Sending to LLM for refinement...`);
        const refined = await llmClient.migrateTest(fileInfo.rawSource, staticCode, config);
        if (!refined?.trim()) throw new Error('the answer was empty');
        finalCode = refined;
        finalConfidence = Math.min(1, staticConfidence + 0.15);
        allNotes.push('LLM refinement applied');
      } catch (error) {
        core.warning(`  LLM refinement failed: ${error}. Using static conversion.`);
        // Later runs do not convert this file again, so the file itself says it.
        finalCode = `${REFINEMENT_TODO}\n${staticCode}`;
        allNotes.unshift('TODO: LLM refinement failed, using static conversion only');
      }
    }

    // Write converted file
    writeNew(workDir, targetPath, finalCode);

    // Determine status
    let status: MigrationResult['status'] = 'converted';
    if (
      finalConfidence < 0.5 ||
      allNotes.some((n) => n.includes('TODO') || n.includes('Unconverted'))
    ) {
      status = 'needs-review';
    }

    return {
      source,
      target,
      code: finalCode,
      original: fileInfo.rawSource,
      status,
      notes: allNotes,
      confidence: finalConfidence,
    };
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    return {
      source,
      target,
      code: '',
      status: 'failed',
      notes: [`Conversion error: ${errorMsg}`],
      confidence: 0,
    };
  }
}

export { buildMigrationReportBody };
