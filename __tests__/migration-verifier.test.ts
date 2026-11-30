import * as core from '@actions/core';
import * as path from 'path';
import { runConvertedSpecs } from '../src/migration-verifier';
import { ensurePlaywright, ensureAuthSession, runTests, appDownResults } from '../src/test-runner';
import { ActionConfig, MigrationReport, MigrationResult } from '../src/types';

jest.mock('@actions/core');
jest.mock('../src/test-runner');

const config = { testDir: 'e2e', baseUrl: 'http://localhost:3000' } as ActionConfig;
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
const reportOf = (files: MigrationResult[]): MigrationReport => ({
  totalFiles: files.length,
  converted: files.filter((f) => f.status === 'converted').length,
  needsReview: files.filter((f) => f.status === 'needs-review').length,
  failed: files.filter((f) => f.status === 'failed').length,
  files,
  duration: 0,
});

describe('runConvertedSpecs', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (ensurePlaywright as jest.Mock).mockResolvedValue(false);
  });

  it('runs every converted file once and records the result on it', async () => {
    const report = reportOf([
      file('e2e/login.spec.ts', 'converted'),
      file('e2e/cart/add.spec.ts', 'needs-review'),
      file('e2e/broken.spec.ts', 'failed'),
    ]);
    (runTests as jest.Mock).mockResolvedValue([
      { filename: 'login.spec.ts', passed: true, duration: 1 },
      {
        filename: path.join('cart', 'add.spec.ts'),
        passed: false,
        duration: 1,
        error: 'x'.repeat(2000),
      },
    ]);

    await runConvertedSpecs(report, config, '/work');

    const ran = (runTests as jest.Mock).mock.calls[0][0].map(
      (t: { filename: string }) => t.filename
    );
    expect(ran).toEqual(['login.spec.ts', path.join('cart', 'add.spec.ts')]);
    expect(report.files[0].run).toEqual({ passed: true });
    expect(report.files[1].run?.passed).toBe(false);
    expect(report.files[1].run?.error).toHaveLength(1000);
    expect(report.files[2].run).toBeUndefined();
    expect(ensureAuthSession).not.toHaveBeenCalled();
  });

  it('leaves the files unrun when Playwright cannot be set up', async () => {
    (ensurePlaywright as jest.Mock).mockRejectedValueOnce(new Error('npm ERR!'));
    const report = reportOf([file('e2e/login.spec.ts', 'converted')]);

    await runConvertedSpecs(report, config, '/work');

    expect(runTests).not.toHaveBeenCalled();
    expect(report.files[0].run).toBeUndefined();
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('npm ERR!'));
  });

  it('does not throw when the run itself breaks', async () => {
    (runTests as jest.Mock).mockRejectedValueOnce(new Error('spawn npx ENOENT'));
    const report = reportOf([file('e2e/login.spec.ts', 'converted')]);

    await expect(runConvertedSpecs(report, config, '/work')).resolves.toBeUndefined();

    expect(report.files[0].run).toBeUndefined();
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('spawn npx ENOENT'));
  });

  it('runs nothing when the sign-in found the app down', async () => {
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
      { filename: 'login.spec.ts', passed: false, duration: 0, error: 'nothing answered' },
    ]);

    await runConvertedSpecs(report, config, '/work');

    expect(runTests).not.toHaveBeenCalled();
    expect(report.files[0].run).toEqual({ passed: false, error: 'nothing answered' });
  });

  it('does nothing when no file converted', async () => {
    await runConvertedSpecs(reportOf([file('e2e/x.spec.ts', 'failed')]), config, '/work');
    expect(ensurePlaywright).not.toHaveBeenCalled();
  });
});
