import * as core from '@actions/core';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runConvertedSpecs } from '../src/migration-verifier';
import {
  ensurePlaywright,
  ensureAuthSession,
  runTests,
  writeTests,
  appDownResults,
} from '../src/test-runner';
import {
  ActionConfig,
  GeneratedTest,
  ILLMClient,
  MigrationReport,
  MigrationResult,
} from '../src/types';

jest.mock('@actions/core');
jest.mock('../src/test-runner');
// The real self-healer runs (it is the path under test); fixtures use
// placeholder code the tautology lint would reject, so the lint accepts here.
jest.mock('../src/assertion-lint', () => ({
  ...jest.requireActual('../src/assertion-lint'),
  lintAssertions: jest.fn(() => ({ ok: true, total: 1, vacuous: [] })),
}));

const config = {
  testDir: 'e2e',
  baseUrl: 'http://localhost:3000',
  maxRetries: 2,
} as ActionConfig;

let workDir: string;
let llm: ILLMClient;

const file = (
  target: string,
  status: MigrationResult['status'],
  code = 'test()'
): MigrationResult => ({
  source: target.replace('e2e/', 'cypress/e2e/').replace('.spec.', '.cy.'),
  target,
  code,
  status,
  notes: [],
  confidence: 0.8,
});
const reportOf = (files: MigrationResult[]): MigrationReport => {
  // The migrator has already written every converted file.
  for (const f of files.filter((f) => f.status !== 'failed')) {
    const p = path.join(workDir, f.target);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, f.code);
  }
  return {
    totalFiles: files.length,
    converted: files.filter((f) => f.status === 'converted').length,
    needsReview: files.filter((f) => f.status === 'needs-review').length,
    failed: files.filter((f) => f.status === 'failed').length,
    files,
    duration: 0,
  };
};
const onDisk = (target: string) => fs.readFileSync(path.join(workDir, target), 'utf-8');
const heal = (code: string, extra: Partial<GeneratedTest> = {}): GeneratedTest => ({
  filename: 'ignored-by-the-healer.spec.ts',
  code,
  description: '',
  confidence: 0.5,
  ...extra,
});

describe('runConvertedSpecs', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc272-'));
    llm = { generateTests: jest.fn(), healTest: jest.fn() };
    (ensurePlaywright as jest.Mock).mockResolvedValue(false);
    // As the real one: writes each test under the test dir.
    (writeTests as jest.Mock).mockImplementation(
      async (tests: GeneratedTest[], dir: string, testDir: string) => {
        for (const t of tests) fs.writeFileSync(path.join(dir, testDir, t.filename), t.code);
        return tests.map((t) => path.join(dir, testDir, t.filename));
      }
    );
  });

  afterEach(() => fs.rmSync(workDir, { recursive: true, force: true }));

  it('runs every converted file once; one that passes is not healed', async () => {
    const report = reportOf([
      file('e2e/login.spec.ts', 'converted'),
      file('e2e/cart/add.spec.ts', 'needs-review'),
      file('e2e/broken.spec.ts', 'failed'),
    ]);
    (runTests as jest.Mock).mockResolvedValueOnce([
      { filename: 'login.spec.ts', passed: true, duration: 1 },
      { filename: path.join('cart', 'add.spec.ts'), passed: true, duration: 1 },
    ]);

    await runConvertedSpecs(report, { ...config }, workDir, llm);

    const ran = (runTests as jest.Mock).mock.calls[0][0].map(
      (t: { filename: string }) => t.filename
    );
    expect(ran).toEqual(['login.spec.ts', path.join('cart', 'add.spec.ts')]);
    expect(runTests).toHaveBeenCalledTimes(1);
    expect(llm.healTest).not.toHaveBeenCalled();
    expect(report.files[0].run).toEqual({ outcome: 'passed' });
    expect(report.files[1].run).toEqual({ outcome: 'passed' });
    expect(report.files[2].run).toBeUndefined();
    expect(ensureAuthSession).not.toHaveBeenCalled();
  });

  it('heals a failing spec and keeps the healed version for the commit', async () => {
    const report = reportOf([file('e2e/login.spec.ts', 'converted', 'converted code')]);
    (runTests as jest.Mock)
      .mockResolvedValueOnce([
        { filename: 'login.spec.ts', passed: false, duration: 1, error: 'locator not found' },
      ])
      .mockResolvedValueOnce([
        { filename: 'login.spec.ts', passed: false, duration: 1, error: 'still not found' },
      ])
      .mockResolvedValueOnce([{ filename: 'login.spec.ts', passed: true, duration: 1 }]);
    (llm.healTest as jest.Mock)
      .mockResolvedValueOnce(heal('first try'))
      .mockResolvedValueOnce(heal('healed code'));

    await runConvertedSpecs(report, config, workDir, llm);

    expect(llm.healTest).toHaveBeenCalledTimes(2);
    expect((llm.healTest as jest.Mock).mock.calls[0][0].error).toBe('locator not found');
    expect(report.files[0].run).toEqual({ outcome: 'healed', attempts: 2 });
    expect(report.files[0].code).toBe('healed code');
    expect(onDisk('e2e/login.spec.ts')).toBe('healed code');
  });

  it("sends each spec's own Cypress original with its heal, as a requirement to keep", async () => {
    const report = reportOf([
      file('e2e/login.spec.ts', 'converted', 'converted login'),
      file('e2e/cart.spec.ts', 'needs-review', 'converted cart'),
    ]);
    report.files[0].original = "cy.contains('Welcome back')";
    (runTests as jest.Mock)
      .mockResolvedValueOnce([
        { filename: 'login.spec.ts', passed: false, duration: 1, error: 'e1' },
        { filename: 'cart.spec.ts', passed: false, duration: 1, error: 'e2' },
      ])
      .mockImplementation(async (tests: GeneratedTest[]) =>
        tests.map((t) => ({ filename: t.filename, passed: true, duration: 1 }))
      );
    // A fresh object per call: the healer sets its filename.
    (llm.healTest as jest.Mock).mockImplementation(async () => heal('healed'));

    await runConvertedSpecs(report, config, workDir, llm);

    const calls = (llm.healTest as jest.Mock).mock.calls.map((c) => c[0]);
    expect(calls.map((r) => r.test.filename)).toEqual(['login.spec.ts', 'cart.spec.ts']);
    expect(calls[0].context.requirements).toMatch(
      /^### Cypress original of this spec \(cypress\/e2e\/login\.cy\.ts\).*keep checking what it checks/
    );
    expect(calls[0].context.requirements).toContain("cy.contains('Welcome back')");
    expect(calls[1].context.requirements).toBeUndefined();
    expect(report.files.map((f) => f.run?.outcome)).toEqual(['healed', 'healed']);
  });

  it('runs a file that was already there, but never heals or changes it', async () => {
    const report = reportOf([
      file('e2e/login.spec.ts', 'skipped', 'mine'),
      file('e2e/new.spec.ts', 'converted'),
      // No code: nothing to run, for example a second test with the same target.
      { ...file('e2e/twin.spec.ts', 'skipped'), code: '' },
    ]);
    (runTests as jest.Mock).mockResolvedValueOnce([
      { filename: 'login.spec.ts', passed: false, duration: 1, error: 'locator not found' },
      { filename: 'new.spec.ts', passed: true, duration: 1 },
    ]);

    await runConvertedSpecs(report, config, workDir, llm);

    expect((runTests as jest.Mock).mock.calls[0][0]).toHaveLength(2);
    expect(llm.healTest).not.toHaveBeenCalled();
    expect(onDisk('e2e/login.spec.ts')).toBe('mine');
    expect(report.files.map((f) => f.run?.outcome)).toEqual(['failing', 'passed', undefined]);
    expect(report.files[0].run?.error).toContain('locator not found');
  });

  it('does not put code back through a link that a spec left at its path', async () => {
    const report = reportOf([file('e2e/login.spec.ts', 'converted', 'converted code')]);
    const outside = path.join(workDir, 'outside.txt');
    fs.writeFileSync(outside, 'keep');
    (runTests as jest.Mock).mockImplementationOnce(async () => {
      fs.rmSync(path.join(workDir, 'e2e/login.spec.ts'));
      fs.symlinkSync(outside, path.join(workDir, 'e2e/login.spec.ts'));
      return [{ filename: 'login.spec.ts', passed: false, duration: 1, error: 'e' }];
    });

    await runConvertedSpecs(report, { ...config, maxRetries: 0 }, workDir, llm);

    expect(fs.readFileSync(outside, 'utf-8')).toBe('keep');
    expect(report.files[0].code).toBe('converted code');
  });

  it('flags a suspected app bug and does not heal it', async () => {
    const report = reportOf([file('e2e/cart.spec.ts', 'converted', 'converted code')]);
    (runTests as jest.Mock).mockResolvedValueOnce([
      { filename: 'cart.spec.ts', passed: false, duration: 1, error: 'expected 10, got 0' },
    ]);
    (llm.healTest as jest.Mock).mockResolvedValueOnce(
      heal('would hide it', {
        verdict: { classification: 'app-bug-suspected', reasoning: 'The total is wrong' },
      } as Partial<GeneratedTest>)
    );

    await runConvertedSpecs(report, config, workDir, llm);

    expect(llm.healTest).toHaveBeenCalledTimes(1);
    expect(writeTests).not.toHaveBeenCalled();
    expect(report.files[0].run).toEqual({
      outcome: 'app-bug',
      attempts: 1,
      reasoning: 'The total is wrong',
      error: 'expected 10, got 0',
    });
    expect(report.files[0].code).toBe('converted code');
    expect(onDisk('e2e/cart.spec.ts')).toBe('converted code');
  });

  it('stops at max-retries and commits the converted code, reported as still failing', async () => {
    const report = reportOf([file('e2e/nav.spec.ts', 'converted', 'converted code')]);
    (runTests as jest.Mock)
      .mockResolvedValueOnce([
        { filename: 'nav.spec.ts', passed: false, duration: 1, error: "locator('#a') not found" },
      ])
      .mockResolvedValue([
        { filename: 'nav.spec.ts', passed: false, duration: 1, error: 'heal still fails' },
      ]);
    (llm.healTest as jest.Mock).mockResolvedValue(heal('a heal that fails'));

    await runConvertedSpecs(report, config, workDir, llm);

    expect(llm.healTest).toHaveBeenCalledTimes(2);
    // The error is the committed (converted) file's, not the discarded rewrite's.
    expect(report.files[0].run).toEqual({
      outcome: 'failing',
      attempts: 2,
      error: "locator('#a') not found",
    });
    // The healer wrote its failed attempts there; the commit takes the converted file.
    expect(onDisk('e2e/nav.spec.ts')).toBe('converted code');
    expect(report.files[0].code).toBe('converted code');
  });

  it('reports the converted failure when the app-bug verdict came on a later attempt', async () => {
    const report = reportOf([file('e2e/cart.spec.ts', 'converted', 'converted code')]);
    (runTests as jest.Mock)
      .mockResolvedValueOnce([
        { filename: 'cart.spec.ts', passed: false, duration: 1, error: 'selector #old' },
      ])
      .mockResolvedValueOnce([
        { filename: 'cart.spec.ts', passed: false, duration: 1, error: 'expected 10, got 0' },
      ]);
    (llm.healTest as jest.Mock).mockResolvedValueOnce(heal('rewrite')).mockResolvedValueOnce(
      heal('x', {
        verdict: { classification: 'app-bug-suspected', reasoning: 'The total is wrong' },
      } as Partial<GeneratedTest>)
    );

    await runConvertedSpecs(report, config, workDir, llm);

    expect(report.files[0].run).toEqual({
      outcome: 'app-bug',
      attempts: 2,
      reasoning: expect.stringMatching(/^On heal attempt 2; it may describe.*The total is wrong$/),
      error: 'selector #old',
    });
    expect(onDisk('e2e/cart.spec.ts')).toBe('converted code');
  });

  it('does not count a heal whose write was refused', async () => {
    const report = reportOf([file('e2e/login.spec.ts', 'converted', 'converted code')]);
    (writeTests as jest.Mock).mockResolvedValue([]); // refused: nothing written
    (runTests as jest.Mock).mockResolvedValueOnce([
      { filename: 'login.spec.ts', passed: false, duration: 1, error: 'e' },
    ]);
    (llm.healTest as jest.Mock).mockResolvedValueOnce(heal('healed code'));

    await runConvertedSpecs(report, config, workDir, llm);

    // The healer stops instead of rerunning the old file.
    expect(runTests).toHaveBeenCalledTimes(1);
    expect(report.files[0].run?.outcome).toBe('failing');
    expect(report.files[0].code).toBe('converted code');
    expect(onDisk('e2e/login.spec.ts')).toBe('converted code');
  });

  it('says a spec blocked by sign-in needs credentials, and does not heal it', async () => {
    const report = reportOf([file('e2e/account.spec.ts', 'converted')]);
    (runTests as jest.Mock).mockResolvedValueOnce([
      {
        filename: 'account.spec.ts',
        passed: false,
        duration: 1,
        error: "ENOENT: no such file or directory, open 'playwright/.auth/user.json'",
      },
    ]);

    await runConvertedSpecs(report, config, workDir, llm);

    expect(llm.healTest).not.toHaveBeenCalled();
    expect(report.files[0].run?.outcome).toBe('failing');
    expect(report.files[0].run?.error).toMatch(
      /^Needs a signed-in session, and TEST_USER_EMAIL \/ TEST_USER_PASSWORD are not set\. Set them/
    );
    expect(report.files[0].run?.error).toContain('ENOENT');
  });

  it('says the sign-in failed, with its output, when the setup ran and could not sign in', async () => {
    const report = reportOf([
      file('e2e/account.spec.ts', 'converted', "test.use({ storageState: 'x' })"),
    ]);
    (ensureAuthSession as jest.Mock).mockResolvedValueOnce({
      status: 'failed',
      output: 'Error: wrong password',
    });
    const before = process.env.TEST_USER_EMAIL;
    process.env.TEST_USER_EMAIL = 'a@b.c';
    process.env.TEST_USER_PASSWORD = 'pw';
    try {
      (runTests as jest.Mock).mockResolvedValueOnce([
        {
          filename: 'account.spec.ts',
          passed: false,
          duration: 1,
          error: "ENOENT: no such file or directory, open 'playwright/.auth/user.json'",
        },
      ]);

      await runConvertedSpecs(report, config, workDir, llm);
    } finally {
      if (before === undefined) delete process.env.TEST_USER_EMAIL;
      else process.env.TEST_USER_EMAIL = before;
      delete process.env.TEST_USER_PASSWORD;
    }

    expect(llm.healTest).not.toHaveBeenCalled();
    expect(report.files[0].run?.outcome).toBe('failing');
    expect(report.files[0].run?.error).toMatch(/^The login setup ran but could not sign in/);
    expect(report.files[0].run?.error).toContain('wrong password');
    expect(report.files[0].run?.error).toContain('This spec:\nENOENT');
  });

  it('says so when the app stopped answering during a heal', async () => {
    const report = reportOf([file('e2e/home.spec.ts', 'converted', 'converted code')]);
    (runTests as jest.Mock)
      .mockResolvedValueOnce([
        { filename: 'home.spec.ts', passed: false, duration: 1, error: 'selector #old' },
      ])
      .mockResolvedValueOnce([
        {
          filename: 'home.spec.ts',
          passed: false,
          duration: 1,
          error:
            'Error: page.goto: net::ERR_CONNECTION_REFUSED at http://localhost:3000/\nCall log:\n  - navigating to "http://localhost:3000/"',
        },
      ]);
    (llm.healTest as jest.Mock).mockResolvedValue(heal('rewrite'));

    await runConvertedSpecs(report, config, workDir, llm);

    expect(llm.healTest).toHaveBeenCalledTimes(1);
    expect(report.files[0].run?.outcome).toBe('failing');
    expect(report.files[0].run?.attempts).toBe(1);
    expect(report.files[0].run?.error).toMatch(
      /^Nothing answered at http:\/\/localhost:3000 during a heal rerun[\s\S]*selector #old$/
    );
    expect(onDisk('e2e/home.spec.ts')).toBe('converted code');
  });

  it('cuts a long error', async () => {
    const report = reportOf([file('e2e/nav.spec.ts', 'converted')]);
    (runTests as jest.Mock).mockResolvedValueOnce([
      { filename: 'nav.spec.ts', passed: false, duration: 1, error: 'x'.repeat(2000) },
    ]);

    await runConvertedSpecs(report, { ...config, maxRetries: 0 }, workDir, llm);

    expect(llm.healTest).not.toHaveBeenCalled();
    expect(report.files[0].run?.outcome).toBe('failing');
    expect(report.files[0].run?.attempts).toBe(0);
    expect(report.files[0].run?.error).toHaveLength(1000);
  });

  it('runs and heals nothing when the sign-in found the app down', async () => {
    const report = reportOf([
      file(
        'e2e/login.spec.ts',
        'converted',
        "test.use({ storageState: 'playwright/.auth/user.json' })"
      ),
    ]);
    (ensureAuthSession as jest.Mock).mockResolvedValueOnce({
      status: 'unreachable',
      origin: 'http://localhost:3000',
    });
    (appDownResults as jest.Mock).mockReturnValueOnce([
      {
        filename: 'login.spec.ts',
        passed: false,
        duration: 0,
        error: 'Nothing answered at http://localhost:3000',
        unreachable: 'http://localhost:3000',
      },
    ]);

    await runConvertedSpecs(report, config, workDir, llm);

    expect(runTests).not.toHaveBeenCalled();
    expect(llm.healTest).not.toHaveBeenCalled();
    expect(report.files[0].run).toEqual({
      outcome: 'not-run',
      error: 'Nothing answered at http://localhost:3000',
    });
  });

  it('heals nothing when a spec could not reach the app', async () => {
    const report = reportOf([file('e2e/home.spec.ts', 'converted')]);
    (runTests as jest.Mock).mockResolvedValueOnce([
      {
        filename: 'home.spec.ts',
        passed: false,
        duration: 1,
        error:
          'Error: page.goto: net::ERR_CONNECTION_REFUSED at http://localhost:3000/\nCall log:\n  - navigating to "http://localhost:3000/"',
      },
    ]);

    await runConvertedSpecs(report, config, workDir, llm);

    expect(llm.healTest).not.toHaveBeenCalled();
    expect(report.files[0].run?.outcome).toBe('not-run');
    expect(report.files[0].run?.error).toContain('Nothing answered at http://localhost:3000');
  });

  it('leaves the files unrun when Playwright cannot be set up', async () => {
    (ensurePlaywright as jest.Mock).mockRejectedValueOnce(new Error('npm ERR!'));
    const report = reportOf([file('e2e/login.spec.ts', 'converted')]);

    await runConvertedSpecs(report, config, workDir, llm);

    expect(runTests).not.toHaveBeenCalled();
    expect(report.files[0].run).toBeUndefined();
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('npm ERR!'));
  });

  it('does not throw when the run itself breaks, and puts the converted code back', async () => {
    const report = reportOf([file('e2e/login.spec.ts', 'converted', 'converted code')]);
    (runTests as jest.Mock).mockRejectedValueOnce(new Error('spawn npx ENOENT'));
    fs.writeFileSync(path.join(workDir, 'e2e/login.spec.ts'), 'half-written heal');

    await expect(runConvertedSpecs(report, config, workDir, llm)).resolves.toBeUndefined();

    expect(report.files[0].run).toBeUndefined();
    expect(onDisk('e2e/login.spec.ts')).toBe('converted code');
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('spawn npx ENOENT'));
  });

  it('does nothing when no file converted', async () => {
    await runConvertedSpecs(reportOf([file('e2e/x.spec.ts', 'failed')]), config, workDir, llm);
    expect(ensurePlaywright).not.toHaveBeenCalled();
  });
});
