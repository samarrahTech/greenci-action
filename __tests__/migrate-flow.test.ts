/**
 * Migrate mode from checkout to commit and comment, over several pushes. Only
 * GitHub, the LLM and the Playwright process are stand-ins: file names, link
 * checks, healing, commits and the report are the real ones.
 */
import * as core from '@actions/core';
import * as github from '@actions/github';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getConfig } from '../src/config';
import { getPRContext } from '../src/diff-parser';
import { createLLMClient } from '../src/llm-client';
import { resolveTestPath } from '../src/safe-paths';
import { runTests } from '../src/test-runner';
import { ActionConfig, GeneratedTest } from '../src/types';

jest.mock('@actions/core');
jest.mock('@actions/github');
jest.mock('../src/config');
jest.mock('../src/diff-parser');
jest.mock('../src/llm-client');
jest.mock('../src/test-runner', () => ({
  ...jest.requireActual('../src/test-runner'),
  ensurePlaywright: jest.fn(async () => false),
  ensurePlaywrightConfig: jest.fn(),
  runTests: jest.fn(),
}));

/** The pull request's branch, and the comments on the pull request. */
let branch: Map<string, string>;
const user = { login: 'github-actions[bot]', type: 'Bot' };
let comments: { id: number; user: typeof user; body: string; html_url: string }[];
let workDir: string;
const healTest = jest.fn();

function fakeGitHub() {
  const blobs: string[] = [];
  let tree: { path: string; sha: string }[] = [];
  const issues = {
    listComments: async () => ({ data: comments }),
    createComment: async ({ body }: { body: string }) => {
      comments.push({ id: comments.length + 1, user, body, html_url: 'url' });
      return { data: comments[comments.length - 1] };
    },
    updateComment: async ({ comment_id, body }: { comment_id: number; body: string }) => {
      comments[comment_id - 1].body = body;
      return { data: comments[comment_id - 1] };
    },
  };
  return {
    graphql: async () => ({ viewer: { login: user.login } }),
    paginate: async (list: () => Promise<{ data: unknown }>) => (await list()).data,
    rest: {
      issues,
      repos: {
        getContent: async ({ path: p }: { path: string }) => {
          if (!branch.has(p)) throw Object.assign(new Error('Not Found'), { status: 404 });
          const content = Buffer.from(branch.get(p) ?? '').toString('base64');
          return { data: { type: 'file', encoding: 'base64', content } };
        },
      },
      git: {
        getRef: async () => ({ data: { object: { sha: 'head' } } }),
        getCommit: async () => ({ data: { tree: { sha: 'tree' } } }),
        createBlob: async ({ content }: { content: string }) => {
          blobs.push(content);
          return { data: { sha: String(blobs.length - 1) } };
        },
        createTree: async (args: { tree: typeof tree }) => {
          tree = args.tree;
          return { data: { sha: 'tree2' } };
        },
        createCommit: async () => ({ data: { sha: 'commit2' } }),
        updateRef: async () => tree.forEach((t) => branch.set(t.path, blobs[Number(t.sha)])),
      },
    },
  };
}

/** Checks out the branch, or an older state of it, and runs the action on it. */
async function push(
  cypressDir = 'cypress/e2e',
  checkout = branch
): Promise<Record<string, string>> {
  jest.clearAllMocks();
  fs.rmSync(workDir, { recursive: true, force: true });
  for (const [p, content] of checkout) {
    fs.mkdirSync(path.dirname(path.join(workDir, p)), { recursive: true });
    fs.writeFileSync(path.join(workDir, p), content);
  }
  (getConfig as jest.Mock).mockReturnValue({
    mode: 'migrate',
    testDir: 'e2e',
    cypressDir,
    baseUrl: 'http://localhost:3000',
    maxRetries: 1,
    autoCommit: true,
  } as ActionConfig);
  let finished: Promise<void> | undefined;
  jest.isolateModules(() => {
    // A re-require runs the action again; an import would be hoisted.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    ({ finished } = require('../src/index') as typeof import('../src/index'));
  });
  await finished;
  expect(core.setFailed).not.toHaveBeenCalled();
  return Object.fromEntries((core.setOutput as jest.Mock).mock.calls);
}

/** Stands in for Playwright: a spec passes when the file that would run says PASS. */
const playwright = async (tests: GeneratedTest[], config: ActionConfig, dir: string) =>
  tests.map(({ filename }) => {
    const file = resolveTestPath(dir, config.testDir, filename).absolute;
    const passed = fs.readFileSync(file, 'utf-8').includes('PASS');
    return { filename, passed, duration: 1, error: passed ? undefined : 'locator not found' };
  });

describe('migrate, from push to push', () => {
  beforeEach(() => {
    workDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'greenci-flow-')), 'repo');
    process.env.GITHUB_WORKSPACE = workDir;
    branch = new Map();
    comments = [];
    (core.getInput as jest.Mock).mockReturnValue('token');
    (github.getOctokit as jest.Mock).mockReturnValue(fakeGitHub());
    (getPRContext as jest.Mock).mockReturnValue({
      owner: 'o',
      repo: 'r',
      prNumber: 1,
      headSha: 'old-head',
      branch: 'feature',
      headRepo: 'o/r',
    });
    // The refinement keeps the text, so a source that says PASS gives a spec that passes.
    (createLLMClient as jest.Mock).mockReturnValue({
      migrateTest: async (source: string) => `// converted\n${source}`,
      healTest,
    });
    healTest.mockRejectedValue(new Error('no heal'));
    (runTests as jest.Mock).mockImplementation(playwright);
  });
  afterEach(() => {
    delete process.env.GITHUB_WORKSPACE;
    fs.rmSync(path.dirname(workDir), { recursive: true, force: true });
  });

  it('keeps reporting what earlier runs converted, and never changes it', async () => {
    branch.set('cypress/e2e/good.cy.ts', "cy.contains('PASS')");
    branch.set('cypress/e2e/bad.cy.ts', "cy.contains('x')");
    expect(await push()).toMatchObject({ 'tests-passed': '1', 'tests-failed': '1' });
    expect(comments[0].body).toContain('They are committed as converted');
    const converted = branch.get('e2e/bad.spec.ts');
    expect(converted).toContain('// converted');

    branch.set('cypress/e2e/bad.cy.ts', "cy.contains('changed')");
    branch.set('cypress/e2e/new.cy.ts', "cy.contains('PASS')");
    expect(await push()).toMatchObject({ 'tests-passed': '2', 'tests-failed': '1' });
    expect(branch.get('e2e/bad.spec.ts')).toBe(converted);
    expect(branch.has('e2e/new.spec.ts')).toBe(true);
    expect(comments).toHaveLength(1);
    expect(comments[0].body).toContain('(from `cypress/e2e/bad.cy.ts`): ❌ still failing');

    expect(await push()).toMatchObject({ 'tests-passed': '2', 'tests-failed': '1' });
    expect(healTest).not.toHaveBeenCalled();
  });

  it('runs the file it converted, and not a hand-written one, below a folder named like test-dir', async () => {
    branch.set('cypress/e2e/login.cy.ts', "cy.contains('x')");
    branch.set('cypress/e2e/other.cy.ts', "cy.contains('PASS')");
    branch.set('e2e/login.spec.ts', 'mine');
    healTest.mockResolvedValue({ filename: 'x', code: 'await expect(page).toHaveURL("PASS")' });
    expect(await push('cypress')).toMatchObject({ 'tests-passed': '1', 'tests-failed': '1' });
    expect(branch.get('e2e/login.spec.ts')).toBe('mine');
    expect(fs.readFileSync(path.join(workDir, 'e2e/login.spec.ts'), 'utf-8')).toBe('mine');
    expect(branch.has('e2e/other.spec.ts')).toBe(true);
    expect([...branch.keys()].filter((p) => p.startsWith('e2e/e2e/'))).toEqual([]);
  });

  it('commits what it converted, not what a spec left on disk, and no file pushed meanwhile', async () => {
    branch.set('cypress/e2e/a.cy.ts', "cy.contains('PASS')");
    branch.set('cypress/e2e/b.cy.ts', "cy.contains('PASS')");
    const secret = path.join(path.dirname(workDir), 'secret');
    fs.writeFileSync(secret, 'RUNNER SECRET');
    (runTests as jest.Mock).mockImplementation(async (tests, config, dir) => {
      const results = await playwright(tests, config, dir);
      fs.rmSync(path.join(dir, 'e2e/a.spec.ts'));
      fs.symlinkSync(secret, path.join(dir, 'e2e/a.spec.ts'));
      branch.set('e2e/b.spec.ts', 'pushed by hand');
      return results;
    });
    expect(await push()).toMatchObject({ 'tests-passed': '1', 'tests-failed': '0' });
    expect(branch.get('e2e/a.spec.ts')).toBe("// converted\ncy.contains('PASS')");
    expect(branch.get('e2e/b.spec.ts')).toBe('pushed by hand');
    expect(comments[0].body).toContain('Added to the branch while this run was going');
  });

  it('lists and does not run what is only on the branch when the job is run again', async () => {
    branch.set('cypress/e2e/bad.cy.ts', "cy.contains('x')");
    branch.set('cypress/e2e/good.cy.ts', "cy.contains('PASS')");
    const old = new Map(branch);
    expect(await push()).toMatchObject({ 'tests-passed': '1', 'tests-failed': '1' });
    const after = new Map(branch);

    expect(await push('cypress/e2e', old)).toMatchObject({
      'tests-passed': '0',
      'tests-failed': '0',
    });
    expect(branch).toEqual(after);
    expect(runTests).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(workDir, 'e2e'))).toBe(false);
    expect(comments[0].body).toContain('(from `cypress/e2e/bad.cy.ts`): On the branch, but not in');
  });

  it('changes nothing on the branch of the same name for a fork, and says so', async () => {
    branch.set('cypress/e2e/a.cy.ts', "cy.contains('PASS')");
    const before = new Map(branch);
    (getPRContext as jest.Mock).mockReturnValue({
      ...getPRContext(),
      headRepo: 'someone/r',
    });
    expect(await push()).toMatchObject({ 'tests-passed': '1', 'tests-failed': '0' });
    expect(branch).toEqual(before);
    expect(comments[0].body).toContain('this pull request comes from a fork');
  });

  it('claims no commit in the comment when the commit fails', async () => {
    const octokit = fakeGitHub();
    octokit.rest.git.createCommit = async () => {
      throw new Error('Resource not accessible by integration');
    };
    (github.getOctokit as jest.Mock).mockReturnValue(octokit);
    branch.set('cypress/e2e/bad.cy.ts', "cy.contains('x')");
    await push();
    expect(comments[0].body).toContain('**Nothing was committed.**');
    expect(comments[0].body).toContain('They were not committed');
    expect(comments[0].body).not.toContain('committed as converted');
  });

  it('commits a heal that passes', async () => {
    branch.set('cypress/e2e/a.cy.ts', "cy.contains('x')");
    healTest.mockResolvedValue({ filename: 'x', code: 'await expect(page).toHaveURL("PASS")' });
    expect(await push()).toMatchObject({ 'tests-passed': '1', 'tests-failed': '0' });
    expect(branch.get('e2e/a.spec.ts')).toBe('await expect(page).toHaveURL("PASS")');
    expect(healTest.mock.calls[0][0].context.requirements).toContain("cy.contains('x')");
  });
});
