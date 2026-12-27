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
import { commitTests, forkCommitSkip } from '../src/git-ops';
import { postReport } from '../src/pr-reporter';
import { runMigration, buildMigrationReportBody } from '../src/migrator';
import { runBootstrap } from '../src/bootstrap-runner';
import { runConvertedSpecs } from '../src/migration-verifier';
import { uploadTraces } from '../src/trace-uploader';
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
  beforeEach(() => {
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
      committedFiles: [],
    });
    (commitTests as jest.Mock).mockResolvedValue(['e2e/app.spec.ts']);
    (postReport as jest.Mock).mockResolvedValue('https://github.com/comment/1');
    (uploadTraces as jest.Mock).mockResolvedValue(undefined);
  });

  // We need to dynamically import to trigger run()
  async function executeRun() {
    // Clear module cache to re-run
    jest.isolateModules(() => {
      // isolateModules needs a synchronous re-require to re-execute the module.
      // An import would be hoisted and async, so it cannot do this.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../src/index');
    });
    // Wait for async run() to complete
    await new Promise((resolve) => setTimeout(resolve, 100));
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
      expect.any(String),
      'https://api.greenci.ai',
      'mock-key',
      'p1',
      expect.any(String),
      true
    );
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

    // Mock @actions/github.getOctokit for migration mode
    (github.getOctokit as jest.Mock) = jest.fn().mockReturnValue({
      rest: { issues: { createComment: jest.fn().mockResolvedValue({}) } },
    });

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

  it.each([true, false])(
    'says in the report that a fork got no commit (auto-commit %s)',
    async (autoCommit) => {
      (getConfig as jest.Mock).mockReturnValue({ ...mockConfig, autoCommit });
      (forkCommitSkip as jest.Mock).mockReturnValueOnce('not committed: fork');
      await executeRun();
      expect((postReport as jest.Mock).mock.calls[0][2].commitSkipped).toBe('not committed: fork');
    }
  );

  it.each([true, false])(
    'says in the migration report that a fork got no commit (auto-commit %s)',
    async (autoCommit) => {
      (getConfig as jest.Mock).mockReturnValue({ ...mockConfig, mode: 'migrate', autoCommit });
      (runMigration as jest.Mock).mockResolvedValue({
        converted: 0,
        needsReview: 1,
        files: [{ status: 'needs-review', target: 'e2e/test.spec.ts' }],
      });
      (github.getOctokit as jest.Mock) = jest.fn().mockReturnValue({
        rest: { issues: { createComment: jest.fn().mockResolvedValue({}) } },
      });
      (forkCommitSkip as jest.Mock).mockReturnValueOnce('not committed: fork');
      await executeRun();
      expect(buildMigrationReportBody).toHaveBeenCalledWith(
        expect.objectContaining({ commitSkipped: 'not committed: fork' })
      );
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
