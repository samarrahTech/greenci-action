import * as core from '@actions/core';
import { healFailedTests } from '../src/self-healer';
import { ActionConfig, ChangeContext, GeneratedTest, ILLMClient, TestResult } from '../src/types';
import * as testRunner from '../src/test-runner';

jest.mock('@actions/core');
jest.mock('../src/test-runner');
// Fixtures below use placeholder code ('test code', 'fixed code'); the
// tautology lint would reject every one of them, so it is stubbed to accept
// here. assertion-lint.test.ts covers the lint itself; the rejection paths get
// their own cases in this file by overriding the stub.
jest.mock('../src/assertion-lint', () => ({
  ...jest.requireActual('../src/assertion-lint'),
  lintAssertions: jest.fn(() => ({ ok: true, total: 1, vacuous: [] })),
  rejectTautologies: jest.fn((tests: unknown[]) => ({ kept: tests, rejected: [] })),
}));
import { lintAssertions } from '../src/assertion-lint';

const mockConfig: ActionConfig = {
  apiKey: 'mock-key',
  llmProvider: 'greenci',
  llmModel: '',
  awsRegion: 'us-east-1',
  testDir: 'e2e',
  baseUrl: 'http://localhost:3000',
  maxRetries: 2,
  autoCommit: true,
  sendPageSnapshot: true,
  greenCIApiUrl: 'https://api.greenci.ai',
  mode: 'generate',
  cypressDir: 'cypress/e2e',
  journeys: '',
};

const mockContext: ChangeContext = {
  routes: [],
  components: [],
  apiEndpoints: [],
  modifiedFiles: [],
  summary: '',
};

const failedTest: GeneratedTest = {
  filename: 'e2e/failing.spec.ts',
  code: 'broken code',
  description: 'failing test',
  confidence: 0.5,
};

const failedResult: TestResult = {
  filename: 'e2e/failing.spec.ts',
  passed: false,
  duration: 1000,
  error: 'Element not found',
};

describe('healFailedTests', () => {
  let mockLLMClient: ILLMClient;

  beforeEach(() => {
    jest.clearAllMocks();
    mockLLMClient = {
      generateTests: jest.fn(),
      healTest: jest.fn(),
    };
    (testRunner.writeTests as jest.Mock).mockImplementation(async (tests: GeneratedTest[]) =>
      tests.map((t) => `/work/${t.filename}`)
    );
  });

  it('stops when the healed test cannot be written, and does not count the old file as healed', async () => {
    (testRunner.writeTests as jest.Mock).mockResolvedValue([]);
    (mockLLMClient.healTest as jest.Mock).mockResolvedValue({ ...failedTest, code: 'fixed code' });
    (testRunner.runTests as jest.Mock).mockResolvedValue([{ ...failedResult, passed: true }]);

    const { healed, results, attempts } = await healFailedTests(
      [{ test: failedTest, result: failedResult }],
      mockContext,
      { ...mockConfig, maxRetries: 3 },
      mockLLMClient,
      '/work'
    );

    expect(healed).toEqual([]);
    expect(results).toEqual([failedResult]);
    expect(attempts).toEqual([1]);
    expect(testRunner.runTests).not.toHaveBeenCalled();
    expect(mockLLMClient.healTest).toHaveBeenCalledTimes(1);
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('could not be written'));
    expect(core.warning).not.toHaveBeenCalledWith(expect.stringContaining('could not be healed'));
  });

  it('puts back the version the reported result ran when a rerun throws', async () => {
    const first = { ...failedTest, code: 'first rewrite' };
    const second = { ...failedTest, code: 'second rewrite' };
    (mockLLMClient.healTest as jest.Mock)
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(second);
    const firstResult = { ...failedResult, error: 'still not found' };
    (testRunner.runTests as jest.Mock)
      .mockResolvedValueOnce([firstResult])
      .mockRejectedValueOnce(new Error('runner crashed'));

    const { healed, results } = await healFailedTests(
      [{ test: failedTest, result: failedResult }],
      mockContext,
      { ...mockConfig, maxRetries: 2 },
      mockLLMClient,
      '/work'
    );

    expect(healed).toEqual([]);
    expect(results[0].error).toBe('still not found');
    const writes = (testRunner.writeTests as jest.Mock).mock.calls.map((c) => c[0][0].code);
    expect(writes).toEqual(['first rewrite', 'second rewrite', 'first rewrite']);
  });

  it('should heal a test on first attempt', async () => {
    const healedTest = { ...failedTest, code: 'fixed code' };
    (mockLLMClient.healTest as jest.Mock).mockResolvedValue(healedTest);
    (testRunner.runTests as jest.Mock).mockResolvedValue([{ ...failedResult, passed: true }]);

    const { healed, results } = await healFailedTests(
      [{ test: failedTest, result: failedResult }],
      mockContext,
      mockConfig,
      mockLLMClient,
      '/work'
    );

    expect(healed).toHaveLength(1);
    expect(results[0].passed).toBe(true);
    expect(mockLLMClient.healTest).toHaveBeenCalledTimes(1);
  });

  it('rejects a heal that strips every falsifiable assertion and tells the next attempt why', async () => {
    const hollow = { ...failedTest, code: 'expect(page).toHaveURL(/.*/)' };
    const real = { ...failedTest, code: 'await expect(page.getByText("Saved")).toBeVisible()' };
    (lintAssertions as jest.Mock)
      .mockReturnValueOnce({
        ok: false,
        total: 1,
        vacuous: [],
        reason: 'every assertion is unfalsifiable',
      })
      .mockReturnValueOnce({ ok: true, total: 1, vacuous: [] });
    (mockLLMClient.healTest as jest.Mock).mockResolvedValueOnce(hollow).mockResolvedValueOnce(real);
    (testRunner.runTests as jest.Mock).mockResolvedValue([{ ...failedResult, passed: true }]);

    const { healed, results } = await healFailedTests(
      [{ test: failedTest, result: failedResult }],
      mockContext,
      { ...mockConfig, maxRetries: 2 },
      mockLLMClient,
      '/work'
    );

    // The hollow heal never reached disk or the runner.
    expect(testRunner.writeTests).toHaveBeenCalledTimes(1);
    expect(testRunner.writeTests).toHaveBeenCalledWith(
      [real],
      '/work',
      mockConfig.testDir,
      undefined
    );
    expect(testRunner.runTests).toHaveBeenCalledTimes(1);
    // The second heal request carried the rejection reason.
    const secondRequest = (mockLLMClient.healTest as jest.Mock).mock.calls[1][0];
    expect(secondRequest.attempt).toBe(2);
    expect(secondRequest.test).toBe(failedTest);
    expect(secondRequest.error).toMatch(
      /GreenCI rejected the previous fix because every assertion is unfalsifiable/
    );
    expect(healed).toEqual([real]);
    expect(results[0].passed).toBe(true);
  });

  it('sends the healer the page each failing run reached, apart from the error (GC-092)', async () => {
    const firstPage = '- textbox "Vendor" [ref=e5]';
    const secondPage = '- spinbutton "Amount" [ref=e7]';
    (mockLLMClient.healTest as jest.Mock).mockResolvedValue({
      ...failedTest,
      code: 'still broken',
    });
    (testRunner.runTests as jest.Mock).mockResolvedValue([
      {
        ...failedResult,
        error: "Timeout waiting for getByLabel('Amount')",
        pageSnapshot: secondPage,
      },
    ]);

    await healFailedTests(
      [{ test: failedTest, result: { ...failedResult, pageSnapshot: firstPage } }],
      mockContext,
      { ...mockConfig, maxRetries: 2 },
      mockLLMClient,
      '/work'
    );

    const [first, second] = (mockLLMClient.healTest as jest.Mock).mock.calls.map((c) => c[0]);
    expect(first.error).toBe('Element not found');
    expect(first.pageSnapshot).toBe(firstPage);
    expect(second.error).toBe("Timeout waiting for getByLabel('Amount')");
    expect(second.pageSnapshot).toBe(secondPage);
  });

  it('keeps the last page when a rerun broke before any page loaded', async () => {
    (mockLLMClient.healTest as jest.Mock).mockResolvedValue({
      ...failedTest,
      code: 'still broken',
    });
    (testRunner.runTests as jest.Mock).mockResolvedValue([
      { ...failedResult, error: 'SyntaxError' },
    ]);

    await healFailedTests(
      [{ test: failedTest, result: { ...failedResult, pageSnapshot: '- textbox "Vendor"' } }],
      mockContext,
      { ...mockConfig, maxRetries: 2 },
      mockLLMClient,
      '/work'
    );

    const second = (mockLLMClient.healTest as jest.Mock).mock.calls[1][0];
    expect(second.error).toBe('SyntaxError');
    expect(second.pageSnapshot).toBe('- textbox "Vendor"');
  });

  it('should retry up to maxRetries', async () => {
    const healedTest = { ...failedTest, code: 'still broken' };
    (mockLLMClient.healTest as jest.Mock).mockResolvedValue(healedTest);
    (testRunner.runTests as jest.Mock).mockResolvedValue([{ ...failedResult, passed: false }]);

    const { healed } = await healFailedTests(
      [{ test: failedTest, result: failedResult }],
      mockContext,
      mockConfig,
      mockLLMClient,
      '/work'
    );

    expect(healed).toHaveLength(0);
    expect(mockLLMClient.healTest).toHaveBeenCalledTimes(2); // maxRetries = 2
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('could not be healed'));
  });

  it('should heal on second attempt', async () => {
    const healedTest = { ...failedTest, code: 'fixed on 2nd' };
    (mockLLMClient.healTest as jest.Mock).mockResolvedValue(healedTest);
    (testRunner.runTests as jest.Mock)
      .mockResolvedValueOnce([{ ...failedResult, passed: false }])
      .mockResolvedValueOnce([{ ...failedResult, passed: true }]);

    const { healed } = await healFailedTests(
      [{ test: failedTest, result: failedResult }],
      mockContext,
      mockConfig,
      mockLLMClient,
      '/work'
    );

    expect(healed).toHaveLength(1);
    expect(mockLLMClient.healTest).toHaveBeenCalledTimes(2);
  });

  it('should handle healTest throwing an error', async () => {
    (mockLLMClient.healTest as jest.Mock).mockRejectedValue(new Error('LLM error'));

    const { healed } = await healFailedTests(
      [{ test: failedTest, result: failedResult }],
      mockContext,
      mockConfig,
      mockLLMClient,
      '/work'
    );

    expect(healed).toHaveLength(0);
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('Self-healing attempt'));
  });

  it('should not heal and should flag a suspected app bug instead', async () => {
    const suspectedTest: GeneratedTest = {
      ...failedTest,
      code: failedTest.code,
      verdict: {
        classification: 'app-bug-suspected',
        confidence: 0.9,
        reasoning: 'page returns 500',
      },
    };
    (mockLLMClient.healTest as jest.Mock).mockResolvedValue(suspectedTest);

    const { healed, results, suspectedBugs } = await healFailedTests(
      [{ test: failedTest, result: failedResult }],
      mockContext,
      mockConfig,
      mockLLMClient,
      '/work'
    );

    expect(healed).toHaveLength(0);
    expect(suspectedBugs).toEqual([
      {
        filename: 'e2e/failing.spec.ts',
        reasoning: 'page returns 500',
        error: 'Element not found',
      },
    ]);
    // The failing result is kept, no further heal attempts, nothing written/run
    expect(results[0].passed).toBe(false);
    expect(mockLLMClient.healTest).toHaveBeenCalledTimes(1);
    expect(testRunner.writeTests).not.toHaveBeenCalled();
    expect(testRunner.runTests).not.toHaveBeenCalled();
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('possible app regression'));
  });

  it('should heal normally when verdict is test-issue', async () => {
    const healedTest: GeneratedTest = {
      ...failedTest,
      code: 'fixed code',
      verdict: {
        classification: 'test-issue',
        confidence: 0.9,
        reasoning: 'strict mode violation',
      },
    };
    (mockLLMClient.healTest as jest.Mock).mockResolvedValue(healedTest);
    (testRunner.runTests as jest.Mock).mockResolvedValue([{ ...failedResult, passed: true }]);

    const { healed, suspectedBugs } = await healFailedTests(
      [{ test: failedTest, result: failedResult }],
      mockContext,
      mockConfig,
      mockLLMClient,
      '/work'
    );

    expect(healed).toHaveLength(1);
    expect(healed[0].verdict?.reasoning).toBe('strict mode violation');
    expect(suspectedBugs).toHaveLength(0);
  });

  it('should handle multiple failed tests', async () => {
    const test2: GeneratedTest = { ...failedTest, filename: 'e2e/other.spec.ts' };
    const result2: TestResult = { ...failedResult, filename: 'e2e/other.spec.ts' };

    (mockLLMClient.healTest as jest.Mock).mockResolvedValue({ ...failedTest, code: 'fixed' });
    (testRunner.runTests as jest.Mock).mockResolvedValue([
      { passed: true, filename: 'x', duration: 100 },
    ]);

    const { healed } = await healFailedTests(
      [
        { test: failedTest, result: failedResult },
        { test: test2, result: result2 },
      ],
      mockContext,
      mockConfig,
      mockLLMClient,
      '/work'
    );

    expect(healed).toHaveLength(2);
  });

  it('counts the heal requests per failure, in input order, next to its result', async () => {
    const test2 = { ...failedTest, filename: 'e2e/second.spec.ts' };
    const result2 = { ...failedResult, filename: 'e2e/second.spec.ts' };
    const authed = { ...failedTest, filename: 'e2e/authed.spec.ts' };
    const authedResult = {
      ...failedResult,
      filename: 'e2e/authed.spec.ts',
      error: "ENOENT: no such file or directory, open 'playwright/.auth/user.json'",
    };
    (mockLLMClient.healTest as jest.Mock).mockResolvedValue({ ...failedTest, code: 'fix' });
    (testRunner.runTests as jest.Mock)
      .mockResolvedValueOnce([{ ...failedResult, error: 'again' }])
      .mockResolvedValueOnce([{ ...failedResult, passed: true }])
      .mockResolvedValueOnce([{ ...result2, passed: true }]);

    const { results, attempts } = await healFailedTests(
      [
        { test: failedTest, result: failedResult },
        { test: authed, result: authedResult },
        { test: test2, result: result2 },
      ],
      mockContext,
      mockConfig,
      mockLLMClient,
      '/work'
    );

    expect(attempts).toEqual([2, 0, 1]);
    expect(results.map((r) => r.filename)).toEqual([
      'e2e/failing.spec.ts',
      'e2e/authed.spec.ts',
      'e2e/second.spec.ts',
    ]);
  });
});

// GC-044: the classifier must consult the credentials so the PR gives the
// right instructions (TME-web run 40006504031 told the owner to add secrets
// that were already set).
describe('healFailedTests — auth classification uses the credentials', () => {
  const enoentResult: TestResult = {
    filename: 'e2e/expenses-page-authenticated.spec.ts',
    passed: false,
    duration: 1,
    error:
      "Error reading storage state from playwright/.auth/user.json:\nENOENT: no such file or directory, open 'playwright/.auth/user.json'",
  };
  const authedTest: GeneratedTest = {
    filename: 'e2e/expenses-page-authenticated.spec.ts',
    code: "test.use({ storageState: 'playwright/.auth/user.json' })",
    description: '',
    confidence: 1,
  };
  const llm = { healTest: jest.fn() } as unknown as ILLMClient;

  const withEnv = async (env: Record<string, string | undefined>, fn: () => Promise<void>) => {
    const restore = { ...process.env };
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      await fn();
    } finally {
      process.env = restore;
    }
  };

  beforeEach(() => jest.clearAllMocks());

  it('is missing-session when the secrets are absent', async () => {
    await withEnv({ TEST_USER_EMAIL: undefined, TEST_USER_PASSWORD: undefined }, async () => {
      const out = await healFailedTests(
        [{ test: authedTest, result: enoentResult }],
        mockContext,
        mockConfig,
        llm,
        '/work'
      );
      expect(out.authBlocked).toEqual([expect.objectContaining({ kind: 'missing-session' })]);
      expect(llm.healTest).not.toHaveBeenCalled();
    });
  });

  it('is setup-not-run when the secrets are present, and still never heals', async () => {
    await withEnv({ TEST_USER_EMAIL: 'qa@example.com', TEST_USER_PASSWORD: 'pw' }, async () => {
      const out = await healFailedTests(
        [{ test: authedTest, result: enoentResult }],
        mockContext,
        mockConfig,
        llm,
        '/work'
      );
      expect(out.authBlocked).toEqual([expect.objectContaining({ kind: 'setup-not-run' })]);
      expect(llm.healTest).not.toHaveBeenCalled();
      expect(out.healed).toEqual([]);
    });
  });
});

// GC-111: on greenci-landing the app address was wrong, every spec died in
// page.goto with ERR_CONNECTION_REFUSED, and two heal calls per spec were
// spent rewriting a test that had nothing wrong with it.
describe('app unreachable', () => {
  const { unreachableOrigin, unreachableResult } = jest.requireActual('../src/unreachable');
  const refused =
    'Error: page.goto: net::ERR_CONNECTION_REFUSED at http://localhost:3000/changelog\nCall log:\n  - navigating to "http://localhost:3000/changelog"';
  const test: GeneratedTest = {
    filename: 'changelog.spec.ts',
    code: "await page.goto('/changelog');",
    description: 'd',
  } as GeneratedTest;
  const failed = (error: string): TestResult => ({
    filename: 'changelog.spec.ts',
    passed: false,
    duration: 1,
    error,
  });

  beforeEach(() => jest.clearAllMocks());

  it('does not call the healer and names the address that did not answer', async () => {
    const healTest = jest.fn();
    // config.baseUrl is a different port on purpose: the report must name the
    // address the navigation used, not the input's default.
    const config = { ...mockConfig, baseUrl: 'http://localhost:9999' };

    const outcome = await healFailedTests(
      [{ test, result: failed(refused) }],
      mockContext,
      config,
      { healTest } as unknown as ILLMClient,
      '/work'
    );

    expect(healTest).not.toHaveBeenCalled();
    expect(outcome.healed).toHaveLength(0);
    expect(outcome.results[0].passed).toBe(false);
    expect(outcome.results[0].error).toContain('Nothing answered at http://localhost:3000,');
    expect(outcome.results[0].error).not.toContain('9999');
    expect(outcome.results[0].error).toContain('ERR_CONNECTION_REFUSED');
  });

  it('passes through a result the sign-in setup already marked, without a second message', async () => {
    const healTest = jest.fn();
    const marked = unreachableResult(failed(refused), 'http://localhost:3000');

    const outcome = await healFailedTests(
      [{ test, result: marked }],
      mockContext,
      mockConfig,
      { healTest } as unknown as ILLMClient,
      '/work'
    );

    expect(healTest).not.toHaveBeenCalled();
    expect(outcome.results[0]).toBe(marked);
    expect(outcome.results[0].error!.match(/Nothing answered at/g)).toHaveLength(1);
    expect(outcome.authBlocked).toHaveLength(0);
  });

  // GC-120: with max-retries 0 the healer is still what hands a failure back.
  it('returns the failed result untouched, with no heal call, when max-retries is 0', async () => {
    const healTest = jest.fn();
    const result = failed('Error: expect(locator).toBeVisible() failed');

    const outcome = await healFailedTests(
      [{ test, result }],
      mockContext,
      { ...mockConfig, maxRetries: 0 },
      { healTest } as unknown as ILLMClient,
      '/work'
    );

    expect(healTest).not.toHaveBeenCalled();
    expect(outcome.results).toEqual([result]);
  });

  it('stops healing when the app goes away on a rerun', async () => {
    const healTest = jest
      .fn()
      .mockResolvedValue({ ...test, code: "await page.goto('/changelog'); // fixed" });
    (testRunner.runTests as jest.Mock).mockResolvedValue([failed(refused)]);

    const outcome = await healFailedTests(
      [{ test, result: failed('Error: expect(locator).toBeVisible() failed') }],
      mockContext,
      mockConfig,
      { healTest } as unknown as ILLMClient,
      '/work'
    );

    expect(healTest).toHaveBeenCalledTimes(1);
    expect(outcome.results[0].error).toContain('Nothing answered at http://localhost:3000');
  });

  it.each([
    ['connection refused on goto', refused, '', 'http://localhost:3000'],
    [
      'DNS failure on goto',
      'Error: page.goto: net::ERR_NAME_NOT_RESOLVED at https://nope.example/x',
      '',
      'https://nope.example',
    ],
    [
      'Firefox wording, URL from the call log',
      'Error: page.goto: NS_ERROR_CONNECTION_REFUSED\nCall log:\n  - navigating to "http://localhost:3000/", waiting until "load"',
      '',
      'http://localhost:3000',
    ],
    ['a locator timeout', 'Error: expect(locator).toBeVisible() failed', '', null],
    [
      'a refused request that was not the navigation',
      'Error: apiRequestContext.get: connect ECONNREFUSED 127.0.0.1:4000',
      '',
      null,
    ],
    [
      'a code-frame goto next to an unrelated network error',
      "  5 |   await page.goto('/');\nError: page.reload: net::ERR_CONNECTION_REFUSED at http://localhost:3000/",
      '',
      null,
    ],
    [
      'an HTTP error page',
      'Error: page.goto: net::ERR_HTTP_RESPONSE_CODE_FAILURE at http://localhost:3000/x',
      '',
      null,
    ],
    [
      'another test in the file reached a page',
      `${refused}\n\nError: expect(locator).toBeVisible() failed`,
      '',
      null,
    ],
    [
      'the spec hard-codes that address itself',
      refused,
      "await page.goto('http://localhost:3000/changelog');",
      null,
    ],
    ['no error text', undefined, '', null],
  ])('%s', (_name, error, code, expected) => {
    expect(unreachableOrigin(error, code)).toBe(expected);
  });
});
