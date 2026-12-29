import { ChangeContext, GeneratedTest, ILLMClient, ActionConfig } from '../src/types';

// Mock the test-runner module
jest.mock('../src/test-runner', () => ({
  // Mirror the real contract: writeTests returns the absolute paths it wrote,
  // which correspond to the tests it was given (mockTest is e2e/dashboard.spec.ts
  // under workDir '/tmp' with testDir 'e2e').
  writeTests: jest.fn().mockResolvedValue(['/tmp/e2e/dashboard.spec.ts']),
  runTests: jest
    .fn()
    .mockResolvedValue([{ filename: 'e2e/test.spec.ts', passed: true, duration: 100 }]),
  ensurePlaywright: jest.fn().mockResolvedValue(false),
  ensurePlaywrightConfig: jest.fn().mockReturnValue(null),
  ensureAuthSession: jest.fn().mockResolvedValue({ status: 'ok' }),
  appDownResults: jest.fn(),
  NO_TESTS_FOUND: jest.requireActual('../src/test-runner').NO_TESTS_FOUND,
}));

jest.mock('../src/self-healer', () => ({
  healFailedTests: jest
    .fn()
    .mockResolvedValue({ healed: [], results: [], suspectedBugs: [], authBlocked: [] }),
}));

// Fixtures below use placeholder code ('test code', 'fixed code'); the
// tautology lint would reject every one of them, so it is stubbed to accept
// here. assertion-lint.test.ts covers the lint itself; the rejection paths get
// their own cases in this file by overriding the stub.
jest.mock('../src/assertion-lint', () => ({
  ...jest.requireActual('../src/assertion-lint'),
  lintAssertions: jest.fn(() => ({ ok: true, total: 1, vacuous: [] })),
  rejectTautologies: jest.fn((tests: unknown[]) => ({ kept: tests, rejected: [] })),
}));
import { rejectTautologies } from '../src/assertion-lint';
import { generateAndRunTests, extractTestTitles, runExistingSuite } from '../src/test-generator';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { writeTests, runTests, ensureAuthSession, appDownResults } from '../src/test-runner';
import { healFailedTests } from '../src/self-healer';

// Mock @actions/core
jest.mock('@actions/core', () => ({
  info: jest.fn(),
  warning: jest.fn(),
  notice: jest.fn(),
  setFailed: jest.fn(),
  getInput: jest.fn(),
}));

describe('generateAndRunTests', () => {
  const mockConfig: ActionConfig = {
    apiKey: 'test-key',
    llmProvider: 'greenci',
    llmModel: '',
    awsRegion: 'us-east-1',
    testDir: 'e2e',
    baseUrl: 'http://localhost:3000',
    mode: 'generate',
    cypressDir: 'cypress/e2e',
    journeys: '',
    maxRetries: 2,
    autoCommit: true,
    sendPageSnapshot: true,
    greenCIApiUrl: 'https://api.greenci.ai',
  };

  const mockContext: ChangeContext = {
    routes: [{ path: '/dashboard', file: 'app/dashboard/page.tsx', isNew: true }],
    components: [],
    apiEndpoints: [],
    modifiedFiles: [
      { filename: 'app/dashboard/page.tsx', status: 'added', additions: 20, deletions: 0 },
    ],
    summary: '1 file(s) changed',
  };

  const mockTest: GeneratedTest = {
    filename: 'e2e/dashboard.spec.ts',
    code: 'test code',
    description: 'Dashboard test',
    confidence: 0.8,
  };

  const mockLLMClient: ILLMClient = {
    generateTests: jest.fn().mockResolvedValue({ tests: [mockTest] }),
    healTest: jest.fn().mockResolvedValue(mockTest),
  };

  it('should generate and run tests successfully', async () => {
    const report = await generateAndRunTests(mockContext, mockConfig, mockLLMClient, '/tmp');

    expect(mockLLMClient.generateTests).toHaveBeenCalledWith(mockContext, mockConfig);
    expect(report.testsGenerated).toBe(1);
    expect(report.testsPassed).toBe(1);
    expect(report.testsFailed).toBe(0);
  });

  it('hands over the code to commit: as generated, or as healed', async () => {
    const report = await generateAndRunTests(mockContext, mockConfig, mockLLMClient, '/tmp');
    expect(report.specCode).toEqual({ [mockTest.filename]: mockTest.code });
    const only = { ...mockConfig, mode: 'generate-only' as const };
    expect((await generateAndRunTests(mockContext, only, mockLLMClient, '/tmp')).specCode).toEqual({
      [mockTest.filename]: mockTest.code,
    });

    (runTests as jest.Mock).mockResolvedValueOnce([
      { filename: mockTest.filename, passed: false, duration: 5, error: 'boom' },
    ]);
    (healFailedTests as jest.Mock).mockResolvedValueOnce({
      healed: [{ ...mockTest, code: '// healed' }],
      results: [{ filename: mockTest.filename, passed: true, duration: 5 }],
      suspectedBugs: [],
      authBlocked: [],
    });
    const healed = await generateAndRunTests(mockContext, mockConfig, mockLLMClient, '/tmp');
    expect(healed.specCode).toEqual({ [mockTest.filename]: '// healed' });
  });

  // GC-120: with max-retries: 0 the healer was skipped altogether, and it is
  // the healer that hands failed results back. A run with a failing test
  // reported 0 failed.
  it('still counts and classifies failures when max-retries is 0', async () => {
    const { runTests } = jest.requireMock('../src/test-runner');
    const { healFailedTests } = jest.requireMock('../src/self-healer');
    const failed = { filename: mockTest.filename, passed: false, duration: 5, error: 'boom' };
    runTests.mockResolvedValueOnce([failed]);
    healFailedTests.mockResolvedValueOnce({
      healed: [],
      results: [failed],
      suspectedBugs: [],
      authBlocked: [],
    });

    const report = await generateAndRunTests(
      mockContext,
      { ...mockConfig, maxRetries: 0 },
      mockLLMClient,
      '/tmp'
    );

    expect(healFailedTests).toHaveBeenCalled();
    expect(report.testsFailed).toBe(1);
    expect(report.testsPassed).toBe(0);
  });

  // GC-119: sign-in found the app down. No spec runs; each test carries the reason.
  it('runs no spec when the sign-in setup found the app unreachable', async () => {
    const { runTests, ensureAuthSession, appDownResults } = jest.requireMock('../src/test-runner');
    const { healFailedTests } = jest.requireMock('../src/self-healer');
    const authed = {
      ...mockTest,
      code: "test.use({ storageState: 'playwright/.auth/user.json' });",
    };
    const down = {
      filename: authed.filename,
      passed: false,
      duration: 0,
      error: 'Nothing answered at http://localhost:3000',
      unreachable: 'http://localhost:3000',
    };
    (mockLLMClient.generateTests as jest.Mock).mockResolvedValueOnce({ tests: [authed] });
    ensureAuthSession.mockResolvedValueOnce({
      status: 'unreachable',
      origin: 'http://localhost:3000',
      output: 'x',
    });
    appDownResults.mockReturnValueOnce([down]);
    healFailedTests.mockResolvedValueOnce({
      healed: [],
      results: [down],
      suspectedBugs: [],
      authBlocked: [],
    });
    runTests.mockClear();

    const report = await generateAndRunTests(mockContext, mockConfig, mockLLMClient, '/tmp');

    expect(runTests).not.toHaveBeenCalled();
    expect(report.testsFailed).toBe(1);
  });

  // GC-089: PR runs renew the session like bootstrap does, heal reruns included.
  it('gives the run and the heal reruns one session renewal record after signing in', async () => {
    const { runTests, ensureAuthSession } = jest.requireMock('../src/test-runner');
    const { healFailedTests } = jest.requireMock('../src/self-healer');
    const authed = {
      ...mockTest,
      code: "test.use({ storageState: 'playwright/.auth/user.json' });",
    };
    runTests.mockResolvedValueOnce([
      { filename: authed.filename, passed: false, duration: 1, error: 'boom' },
    ]);
    const client: ILLMClient = {
      ...mockLLMClient,
      generateTests: jest.fn().mockResolvedValue({ tests: [authed] }),
    };
    await generateAndRunTests(mockContext, mockConfig, client, '/tmp');
    expect(ensureAuthSession).toHaveBeenCalledWith('/tmp', mockConfig);
    const session = runTests.mock.calls[runTests.mock.calls.length - 1][3];
    expect(session).toEqual({ rotates: false, stopped: false });
    expect(healFailedTests.mock.calls[healFailedTests.mock.calls.length - 1][6]).toBe(session);
  });

  it('drops tautological tests before writing and reports them', async () => {
    const hollow: GeneratedTest = {
      filename: 'e2e/hollow.spec.ts',
      code: 'expect(true).toBe(true)',
      description: '',
      confidence: 1,
    };
    const real: GeneratedTest = {
      filename: 'e2e/dashboard.spec.ts',
      code: 'real',
      description: '',
      confidence: 1,
    };
    (rejectTautologies as jest.Mock).mockReturnValueOnce({
      kept: [real],
      rejected: [{ filename: hollow.filename, reason: 'every assertion is unfalsifiable' }],
    });
    const client: ILLMClient = {
      generateTests: jest.fn().mockResolvedValue({ tests: [hollow, real] }),
      healTest: jest.fn(),
    };

    const report = await generateAndRunTests(mockContext, mockConfig, client, '/tmp');

    expect(rejectTautologies).toHaveBeenCalledWith([hollow, real]);
    expect(report.testsGenerated).toBe(1);
    expect(report.rejectedTests).toEqual([
      { filename: 'e2e/hollow.spec.ts', reason: 'every assertion is unfalsifiable' },
    ]);
  });

  it('should return empty report when no tests generated', async () => {
    const emptyClient: ILLMClient = {
      generateTests: jest.fn().mockResolvedValue({ tests: [] }),
      healTest: jest.fn(),
    };

    const report = await generateAndRunTests(mockContext, mockConfig, emptyClient, '/tmp');
    expect(report.testsGenerated).toBe(0);
    expect(report.tests).toHaveLength(0);
  });

  it('carries a declined diff into the report as skippedReason', async () => {
    const client: ILLMClient = {
      generateTests: jest
        .fn()
        .mockResolvedValue({ tests: [], skippedReason: 'Only PostHog config changed.' }),
      healTest: jest.fn(),
    };
    const report = await generateAndRunTests(mockContext, mockConfig, client, '/tmp');
    expect(report.testsGenerated).toBe(0);
    expect(report.skippedReason).toBe('Only PostHog config changed.');
    expect(report.generationError).toBeUndefined();
  });

  it('carries a failed generation into the report as generationError', async () => {
    const client: ILLMClient = {
      generateTests: jest.fn().mockResolvedValue({
        tests: [],
        generationError: 'the model returned no usable test code twice',
      }),
      healTest: jest.fn(),
    };
    const report = await generateAndRunTests(mockContext, mockConfig, client, '/tmp');
    expect(report.generationError).toBe('the model returned no usable test code twice');
  });

  it('caps the existing-tests context, specs that open a changed route first', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'greenci-ctx-'));
    try {
      fs.mkdirSync(path.join(dir, 'e2e'));
      for (let i = 0; i < 8; i++) {
        fs.writeFileSync(path.join(dir, 'e2e', `s${i}.spec.ts`), 'x'.repeat(45_000));
      }
      fs.writeFileSync(
        path.join(dir, 'e2e', 'z-dashboard.spec.ts'),
        "await page.goto('/dashboard');" + 'x'.repeat(45_000)
      );
      const client: ILLMClient = {
        generateTests: jest.fn().mockResolvedValue({ tests: [] }),
        healTest: jest.fn(),
      };
      await generateAndRunTests(mockContext, mockConfig, client, dir);
      const sent = (client.generateTests as jest.Mock).mock.calls[0][0].existingTests as string[];
      expect(sent.join('').length).toBeLessThanOrEqual(250_000);
      expect(sent[0]).toContain('// filename: z-dashboard.spec.ts');
      expect(sent.length).toBeLessThan(9);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('test details for the PR comment', () => {
    let workDir: string;
    beforeEach(() => {
      workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'greenci-details-'));
      fs.mkdirSync(path.join(workDir, 'e2e'));
    });
    afterEach(() => fs.rmSync(workDir, { recursive: true, force: true }));

    const spec = (filename: string, code: string): GeneratedTest => ({
      filename,
      code,
      description: '',
      confidence: 0.8,
    });
    const client = (tests: GeneratedTest[]): ILLMClient => ({
      generateTests: jest.fn().mockResolvedValue({ tests }),
      healTest: jest.fn(),
    });

    it('records titles and which specs replaced a committed file', async () => {
      fs.writeFileSync(path.join(workDir, 'e2e', 'old.spec.ts'), '// committed by a person');
      const tests = [
        spec('old.spec.ts', "test('keeps the old flow working', async () => {});"),
        spec('new.spec.ts', "test('adds a note', async () => {});"),
      ];
      (writeTests as jest.Mock).mockImplementationOnce(async (ts: GeneratedTest[]) =>
        ts.map((t) => {
          const file = path.join(workDir, 'e2e', t.filename);
          fs.writeFileSync(file, t.code);
          return file;
        })
      );
      (runTests as jest.Mock).mockResolvedValueOnce([
        { filename: 'old.spec.ts', passed: true, duration: 1 },
        { filename: 'new.spec.ts', passed: true, duration: 1 },
      ]);

      const report = await generateAndRunTests(mockContext, mockConfig, client(tests), workDir);

      expect(report.testDetails).toEqual({
        'old.spec.ts': {
          titles: ['keeps the old flow working'],
          moreTitles: 0,
          replacedExisting: true,
        },
        'new.spec.ts': { titles: ['adds a note'], moreTitles: 0, replacedExisting: false },
      });
    });

    it('describes the healed version of a spec', async () => {
      const tests = [spec('a.spec.ts', "test('first try', async () => {});")];
      const file = path.join(workDir, 'e2e', 'a.spec.ts');
      (writeTests as jest.Mock).mockImplementationOnce(async (ts: GeneratedTest[]) => {
        fs.writeFileSync(file, ts[0].code);
        return [file];
      });
      (runTests as jest.Mock).mockResolvedValueOnce([
        { filename: 'a.spec.ts', passed: false, duration: 1, error: 'x' },
      ]);
      // The healer writes each attempt to disk; the comment describes that file.
      (healFailedTests as jest.Mock).mockImplementationOnce(async () => {
        fs.writeFileSync(file, "test('healed title', async () => {});");
        return {
          healed: [spec('a.spec.ts', "test('healed title', async () => {});")],
          results: [{ filename: 'a.spec.ts', passed: true, duration: 1 }],
          suspectedBugs: [],
          authBlocked: [],
        };
      });

      const report = await generateAndRunTests(mockContext, mockConfig, client(tests), workDir);

      expect(report.testDetails?.['a.spec.ts'].titles).toEqual(['healed title']);
    });
  });
});

describe('extractTestTitles', () => {
  it('reads test() and its modifiers, not describe, use or step', () => {
    const code = `
      test.describe('Notes', () => {
        test.use({ storageState: 'x' });
        test('adds a note', async ({ page }) => {
          await test.step('open', async () => {});
        });
        test.skip("skips \\"quoted\\" one", async () => {});
        test.fixme(\`template title\`, async () => {});
      });`;
    expect(extractTestTitles(code)).toEqual({
      titles: ['adds a note', 'skips "quoted" one', 'template title'],
      moreTitles: 0,
    });
  });

  it('skips titles built at runtime', () => {
    expect(
      extractTestTitles('test(`opens ${name}`, () => {}); test(name, () => {});').titles
    ).toEqual([]);
  });

  it('caps the count and the length', () => {
    const code = Array.from(
      { length: 12 },
      (_, i) => `test('t${i} ${'x'.repeat(200)}', () => {});`
    ).join('\n');
    const { titles, moreTitles } = extractTestTitles(code);
    expect(titles).toHaveLength(10);
    expect(moreTitles).toBe(2);
    expect(titles[0].length).toBe(120);
    expect(titles[0].endsWith('…')).toBe(true);
  });

  it('ignores RegExp.test calls and commented-out tests', () => {
    const code = [
      "test('real one', async () => { expect(/^\\d+$/.test('123')).toBe(true); });",
      "// test('old flow', async () => {});",
      "/* test('older flow', async () => {}); */",
    ].join('\n');
    expect(extractTestTitles(code).titles).toEqual(['real one']);
  });

  it('decodes escapes the way the title reads', () => {
    expect(
      extractTestTitles("test('line1\\nline2 caf\\u00e9 \\u{1F600}', () => {});").titles
    ).toEqual(['line1 line2 café 😀']);
  });
});

describe('runExistingSuite', () => {
  const config = {
    testDir: 'e2e',
    baseUrl: 'http://localhost:3000',
    maxRetries: 2,
  } as ActionConfig;
  let workDir: string;
  beforeEach(() => {
    jest.clearAllMocks();
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'greenci-suite-'));
    fs.mkdirSync(path.join(workDir, 'e2e', 'sub'), { recursive: true });
    fs.writeFileSync(path.join(workDir, 'e2e', 'login.spec.ts'), "test('login', () => {});");
    fs.writeFileSync(path.join(workDir, 'e2e', 'sub', 'notes.spec.ts'), "test('notes', () => {});");
    fs.writeFileSync(path.join(workDir, 'e2e', 'generated.spec.ts'), "test('new', () => {});");
  });
  afterEach(() => fs.rmSync(workDir, { recursive: true, force: true }));

  it('runs the committed specs this run did not write and counts them', async () => {
    (runTests as jest.Mock).mockResolvedValueOnce([
      { filename: 'e2e/login.spec.ts', passed: true, duration: 1 },
      { filename: 'e2e/sub/notes.spec.ts', passed: false, duration: 1, error: 'x' },
    ]);

    const suite = await runExistingSuite(config, workDir, ['generated.spec.ts']);

    const ran = (runTests as jest.Mock).mock.calls[0][0].map((t: GeneratedTest) => t.filename);
    expect(ran).toEqual(['e2e/login.spec.ts', 'e2e/sub/notes.spec.ts']);
    expect(suite).toMatchObject({ passed: 1, failed: 1 });
    expect(ensureAuthSession).not.toHaveBeenCalled();
  });

  it('signs in first when a committed spec loads the saved session', async () => {
    fs.writeFileSync(
      path.join(workDir, 'e2e', 'login.spec.ts'),
      "test.use({ storageState: 'playwright/.auth/user.json' }); test('x', () => {});"
    );
    (ensureAuthSession as jest.Mock).mockResolvedValueOnce({ status: 'ok' });
    (runTests as jest.Mock).mockResolvedValueOnce([]);

    await runExistingSuite(config, workDir, ['generated.spec.ts']);

    expect(ensureAuthSession).toHaveBeenCalledTimes(1);
    expect((runTests as jest.Mock).mock.calls[0][3]).toEqual({ rotates: false, stopped: false });
  });

  it('runs nothing when the sign-in found the app down', async () => {
    fs.writeFileSync(
      path.join(workDir, 'e2e', 'login.spec.ts'),
      "test.use({ storageState: 'playwright/.auth/user.json' }); test('x', () => {});"
    );
    const auth = { status: 'unreachable', origin: 'http://localhost:3000', output: 'refused' };
    (ensureAuthSession as jest.Mock).mockResolvedValueOnce(auth);
    (appDownResults as jest.Mock).mockReturnValueOnce([
      {
        filename: 'login.spec.ts',
        passed: false,
        duration: 0,
        unreachable: 'http://localhost:3000',
      },
      { filename: path.join('sub', 'notes.spec.ts'), passed: false, duration: 0 },
    ]);

    const suite = await runExistingSuite(config, workDir, ['generated.spec.ts']);

    expect(runTests).not.toHaveBeenCalled();
    expect(suite.failed).toBe(2);
  });

  it('returns an empty report when every spec was written by this run', async () => {
    const suite = await runExistingSuite(config, workDir, [
      'login.spec.ts',
      'sub/notes.spec.ts',
      'generated.spec.ts',
    ]);
    expect(runTests).not.toHaveBeenCalled();
    expect(suite).toEqual({ results: [], passed: 0, failed: 0 });
  });

  it('does not count files the repo config does not collect', async () => {
    (runTests as jest.Mock).mockResolvedValueOnce([
      { filename: 'e2e/login.spec.ts', passed: true, duration: 1 },
      {
        filename: 'e2e/sub/notes.spec.ts',
        passed: false,
        duration: 1,
        error: 'Error: No tests found.\nMake sure that arguments are regular expressions',
      },
    ]);
    const suite = await runExistingSuite(config, workDir, ['generated.spec.ts']);
    expect(suite).toEqual({
      results: [{ filename: 'e2e/login.spec.ts', passed: true, duration: 1 }],
      passed: 1,
      failed: 0,
      notCollected: ['e2e/sub/notes.spec.ts'],
    });
  });

  it('runs a nested folder named like the test dir as itself', async () => {
    fs.mkdirSync(path.join(workDir, 'e2e', 'e2e'));
    fs.writeFileSync(path.join(workDir, 'e2e', 'e2e', 'deep.spec.ts'), "test('deep', () => {});");
    (runTests as jest.Mock).mockResolvedValueOnce([]);
    await runExistingSuite(config, workDir, ['generated.spec.ts']);
    const ran = (runTests as jest.Mock).mock.calls[0][0].map((t: GeneratedTest) => t.filename);
    expect(ran).toContain('e2e/e2e/deep.spec.ts');
  });

  it('reuses the sign-in of the generated run', async () => {
    fs.writeFileSync(
      path.join(workDir, 'e2e', 'login.spec.ts'),
      "test.use({ storageState: 'playwright/.auth/user.json' }); test('x', () => {});"
    );
    const session = { rotates: true, stopped: false };
    (runTests as jest.Mock).mockResolvedValueOnce([]);
    await runExistingSuite(config, workDir, ['generated.spec.ts'], {
      auth: { status: 'ok' },
      session,
    });
    expect(ensureAuthSession).not.toHaveBeenCalled();
    expect((runTests as jest.Mock).mock.calls[0][3]).toBe(session);
  });
});
