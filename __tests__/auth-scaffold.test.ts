import * as fs from 'fs';
import {
  classifyAuthFailure,
  needsAuthScaffold,
  loginPathFromJourneys,
  authSetupSource,
  isAuthSetupFailure,
  writeAuthScaffold,
  hasTestCredentials,
} from '../src/auth-scaffold';

// /work does not exist here; links.test.ts covers this check on a real disk.
jest.mock('../src/safe-paths', () => ({
  ...jest.requireActual('../src/safe-paths'),
  assertStaysInRepo: jest.fn(),
}));

jest.mock('fs', () => {
  const actual = jest.requireActual('fs');
  return { ...actual, existsSync: jest.fn(), mkdirSync: jest.fn(), writeFileSync: jest.fn() };
});

describe('needsAuthScaffold', () => {
  it('detects storageState references in generated specs', () => {
    expect(
      needsAuthScaffold([
        {
          filename: 'a.spec.ts',
          code: "test.use({ storageState: 'playwright/.auth/user.json' })",
          description: '',
          confidence: 1,
        },
      ])
    ).toBe(true);
    expect(
      needsAuthScaffold([
        { filename: 'b.spec.ts', code: 'await page.goto("/")', description: '', confidence: 1 },
      ])
    ).toBe(false);
  });
});

describe('loginPathFromJourneys', () => {
  it('extracts a mentioned login path', () => {
    expect(loginPathFromJourneys(['Sign in with email at /account/login then browse'])).toBe(
      '/account/login'
    );
    expect(loginPathFromJourneys(['Visit /signin and authenticate'])).toBe('/signin');
  });
  it('defaults to /login', () => {
    expect(loginPathFromJourneys(['Open the expenses page'])).toBe('/login');
  });
});

describe('authSetupSource', () => {
  it('reads credentials from env, saves storageState, never hardcodes secrets', () => {
    const src = authSetupSource('/login');
    expect(src).toContain('process.env.TEST_USER_EMAIL');
    expect(src).toContain('process.env.TEST_USER_PASSWORD');
    expect(src).toContain("storageState({ path: 'playwright/.auth/user.json' })");
    expect(src).toContain("goto('/login')");
    expect(src).toContain('if (!EMAIL || !PASSWORD)');
    expect(src).toContain('setup.skip(true, message)');
    expect(src).not.toContain('throw new Error(');
  });
});

describe('writeAuthScaffold', () => {
  beforeEach(() => jest.clearAllMocks());

  it('writes auth.setup.ts into the test dir when none exists', () => {
    (fs.existsSync as jest.Mock).mockReturnValueOnce(false);
    const r = writeAuthScaffold('/work', 'e2e', '/login');
    expect(r.path).toContain('e2e/auth.setup.ts');
    expect(r.created).toBe(true);
    expect(fs.writeFileSync).toHaveBeenCalledWith(
      expect.stringContaining('auth.setup.ts'),
      expect.stringContaining('TEST_USER_EMAIL'),
      'utf-8'
    );
  });

  // GC-043: the customer's auth.setup.ts is theirs ("this file is yours") — a
  // bootstrap re-run must never overwrite their edits (TME-web lost its
  // fail-loud credentials guard in PR #24).
  it('keeps an existing auth.setup.ts untouched', () => {
    (fs.existsSync as jest.Mock).mockReturnValueOnce(true);
    const r = writeAuthScaffold('/work', 'e2e', '/login');
    expect(r.path).toContain('e2e/auth.setup.ts');
    expect(r.created).toBe(false);
    expect(fs.writeFileSync).not.toHaveBeenCalled();
  });
});

describe('isAuthSetupFailure', () => {
  it('classifies the missing-storageState family', () => {
    expect(
      isAuthSetupFailure(
        "Error: ENOENT: no such file or directory, open 'playwright/.auth/user.json'"
      )
    ).toBe(true);
    expect(isAuthSetupFailure('Error reading storage state from playwright/.auth/user.json')).toBe(
      true
    );
    expect(
      isAuthSetupFailure(
        'TEST_USER_EMAIL / TEST_USER_PASSWORD not set — authenticated specs will be skipped'
      )
    ).toBe(true);
  });
  it('does not classify ordinary failures', () => {
    expect(isAuthSetupFailure('strict mode violation: getByText resolved to 2 elements')).toBe(
      false
    );
    expect(isAuthSetupFailure(undefined)).toBe(false);
  });
});

describe('isAuthSetupFailure — setup-execution failures', () => {
  it('classifies a failing setup project (the broken-login case)', () => {
    const err = [
      '  1) [setup] › e2e/auth.setup.ts:16:6 › authenticate ────────────────',
      '    TimeoutError: page.waitForURL: Timeout 60000ms exceeded.',
      '      3 did not run',
    ].join('\n');
    expect(isAuthSetupFailure(err)).toBe(true);
  });

  it('classifies dependent specs skipped because setup failed', () => {
    expect(isAuthSetupFailure('e2e/auth.setup.ts failed\n\n  3 did not run')).toBe(true);
  });

  it('still ignores ordinary spec failures that merely mention timeouts', () => {
    expect(isAuthSetupFailure('TimeoutError: locator.click: Timeout 5000ms exceeded')).toBe(false);
    expect(isAuthSetupFailure('expected 2 elements, strict mode violation')).toBe(false);
  });
});

describe('isAuthSetupFailure — must NOT fire on ordinary failures (review findings)', () => {
  it('ignores a spec failure whose trace merely mentions auth.setup.ts', () => {
    expect(
      isAuthSetupFailure(
        'Error: expected visible\n    at e2e/cart.spec.ts:9\n  (session from auth.setup.ts)'
      )
    ).toBe(false);
  });

  it('ignores a passing setup that logs to stdout (no failure marker)', () => {
    expect(
      isAuthSetupFailure(
        '  [setup] › e2e/auth.setup.ts:16:6 › authenticate\nsigned in as test user'
      )
    ).toBe(false);
  });

  it('ignores a spec named like the scaffold running in the normal project', () => {
    expect(
      isAuthSetupFailure('  1) [chromium] › e2e/auth.setup.ts:3:1 › smoke\n    Error: boom')
    ).toBe(false);
  });

  it('ignores "did not run" without any auth.setup.ts involvement', () => {
    expect(isAuthSetupFailure('  1) [chromium] › e2e/cart.spec.ts:2:1 › x\n  2 did not run')).toBe(
      false
    );
  });
});

describe('classifyAuthFailure families', () => {
  it('separates missing-session from setup-failed', () => {
    expect(
      classifyAuthFailure("ENOENT: no such file or directory, open 'playwright/.auth/user.json'")
    ).toBe('missing-session');
    expect(
      classifyAuthFailure(
        '  1) [setup] › e2e/auth.setup.ts:16:6 › authenticate\n TimeoutError\n 3 did not run'
      )
    ).toBe('setup-failed');
    expect(classifyAuthFailure('strict mode violation')).toBeNull();
  });

  // GC-044: with the secrets present, a missing session file means the setup
  // never ran for this spec — telling the customer to "add the secrets" is wrong.
  it('reports setup-not-run instead of missing-session when credentials are present', () => {
    const enoent =
      "Error reading storage state from playwright/.auth/user.json:\nENOENT: no such file or directory, open 'playwright/.auth/user.json'";
    expect(classifyAuthFailure(enoent, { hasCredentials: true })).toBe('setup-not-run');
    expect(classifyAuthFailure(enoent, { hasCredentials: false })).toBe('missing-session');
    expect(classifyAuthFailure(enoent)).toBe('missing-session');
    // a genuinely failing setup is still setup-failed either way
    expect(
      classifyAuthFailure(
        '  1) [setup] › e2e/auth.setup.ts:16:6 › authenticate\n TimeoutError\n 3 did not run',
        { hasCredentials: true }
      )
    ).toBe('setup-failed');
    expect(isAuthSetupFailure(enoent)).toBe(true);
  });
});

describe('hasTestCredentials', () => {
  it('needs both the email and the password', () => {
    expect(hasTestCredentials({ TEST_USER_EMAIL: 'a@b.c', TEST_USER_PASSWORD: 'x' })).toBe(true);
    expect(hasTestCredentials({ TEST_USER_EMAIL: 'a@b.c' })).toBe(false);
    expect(hasTestCredentials({ TEST_USER_PASSWORD: 'x' })).toBe(false);
    expect(hasTestCredentials({})).toBe(false);
  });
});

describe('authSetupSource — generated file is valid TypeScript', () => {
  // The template is a string: an escape that is right in the template and
  // wrong in the output (a bare \n inside a quoted string) only shows up
  // when the generated file is parsed. Parse it.
  it('parses without syntax errors', () => {
    const ts = jest.requireActual('typescript');
    const src = authSetupSource('/login');
    const { diagnostics } = ts.transpileModule(src, {
      reportDiagnostics: true,
      compilerOptions: { module: ts.ModuleKind.ESNext },
    });
    expect((diagnostics ?? []).map((d: { messageText: unknown }) => d.messageText)).toEqual([]);
    // Sanity: the same check must flag a broken template.
    const broken = ts.transpileModule("const x = 'unterminated\n';", { reportDiagnostics: true });
    expect(broken.diagnostics?.length).toBeGreaterThan(0);
  });
});

describe('authSetupSource — session reuse', () => {
  it('skips signing in again when a recent session file exists', () => {
    const src = authSetupSource('/login');
    expect(src).toContain("hasUsableSession('playwright/.auth/user.json')");
    expect(src).toContain('SESSION_MAX_AGE_MS');
    expect(src).toContain('statSync');
  });

  it('only reuses a session that actually carries credentials', () => {
    const src = authSetupSource('/login');
    // A fresh-but-empty file must not short-circuit auth for the whole run
    expect(src).toMatch(/cookies > 0 \|\| stored > 0/);
    expect(src).toContain('catch');
  });

  it('reuses a provisioned session before asking for secrets, then warns loudly and skips — never throws', () => {
    const src = authSetupSource('/login');
    const reuse = src.indexOf('if (hasUsableSession(');
    const guard = src.indexOf('if (!EMAIL || !PASSWORD)');
    expect(reuse).toBeGreaterThan(-1);
    expect(guard).toBeGreaterThan(reuse);
    // A throw would fail the setup project and block every dependent spec,
    // public ones included (chromium depends on setup in the generated config).
    expect(src).not.toContain('throw new Error(');
    // Visible in the CI log, the report annotations, and the skip reason.
    expect(src).toContain("console.error('\\n⚠️  GreenCI auth.setup.ts: ' + message");
    expect(src).toContain(
      "setup.info().annotations.push({ type: 'greenci', description: message })"
    );
    expect(src).toContain('setup.skip(true, message)');
    expect(src).toContain('Add both as repository secrets');
    // The first line is what GreenCI classifies on.
    const line =
      'TEST_USER_EMAIL / TEST_USER_PASSWORD not set — authenticated specs will fail until they are.';
    expect(src).toContain(line);
    expect(isAuthSetupFailure(line)).toBe(true);
    expect(classifyAuthFailure(line, { hasCredentials: false })).toBe('missing-session');
  });
});
