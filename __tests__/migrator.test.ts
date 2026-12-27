import * as os from 'os';
import * as path from 'path';
import { runMigration } from '../src/migrator';
import { ActionConfig, ILLMClient } from '../src/types';
import * as cypressParser from '../src/cypress-parser';
import * as playwrightConverter from '../src/playwright-converter';

jest.mock('@actions/core');
jest.mock('../src/cypress-parser');
jest.mock('../src/playwright-converter');

const mockMkdirSync = jest.fn();
const mockWriteFileSync = jest.fn();
const mockExistsSync = jest.fn().mockReturnValue(false);
jest.mock('fs', () => {
  const actual = jest.requireActual('fs');
  return {
    ...actual,
    mkdirSync: (...args: unknown[]) => mockMkdirSync(...args),
    existsSync: (...args: unknown[]) => mockExistsSync(...args),
    writeFileSync: (...args: unknown[]) => mockWriteFileSync(...args),
  };
});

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
  mode: 'migrate',
  cypressDir: 'cypress/e2e',
  journeys: '',
};

const mockLLMClient: ILLMClient = {
  generateTests: jest.fn(),
  healTest: jest.fn(),
  migrateTest: jest.fn().mockResolvedValue('refined code'),
};

describe('runMigration', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('should return empty report when no cypress files found', async () => {
    (cypressParser.scanCypressDirectory as jest.Mock).mockReturnValue([]);
    const report = await runMigration(mockConfig, mockLLMClient, '/work');
    expect(report.totalFiles).toBe(0);
    expect(report.converted).toBe(0);
  });

  it('should convert files and return report', async () => {
    (cypressParser.scanCypressDirectory as jest.Mock).mockReturnValue([
      '/work/cypress/e2e/login.cy.ts',
    ]);
    (cypressParser.parseCypressFile as jest.Mock).mockReturnValue({
      filePath: '/work/cypress/e2e/login.cy.ts',
      rawSource: 'cy.visit("/")',
      commands: [],
      testBlocks: [],
      customCommands: [],
      fixtures: [],
      aliases: [],
      envVars: [],
    });
    (playwrightConverter.convertCypressToPlaywright as jest.Mock).mockReturnValue({
      code: 'static converted code',
      notes: [],
      confidence: 0.8,
    });

    const report = await runMigration(mockConfig, mockLLMClient, '/work');
    expect(report.totalFiles).toBe(1);
    expect(report.converted).toBe(1);
    expect(mockLLMClient.migrateTest).toHaveBeenCalled();
    expect(mockWriteFileSync).toHaveBeenCalled();
  });

  it('should mark low-confidence files as needs-review', async () => {
    (cypressParser.scanCypressDirectory as jest.Mock).mockReturnValue([
      '/work/cypress/e2e/complex.cy.ts',
    ]);
    (cypressParser.parseCypressFile as jest.Mock).mockReturnValue({
      filePath: '/work/cypress/e2e/complex.cy.ts',
      rawSource: 'cy.custom()',
      commands: [],
      testBlocks: [],
      customCommands: [],
      fixtures: [],
      aliases: [],
      envVars: [],
    });
    (playwrightConverter.convertCypressToPlaywright as jest.Mock).mockReturnValue({
      code: '// TODO: unconverted',
      notes: ['Unconverted command'],
      confidence: 0.3,
    });
    (mockLLMClient.migrateTest as jest.Mock).mockResolvedValue('');

    const report = await runMigration(mockConfig, mockLLMClient, '/work');
    expect(report.needsReview).toBe(1);
  });

  it('should handle conversion errors gracefully', async () => {
    (cypressParser.scanCypressDirectory as jest.Mock).mockReturnValue([
      '/work/cypress/e2e/broken.cy.ts',
    ]);
    (cypressParser.parseCypressFile as jest.Mock).mockImplementation(() => {
      throw new Error('Parse error');
    });

    const report = await runMigration(mockConfig, mockLLMClient, '/work');
    expect(report.failed).toBe(1);
  });

  it('should continue when LLM refinement fails', async () => {
    (cypressParser.scanCypressDirectory as jest.Mock).mockReturnValue([
      '/work/cypress/e2e/test.cy.ts',
    ]);
    (cypressParser.parseCypressFile as jest.Mock).mockReturnValue({
      filePath: '/work/cypress/e2e/test.cy.ts',
      rawSource: 'cy.visit("/")',
      commands: [],
      testBlocks: [],
      customCommands: [],
      fixtures: [],
      aliases: [],
      envVars: [],
    });
    (playwrightConverter.convertCypressToPlaywright as jest.Mock).mockReturnValue({
      code: 'static code',
      notes: [],
      confidence: 0.8,
    });
    (mockLLMClient.migrateTest as jest.Mock).mockRejectedValue(new Error('LLM down'));

    const report = await runMigration(mockConfig, mockLLMClient, '/work');
    expect(report.totalFiles).toBe(1);
    expect(report.files[0].notes).toContain('LLM refinement failed, using static conversion only');
  });

  describe('on real files', () => {
    const real = jest.requireActual('fs') as typeof import('fs');
    let root: string;
    let work: string;
    let outside: string;

    beforeEach(() => {
      root = real.mkdtempSync(path.join(os.tmpdir(), 'greenci-migrator-'));
      work = path.join(root, 'repo');
      outside = path.join(root, 'outside');
      real.mkdirSync(path.join(work, 'cypress/e2e'), { recursive: true });
      real.mkdirSync(path.join(work, 'e2e'));
      real.mkdirSync(outside);
      real.writeFileSync(path.join(work, 'cypress/e2e/login.cy.ts'), 'cy.visit()');
      mockMkdirSync.mockImplementation(real.mkdirSync);
      mockWriteFileSync.mockImplementation(real.writeFileSync);
      (cypressParser.scanCypressDirectory as jest.Mock).mockReturnValue([
        path.join(work, 'cypress/e2e/login.cy.ts'),
      ]);
      (cypressParser.parseCypressFile as jest.Mock).mockReturnValue({ rawSource: 'cy.visit()' });
      (playwrightConverter.convertCypressToPlaywright as jest.Mock).mockReturnValue({
        code: 'converted',
        notes: [],
        confidence: 0.9,
      });
    });
    afterEach(() => {
      mockMkdirSync.mockReset();
      mockWriteFileSync.mockReset();
      real.rmSync(root, { recursive: true, force: true });
    });
    const migrate = () => runMigration(mockConfig, mockLLMClient, work);

    it('never replaces an existing target, and spends no LLM call on it (GC-354)', async () => {
      real.writeFileSync(path.join(work, 'e2e/login.spec.ts'), 'mine');
      const report = await migrate();
      expect(real.readFileSync(path.join(work, 'e2e/login.spec.ts'), 'utf-8')).toBe('mine');
      expect(mockLLMClient.migrateTest).not.toHaveBeenCalled();
      expect(report.files[0]).toMatchObject({ status: 'skipped', target: 'e2e/login.spec.ts' });
      expect(report).toMatchObject({ totalFiles: 1, converted: 0, needsReview: 0, failed: 0 });
    });

    it('keeps the first conversion when two Cypress tests have one target', async () => {
      const second = path.join(work, 'cypress/e2e/login.spec.ts');
      real.writeFileSync(second, 'cy.visit()');
      (cypressParser.scanCypressDirectory as jest.Mock).mockReturnValue([
        path.join(work, 'cypress/e2e/login.cy.ts'),
        second,
      ]);
      const report = await migrate();
      expect(report.files.map((f) => f.status)).toEqual(['converted', 'skipped']);
    });

    it('does not write through a dangling link at the target', async () => {
      real.symlinkSync(path.join(outside, 'new.ts'), path.join(work, 'e2e/login.spec.ts'));
      const report = await migrate();
      expect(report.files[0].status).toBe('skipped');
      expect(real.existsSync(path.join(outside, 'new.ts'))).toBe(false);
    });

    it('does not write through a linked folder below the test directory', async () => {
      real.mkdirSync(path.join(work, 'cypress/e2e/sub'));
      real.writeFileSync(path.join(work, 'cypress/e2e/sub/a.cy.ts'), 'cy.visit()');
      real.symlinkSync(outside, path.join(work, 'e2e/sub'));
      (cypressParser.scanCypressDirectory as jest.Mock).mockReturnValue([
        path.join(work, 'cypress/e2e/sub/a.cy.ts'),
      ]);
      const report = await migrate();
      expect(report.files[0].status).toBe('failed');
      expect(real.readdirSync(outside)).toEqual([]);
    });

    it.each([
      ['a file inside the repository', () => path.join(work, '.env')],
      ['a file outside it', () => path.join(outside, 'secret')],
    ])('does not read a Cypress test that links to %s', async (_name, target) => {
      real.writeFileSync(target(), 'secret');
      const source = path.join(work, 'cypress/e2e/login.cy.ts');
      real.rmSync(source);
      real.symlinkSync(target(), source);
      const report = await migrate();
      expect(report.files[0].status).toBe('failed');
      expect(cypressParser.parseCypressFile).not.toHaveBeenCalled();
      expect(mockLLMClient.migrateTest).not.toHaveBeenCalled();
    });

    it('does not read tests from a Cypress directory that links out of the repository', async () => {
      real.writeFileSync(path.join(outside, 'login.cy.ts'), 'secret');
      real.rmSync(path.join(work, 'cypress/e2e'), { recursive: true });
      real.symlinkSync(outside, path.join(work, 'cypress/e2e'));
      const report = await migrate();
      expect(report.files[0].status).toBe('failed');
      expect(cypressParser.parseCypressFile).not.toHaveBeenCalled();
    });
  });
});
