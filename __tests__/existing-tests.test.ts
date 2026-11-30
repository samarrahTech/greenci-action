import * as fs from 'fs';
import * as path from 'path';
import {
  readExistingTests,
  formatExistingTestsForAPI,
  listCommittedSpecs,
  fitExistingTests,
  opensRoute,
  MAX_EXISTING_CONTEXT,
} from '../src/existing-tests';

describe('existing-tests', () => {
  const tmpDir = path.join(__dirname, '__tmp_existing_tests__');
  const testDir = 'e2e';
  const fullTestDir = path.join(tmpDir, testDir);

  beforeEach(() => {
    fs.mkdirSync(fullTestDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('reads .spec.ts and .test.ts files from testDir', () => {
    fs.writeFileSync(path.join(fullTestDir, 'login.spec.ts'), 'test("login", () => {});');
    fs.writeFileSync(path.join(fullTestDir, 'signup.test.ts'), 'test("signup", () => {});');
    fs.writeFileSync(path.join(fullTestDir, 'utils.ts'), 'export const x = 1;'); // should be skipped

    const results = readExistingTests(tmpDir, testDir);
    expect(results).toHaveLength(2);
    expect(results.map((r) => r.filename).sort()).toEqual(['login.spec.ts', 'signup.test.ts']);
    expect(results[0].code).toBeTruthy();
  });

  it('reads files from nested subdirectories', () => {
    const subDir = path.join(fullTestDir, 'auth');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, 'oauth.spec.ts'), 'test("oauth", () => {});');

    const results = readExistingTests(tmpDir, testDir);
    expect(results).toHaveLength(1);
    expect(results[0].filename).toBe(path.join('auth', 'oauth.spec.ts'));
  });

  it('skips files larger than 50KB', () => {
    const bigContent = 'x'.repeat(51 * 1024);
    fs.writeFileSync(path.join(fullTestDir, 'big.spec.ts'), bigContent);
    fs.writeFileSync(path.join(fullTestDir, 'small.spec.ts'), 'test("small", () => {});');

    const results = readExistingTests(tmpDir, testDir);
    expect(results).toHaveLength(1);
    expect(results[0].filename).toBe('small.spec.ts');
  });

  it('returns empty array if testDir does not exist', () => {
    const results = readExistingTests(tmpDir, 'nonexistent');
    expect(results).toEqual([]);
  });

  it('returns empty array if no test files exist', () => {
    fs.writeFileSync(path.join(fullTestDir, 'readme.md'), '# Tests');
    const results = readExistingTests(tmpDir, testDir);
    expect(results).toEqual([]);
  });

  describe('formatExistingTestsForAPI', () => {
    it('formats tests with filename comments', () => {
      const tests = [
        { filename: 'login.spec.ts', code: 'test("login", () => {});' },
        { filename: 'signup.spec.ts', code: 'test("signup", () => {});' },
      ];

      const formatted = formatExistingTestsForAPI(tests);
      expect(formatted).toHaveLength(2);
      expect(formatted[0]).toBe('// filename: login.spec.ts\ntest("login", () => {});');
      expect(formatted[1]).toBe('// filename: signup.spec.ts\ntest("signup", () => {});');
    });

    it('returns empty array for empty input', () => {
      expect(formatExistingTestsForAPI([])).toEqual([]);
    });
  });

  describe('listCommittedSpecs', () => {
    it('lists every spec to run, large ones included, sorted, without node_modules', () => {
      fs.mkdirSync(path.join(fullTestDir, 'sub'), { recursive: true });
      fs.mkdirSync(path.join(fullTestDir, 'node_modules', 'pkg'), { recursive: true });
      fs.writeFileSync(path.join(fullTestDir, 'b.spec.ts'), 'x'.repeat(60 * 1024));
      fs.writeFileSync(path.join(fullTestDir, 'sub', 'a.test.ts'), 'a');
      fs.writeFileSync(path.join(fullTestDir, 'auth.setup.ts'), 'setup');
      fs.writeFileSync(path.join(fullTestDir, 'node_modules', 'pkg', 'x.spec.ts'), 'x');

      expect(listCommittedSpecs(tmpDir, testDir).map((s) => s.filename)).toEqual([
        'b.spec.ts',
        path.join('sub', 'a.test.ts'),
      ]);
      // The prompt context still skips the large file.
      expect(readExistingTests(tmpDir, testDir).map((s) => s.filename)).toEqual([
        path.join('sub', 'a.test.ts'),
      ]);
    });

    it('returns nothing when the test dir is missing', () => {
      expect(listCommittedSpecs(tmpDir, 'nope')).toEqual([]);
    });
  });

  it('lists the same suffixes a test path may have (.mts, .mjs)', () => {
    fs.writeFileSync(path.join(fullTestDir, 'a.spec.mjs'), 'a');
    fs.writeFileSync(path.join(fullTestDir, 'b.test.mts'), 'b');
    expect(listCommittedSpecs(tmpDir, testDir).map((s) => s.filename)).toEqual([
      'a.spec.mjs',
      'b.test.mts',
    ]);
  });
});

describe('fitExistingTests', () => {
  const spec = (filename: string, size: number, code = '') => ({
    filename,
    code: code + 'x'.repeat(Math.max(0, size - code.length)),
  });

  it('keeps everything that fits', () => {
    const tests = [spec('a.spec.ts', 100), spec('b.spec.ts', 100)];
    expect(fitExistingTests(tests)).toEqual({ kept: tests, left: [] });
  });

  it('stays under the budget and names what it left out', () => {
    const tests = Array.from({ length: 10 }, (_, i) => spec(`s${i}.spec.ts`, 40_000));
    const { kept, left } = fitExistingTests(tests);
    const used = kept.reduce((n, t) => n + t.filename.length + t.code.length + 20, 0);
    expect(used).toBeLessThanOrEqual(MAX_EXISTING_CONTEXT);
    expect(kept).toHaveLength(6);
    expect(left).toEqual(['s6.spec.ts', 's7.spec.ts', 's8.spec.ts', 's9.spec.ts']);
  });

  it('puts the preferred specs first', () => {
    const tests = [spec('a.spec.ts', 150), spec('b.spec.ts', 150, "await page.goto('/notes')")];
    const { kept, left } = fitExistingTests(tests, opensRoute(['/notes']), 200);
    expect(kept.map((t) => t.filename)).toEqual(['b.spec.ts']);
    expect(left).toEqual(['a.spec.ts']);
  });
});

describe('opensRoute', () => {
  const t = (code: string) => ({ filename: 'x.spec.ts', code });

  it('matches a quoted route, with params cut at the first one', () => {
    const match = opensRoute(['/notes/:id', '/settings']);
    expect(match(t("page.goto('/notes/12')"))).toBe(true);
    expect(match(t('page.goto(`/settings`)'))).toBe(true);
    expect(match(t("page.goto('/billing')"))).toBe(false);
  });

  it('never matches on the root route alone', () => {
    expect(opensRoute(['/'])(t("page.goto('/')"))).toBe(false);
  });
});
