import * as github from '@actions/github';
import { commitNewFiles, commitTests, readFromBranch } from '../src/git-ops';
import { PRContext } from '../src/types';

jest.mock('@actions/core');
jest.mock('@actions/github');

// Mock only specific fs functions, not the whole module
const mockExistsSync = jest.fn().mockReturnValue(true);
const mockReadFileSync = jest.fn().mockReturnValue('test content');
jest.mock('fs', () => {
  const actual = jest.requireActual('fs');
  return {
    ...actual,
    existsSync: (...args: unknown[]) => mockExistsSync(...args),
    readFileSync: (...args: unknown[]) => mockReadFileSync(...args),
  };
});

const mockOctokit = {
  rest: {
    git: {
      getRef: jest.fn(),
      getCommit: jest.fn(),
      createBlob: jest.fn(),
      createTree: jest.fn(),
      createCommit: jest.fn(),
      updateRef: jest.fn(),
    },
    repos: { getContent: jest.fn() },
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
};

describe('commitTests', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (github.getOctokit as jest.Mock).mockReturnValue(mockOctokit);
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue('test content');

    mockOctokit.rest.git.getRef.mockResolvedValue({ data: { object: { sha: 'ref-sha' } } });
    mockOctokit.rest.git.getCommit.mockResolvedValue({ data: { tree: { sha: 'tree-sha' } } });
    mockOctokit.rest.git.createBlob.mockResolvedValue({ data: { sha: 'blob-sha' } });
    mockOctokit.rest.git.createTree.mockResolvedValue({ data: { sha: 'new-tree-sha' } });
    mockOctokit.rest.git.createCommit.mockResolvedValue({ data: { sha: 'new-commit-sha' } });
    mockOctokit.rest.git.updateRef.mockResolvedValue({});
  });

  it('should return empty array when no files provided', async () => {
    const result = await commitTests('mock-token', prContext, [], '/work');
    expect(result).toEqual([]);
  });

  it('should commit test files and return relative paths', async () => {
    const result = await commitTests('mock-token', prContext, ['/work/e2e/test.spec.ts'], '/work');
    expect(result).toEqual(['e2e/test.spec.ts']);
    expect(mockOctokit.rest.git.createBlob).toHaveBeenCalledTimes(1);
    expect(mockOctokit.rest.git.createCommit).toHaveBeenCalledWith(
      expect.objectContaining({ message: '🤖 GreenCI: Add AI-generated E2E tests' })
    );
    expect(mockOctokit.rest.git.updateRef).toHaveBeenCalledWith(
      expect.objectContaining({ ref: 'heads/feature-branch', sha: 'new-commit-sha' })
    );
  });

  it('should skip files that do not exist', async () => {
    mockExistsSync.mockReturnValue(false);
    const result = await commitTests('mock-token', prContext, ['/work/missing.ts'], '/work');
    expect(result).toEqual([]);
  });

  it('should handle multiple files', async () => {
    const result = await commitTests(
      'mock-token',
      prContext,
      ['/work/e2e/a.spec.ts', '/work/e2e/b.spec.ts'],
      '/work'
    );
    expect(result).toHaveLength(2);
    expect(mockOctokit.rest.git.createBlob).toHaveBeenCalledTimes(2);
  });

  describe('readFromBranch', () => {
    const { getContent } = mockOctokit.rest.repos;
    const read = () => readFromBranch('mock-token', prContext, 'e2e/a.spec.ts');

    it('gives the content on the branch, or null when it has no such file', async () => {
      const content = Buffer.from('é').toString('base64');
      getContent.mockResolvedValue({ data: { type: 'file', encoding: 'base64', content } });
      expect(await read()).toBe('é');
      expect(getContent).toHaveBeenCalledWith(expect.objectContaining({ ref: 'feature-branch' }));
      getContent.mockRejectedValue(Object.assign(new Error('Not Found'), { status: 404 }));
      expect(await read()).toBeNull();
    });

    it.each([
      ['a folder', []],
      ['a link', { type: 'symlink', target: 'x' }],
      ['a file over 1 MB', { type: 'file', encoding: 'none', content: '' }],
    ])('throws for %s, so nothing is written there', async (_name, data) => {
      getContent.mockResolvedValue({ data });
      await expect(read()).rejects.toThrow('not a file that GreenCI can read');
    });

    it('throws when the API cannot say', async () => {
      getContent.mockRejectedValue(Object.assign(new Error('Server Error'), { status: 500 }));
      await expect(read()).rejects.toThrow('Server Error');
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

    it('commits the given content and never reads the disk', async () => {
      getContent.mockRejectedValue(missing());
      await commitNewFiles('mock-token', prContext, files);
      expect(mockReadFileSync).not.toHaveBeenCalled();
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
