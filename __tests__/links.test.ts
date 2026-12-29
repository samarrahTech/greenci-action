import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as core from '@actions/core';
import { writeAuthScaffold } from '../src/auth-scaffold';
import { writeBaseUrlOverride } from '../src/playwright-config';
import { assertStaysInRepo, resolveTestPath } from '../src/safe-paths';
import { ensurePlaywrightConfig, writeTests } from '../src/test-runner';

jest.mock('@actions/core');

/** Real files and links: a mocked fs cannot show where a write ends up. */
describe('writing in a repository with links', () => {
  let tmp: string;
  let repo: string;
  let outside: string;
  const at = (...parts: string[]) => path.join(repo, ...parts);
  const link = (target: string, name: string) => fs.symlinkSync(target, at(name));
  const spec = () => [{ filename: 'new/a.spec.ts', code: '// a', description: '', confidence: 1 }];

  beforeEach(() => {
    jest.clearAllMocks();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'greenci-links-'));
    repo = path.join(tmp, 'repo');
    outside = path.join(tmp, 'repo-outside');
    fs.mkdirSync(at('.git'), { recursive: true });
    fs.mkdirSync(at('tests'));
    fs.mkdirSync(outside);
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it.each([
    ['outside', () => outside, 'e2e leads outside the repository'],
    ['into .git', () => '.git', 'e2e leads into .git'],
    ['to nothing', () => path.join(outside, 'gone'), 'e2e is a symbolic link without a target'],
  ])('creates nothing in a test folder that leads %s', async (_name, target, reason) => {
    link(target(), 'e2e');
    expect(await writeTests(spec(), repo, 'e2e')).toEqual([]);
    expect(() => writeAuthScaffold(repo, 'e2e', '/login')).toThrow(reason);
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(fs.readdirSync(at('.git'))).toEqual([]);
    expect(core.warning).toHaveBeenCalledWith(reason);
  });

  it('writes to a test folder that is a link inside the repository', async () => {
    link('tests', 'e2e');
    expect(await writeTests(spec(), repo, 'e2e')).toEqual([at('e2e/new/a.spec.ts')]);
    expect(writeAuthScaffold(repo, 'e2e', '/login').created).toBe(true);
    expect(fs.readdirSync(at('tests')).sort()).toEqual(['auth.setup.ts', 'new']);
  });

  it('writes to a repository that is itself reached through a link', async () => {
    const alias = path.join(tmp, 'alias');
    fs.symlinkSync(repo, alias);
    expect(await writeTests(spec(), alias, 'e2e')).toHaveLength(1);
    expect(ensurePlaywrightConfig(alias, 'http://x', 'e2e')).not.toBeNull();
    expect(fs.existsSync(at('e2e/new/a.spec.ts'))).toBe(true);
  });

  it.each([undefined, { owned: new Set<string>(), renamed: [] }])(
    'keeps the name of a spec in a folder called like the test folder (%#)',
    async (protect) => {
      fs.mkdirSync(at('e2e/e2e'), { recursive: true });
      if (protect) fs.writeFileSync(at('e2e/e2e/a.spec.ts'), '// yours');
      const [test] = spec();
      test.filename = 'e2e/e2e/a.spec.ts';
      const [written] = await writeTests([test], repo, 'e2e', protect);
      expect(written).toBe(at('e2e/e2e', protect ? 'a-bootstrap.spec.ts' : 'a.spec.ts'));
      expect(resolveTestPath(repo, 'e2e', test.filename).absolute).toBe(written);
    }
  );

  it('writes no config through a link, and says so', () => {
    link(path.join(outside, 'created.ts'), 'playwright.config.ts');
    expect(ensurePlaywrightConfig(repo, 'http://x', 'e2e')).toBeNull();
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining('playwright.config.ts is a symbolic link without a target')
    );
  });

  it('does not overwrite a file outside with the base-url config', () => {
    const victim = path.join(outside, 'victim');
    fs.writeFileSync(victim, 'original');
    fs.writeFileSync(at('playwright.config.ts'), 'export default {};');
    link(victim, 'playwright.greenci.config.ts');
    expect(() => writeBaseUrlOverride(repo, 'playwright.config.ts')).toThrow(
      'playwright.greenci.config.ts leads outside the repository'
    );
    expect(fs.readFileSync(victim, 'utf-8')).toBe('original');
  });

  it('allows the repository itself and names that only look like a way out', () => {
    fs.mkdirSync(at('..cache'));
    fs.mkdirSync(at('.github'));
    for (const p of [repo, at('..cache', 'x'), at('.github', 'x')])
      expect(() => assertStaysInRepo(repo, p)).not.toThrow();
  });
});
