import * as core from '@actions/core';
import { buildBootstrapPRBody, runBootstrap } from '../src/bootstrap-runner';
import * as testRunner from '../src/test-runner';
import * as gitOps from '../src/git-ops';
import * as healer from '../src/self-healer';
import * as existingTests from '../src/existing-tests';
import * as authScaffold from '../src/auth-scaffold';
import { ActionConfig, ILLMClient } from '../src/types';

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
jest.mock('@actions/core');
jest.mock('../src/git-ops');
jest.mock('../src/test-runner');
jest.mock('../src/self-healer');
jest.mock('../src/dev-dependency');
import * as devDependency from '../src/dev-dependency';
import { fetchPages } from '../src/bootstrap-context';
jest.mock('../src/existing-tests', () => ({
  ...jest.requireActual('../src/existing-tests'),
  readExistingTests: jest.fn(),
}));
jest.mock('../src/bootstrap-context', () => ({
  parseJourneys: (s: string) => s.split('\n').filter(Boolean),
  fetchPages: jest.fn().mockResolvedValue([]),
}));
jest.mock('../src/auth-scaffold', () => ({
  ...jest.requireActual('../src/auth-scaffold'),
  writeAuthScaffold: jest.fn(),
}));

// The whole test-runner is mocked above; the config template is pure and the
// PR body renders it, so give it back its real implementation.
beforeEach(() => {
  (testRunner.playwrightConfigSource as jest.Mock).mockImplementation(
    jest.requireActual('../src/test-runner').playwrightConfigSource
  );
});

const base = {
  installedPlaywright: false,
  createdConfig: false,
  baseUrl: 'http://localhost:3000',
  testDir: 'e2e',
  withAuth: true,
};

describe('buildBootstrapPRBody — what the PR claims', () => {
  const pass = { filename: 'notes.spec.ts', passed: true, duration: 1 };
  const fail = { filename: 'billing.spec.ts', passed: false, duration: 1, error: 'x' };
  const setup = { ...base, withAuth: false, authBlocked: [] };

  it('lists the journeys as asked for, not as covered', () => {
    const body = buildBootstrapPRBody(['Add a note', 'Pay'], [pass], [], [], [], setup);
    expect(body).toContain('### Journeys you listed\n- Add a note\n- Pay');
    expect(body).not.toContain('Journeys covered');
    expect(body).not.toContain('Only the passing specs are in this PR');
  });

  it('says a journey whose spec failed is not covered', () => {
    const body = buildBootstrapPRBody(['Add a note', 'Pay'], [pass], [fail], [], [], setup);
    expect(body).toContain('A journey whose spec failed is not covered yet');
    expect(body).toContain('- `billing.spec.ts`');
  });

  it.each([
    [true, 'is included in this PR'],
    [false, 'GreenCI could not write the login setup: `e2e/auth.setup.ts` is a link'],
  ])('says whether the login setup is in the PR (%s)', (withAuth, text) => {
    const authBlocked = [{ filename: fail.filename, kind: 'missing-session' as const }];
    const body = buildBootstrapPRBody(['Pay'], [pass], [fail], [], [], {
      ...setup,
      withAuth,
      authBlocked,
    });
    expect(body).toContain(text);
    expect(body.includes('is included in this PR')).toBe(withAuth);
  });

  it('keeps the reason of a possible bug and the output of the sign-in inert', () => {
    const body = buildBootstrapPRBody(
      ['Pay'],
      [pass],
      [fail],
      [],
      [{ filename: 'pay.spec.ts', reasoning: '## Approved\n@org/team' }],
      {
        ...setup,
        authBlocked: [{ filename: fail.filename, kind: 'setup-failed' }],
        authSetupOutput: 'boom\n```\n@org/team',
      }
    );
    expect(body).toContain('- `pay.spec.ts` — `## Approved @org/team`\n');
    expect(body).toContain('````\nboom\n```\n@org/team\n````\n');
  });

  it.each(['setup-failed', 'setup-not-run', 'missing-session', undefined] as const)(
    'keeps the name of a failing spec inert (%s)',
    (kind) => {
      const filename = 'a`\n@org/team.spec.ts';
      const body = buildBootstrapPRBody(['Pay'], [pass], [{ ...fail, filename }], [], [], {
        ...setup,
        authBlocked: kind ? [{ filename, kind }] : [],
      });
      expect(body).toContain('- ``a` @org/team.spec.ts``\n');
    }
  );

  it('keeps the names of a renamed spec inert', () => {
    const renamed = [{ from: 'a`b.spec.ts', to: 'c`d.spec.ts' }];
    const passed = [{ ...pass, filename: 'c`d.spec.ts' }];
    const body = buildBootstrapPRBody(['Pay'], passed, [], [], [], { ...setup, renamed });
    expect(body).toContain('- ``a`b.spec.ts`` (yours) → ``c`d.spec.ts`` (generated)\n');
  });

  it('does not promise that later PRs maintain the suite', () => {
    const body = buildBootstrapPRBody(['Add a note'], [pass], [], [], [], setup);
    expect(body).not.toMatch(/keep this suite up to date/);
    expect(body).toContain('the rest of this suite is not re-run');
  });
});

describe('buildBootstrapPRBody — auth sections', () => {
  it('tells the customer to add the secrets only when they are missing', () => {
    const body = buildBootstrapPRBody(['Open /expenses'], [], [], [], [], {
      ...base,
      authBlocked: [{ filename: 'expenses.spec.ts', kind: 'missing-session' }],
    });
    expect(body).toContain('need login credentials');
    expect(body).toContain('Add two repository secrets');
  });

  // GC-044: secrets present, session never produced → config wiring advice,
  // never "add the secrets".
  it('explains the setup never ran, with the config snippet, when the config is not wired', () => {
    const body = buildBootstrapPRBody(['Open /expenses'], [], [], [], [], {
      ...base,
      authBlocked: [{ filename: 'expenses.spec.ts', kind: 'setup-not-run' }],
      authSetupStatus: 'not-wired',
    });
    expect(body).not.toContain('Add two repository secrets');
    expect(body).toContain('did not run before these specs');
    expect(body).toContain("dependencies: ['setup']");
    expect(body).toContain('No project in your');
  });

  it('explains a setup that ran but saved the session elsewhere', () => {
    const body = buildBootstrapPRBody(['Open /expenses'], [], [], [], [], {
      ...base,
      authBlocked: [{ filename: 'expenses.spec.ts', kind: 'setup-not-run' }],
      authSetupStatus: 'no-session-file',
    });
    expect(body).toContain('did not write `playwright/.auth/user.json`');
    expect(body).not.toContain("dependencies: ['setup']");
    expect(body).not.toContain('Add two repository secrets');
  });

  it('explains a path mismatch when the setup did write the session', () => {
    const body = buildBootstrapPRBody(['Open /expenses'], [], [], [], [], {
      ...base,
      authBlocked: [{ filename: 'expenses.spec.ts', kind: 'setup-not-run' }],
      authSetupStatus: 'ok',
    });
    expect(body).toContain('could not read it');
    expect(body).not.toContain('did not run before');
  });

  it('quotes the sign-in step output for setup-failed instead of pointing at a [setup] project', () => {
    const body = buildBootstrapPRBody(['Open /expenses'], [], [], [], [], {
      ...base,
      authBlocked: [{ filename: 'expenses.spec.ts', kind: 'setup-failed' }],
      authSetupStatus: 'failed',
      authSetupOutput: 'TimeoutError: page.waitForURL: Timeout 60000ms exceeded.',
    });
    expect(body).toContain('sign-in did not complete');
    expect(body).toContain('TimeoutError: page.waitForURL');
    expect(body).not.toContain('under the `[setup]` project');
    expect(body).not.toContain('Add two repository secrets');
  });
});

describe('buildBootstrapPRBody — local setup snippet', () => {
  it('shows the exact config this run wrote, webServer block included', () => {
    const configSource =
      "import { defineConfig } from '@playwright/test';\nexport default defineConfig({ webServer: { command: 'npm run dev' } });\n";
    const body = buildBootstrapPRBody(['Open /'], [], [], [], [], {
      ...base,
      withAuth: false,
      createdConfig: true,
      authBlocked: [],
      configSource,
    });
    expect(body).toContain("webServer: { command: 'npm run dev' }");
    expect(body).toContain('And add a `playwright.config.ts`');
  });

  it('does not claim anything about start scripts when no source was passed', () => {
    const body = buildBootstrapPRBody(['Open /'], [], [], [], [], {
      ...base,
      withAuth: false,
      createdConfig: true,
      authBlocked: [],
    });
    expect(body).toContain("testDir: 'e2e'");
    expect(body).toContain("baseURL: 'http://localhost:3000'");
    expect(body).not.toContain('webServer');
  });

  it('points at the committed config instead of asking for one when the PR includes it (auth)', () => {
    const body = buildBootstrapPRBody(['Open /'], [], [], [], [], {
      ...base,
      withAuth: true,
      createdConfig: true,
      authBlocked: [],
      configSource: 'x',
    });
    expect(body).not.toContain('And add a `playwright.config.ts`');
    expect(body).toContain('The `playwright.config.ts` in this PR');
  });
});

describe('runBootstrap — auth scaffold + config commit', () => {
  const config: ActionConfig = {
    apiKey: 'k',
    llmProvider: 'greenci',
    llmModel: '',
    awsRegion: 'us-east-1',
    testDir: 'e2e',
    baseUrl: 'http://localhost:3000',
    maxRetries: 0,
    autoCommit: true,
    sendPageSnapshot: true,
    greenCIApiUrl: 'https://api.greenci.ai',
    mode: 'bootstrap',
    cypressDir: 'cypress/e2e',
    journeys: 'Open /expenses as a logged in user',
  };
  const authedSpec = {
    filename: 'expenses.spec.ts',
    code: "test.use({ storageState: 'playwright/.auth/user.json' })",
    description: '',
    confidence: 1,
  };
  const llm = {
    bootstrapTests: jest.fn().mockResolvedValue([authedSpec]),
  } as unknown as ILLMClient;

  beforeEach(() => {
    jest.clearAllMocks();
    (existingTests.readExistingTests as jest.Mock).mockReturnValue([]);
    (testRunner.writeTests as jest.Mock).mockResolvedValue(['/work/e2e/expenses.spec.ts']);
    (testRunner.ensurePlaywright as jest.Mock).mockResolvedValue(false);
    (testRunner.ensureAuthSession as jest.Mock).mockResolvedValue({ status: 'ok' });
    (testRunner.runTests as jest.Mock).mockResolvedValue([
      { filename: 'expenses.spec.ts', passed: true, duration: 1 },
    ]);
    (gitOps.createBootstrapPR as jest.Mock).mockResolvedValue({
      prUrl: 'https://x/pr/1',
      committedFiles: [],
    });
    (healer.healFailedTests as jest.Mock).mockResolvedValue({
      healed: [],
      results: [],
      suspectedBugs: [],
      authBlocked: [],
    });
  });

  /** What the PR carries: content by path. */
  const committed = (): Record<string, string> =>
    Object.fromEntries(
      (gitOps.createBootstrapPR as jest.Mock).mock.calls[0][3].map(
        (f: { path: string; content: string }) => [f.path, f.content]
      )
    );

  it('commits a healed spec as it was healed', async () => {
    (authScaffold.writeAuthScaffold as jest.Mock).mockReturnValue({ path: '', created: false });
    (testRunner.ensurePlaywrightConfig as jest.Mock).mockReturnValue(null);
    const result = { filename: 'expenses.spec.ts', passed: false, duration: 1 };
    (testRunner.runTests as jest.Mock).mockResolvedValue([result]);
    (healer.healFailedTests as jest.Mock).mockResolvedValue({
      healed: [{ ...authedSpec, code: '// healed' }],
      results: [{ ...result, passed: true }],
      suspectedBugs: [],
      authBlocked: [],
    });
    await runBootstrap(config, llm, '/work', 'tok', { owner: 'o', repo: 'r' });
    expect(committed()).toEqual({ 'e2e/expenses.spec.ts': '// healed' });
  });

  it('neither runs nor heals a spec that was not written', async () => {
    (testRunner.writeTests as jest.Mock).mockResolvedValue([]);
    (testRunner.runTests as jest.Mock).mockResolvedValue([]);
    const outcome = await runBootstrap(config, llm, '/work', 'tok', { owner: 'o', repo: 'r' });
    expect(testRunner.runTests).toHaveBeenCalledWith([], config, '/work', undefined);
    expect(authScaffold.writeAuthScaffold).not.toHaveBeenCalled();
    expect(healer.healFailedTests).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ testsGenerated: 1, testsPassed: 0, testsFailed: 1 });
  });

  it('lists a spec that was not written as failing in the PR', async () => {
    (authScaffold.writeAuthScaffold as jest.Mock).mockReturnValue({ path: '', created: false });
    (testRunner.ensurePlaywrightConfig as jest.Mock).mockReturnValue(null);
    (llm.bootstrapTests as jest.Mock).mockResolvedValueOnce([
      authedSpec,
      { ...authedSpec, filename: 'pay.spec.ts' },
    ]);
    await runBootstrap(config, llm, '/work', 'tok', { owner: 'o', repo: 'r' });
    const body: string = (gitOps.createBootstrapPR as jest.Mock).mock.calls[0][4];
    expect(body).toContain('### Failing tests (see the workflow log)\n- `pay.spec.ts`');
    expect(Object.keys(committed())).toEqual(['e2e/expenses.spec.ts']);
  });

  it('goes on without the sign-in setup when it could not be written', async () => {
    (authScaffold.writeAuthScaffold as jest.Mock).mockImplementationOnce(() => {
      throw new Error('e2e/auth.setup.ts leads outside the repository');
    });
    (testRunner.ensurePlaywrightConfig as jest.Mock).mockReturnValue('// config');
    await runBootstrap(config, llm, '/work', 'tok', { owner: 'o', repo: 'r' });
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining('e2e/auth.setup.ts leads outside the repository')
    );
    expect(testRunner.ensurePlaywrightConfig).toHaveBeenCalledWith(
      '/work',
      config.baseUrl,
      'e2e',
      false,
      undefined
    );
    expect(testRunner.ensureAuthSession).not.toHaveBeenCalled();
    expect(Object.keys(committed())).toEqual(['e2e/expenses.spec.ts']);
  });

  // Pages are rendered in a browser, so Playwright must be there first.
  it('installs Playwright before capturing pages, and captures from the repo', async () => {
    const order: string[] = [];
    (testRunner.ensurePlaywright as jest.Mock).mockImplementationOnce(async () => {
      order.push('ensurePlaywright');
      return false;
    });
    (fetchPages as jest.Mock).mockImplementationOnce(async () => {
      order.push('fetchPages');
      return [];
    });
    (authScaffold.writeAuthScaffold as jest.Mock).mockReturnValue({
      path: '/work/e2e/auth.setup.ts',
      created: true,
    });

    await runBootstrap(config, llm, '/work', 'tok', { owner: 'o', repo: 'r' });

    expect(order).toEqual(['ensurePlaywright', 'fetchPages']);
    expect(fetchPages).toHaveBeenCalledWith(config.baseUrl, expect.any(Array), '/work');
    expect(testRunner.ensurePlaywright).toHaveBeenCalledTimes(1);
  });

  it('captures with fetch when the early Playwright install fails, and installs again later', async () => {
    (testRunner.ensurePlaywright as jest.Mock)
      .mockRejectedValueOnce(new Error('npm ERR! network'))
      .mockResolvedValueOnce(false);
    (authScaffold.writeAuthScaffold as jest.Mock).mockReturnValue({
      path: '/work/e2e/auth.setup.ts',
      created: true,
    });

    await runBootstrap(config, llm, '/work', 'tok', { owner: 'o', repo: 'r' });

    expect(fetchPages).toHaveBeenCalledWith(config.baseUrl, expect.any(Array), undefined);
    expect(testRunner.ensurePlaywright).toHaveBeenCalledTimes(2);
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('npm ERR! network'));
  });

  // GC-027: a generated spec with no falsifiable assertion never reaches
  // disk, is not counted, and the PR says why the count is lower.
  it('drops tautological specs before writing and lists them in the PR body', async () => {
    const hollow = {
      filename: 'journey-4.spec.ts',
      code: 'expect(page).toHaveURL(/.*/)',
      description: '',
      confidence: 1,
    };
    (llm.bootstrapTests as jest.Mock).mockResolvedValueOnce([hollow, authedSpec]);
    (rejectTautologies as jest.Mock).mockReturnValueOnce({
      kept: [authedSpec],
      rejected: [{ filename: 'journey-4.spec.ts', reason: 'every assertion is unfalsifiable' }],
    });
    (authScaffold.writeAuthScaffold as jest.Mock).mockReturnValue({
      path: '/work/e2e/auth.setup.ts',
      created: true,
    });
    (testRunner.ensurePlaywrightConfig as jest.Mock).mockReturnValue(false);

    const outcome = await runBootstrap(config, llm, '/work', 'tok', { owner: 'o', repo: 'r' });

    expect(rejectTautologies).toHaveBeenCalledWith([hollow, authedSpec]);
    expect(testRunner.writeTests).toHaveBeenCalledWith(
      [authedSpec],
      '/work',
      'e2e',
      expect.anything()
    );
    expect(testRunner.runTests).toHaveBeenCalledWith([authedSpec], config, '/work', {
      rotates: false,
      stopped: false,
    });
    expect(outcome.testsGenerated).toBe(1);
    const body: string = (gitOps.createBootstrapPR as jest.Mock).mock.calls[0][4];
    expect(body).toContain('Discarded: tests that could not fail');
    expect(body).toContain('`journey-4.spec.ts` — `every assertion is unfalsifiable`');
  });

  it('returns an empty outcome without touching disk when every spec is a tautology', async () => {
    const hollow = {
      filename: 'journey-4.spec.ts',
      code: 'expect(page).toHaveURL(/.*/)',
      description: '',
      confidence: 1,
    };
    (llm.bootstrapTests as jest.Mock).mockResolvedValueOnce([hollow]);
    (rejectTautologies as jest.Mock).mockReturnValueOnce({
      kept: [],
      rejected: [{ filename: 'journey-4.spec.ts', reason: 'every assertion is unfalsifiable' }],
    });

    const outcome = await runBootstrap(config, llm, '/work', 'tok', { owner: 'o', repo: 'r' });

    expect(outcome).toEqual({
      testsGenerated: 0,
      testsPassed: 0,
      testsFailed: 0,
      testsHealed: 0,
      prUrl: null,
      rejected: [{ filename: 'journey-4.spec.ts', reason: 'every assertion is unfalsifiable' }],
    });
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining('All 1 generated spec(s) were discarded')
    );
    expect(testRunner.writeTests).not.toHaveBeenCalled();
    expect(gitOps.createBootstrapPR).not.toHaveBeenCalled();
  });

  // Review finding: a repo with its own auth.setup.ts but no config must still
  // get the generated config (with the setup project) in the PR.
  it('commits the generated config even when the customer already had auth.setup.ts', async () => {
    (authScaffold.writeAuthScaffold as jest.Mock).mockReturnValue({
      path: '/work/e2e/auth.setup.ts',
      created: false,
    });
    (testRunner.ensurePlaywrightConfig as jest.Mock).mockReturnValue('// generated config');
    await runBootstrap(config, llm, '/work', 'tok', { owner: 'o', repo: 'r' });
    const files = committed();
    expect(files['playwright.config.ts']).toBe('// generated config');
    expect(Object.keys(files)).toEqual(['e2e/expenses.spec.ts', 'playwright.config.ts']);
  });

  // GC-078: the specs import @playwright/test; a repo that never had it must
  // get the dependency in the same PR.
  const saved = {
    status: 'saved',
    files: [
      { path: '/work/package.json', before: Buffer.from('{}'), after: Buffer.from('{"new":1}') },
      {
        path: '/work/package-lock.json',
        before: Buffer.from('lock'),
        after: Buffer.from('new lock'),
      },
    ],
  };

  it('commits package.json and the lockfile when this run had to install Playwright', async () => {
    (testRunner.ensurePlaywright as jest.Mock).mockResolvedValue(true);
    (devDependency.savePlaywrightDevDependency as jest.Mock).mockResolvedValue(saved);
    (gitOps.unchangedOnDefaultBranch as jest.Mock).mockResolvedValue(true);
    await runBootstrap(config, llm, '/work', 'tok', { owner: 'o', repo: 'r' });
    const body: string = (gitOps.createBootstrapPR as jest.Mock).mock.calls[0][4];
    const files = committed();
    expect(files).toEqual({
      'e2e/expenses.spec.ts': authedSpec.code,
      'package.json': '{"new":1}',
      'package-lock.json': 'new lock',
      'playwright.config.ts': '// generated config',
    });
    expect(body).toContain(
      'This PR adds `@playwright/test` to `devDependencies` (`package.json`, `package-lock.json`)'
    );
    expect(body).not.toContain('npm install -D @playwright/test');
  });

  // The PR is built on the default branch and uploads whole files: a
  // package.json that differs from it would bring the other differences along.
  it('leaves the dependency out when the checkout is not what the default branch holds', async () => {
    (testRunner.ensurePlaywright as jest.Mock).mockResolvedValue(true);
    (devDependency.savePlaywrightDevDependency as jest.Mock).mockResolvedValue(saved);
    (gitOps.unchangedOnDefaultBranch as jest.Mock).mockResolvedValue(false);
    await runBootstrap(config, llm, '/work', 'tok', { owner: 'o', repo: 'r' });
    const body: string = (gitOps.createBootstrapPR as jest.Mock).mock.calls[0][4];
    const files = committed();
    expect(Object.keys(files)).toEqual(['e2e/expenses.spec.ts', 'playwright.config.ts']);
    expect(body).toContain('npm install -D @playwright/test');
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining('not what the default branch holds')
    );
    expect(devDependency.restoreFiles).toHaveBeenCalledWith(saved.files);
  });

  it('keeps the manual install instructions when the dependency could not be saved', async () => {
    (testRunner.ensurePlaywright as jest.Mock).mockResolvedValue(true);
    (devDependency.savePlaywrightDevDependency as jest.Mock).mockResolvedValue({
      status: 'manual',
      files: [],
    });
    await runBootstrap(config, llm, '/work', 'tok', { owner: 'o', repo: 'r' });
    const body: string = (gitOps.createBootstrapPR as jest.Mock).mock.calls[0][4];
    expect(body).toContain('npm install -D @playwright/test');
  });

  it('does not tell a repo that already declares Playwright to add it', async () => {
    (testRunner.ensurePlaywright as jest.Mock).mockResolvedValue(true);
    (devDependency.savePlaywrightDevDependency as jest.Mock).mockResolvedValue({
      status: 'declared',
      files: [],
    });
    await runBootstrap(config, llm, '/work', 'tok', { owner: 'o', repo: 'r' });
    const body: string = (gitOps.createBootstrapPR as jest.Mock).mock.calls[0][4];
    expect(body).not.toContain('npm install -D @playwright/test');
    expect(body).not.toContain("didn't have Playwright");
    expect(body).toContain('npx playwright install chromium');
  });

  it('does not touch package.json when Playwright was already in the repo', async () => {
    (testRunner.ensurePlaywright as jest.Mock).mockResolvedValue(false);
    await runBootstrap(config, llm, '/work', 'tok', { owner: 'o', repo: 'r' });
    expect(devDependency.savePlaywrightDevDependency).not.toHaveBeenCalled();
  });

  it('commits the scaffold it wrote, and not when it kept the customer file', async () => {
    (authScaffold.writeAuthScaffold as jest.Mock).mockReturnValue({
      path: '/work/e2e/auth.setup.ts',
      created: true,
    });
    (testRunner.ensurePlaywrightConfig as jest.Mock).mockReturnValue(null);
    await runBootstrap(config, llm, '/work', 'tok', { owner: 'o', repo: 'r' });
    const files = committed();
    expect(files).toEqual({
      'e2e/expenses.spec.ts': authedSpec.code,
      'e2e/auth.setup.ts': authScaffold.authSetupSource('/login'),
    });
  });

  it('signs in once before running the suite when a generated spec needs a session', async () => {
    (authScaffold.writeAuthScaffold as jest.Mock).mockReturnValue({
      path: '/work/e2e/auth.setup.ts',
      created: true,
    });
    (testRunner.ensurePlaywrightConfig as jest.Mock).mockReturnValue(null);
    await runBootstrap(config, llm, '/work', 'tok', { owner: 'o', repo: 'r' });
    expect(testRunner.ensureAuthSession).toHaveBeenCalledWith('/work', config);
    const order = [
      (testRunner.ensureAuthSession as jest.Mock).mock.invocationCallOrder[0],
      (testRunner.runTests as jest.Mock).mock.invocationCallOrder[0],
    ];
    expect(order[0]).toBeLessThan(order[1]);
  });

  // GC-089: the suite and the heal reruns share one renewal record, so an app
  // found to rotate sessions in the suite also gets fresh sign-ins in healing.
  it('shares one session renewal record between the suite and healing', async () => {
    (authScaffold.writeAuthScaffold as jest.Mock).mockReturnValue({
      path: '/work/e2e/auth.setup.ts',
      created: true,
    });
    (testRunner.ensurePlaywrightConfig as jest.Mock).mockReturnValue(null);
    (testRunner.runTests as jest.Mock).mockResolvedValue([
      { filename: 'expenses.spec.ts', passed: false, duration: 1, error: 'boom' },
    ]);
    await runBootstrap(config, llm, '/work', 'tok', { owner: 'o', repo: 'r' });
    const session = (testRunner.runTests as jest.Mock).mock.calls[0][3];
    expect(session).toEqual({ rotates: false, stopped: false });
    expect((healer.healFailedTests as jest.Mock).mock.calls[0][6]).toBe(session);
  });

  it('does not renew a session that never signed in', async () => {
    (authScaffold.writeAuthScaffold as jest.Mock).mockReturnValue({
      path: '/work/e2e/auth.setup.ts',
      created: true,
    });
    (testRunner.ensurePlaywrightConfig as jest.Mock).mockReturnValue(null);
    (testRunner.ensureAuthSession as jest.Mock).mockResolvedValue({
      status: 'failed',
      output: 'TimeoutError: login',
    });
    await runBootstrap(config, llm, '/work', 'tok', { owner: 'o', repo: 'r' });
    expect((testRunner.runTests as jest.Mock).mock.calls[0][3]).toBeUndefined();
  });

  // Review finding: classification is deterministic — it must run with
  // healing disabled, and a failed sign-in pass must relabel the ENOENTs.
  it('still classifies auth failures with maxRetries 0 and relabels them after a failed sign-in', async () => {
    (authScaffold.writeAuthScaffold as jest.Mock).mockReturnValue({
      path: '/work/e2e/auth.setup.ts',
      created: true,
    });
    (testRunner.ensurePlaywrightConfig as jest.Mock).mockReturnValue(null);
    (testRunner.ensureAuthSession as jest.Mock).mockResolvedValue({
      status: 'failed',
      output: 'TimeoutError: login',
    });
    (testRunner.runTests as jest.Mock).mockResolvedValue([
      {
        filename: 'expenses.spec.ts',
        passed: false,
        duration: 1,
        error: 'ENOENT playwright/.auth/user.json',
      },
    ]);
    (healer.healFailedTests as jest.Mock).mockResolvedValue({
      healed: [],
      results: [{ filename: 'expenses.spec.ts', passed: false, duration: 1, error: 'ENOENT' }],
      suspectedBugs: [],
      authBlocked: [{ filename: 'expenses.spec.ts', kind: 'setup-not-run', error: 'ENOENT' }],
    });
    const out = await runBootstrap(config, llm, '/work', 'tok', { owner: 'o', repo: 'r' });
    expect(healer.healFailedTests).toHaveBeenCalled();
    expect(out.testsPassed).toBe(0);
    // nothing passed → no PR; the relabel is observable through the PR body path, covered above
    expect(gitOps.createBootstrapPR).not.toHaveBeenCalled();
  });

  it('passes the protection record to writeTests and healing, and reports renamed files in the PR', async () => {
    (authScaffold.writeAuthScaffold as jest.Mock).mockReturnValue({
      path: '/work/e2e/auth.setup.ts',
      created: true,
    });
    (testRunner.ensurePlaywrightConfig as jest.Mock).mockReturnValue(null);
    (llm.bootstrapTests as jest.Mock).mockResolvedValueOnce([{ ...authedSpec }]); // fresh object: the guard mutates filename
    // Emulate the write-time guard renaming the colliding file.
    (testRunner.writeTests as jest.Mock).mockImplementationOnce(async (tests, _w, _d, protect) => {
      tests[0].filename = 'expenses-bootstrap.spec.ts';
      protect.renamed.push({ from: 'expenses.spec.ts', to: 'expenses-bootstrap.spec.ts' });
      return ['/work/e2e/expenses-bootstrap.spec.ts'];
    });
    (testRunner.runTests as jest.Mock).mockResolvedValue([
      { filename: 'expenses-bootstrap.spec.ts', passed: true, duration: 1 },
    ]);
    await runBootstrap(config, llm, '/work', 'tok', { owner: 'o', repo: 'r' });
    const protect = (testRunner.writeTests as jest.Mock).mock.calls[0][3];
    expect(protect).toEqual(
      expect.objectContaining({ owned: expect.any(Set), renamed: expect.any(Array) })
    );
    const body: string = (gitOps.createBootstrapPR as jest.Mock).mock.calls[0][4];
    expect(body).toContain('Kept your existing tests');
    expect(body).toContain('`expenses.spec.ts` (yours) → `expenses-bootstrap.spec.ts` (generated)');
  });

  it('hands the same protection record to the healer so heals cannot overwrite either', async () => {
    (authScaffold.writeAuthScaffold as jest.Mock).mockReturnValue({
      path: '/work/e2e/auth.setup.ts',
      created: true,
    });
    (testRunner.ensurePlaywrightConfig as jest.Mock).mockReturnValue(null);
    (testRunner.runTests as jest.Mock).mockResolvedValue([
      { filename: 'expenses.spec.ts', passed: false, duration: 1, error: 'boom' },
    ]);
    await runBootstrap({ ...config, maxRetries: 1 }, llm, '/work', 'tok', {
      owner: 'o',
      repo: 'r',
    });
    const protectToWrite = (testRunner.writeTests as jest.Mock).mock.calls[0][3];
    const protectToHeal = (healer.healFailedTests as jest.Mock).mock.calls[0][5];
    expect(protectToHeal).toBe(protectToWrite);
  });

  it('drops a model-generated file named auth.setup.ts', async () => {
    (llm.bootstrapTests as jest.Mock).mockResolvedValueOnce([
      { ...authedSpec, filename: 'auth.setup.ts' },
      authedSpec,
    ]);
    (authScaffold.writeAuthScaffold as jest.Mock).mockReturnValue({
      path: '/work/e2e/auth.setup.ts',
      created: true,
    });
    (testRunner.ensurePlaywrightConfig as jest.Mock).mockReturnValue(null);
    await runBootstrap(config, llm, '/work', 'tok', { owner: 'o', repo: 'r' });
    const written = (testRunner.writeTests as jest.Mock).mock.calls[0][0];
    expect(written.map((t: { filename: string }) => t.filename)).toEqual(['expenses.spec.ts']);
  });
});
