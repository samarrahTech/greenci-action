import * as core from '@actions/core';
import * as github from '@actions/github';

jest.mock('@actions/core');
jest.mock('@actions/github');
jest.mock('../src/config');
jest.mock('../src/diff-parser');
jest.mock('../src/context-builder');
jest.mock('../src/llm-client');
jest.mock('../src/test-generator');
jest.mock('../src/git-ops');
jest.mock('../src/pr-reporter');
jest.mock('../src/migrator');
jest.mock('../src/bootstrap-runner');
jest.mock('../src/migration-verifier');
jest.mock('../src/trace-uploader');
// Real fetch otherwise: every generate-path test POSTed to the production
// /v1/results with a fake key (GC-270).
jest.mock('../src/results-uploader');
jest.mock('../src/requirements');

import { getConfig } from '../src/config';
import { getPRContext, getChangedFiles, filterTestableFiles } from '../src/diff-parser';
import { buildChangeContext } from '../src/context-builder';
import { createLLMClient } from '../src/llm-client';
import { generateAndRunTests, runExistingSuite } from '../src/test-generator';
import { commitNewFiles, commitTests, forkCommitSkip } from '../src/git-ops';
import { postComment, postReport } from '../src/pr-reporter';
import { runMigration, buildMigrationReportBody, countByStatus } from '../src/migrator';
import { runBootstrap } from '../src/bootstrap-runner';
import { runConvertedSpecs } from '../src/migration-verifier';
import { uploadTraces } from '../src/trace-uploader';
import { specTraces, startSpecTraces } from '../src/spec-traces';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { buildRequirements, readBaseRequirementsFile } from '../src/requirements';

const mockConfig = {
  apiKey: 'mock-key',
  llmProvider: 'greenci' as const,
  llmModel: '',
  awsRegion: 'us-east-1',
  testDir: 'e2e',
  baseUrl: 'http://localhost:3000',
  maxRetries: 2,
  autoCommit: true,
  sendPageSnapshot: true,
  greenCIApiUrl: 'https://api.greenci.ai',
  mode: 'generate' as const,
  cypressDir: 'cypress/e2e',
};

const mockPRContext = {
  owner: 'owner',
  repo: 'repo',
  prNumber: 1,
  baseSha: 'base',
  baseRef: 'main',
  headSha: 'head',
  branch: 'feature',
  headRepo: 'owner/repo',
};

describe('index (run)', () => {
  // A run empties test-results/greenci in its workspace: never in this checkout.
  const workspace = process.env.GITHUB_WORKSPACE;
  let work: string;
  afterEach(() => {
    if (workspace === undefined) delete process.env.GITHUB_WORKSPACE;
    else process.env.GITHUB_WORKSPACE = workspace;
    fs.rmSync(work, { recursive: true, force: true });
  });

  beforeEach(() => {
    work = fs.mkdtempSync(path.join(os.tmpdir(), 'greenci-index-'));
    process.env.GITHUB_WORKSPACE = work;
    startSpecTraces(work, { ...mockConfig, projectId: undefined } as never);
    jest.clearAllMocks();
    (core.getInput as jest.Mock).mockImplementation((name: string) => {
      if (name === 'github-token') return 'mock-token';
      if (name === 'project-id') return '';
      return '';
    });
    (getConfig as jest.Mock).mockReturnValue(mockConfig);
    (getPRContext as jest.Mock).mockReturnValue(mockPRContext);
    (getChangedFiles as jest.Mock).mockResolvedValue([
      { filename: 'src/app.ts', status: 'modified', additions: 5, deletions: 2 },
    ]);
    (filterTestableFiles as jest.Mock).mockReturnValue([
      { filename: 'src/app.ts', status: 'modified', additions: 5, deletions: 2 },
    ]);
    (buildChangeContext as jest.Mock).mockReturnValue({
      routes: [],
      components: [],
      apiEndpoints: [],
      modifiedFiles: [],
      summary: 'summary',
    });
    (createLLMClient as jest.Mock).mockReturnValue({});
    (generateAndRunTests as jest.Mock).mockResolvedValue({
      testsGenerated: 1,
      testsPassed: 1,
      testsFailed: 0,
      testsHealed: 0,
      filesChanged: ['src/app.ts'],
      duration: 5000,
      tests: [{ filename: 'e2e/app.spec.ts', passed: true, duration: 2000 }],
      specCode: { 'e2e/app.spec.ts': '// written' },
      committedFiles: [],
    });
    (commitTests as jest.Mock).mockResolvedValue(['e2e/app.spec.ts']);
    (postReport as jest.Mock).mockResolvedValue('https://github.com/comment/1');
    (uploadTraces as jest.Mock).mockResolvedValue(undefined);
  });

  // We need to dynamically import to trigger run()
  async function executeRun() {
    // Clear module cache to re-run
    let finished: Promise<void> | undefined;
    jest.isolateModules(() => {
      // isolateModules needs a synchronous re-require to re-execute the module.
      // An import would be hoisted and async, so it cannot do this.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      ({ finished } = require('../src/index') as typeof import('../src/index'));
    });
    await finished;
  }

  it('should execute the generate flow', async () => {
    await executeRun();
    expect(getConfig).toHaveBeenCalled();
    expect(getPRContext).toHaveBeenCalled();
    expect(getChangedFiles).toHaveBeenCalled();
    expect(generateAndRunTests).toHaveBeenCalled();
  });

  describe('requirements (GC-246)', () => {
    it('builds them without the PR description by default, and sends them with the context', async () => {
      (getConfig as jest.Mock).mockReturnValue({
        ...mockConfig,
        requirementsFile: '.greenci/requirements.md',
        journeys: 'Sign in',
      });
      (getPRContext as jest.Mock).mockReturnValue({ ...mockPRContext, title: 'T', body: 'B' });
      (buildRequirements as jest.Mock).mockReturnValue('### Journeys (from the workflow)\nSign in');
      await executeRun();
      expect(buildRequirements).toHaveBeenCalledWith(
        expect.objectContaining({
          requirementsFile: '.greenci/requirements.md',
          journeys: 'Sign in',
          pr: undefined,
        })
      );
      expect((generateAndRunTests as jest.Mock).mock.calls[0][0].requirements).toBe(
        '### Journeys (from the workflow)\nSign in'
      );
    });

    it("passes the requirements file's base-commit version (GC-286)", async () => {
      (getConfig as jest.Mock).mockReturnValue({
        ...mockConfig,
        requirementsFile: '.greenci/requirements.md',
      });
      (readBaseRequirementsFile as jest.Mock).mockResolvedValue({ text: 'A rule.' });
      await executeRun();
      expect(readBaseRequirementsFile).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ baseRef: 'main' }),
        expect.any(String),
        '.greenci/requirements.md'
      );
      expect(buildRequirements).toHaveBeenCalledWith(
        expect.objectContaining({ base: { text: 'A rule.' } })
      );
    });

    it('passes the PR title and body only with pr-description: true', async () => {
      (getConfig as jest.Mock).mockReturnValue({ ...mockConfig, prDescription: true });
      (getPRContext as jest.Mock).mockReturnValue({ ...mockPRContext, title: 'T', body: 'B' });
      await executeRun();
      expect(buildRequirements).toHaveBeenCalledWith(
        expect.objectContaining({ pr: { title: 'T', body: 'B' } })
      );
    });
  });

  it('uploads traces with the project-id from the config', async () => {
    (getConfig as jest.Mock).mockReturnValue({ ...mockConfig, projectId: 'p1' });
    await executeRun();
    expect(uploadTraces).toHaveBeenCalledWith(
      expect.stringMatching(/test-results.greenci$/),
      [],
      'https://api.greenci.ai',
      'mock-key',
      'p1',
      expect.any(String),
      true
    );
  });

  it('uploads nothing when the trace folder cannot be cleared', async () => {
    (getConfig as jest.Mock).mockReturnValue({ ...mockConfig, projectId: 'p1' });
    fs.symlinkSync(os.tmpdir(), path.join(work, 'test-results'));
    await executeRun();
    expect(generateAndRunTests).toHaveBeenCalled();
    expect(uploadTraces).not.toHaveBeenCalled();
    expect(core.warning).toHaveBeenCalledWith(
      'Traces are not uploaded: test-results is a symbolic link'
    );
  });

  it.each(['bootstrap', 'migrate'])('leaves the output folder alone in %s mode', async (mode) => {
    (getConfig as jest.Mock).mockReturnValue({ ...mockConfig, projectId: 'p1', mode });
    const own = path.join(work, 'test-results', 'greenci', 'own.txt');
    fs.mkdirSync(path.dirname(own), { recursive: true });
    fs.writeFileSync(own, '');
    await executeRun();
    expect(fs.existsSync(own)).toBe(true);
    expect(specTraces()).toBeNull();
  });

  it('should skip when no testable files', async () => {
    (filterTestableFiles as jest.Mock).mockReturnValue([]);
    await executeRun();
    expect(generateAndRunTests).not.toHaveBeenCalled();
    expect(core.setOutput).toHaveBeenCalledWith('tests-generated', '0');
  });

  it('should run migration mode', async () => {
    (getConfig as jest.Mock).mockReturnValue({ ...mockConfig, mode: 'migrate' });
    (runMigration as jest.Mock).mockResolvedValue({
      totalFiles: 2,
      converted: 2,
      needsReview: 0,
      failed: 0,
      files: [{ status: 'converted', target: 'e2e/test.spec.ts' }],
      duration: 3000,
    });
    (buildMigrationReportBody as jest.Mock).mockReturnValue('report body');
    (postComment as jest.Mock).mockResolvedValue('https://github.com/comment/7');

    await executeRun();
    expect(runMigration).toHaveBeenCalled();
    expect(runConvertedSpecs).toHaveBeenCalledWith(
      expect.objectContaining({ converted: 2 }),
      expect.anything(),
      expect.any(String),
      // The heal needs the same client generate uses.
      (createLLMClient as jest.Mock).mock.results[0].value
    );
  });

  describe('migrate', () => {
    const migrated = (files: object[]) => ({
      totalFiles: files.length,
      converted: files.filter((f) => (f as { status: string }).status === 'converted').length,
      needsReview: files.filter((f) => (f as { status: string }).status === 'needs-review').length,
      failed: files.filter((f) => (f as { status: string }).status === 'failed').length,
      files,
      duration: 1,
    });

    beforeEach(() => {
      (getConfig as jest.Mock).mockReturnValue({ ...mockConfig, mode: 'migrate' });
      (buildMigrationReportBody as jest.Mock).mockReturnValue('<!-- marker --> report body');
      (postComment as jest.Mock).mockResolvedValue('https://github.com/comment/7');
      (commitNewFiles as jest.Mock).mockResolvedValue({ committed: [], existing: [] });
      (countByStatus as jest.Mock).mockImplementation(
        jest.requireActual<typeof import('../src/migrator')>('../src/migrator').countByStatus
      );
    });

    it('commits every converted file, also when all need review, and no skipped one', async () => {
      (runMigration as jest.Mock).mockResolvedValue(
        migrated([
          { status: 'needs-review', target: 'e2e/a.spec.ts', code: 'a' },
          { status: 'needs-review', target: 'e2e/b.spec.ts', code: 'b' },
          { status: 'failed', target: 'e2e/c.spec.ts', code: '' },
          { status: 'skipped', target: 'e2e/d.spec.ts', code: 'd' },
        ])
      );
      await executeRun();
      expect(commitNewFiles).toHaveBeenCalledWith('mock-token', mockPRContext, [
        { path: 'e2e/a.spec.ts', content: 'a' },
        { path: 'e2e/b.spec.ts', content: 'b' },
      ]);
    });

    it('commits nothing with auto-commit off', async () => {
      (getConfig as jest.Mock).mockReturnValue({
        ...mockConfig,
        mode: 'migrate',
        autoCommit: false,
      });
      (runMigration as jest.Mock).mockResolvedValue(
        migrated([{ status: 'converted', target: 'e2e/a.spec.ts', code: 'a' }])
      );
      await executeRun();
      expect(commitNewFiles).not.toHaveBeenCalled();
      expect(postComment).toHaveBeenCalled();
    });

    it('reports a file that was pushed during the run as skipped, also with a failed twin', async () => {
      const report = migrated([
        { status: 'converted', target: 'e2e/a.spec.ts', run: { outcome: 'passed' } },
        { status: 'failed', target: 'e2e/b.spec.ts' },
        { status: 'needs-review', target: 'e2e/b.spec.ts', run: { outcome: 'passed' } },
      ]);
      (runMigration as jest.Mock).mockResolvedValue(report);
      (commitNewFiles as jest.Mock).mockResolvedValue({
        committed: ['e2e/a.spec.ts'],
        existing: ['e2e/b.spec.ts'],
      });
      await executeRun();
      expect(report).toMatchObject({ converted: 1, needsReview: 0, failed: 1 });
      expect(report.files.map((f) => (f as { status: string }).status)).toEqual([
        'converted',
        'failed',
        'skipped',
      ]);
      expect(core.setOutput).toHaveBeenCalledWith('tests-passed', '1');
    });

    it('still posts the report and sets the outputs when the commit fails', async () => {
      (runMigration as jest.Mock).mockResolvedValue(
        migrated([{ status: 'converted', target: 'e2e/a.spec.ts', run: { outcome: 'passed' } }])
      );
      (commitNewFiles as jest.Mock).mockRejectedValueOnce(new Error('Resource not accessible'));
      await executeRun();
      expect(buildMigrationReportBody).toHaveBeenCalledWith(
        expect.objectContaining({ commitError: 'Resource not accessible' })
      );
      expect(postComment).toHaveBeenCalled();
      expect(core.setFailed).not.toHaveBeenCalled();
    });

    it('sets the outputs also when the comment cannot be posted', async () => {
      (runMigration as jest.Mock).mockResolvedValue(
        migrated([{ status: 'converted', target: 'e2e/a.spec.ts', run: { outcome: 'failing' } }])
      );
      (postComment as jest.Mock).mockRejectedValue(new Error('403'));
      await executeRun();
      expect(core.setOutput).toHaveBeenCalledWith('tests-failed', '1');
      expect(core.setFailed).toHaveBeenCalledWith('403');
    });

    it('posts the report through the marker-updating, size-capped comment', async () => {
      (runMigration as jest.Mock).mockResolvedValue(
        migrated([{ status: 'converted', target: 'e2e/a.spec.ts' }])
      );
      await executeRun();
      expect(postComment).toHaveBeenCalledWith(
        'mock-token',
        mockPRContext,
        '<!-- marker --> report body',
        '<!-- greenci-migration-report -->'
      );
      expect(core.setOutput).toHaveBeenCalledWith('report-url', 'https://github.com/comment/7');
    });

    it('counts specs that passed their run, and failures from runs and conversion', async () => {
      (runMigration as jest.Mock).mockResolvedValue(
        migrated([
          { status: 'converted', target: 'e2e/a.spec.ts', run: { outcome: 'passed' } },
          { status: 'needs-review', target: 'e2e/b.spec.ts', run: { outcome: 'healed' } },
          { status: 'converted', target: 'e2e/c.spec.ts', run: { outcome: 'failing' } },
          { status: 'converted', target: 'e2e/d.spec.ts', run: { outcome: 'app-bug' } },
          { status: 'converted', target: 'e2e/e.spec.ts', run: { outcome: 'not-run' } },
          { status: 'converted', target: 'e2e/f.spec.ts' },
          { status: 'failed', target: 'e2e/g.spec.ts' },
        ])
      );
      await executeRun();
      expect(core.setOutput).toHaveBeenCalledWith('tests-generated', '7');
      expect(core.setOutput).toHaveBeenCalledWith('tests-passed', '2');
      expect(core.setOutput).toHaveBeenCalledWith('tests-failed', '3');
    });

    it.each([true, false])(
      'says that a fork got no commit (auto-commit %s)',
      async (autoCommit) => {
        (getConfig as jest.Mock).mockReturnValue({ ...mockConfig, mode: 'migrate', autoCommit });
        (runMigration as jest.Mock).mockResolvedValue(
          migrated([{ status: 'needs-review', target: 'e2e/a.spec.ts', code: 'a' }])
        );
        (forkCommitSkip as jest.Mock).mockReturnValueOnce('not committed: fork');
        await executeRun();
        expect(buildMigrationReportBody).toHaveBeenCalledWith(
          expect.objectContaining({ commitSkipped: 'not committed: fork' })
        );
      }
    );
  });

  it.each([true, false])(
    'says in the report that a fork got no commit (auto-commit %s)',
    async (autoCommit) => {
      (getConfig as jest.Mock).mockReturnValue({ ...mockConfig, autoCommit });
      (forkCommitSkip as jest.Mock).mockReturnValueOnce('not committed: fork');
      await executeRun();
      expect((postReport as jest.Mock).mock.calls[0][2].commitSkipped).toBe('not committed: fork');
    }
  );

  it.each([
    ['a fork', { number: 1 }, 'not committed: fork', false],
    ['the repository itself', { number: 1 }, undefined, true],
    ['no pull request at all', undefined, 'not asked', true],
  ])('bootstrap mode on %s', async (_name, pullRequest, skip, autoCommit) => {
    (getConfig as jest.Mock).mockReturnValue({ ...mockConfig, mode: 'bootstrap' });
    (runBootstrap as jest.Mock).mockResolvedValue({ testsGenerated: 0, rejected: [] });
    (github as { context: unknown }).context = { payload: { pull_request: pullRequest }, repo: {} };
    (forkCommitSkip as jest.Mock).mockReturnValue(skip);
    await executeRun();
    (forkCommitSkip as jest.Mock).mockReset();
    expect((runBootstrap as jest.Mock).mock.calls[0][0].autoCommit).toBe(autoCommit);
    if (!autoCommit) expect(core.warning).toHaveBeenCalledWith(skip);
  });

  it.each([[['e2e/app.spec.ts']], [[]]])(
    'reports as committed exactly what was committed (%j)',
    async (committed) => {
      (getConfig as jest.Mock).mockReturnValue({ ...mockConfig, autoCommit: true });
      (commitTests as jest.Mock).mockResolvedValue(committed);
      await executeRun();
      expect((postReport as jest.Mock).mock.calls[0][2].committedFiles).toEqual(committed);
    }
  );

  it('commits the code GreenCI wrote, whatever is on disk after the run', async () => {
    (getConfig as jest.Mock).mockReturnValue({ ...mockConfig, autoCommit: true });
    await executeRun();
    expect(commitTests).toHaveBeenCalledWith('mock-token', mockPRContext, [
      { path: 'e2e/app.spec.ts', content: '// written' },
    ]);
  });

  it('commits no passing test whose code it does not have', async () => {
    (getConfig as jest.Mock).mockReturnValue({ ...mockConfig, autoCommit: true });
    (generateAndRunTests as jest.Mock).mockResolvedValue({
      testsPassed: 1,
      tests: [{ filename: 'app.spec.ts', passed: true, duration: 1 }],
    });
    await executeRun();
    expect(commitTests).toHaveBeenCalledWith('mock-token', mockPRContext, []);
    expect(core.warning).toHaveBeenCalledWith('No code to commit for app.spec.ts');
  });

  it('should handle errors gracefully', async () => {
    (getConfig as jest.Mock).mockImplementation(() => {
      throw new Error('Bad config');
    });
    await executeRun();
    expect(core.setFailed).toHaveBeenCalledWith('Bad config');
  });

  describe('existing-suite', () => {
    const suite = { results: [], passed: 0, failed: 0 };

    it('does not run the committed suite by default', async () => {
      await executeRun();
      expect(runExistingSuite).not.toHaveBeenCalled();
    });

    it('runs it after the generated tests, skipping the ones this run reported', async () => {
      // No api-key: the results upload would otherwise outlast executeRun's wait.
      (getConfig as jest.Mock).mockReturnValue({ ...mockConfig, apiKey: '', existingSuite: 'run' });
      (runExistingSuite as jest.Mock).mockResolvedValue(suite);
      await executeRun();
      expect(runExistingSuite).toHaveBeenCalledWith(
        expect.anything(),
        expect.any(String),
        ['e2e/app.spec.ts'],
        expect.any(Object)
      );
      // One sign-in state for both runs.
      expect((generateAndRunTests as jest.Mock).mock.calls[0][4]).toBe(
        (runExistingSuite as jest.Mock).mock.calls[0][3]
      );
      expect((postReport as jest.Mock).mock.calls[0][2].existingSuite).toBe(suite);
      expect(core.setOutput).toHaveBeenCalledWith('existing-suite-failed', '0');
    });

    it('still runs it when no testable file changed', async () => {
      (getConfig as jest.Mock).mockReturnValue({ ...mockConfig, existingSuite: 'run' });
      (runExistingSuite as jest.Mock).mockResolvedValue(suite);
      (filterTestableFiles as jest.Mock).mockReturnValue([]);
      await executeRun();
      expect(generateAndRunTests).not.toHaveBeenCalled();
      expect(runExistingSuite).toHaveBeenCalledWith(
        expect.anything(),
        expect.any(String),
        [],
        expect.any(Object)
      );
      expect((postReport as jest.Mock).mock.calls[0][2].noTestableChanges).toBe(true);
    });

    it('is not run in generate-only mode', async () => {
      (getConfig as jest.Mock).mockReturnValue({
        ...mockConfig,
        mode: 'generate-only',
        existingSuite: 'run',
      });
      await executeRun();
      expect(runExistingSuite).not.toHaveBeenCalled();
    });
  });
});
