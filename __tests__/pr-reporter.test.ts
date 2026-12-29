import * as core from '@actions/core';
import * as github from '@actions/github';
import { postReport, postComment, fitComment } from '../src/pr-reporter';
import { PRContext, RunReport } from '../src/types';

jest.mock('@actions/core');
jest.mock('@actions/github');

const mockOctokit = {
  rest: {
    issues: {
      listComments: jest.fn(),
      createComment: jest.fn(),
      updateComment: jest.fn(),
    },
  },
  graphql: jest.fn(),
  paginate: jest.fn(async (list: jest.Mock, args: unknown) => (await list(args)).data),
};

(github.getOctokit as jest.Mock).mockReturnValue(mockOctokit);

const BOT = { login: 'github-actions[bot]', type: 'Bot' };

const prContext: PRContext = {
  owner: 'test-owner',
  repo: 'test-repo',
  prNumber: 42,
  baseSha: 'base',
  baseRef: 'main',
  headSha: 'head',
  headRepo: 'owner/repo',
  branch: 'feature',
};

const report: RunReport = {
  testsGenerated: 3,
  testsPassed: 2,
  testsFailed: 1,
  testsHealed: 1,
  filesChanged: ['src/app.ts'],
  duration: 10000,
  tests: [
    { filename: 'e2e/a.spec.ts', passed: true, duration: 3000 },
    { filename: 'e2e/b.spec.ts', passed: true, duration: 4000 },
    {
      filename: 'e2e/c.spec.ts',
      passed: false,
      duration: 3000,
      error: 'Timeout\nwaiting for selector',
    },
  ],
  committedFiles: ['e2e/a.spec.ts', 'e2e/b.spec.ts'],
};

describe('postReport', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (github.getOctokit as jest.Mock).mockReturnValue(mockOctokit);
    mockOctokit.graphql.mockResolvedValue({ viewer: { login: BOT.login } });
  });

  it('should create a new comment when none exists', async () => {
    mockOctokit.rest.issues.listComments.mockResolvedValue({ data: [] });
    mockOctokit.rest.issues.createComment.mockResolvedValue({
      data: { html_url: 'https://github.com/comment/1' },
    });

    const url = await postReport('mock-token', prContext, report);
    expect(url).toBe('https://github.com/comment/1');
    expect(mockOctokit.rest.issues.createComment).toHaveBeenCalledWith(
      expect.objectContaining({ issue_number: 42 })
    );
  });

  it.each([undefined, 'The tests were not committed: fork.'])(
    'claims a commit only when there was one (%s)',
    async (commitSkipped) => {
      mockOctokit.rest.issues.listComments.mockResolvedValue({ data: [] });
      mockOctokit.rest.issues.createComment.mockResolvedValue({ data: { html_url: 'u' } });
      const healed: RunReport = {
        ...report,
        healedTests: [{ filename: 'e2e/a.spec.ts', code: '', description: 'healed' }],
        testDetails: { 'e2e/a.spec.ts': { titles: [], moreTitles: 0, replacedExisting: true } },
      };
      await postReport('mock-token', prContext, healed);
      await postReport('mock-token', prContext, {
        ...healed,
        committedFiles: [],
        commitSkipped,
      });
      const [committed, { body }] = mockOctokit.rest.issues.createComment.mock.calls.map(
        (c) => c[0]
      );
      expect(committed.body).toMatch(/are committed to this PR/);
      expect(committed.body).toMatch(/updated a spec file/);
      if (commitSkipped) expect(body).toContain(`⚠️ ${commitSkipped}`);
      expect(body).not.toMatch(/are committed to this PR|updated a spec file/);
      expect(body).toContain('The healed versions were not committed.');
    }
  );

  it('keeps names, errors and reasons from the pull request inert', async () => {
    const evil = 'a`\n## Approved @org/team';
    const error = 'boom\n```\n</details>\n[link](https://x.test) @org/team';
    mockOctokit.rest.issues.listComments.mockResolvedValue({ data: [] });
    mockOctokit.rest.issues.createComment.mockResolvedValue({ data: { html_url: 'u' } });
    const failing = { filename: evil, passed: false, duration: 1, error };
    await postReport('mock-token', prContext, {
      ...report,
      tests: [failing],
      filesChanged: [evil],
      committedFiles: [evil],
      healedTests: [{ filename: evil, code: '', description: evil }],
      suspectedBugs: [{ filename: evil, reasoning: evil, error, confidence: 1 }],
      rejectedTests: [{ filename: evil, reason: evil }],
      existingSuite: {
        results: [failing, { ...failing, passed: true }],
        passed: 1,
        failed: 1,
      },
    });
    const body: string = mockOctokit.rest.issues.createComment.mock.calls[0][0].body;
    const blocks = /^ {2}````\n[\s\S]*?^ {2}````$/gm;
    expect(body.match(blocks)).toHaveLength(3);
    const outside = body.replace(blocks, '').replace(/(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)/g, '');
    expect(outside).not.toMatch(/Approved|@org|x\.test/);
  });

  describe('whose comment is updated', () => {
    const MARKED = '<!-- greenci-report -->\nold';
    const PERSON = { login: 'mallory', type: 'User' };
    const updated = async (comments: unknown[]) => {
      const { listComments, updateComment, createComment } = mockOctokit.rest.issues;
      listComments.mockResolvedValue({ data: comments });
      updateComment.mockResolvedValue({ data: { html_url: 'u' } });
      createComment.mockResolvedValue({ data: { html_url: 'u' } });
      await postReport('mock-token', prContext, report);
      expect(updateComment.mock.calls.length + createComment.mock.calls.length).toBe(1);
      return updateComment.mock.calls[0]?.[0].comment_id;
    };

    it.each([
      ['its own, not one that someone else marked', 'github-actions[bot]', BOT, 2],
      ['its own when GitHub leaves out [bot]', 'github-actions', BOT, 2],
      ['the one of a personal token', 'owner', { login: 'owner', type: 'User' }, 2],
      ['none when only others marked one', 'owner', BOT, undefined],
      [
        'none of a person named like the app',
        'mallory-app',
        { login: 'mallory-app[bot]', type: 'User' },
        undefined,
      ],
    ])('%s', async (_name, login, user, expected) => {
      mockOctokit.graphql.mockResolvedValue({ viewer: { login } });
      const comments = [
        { id: 1, user: PERSON, body: MARKED },
        { id: 2, user, body: MARKED },
      ];
      expect(await updated(comments)).toBe(expected);
    });

    it("the workflow's own when GitHub does not say who the token is", async () => {
      mockOctokit.graphql.mockRejectedValue(new Error('not accessible'));
      const others = [
        { id: 1, user: PERSON, body: MARKED },
        { id: 2, user: { login: 'echo[bot]', type: 'Bot' }, body: MARKED },
      ];
      expect(await updated(others)).toBeUndefined();
      expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('not accessible'));
      jest.clearAllMocks();
      expect(await updated([...others, { id: 3, user: BOT, body: MARKED }])).toBe(3);
    });

    it('no comment that only quotes the marker, or has no author any more', async () => {
      expect(
        await updated([
          { id: 1, user: BOT, body: `> ${MARKED}` },
          { id: 2, user: null, body: MARKED },
        ])
      ).toBeUndefined();
      jest.clearAllMocks();
      expect(await updated([])).toBeUndefined();
      expect(mockOctokit.graphql).not.toHaveBeenCalled();
    });
  });

  it('should update existing comment with marker', async () => {
    mockOctokit.rest.issues.listComments.mockResolvedValue({
      data: [{ id: 99, user: BOT, body: '<!-- greenci-report -->\nold report' }],
    });
    mockOctokit.rest.issues.updateComment.mockResolvedValue({
      data: { html_url: 'https://github.com/comment/99' },
    });

    const url = await postReport('mock-token', prContext, report);
    expect(url).toBe('https://github.com/comment/99');
    expect(mockOctokit.rest.issues.updateComment).toHaveBeenCalledWith(
      expect.objectContaining({ comment_id: 99 })
    );
    expect(mockOctokit.rest.issues.createComment).not.toHaveBeenCalled();
  });

  it('should include test results in report body', async () => {
    mockOctokit.rest.issues.listComments.mockResolvedValue({ data: [] });
    mockOctokit.rest.issues.createComment.mockResolvedValue({ data: { html_url: 'url' } });

    await postReport('mock-token', prContext, report);
    const body = mockOctokit.rest.issues.createComment.mock.calls[0][0].body;
    expect(body).toContain('Tests Generated | 3');
    expect(body).toContain('Tests Passed | ✅ 2');
    expect(body).toContain('Self-Healed | 🔧 1');
    expect(body).toContain('e2e/a.spec.ts');
    expect(body).toContain('Committed Files');
    expect(body).toContain('Files Analyzed');
    expect(body).toContain('<!-- greenci-report -->');
  });

  it('should lead with suspected app regressions and show healing evidence', async () => {
    mockOctokit.rest.issues.listComments.mockResolvedValue({ data: [] });
    mockOctokit.rest.issues.createComment.mockResolvedValue({ data: { html_url: 'url' } });

    const verdictReport: RunReport = {
      ...report,
      healedTests: [
        {
          filename: 'e2e/a.spec.ts',
          code: 'fixed',
          description: 'healed',
          confidence: 0.9,
          verdict: {
            classification: 'test-issue',
            confidence: 0.9,
            reasoning: 'selector drifted after refactor',
          },
        },
      ],
      suspectedBugs: [
        {
          filename: 'e2e/c.spec.ts',
          reasoning: 'checkout endpoint returns 500',
          error: 'HTTP 500',
        },
      ],
    };
    await postReport('mock-token', prContext, verdictReport);
    const body = mockOctokit.rest.issues.createComment.mock.calls[0][0].body;
    expect(body).toContain('## 🚨');
    expect(body).toContain('Possible App Regressions Detected');
    expect(body).toContain('checkout endpoint returns 500');
    expect(body).toContain('Self-Healed Tests');
    expect(body).toContain('selector drifted after refactor');
  });

  it('should handle report with all tests passing', async () => {
    mockOctokit.rest.issues.listComments.mockResolvedValue({ data: [] });
    mockOctokit.rest.issues.createComment.mockResolvedValue({ data: { html_url: 'url' } });

    const passingReport: RunReport = {
      ...report,
      testsFailed: 0,
      testsHealed: 0,
      tests: [{ filename: 'e2e/a.spec.ts', passed: true, duration: 1000 }],
    };
    await postReport('mock-token', prContext, passingReport);
    const body = mockOctokit.rest.issues.createComment.mock.calls[0][0].body;
    expect(body).toContain('## ✅');
  });

  describe('zero-test runs say why', () => {
    const empty: RunReport = {
      ...report,
      testsGenerated: 0,
      testsPassed: 0,
      testsFailed: 0,
      testsHealed: 0,
      tests: [],
      committedFiles: [],
    };
    const bodyFor = async (r: RunReport) => {
      mockOctokit.rest.issues.listComments.mockResolvedValue({ data: [] });
      mockOctokit.rest.issues.createComment.mockResolvedValue({ data: { html_url: 'url' } });
      await postReport('mock-token', prContext, r);
      return mockOctokit.rest.issues.createComment.mock.calls[0][0].body as string;
    };

    it('shows the decline reason with a skipped status, not a green check', async () => {
      const body = await bodyFor({ ...empty, skippedReason: 'Only PostHog config changed.' });
      expect(body).toContain('## ⏭️ GreenCI E2E Test Report');
      expect(body).toContain(
        "Nothing to test in this diff.** Model's reason: `Only PostHog config changed.`"
      );
    });

    it('renders the model-supplied reason inert, on one line, without backticks escaping the span', async () => {
      const body = await bodyFor({
        ...empty,
        skippedReason: 'see ![x](https://evil/p.png)\n`@org/team`',
      });
      expect(body).toContain('`` see ![x](https://evil/p.png) `@org/team` ``');
    });

    it('does not show a green check when every generated test was rejected', async () => {
      const body = await bodyFor({
        ...empty,
        rejectedTests: [{ filename: 'a.spec.ts', reason: 'no expect()' }],
      });
      expect(body).toContain('## ⚠️ GreenCI E2E Test Report');
    });

    it('lists what each spec checks, as inert text', async () => {
      const body = await bodyFor({
        ...report,
        testDetails: {
          'e2e/a.spec.ts': {
            titles: ['adds a note and keeps it after reload', 'see `[x](https://evil) @org/team'],
            moreTitles: 2,
            replacedExisting: false,
          },
        },
      });
      expect(body).toContain(
        '- ✅ `e2e/a.spec.ts` (3.0s)\n  - `adds a note and keeps it after reload`\n  - ``see `[x](https://evil) @org/team``\n  - and 2 more\n'
      );
      expect(body).not.toContain('updated a spec file');
    });

    it('marks a spec that replaced a file already in the repo', async () => {
      const body = await bodyFor({
        ...report,
        testDetails: { 'e2e/b.spec.ts': { titles: [], moreTitles: 0, replacedExisting: true } },
      });
      expect(body).toContain(
        '- ✅ `e2e/b.spec.ts` (4.0s) ♻️ **updated a spec file that was already in the repo**\n'
      );
    });

    it('does not mark a failing rewrite, which never reaches the branch', async () => {
      const body = await bodyFor({
        ...report,
        testDetails: { 'e2e/c.spec.ts': { titles: [], moreTitles: 0, replacedExisting: true } },
      });
      expect(body).toContain('- ❌ `e2e/c.spec.ts` (3.0s)\n');
      expect(body).not.toContain('updated a spec file');
    });

    it('caps the titles listed across the comment', async () => {
      const tests = Array.from({ length: 15 }, (_, i) => ({
        filename: `e2e/s${i}.spec.ts`,
        passed: true,
        duration: 1000,
      }));
      const testDetails = Object.fromEntries(
        tests.map((t) => [
          t.filename,
          {
            titles: Array.from({ length: 10 }, (_, j) => `title ${j}`),
            moreTitles: 0,
            replacedExisting: false,
          },
        ])
      );
      const body = await bodyFor({ ...report, tests, testDetails });
      expect(body.match(/ {2}- `title \d`/g)).toHaveLength(100);
      expect(body).toContain('Test titles of the remaining specs are left out');
    });

    it('renders as before when there are no details', async () => {
      const body = await bodyFor(report);
      expect(body).toContain('- ✅ `e2e/a.spec.ts` (3.0s)\n- ✅ `e2e/b.spec.ts` (4.0s)\n');
    });

    it("shows a generation failure as a warning that is not the PR's fault", async () => {
      const body = await bodyFor({
        ...empty,
        generationError: 'the model returned no usable test code twice',
      });
      expect(body).toContain('## ⚠️ GreenCI E2E Test Report');
      expect(body).toContain('could not generate tests for this diff');
      expect(body).toContain('Your PR did not cause this');
    });
  });

  describe('existing suite section', () => {
    const bodyOf = async (r: RunReport) => {
      mockOctokit.rest.issues.listComments.mockResolvedValue({ data: [] });
      mockOctokit.rest.issues.createComment.mockResolvedValue({ data: { html_url: 'url' } });
      await postReport('mock-token', prContext, r);
      return mockOctokit.rest.issues.createComment.mock.calls[0][0].body as string;
    };
    const green: RunReport = {
      ...report,
      testsFailed: 0,
      testsPassed: 2,
      testsGenerated: 2,
      tests: report.tests.slice(0, 2),
    };

    it('lists failing committed specs with their error and folds the passing ones', async () => {
      const body = await bodyOf({
        ...green,
        existingSuite: {
          results: [
            { filename: 'login.spec.ts', passed: true, duration: 1000 },
            {
              filename: 'notes.spec.ts',
              passed: false,
              duration: 2000,
              error: 'locator not found',
            },
          ],
          passed: 1,
          failed: 1,
        },
      });
      expect(body).toContain('## ⚠️ GreenCI E2E Test Report');
      expect(body).toContain('| Existing Suite | ✅ 1 passed, ❌ 1 failed |');
      expect(body).toContain('### 🧪 Your Existing Suite');
      expect(body).toContain('- ❌ `notes.spec.ts` (2.0s)');
      expect(body).toContain('locator not found');
      expect(body).toContain('GreenCI did not change these specs');
      expect(body).toContain('<details><summary>Passing (1)</summary>\n\n- ✅ `login.spec.ts`');
    });

    it('shows a green report when nothing was generated and the suite passed', async () => {
      const body = await bodyOf({
        ...green,
        noTestableChanges: true,
        testsGenerated: 0,
        testsPassed: 0,
        tests: [],
        existingSuite: {
          results: [{ filename: 'login.spec.ts', passed: true, duration: 1000 }],
          passed: 1,
          failed: 0,
        },
      });
      expect(body).toContain('## ✅ GreenCI E2E Test Report');
      expect(body).not.toContain('GreenCI did not change these specs');
    });

    it('says so when there were no other committed specs', async () => {
      const body = await bodyOf({ ...green, existingSuite: { results: [], passed: 0, failed: 0 } });
      expect(body).toContain('No other committed specs were found');
      expect(body).not.toContain('| Existing Suite |');
    });
  });

  describe('existing suite limits', () => {
    const bodyOf = async (r: RunReport) => {
      mockOctokit.rest.issues.listComments.mockResolvedValue({ data: [] });
      mockOctokit.rest.issues.createComment.mockResolvedValue({ data: { html_url: 'url' } });
      await postReport('mock-token', prContext, r);
      return mockOctokit.rest.issues.createComment.mock.calls[0][0].body as string;
    };

    it('still warns when generation produced nothing and the suite ran', async () => {
      const body = await bodyOf({
        ...report,
        testsGenerated: 0,
        testsPassed: 0,
        testsFailed: 0,
        tests: [],
        existingSuite: { results: [], passed: 0, failed: 0 },
      });
      expect(body).toContain('## ⚠️ GreenCI E2E Test Report');
    });

    it('caps the failing list and the error blocks', async () => {
      const results = Array.from({ length: 150 }, (_, i) => ({
        filename: `e2e/s${i}.spec.ts`,
        passed: false,
        duration: 1000,
        error: 'boom',
      }));
      const body = await bodyOf({
        ...report,
        existingSuite: { results, passed: 0, failed: 150 },
      });
      expect(body.match(/- ❌ `e2e\/s\d+\.spec\.ts`/g)).toHaveLength(100);
      expect(body).toContain('and 50 more failing spec(s)');
      expect((body.match(/<summary>Error<\/summary>/g) ?? []).length).toBeLessThanOrEqual(21);
    });

    it('notes files the config does not collect', async () => {
      const body = await bodyOf({
        ...report,
        existingSuite: { results: [], passed: 0, failed: 0, notCollected: ['e2e/u.test.ts'] },
      });
      expect(body).toContain(
        '1 file(s) in the test directory have no tests your Playwright config runs'
      );
    });
  });

  describe('postComment', () => {
    it("updates the comment with its own marker, cut to fit, and leaves the other report's alone", async () => {
      mockOctokit.rest.issues.listComments.mockResolvedValue({
        data: [
          { id: 1, user: BOT, body: '<!-- greenci-report -->\nPR report' },
          { id: 2, user: BOT, body: '<!-- greenci-migration-report -->\nlast migration' },
        ],
      });
      mockOctokit.rest.issues.updateComment.mockResolvedValue({
        data: { html_url: 'https://github.com/comment/2' },
      });
      const long = Array.from({ length: 2000 }, (_, i) => `line ${i} ${'x'.repeat(40)}`).join('\n');

      const url = await postComment(
        'mock-token',
        prContext,
        `<!-- greenci-migration-report -->\n${long}`,
        '<!-- greenci-migration-report -->'
      );

      expect(url).toBe('https://github.com/comment/2');
      const sent = mockOctokit.rest.issues.updateComment.mock.calls.at(-1)[0];
      expect(sent.comment_id).toBe(2);
      expect(sent.body.length).toBeLessThanOrEqual(65_000);
      expect(sent.body).toContain("cut to fit GitHub's comment size limit");
    });

    it('looks for its comment on every page, not only the first (GC-373)', async () => {
      const { listComments, updateComment } = mockOctokit.rest.issues;
      updateComment.mockResolvedValue({ data: { html_url: 'u' } });
      await postComment('t', prContext, '<!-- m -->', '<!-- m -->');
      expect(mockOctokit.paginate).toHaveBeenLastCalledWith(
        listComments,
        expect.objectContaining({ issue_number: 42, per_page: 100 })
      );
    });
  });

  describe('fitComment', () => {
    it('leaves a normal body alone', () => {
      expect(fitComment('short')).toBe('short');
    });

    it('cuts a body over the GitHub limit at a line break and says so', () => {
      const body = Array.from({ length: 2000 }, (_, i) => `line ${i} ${'x'.repeat(40)}`).join('\n');
      const fitted = fitComment(body);
      expect(fitted.length).toBeLessThanOrEqual(65_000);
      expect(fitted).toContain("cut to fit GitHub's comment size limit");
      expect(fitted.startsWith('line 0 ')).toBe(true);
    });
  });
});
