import * as core from '@actions/core';
import * as github from '@actions/github';
import {
  commitNewFiles,
  commitTests,
  createBootstrapPR,
  forkCommitSkip,
  isOnBranch,
} from '../src/git-ops';
import { PRContext } from '../src/types';

jest.mock('@actions/core');
jest.mock('@actions/github');

const mockOctokit = {
  rest: {
    git: {
      getRef: jest.fn(),
      getCommit: jest.fn(),
      createBlob: jest.fn(),
      createTree: jest.fn(),
      createCommit: jest.fn(),
      updateRef: jest.fn(),
      createRef: jest.fn(),
    },
    pulls: { create: jest.fn() },
    repos: { getContent: jest.fn(), get: jest.fn() },
  },
};

const prContext: PRContext = {
  owner: 'test-owner',
  repo: 'test-repo',
  prNumber: 1,
  baseSha: 'base-sha',
  baseRef: 'main',
  headSha: 'head-sha',
  branch: 'feature-branch',
  headRepo: 'test-owner/test-repo',
};

const spec = (name: string) => ({ path: `e2e/${name}.spec.ts`, content: `// ${name}` });

describe('commitTests', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (github.getOctokit as jest.Mock).mockReturnValue(mockOctokit);

    mockOctokit.rest.git.getRef.mockResolvedValue({ data: { object: { sha: 'ref-sha' } } });
    mockOctokit.rest.git.getCommit.mockResolvedValue({ data: { tree: { sha: 'tree-sha' } } });
    mockOctokit.rest.git.createBlob.mockResolvedValue({ data: { sha: 'blob-sha' } });
    mockOctokit.rest.git.createTree.mockResolvedValue({ data: { sha: 'new-tree-sha' } });
    mockOctokit.rest.git.createCommit.mockResolvedValue({ data: { sha: 'new-commit-sha' } });
    mockOctokit.rest.git.updateRef.mockResolvedValue({});
  });

  it('should return empty array when no files provided', async () => {
    const result = await commitTests('mock-token', prContext, []);
    expect(result).toEqual([]);
  });

  it('should commit test files and return relative paths', async () => {
    const result = await commitTests('mock-token', prContext, [spec('test')]);
    expect(result).toEqual(['e2e/test.spec.ts']);
    expect(mockOctokit.rest.git.createBlob).toHaveBeenCalledTimes(1);
    expect(mockOctokit.rest.git.createBlob).toHaveBeenCalledWith(
      expect.objectContaining({ content: '// test' })
    );
    expect(mockOctokit.rest.git.createCommit).toHaveBeenCalledWith(
      expect.objectContaining({ message: '🤖 GreenCI: Add AI-generated E2E tests' })
    );
    expect(mockOctokit.rest.git.updateRef).toHaveBeenCalledWith(
      expect.objectContaining({ ref: 'heads/feature-branch', sha: 'new-commit-sha' })
    );
  });

  it.each([
    ['a fork', 'someone/test-repo'],
    ['a fork of the same owner', 'test-owner/other'],
    ['a fork that was deleted', ''],
  ])('commits nothing for a pull request from %s', async (_name, headRepo) => {
    const fork = { ...prContext, branch: 'main', headRepo };
    const result = await commitTests('mock-token', fork, [spec('test')]);
    expect(result).toEqual([]);
    expect(github.getOctokit).not.toHaveBeenCalled();
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('comes from a fork'));
  });

  it('knows its own repository in another letter case', () => {
    expect(forkCommitSkip({ ...prContext, headRepo: 'Test-Owner/Test-Repo' })).toBeUndefined();
    expect(forkCommitSkip({ ...prContext, owner: 'Test-Owner' })).toBeUndefined();
  });

  it('should handle multiple files', async () => {
    const result = await commitTests('mock-token', prContext, [spec('a'), spec('b')]);
    expect(result).toHaveLength(2);
    expect(mockOctokit.rest.git.createBlob).toHaveBeenCalledTimes(2);
  });

  it('opens the bootstrap PR with the given content, and none without files', async () => {
    const { git, pulls, repos } = mockOctokit.rest;
    repos.get.mockResolvedValue({ data: { default_branch: 'main' } });
    pulls.create.mockResolvedValue({ data: { number: 1, html_url: 'https://x/pr/1' } });
    const open = (files: { path: string; content: string }[]) =>
      createBootstrapPR('mock-token', 'o', 'r', files, 'body');

    await expect(open([])).rejects.toThrow('no committable test files');
    expect(git.createRef).not.toHaveBeenCalled();

    expect(await open([spec('a')])).toEqual({
      prUrl: 'https://x/pr/1',
      committedFiles: ['e2e/a.spec.ts'],
    });
    expect(git.createBlob).toHaveBeenCalledWith(expect.objectContaining({ content: '// a' }));
    expect(git.createTree).toHaveBeenCalledWith(
      expect.objectContaining({ tree: [expect.objectContaining({ path: 'e2e/a.spec.ts' })] })
    );
  });

  describe('isOnBranch', () => {
    const { getContent } = mockOctokit.rest.repos;
    const ask = (context = prContext) => isOnBranch('mock-token', context, 'e2e/a.spec.ts');

    it.each([
      ['a file', { type: 'file' }],
      ['a folder', []],
      ['a link', { type: 'symlink', target: 'x' }],
    ])('is true for %s on the branch', async (_name, data) => {
      getContent.mockResolvedValue({ data });
      expect(await ask()).toBe(true);
      expect(getContent).toHaveBeenCalledWith(expect.objectContaining({ ref: 'feature-branch' }));
    });

    it('is false when the branch has nothing there, and throws when the API cannot say', async () => {
      getContent.mockRejectedValue(Object.assign(new Error('Not Found'), { status: 404 }));
      expect(await ask()).toBe(false);
      getContent.mockRejectedValue(Object.assign(new Error('Server Error'), { status: 500 }));
      await expect(ask()).rejects.toThrow('Server Error');
    });

    it('does not ask about the branch of the same name for a fork', async () => {
      getContent.mockReset().mockResolvedValue({ data: { type: 'file' } });
      expect(await ask({ ...prContext, headRepo: 'someone/fork' })).toBe(false);
      expect(getContent).not.toHaveBeenCalled();
    });
  });

  describe('commitNewFiles', () => {
    const { getContent } = mockOctokit.rest.repos;
    const files = [
      { path: 'e2e/a.spec.ts', content: 'a in memory' },
      { path: 'e2e/b.spec.ts', content: 'b in memory' },
    ];
    const missing = () => Object.assign(new Error('Not Found'), { status: 404 });

    it('commits only the files the branch does not have at its current commit', async () => {
      getContent.mockImplementation(async ({ path }: { path: string }) => {
        if (path === 'e2e/a.spec.ts') return { data: { type: 'file' } };
        throw missing();
      });
      expect(await commitNewFiles('mock-token', prContext, files)).toEqual({
        committed: ['e2e/b.spec.ts'],
        existing: ['e2e/a.spec.ts'],
      });
      expect(getContent).toHaveBeenCalledWith(expect.objectContaining({ ref: 'ref-sha' }));
      expect(mockOctokit.rest.git.createCommit).toHaveBeenCalledWith(
        expect.objectContaining({ parents: ['ref-sha'] })
      );
      const { tree } = mockOctokit.rest.git.createTree.mock.calls[0][0];
      expect(tree.map((t: { path: string }) => t.path)).toEqual(['e2e/b.spec.ts']);
    });

    it('writes nothing for a pull request from a fork', async () => {
      getContent.mockRejectedValue(missing());
      const fork = { ...prContext, headRepo: 'someone/fork' };
      expect(await commitNewFiles('mock-token', fork, files)).toEqual({
        committed: [],
        existing: [],
      });
      expect(mockOctokit.rest.git.createBlob).not.toHaveBeenCalled();
      expect(mockOctokit.rest.git.updateRef).not.toHaveBeenCalled();
    });

    it('commits the given content', async () => {
      getContent.mockRejectedValue(missing());
      await commitNewFiles('mock-token', prContext, files);
      const sent = mockOctokit.rest.git.createBlob.mock.calls.map((c) => c[0].content);
      expect(sent).toEqual(['a in memory', 'b in memory']);
    });

    it('makes no commit when the branch has every file', async () => {
      getContent.mockResolvedValue({ data: { type: 'file' } });
      await commitNewFiles('mock-token', prContext, files);
      expect(mockOctokit.rest.git.createCommit).not.toHaveBeenCalled();
    });

    it('commits nothing when it cannot tell whether a file exists', async () => {
      getContent.mockRejectedValue(Object.assign(new Error('Server Error'), { status: 500 }));
      await expect(commitNewFiles('mock-token', prContext, files)).rejects.toThrow('Server Error');
      expect(mockOctokit.rest.git.updateRef).not.toHaveBeenCalled();
    });
  });
});
