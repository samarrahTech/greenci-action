import * as core from '@actions/core';
import * as exec from '@actions/exec';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { removeSpecResults, specTraces, startSpecTraces } from '../src/spec-traces';
import { ensureAuthSession, runAuthSetup, runTests } from '../src/test-runner';
import { uploadTraces } from '../src/trace-uploader';
import type { ActionConfig } from '../src/types';

jest.mock('@actions/core');
jest.mock('@actions/exec');

const config = {
  apiKey: 'k',
  projectId: 'p1',
  testDir: 'e2e',
  baseUrl: 'http://localhost:3000',
} as ActionConfig;

const spec = (filename: string) => ({
  filename,
  code: "test('a')",
  description: '',
  confidence: 1,
});

/** One test in the report of the stand-in for Playwright. */
interface Ran {
  /** The file that was loaded; default: the spec. */
  file?: string;
  project?: string;
  status?: 'expected' | 'unexpected' | 'flaky' | 'skipped';
  folder?: string;
  /** Default: trace.zip in the folder. */
  attached?: string;
  name?: string;
  nested?: boolean;
  /** Playwright deleted its output. */
  gone?: boolean;
}

describe('traces of a run with several specs (GC-595)', () => {
  const runnerTemp = process.env.RUNNER_TEMP;
  let work: string;
  let realWork: string;
  let links: string;
  const uploaded = () =>
    (global.fetch as jest.Mock).mock.calls.map(([, init]) => JSON.parse(init.body).test_filename);
  const files = () => specTraces()?.files;
  const upload = (dir = specTraces()!.dir, names = files()!) =>
    uploadTraces(dir, names, 'https://api.test', 'k', 'p1', 'r1');
  const put = (...parts: string[]) => {
    const file = path.resolve(work, ...parts);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'zip');
    return file;
  };

  /** The projects in the repo's Playwright config. */
  let projects: { name: string; dependencies?: string[]; teardown?: string }[];
  /** Runs in the stand-in when Playwright has written its files. */
  let atEnd: (output: string) => void;
  /** Like Playwright: empties its output folder on start, then leaves traces and a report. */
  const playwright = (...tests: Ran[]) =>
    (exec.exec as jest.Mock).mockImplementation(
      async (_cmd: string, args: string[], { env }: { env: Record<string, string> }) => {
        const output = args.find((a) => a.startsWith('--output='))?.slice('--output='.length);
        const dir = path.resolve(work, output ?? 'test-results');
        fs.rmSync(dir, { recursive: true, force: true });
        const suites = tests.map((ran) => {
          const trace = put(dir, ran.folder ?? 'fails-chromium', ran.attached ?? 'trace.zip');
          put(dir, ran.folder ?? 'fails-chromium', 'error-context.md');
          if (ran.gone) fs.rmSync(trace);
          const file = ran.file ?? args[2].replace(/^.*\/e2e\/|[\\$]/g, '');
          const attachments = [
            {
              name: ran.name ?? 'trace',
              path: path.join(fs.realpathSync(path.dirname(trace)), path.basename(trace)),
            },
            { name: 'log' },
          ];
          const status = ran.status ?? 'unexpected';
          const suite = {
            file,
            specs: [
              {
                tests: [
                  { projectName: ran.project ?? 'chromium', status, results: [{ attachments }] },
                ],
              },
            ],
          };
          return ran.nested ? { file, suites: [suite] } : suite;
        });
        atEnd(dir);
        const [, reporter] = args.join('\n').match(/^--reporter=line,json,(.*)$/m) ?? [];
        if (reporter) {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          new (require(reporter))().onBegin({ projects });
          const rootDir = fs.realpathSync(path.join(work, 'e2e'));
          const report = JSON.stringify({ config: { rootDir }, suites });
          expect(env.PLAYWRIGHT_JSON_OUTPUT_NAME).toBe(env.PLAYWRIGHT_JSON_OUTPUT_FILE);
          fs.writeFileSync(env.PLAYWRIGHT_JSON_OUTPUT_FILE, report);
        }
        return tests.some(({ status }) => (status ?? 'unexpected') === 'unexpected') ? 1 : 0;
      }
    );
  const temporary = () => fs.readdirSync(process.env.RUNNER_TEMP!);
  const lastRun = () => (exec.exec as jest.Mock).mock.calls.at(-1);

  beforeEach(() => {
    jest.clearAllMocks();
    atEnd = () => {};
    projects = [{ name: 'chromium' }];
    // Playwright reports real paths, the workspace can be known by a link.
    realWork = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'greenci-traces-')));
    links = fs.mkdtempSync(path.join(os.tmpdir(), 'greenci-links-'));
    work = path.join(links, 'repo');
    fs.symlinkSync(realWork, work);
    process.env.RUNNER_TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'greenci-temp-'));
    global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 201 });
    for (const name of [
      'a.spec.ts',
      'admin/a.spec.ts',
      'login.setup.spec.ts',
      'auth-setup.spec.ts',
    ])
      put('e2e', name);
    startSpecTraces(work, config);
  });
  afterEach(() => {
    removeSpecResults();
    fs.rmSync(links, { recursive: true, force: true });
    fs.rmSync(realWork, { recursive: true, force: true });
    fs.rmSync(process.env.RUNNER_TEMP!, { recursive: true, force: true });
    if (runnerTemp === undefined) delete process.env.RUNNER_TEMP;
    else process.env.RUNNER_TEMP = runnerTemp;
  });

  it('uploads the traces of every failing spec, named after it', async () => {
    playwright({}, { folder: 'fails-chromium-retry1', nested: true });
    await runTests([spec('a.spec.ts'), spec('admin/a.spec.ts')], config, work);
    await upload();
    expect(uploaded()).toEqual([
      path.join('a.spec.ts', 'fails-chromium', 'trace.zip'),
      path.join('a.spec.ts', 'fails-chromium-retry1', 'trace.zip'),
      path.join('admin', 'a.spec.ts', 'fails-chromium', 'trace.zip'),
      path.join('admin', 'a.spec.ts', 'fails-chromium-retry1', 'trace.zip'),
    ]);
  });

  it('keeps no trace of a spec that passes when it runs again', async () => {
    playwright({});
    await runTests([spec('a.spec.ts')], config, work);
    playwright({ status: 'expected' });
    await runTests([spec('a.spec.ts')], config, work);
    expect(files()).toEqual([]);
  });

  it('takes the trace of a flaky test, and none of a passing or skipped one', async () => {
    playwright(
      { status: 'flaky', folder: 'flaky' },
      { status: 'expected', folder: 'ok' },
      { status: 'skipped', folder: 'skipped' }
    );
    await runTests([spec('a.spec.ts')], config, work);
    await upload();
    expect(uploaded()).toEqual([path.join('a.spec.ts', 'flaky', 'trace.zip')]);
  });

  it('never uploads a sign-in: not as a dependency of a spec, whatever its name', async () => {
    playwright(
      { file: 'auth.setup.ts', folder: '1' },
      { file: 'global-login.ts', folder: '2' },
      { file: path.join('admin', 'a.spec.ts'), folder: '3' }
    );
    await runTests([spec('a.spec.ts')], config, work);
    expect(files()).toEqual([]);
  });

  it.each([
    ['needs', { dependencies: ['login'] }],
    ['has as its teardown', { teardown: 'login' }],
  ])('never uploads a file of a project that another one %s', async (_label, other) => {
    projects = [{ name: 'login' }, { name: 'chromium', ...other }];
    for (const nested of [false, true]) {
      // In both projects, as without testIgnore.
      playwright({ folder: '1' }, { project: 'login', folder: '2', nested });
      await runTests([spec('auth-setup.spec.ts')], config, work);
      expect(files()).toEqual([]);
    }
    playwright({ folder: 'own' }, { file: 'auth-setup.spec.ts', project: 'login', folder: '1' });
    await runTests([spec('a.spec.ts')], config, work);
    expect(files()).toEqual([path.join(specTraces()!.dir, 'a.spec.ts', 'own', 'trace.zip')]);
  });

  it('uploads nothing when the projects are not known', async () => {
    playwright({});
    const run = (exec.exec as jest.Mock).getMockImplementation()!;
    (exec.exec as jest.Mock).mockImplementation(async (cmd, args, options) => {
      const code = await run(cmd, args, options);
      const dir = path.dirname(options.env.PLAYWRIGHT_JSON_OUTPUT_FILE);
      fs.rmSync(path.join(dir, 'needed-projects.json'));
      return code;
    });
    await runTests([spec('a.spec.ts')], config, work);
    expect(files()).toEqual([]);
  });

  it('leaves out a trace that Playwright has deleted again', async () => {
    playwright({ gone: true }, { folder: 'b' });
    await runTests([spec('a.spec.ts')], config, work);
    expect(files()).toEqual([path.join(specTraces()!.dir, 'a.spec.ts', 'b', 'trace.zip')]);
  });

  it('takes the numbered traces of an old Playwright', async () => {
    playwright({ attached: 'trace-1.zip' });
    await runTests([spec('a.spec.ts')], config, work);
    expect(files()).toHaveLength(1);
  });

  it('writes nothing into the workspace, and removes everything at the end', async () => {
    put('e2e', 'auth.setup.ts');
    const inWorkspace = () => fs.readdirSync(path.join(work, 'test-results'));
    const seen: string[][] = [];
    atEnd = () => void seen.push(inWorkspace());
    playwright({ file: 'auth.setup.ts', folder: 'sign-in' });
    await runAuthSetup(work, config);
    await runTests([spec('auth-setup.spec.ts'), spec('a.spec.ts')], config, work);
    expect([...seen, inWorkspace()]).toEqual([[], [], [], []]);
    expect(temporary()).toHaveLength(1);
    removeSpecResults();
    expect(temporary()).toEqual([]);
    expect(specTraces()).toBeNull();
    removeSpecResults();
  });

  it('gives the healer the page of the failed test', async () => {
    const run = playwright({}).getMockImplementation()!;
    (exec.exec as jest.Mock).mockImplementation(async (cmd, args, options) => {
      atEnd = (dir) => {
        const file = path.join(dir, 'fails-chromium', 'error-context.md');
        fs.writeFileSync(file, '# Page snapshot\n\n```yaml\n- button "Save"\n```\n');
        const shown = path.relative(realWork, file);
        options.listeners.stdout(Buffer.from(`    Error Context: ${shown}\n`));
      };
      return run(cmd, args, options);
    });
    const send = { ...config, sendPageSnapshot: true };
    const [result] = await runTests([spec('a.spec.ts')], send, work);
    expect(result.pageSnapshot).toContain('- button "Save"');
  });

  it('works where test-results cannot be made', async () => {
    fs.rmSync(path.join(work, 'test-results'), { recursive: true });
    fs.writeFileSync(path.join(work, 'test-results'), '');
    startSpecTraces(work, config);
    playwright({});
    await runTests([spec('a.spec.ts')], config, work);
    expect(files()).toHaveLength(1);
  });

  it('collects nothing when the temporary folder cannot be used', () => {
    process.env.RUNNER_TEMP = path.join(work, 'missing');
    startSpecTraces(work, config);
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('not uploaded'));
    expect(specTraces()).toBeNull();
    process.env.RUNNER_TEMP = links;
  });

  it.each(['expected', 'unexpected'] as const)(
    'never uploads a setup file by its name (%s)',
    async (status) => {
      playwright({ status });
      await runTests([spec('login.setup.spec.ts')], config, work);
      expect(files()).toEqual([]);
    }
  );

  it.each([
    ['its own setup file', ['auth.setup.ts']],
    ['a setup file elsewhere', []],
  ])('runs the sign-in of %s apart from the specs', async (_label, setup) => {
    for (const name of setup) put('e2e', name);
    playwright({});
    await runTests([spec('a.spec.ts')], config, work);
    process.env.TEST_USER_EMAIL = 'a@b.test';
    process.env.TEST_USER_PASSWORD = 'x';
    try {
      await ensureAuthSession(work, config);
    } finally {
      delete process.env.TEST_USER_EMAIL;
      delete process.env.TEST_USER_PASSWORD;
    }
    expect(lastRun()[1].join(' ')).toMatch(/auth.*--output=.*greenci-playwright-[^/]*\/sign-in$/);
    expect(files()).toHaveLength(1);
    expect(fs.existsSync(files()![0])).toBe(true);
  });

  it('takes only trace files in the folder of the spec', async () => {
    const outside = put('outside', 'trace.zip');
    playwright(
      { attached: 'customers.zip' },
      { name: 'mine' },
      {
        attached: outside,
        folder: 'x',
      }
    );
    await runTests([spec('a.spec.ts')], config, work);
    expect(files()).toEqual([]);
  });

  it('takes no trace that is a link to another file', async () => {
    const secret = put('outside', 'secret');
    playwright({});
    atEnd = (dir) => {
      const trace = path.join(dir, 'fails-chromium', 'trace.zip');
      fs.rmSync(trace);
      fs.symlinkSync(secret, trace);
    };
    await runTests([spec('a.spec.ts')], config, work);
    expect(files()).toEqual([]);
  });

  it('uploads nothing of a run without a report', async () => {
    playwright({});
    await runTests([spec('a.spec.ts')], config, work);
    expect(files()).toHaveLength(1);
    (exec.exec as jest.Mock).mockResolvedValue(1);
    await runTests([spec('a.spec.ts')], config, work);
    expect(files()).toEqual([]);
    expect(core.info).toHaveBeenCalledWith(
      expect.stringContaining('No readable Playwright report')
    );
    for (const report of ['{"suites": []', '{}', '{"config":{"rootDir":"/"},"suites":[null]}']) {
      (exec.exec as jest.Mock).mockImplementation(async (_cmd, _args, { env }) => {
        fs.writeFileSync(env.PLAYWRIGHT_JSON_OUTPUT_FILE, report);
        return 0;
      });
      const [result] = await runTests([spec('a.spec.ts')], config, work);
      expect(result.passed).toBe(true);
      expect(files()).toEqual([]);
    }
    (exec.exec as jest.Mock).mockRejectedValue(new Error('no npx'));
    await runTests([spec('a.spec.ts')], config, work);
    playwright({});
    await runTests([spec('a.spec.ts')], config, work);
  });

  it('keeps a line break in a file name out of the log', async () => {
    await upload(work, [put('a\r\n::error::b.spec.ts', 'trace.zip')]);
    const lines = (core.info as jest.Mock).mock.calls.map(([line]) => line);
    expect(lines.join('')).toContain('a  ::error::b.spec.ts');
    expect(lines.filter((line) => /[\r\n]/.test(line))).toEqual([]);
  });

  it.each([{ projectId: undefined }, { apiKey: '' }])(
    'leaves the output folder of the repo alone without uploads (%j)',
    async (without) => {
      startSpecTraces(work, { ...config, ...without });
      playwright({});
      await runTests([spec('a.spec.ts')], { ...config, ...without }, work);
      const [, args, { env }] = lastRun();
      expect(args).toContain('--reporter=line');
      expect(args.join(' ')).not.toContain('--output');
      expect(env.PLAYWRIGHT_JSON_OUTPUT_FILE).toBeUndefined();
      expect(specTraces()).toBeNull();
    }
  );

  it('starts again without the traces of an earlier run', async () => {
    playwright({});
    await runTests([spec('a.spec.ts')], config, work);
    startSpecTraces(work, config);
    expect(files()).toEqual([]);
    expect(temporary()).toHaveLength(1);
  });

  describe('when the API takes no more uploads (GC-521)', () => {
    const limited = () => ({
      ok: false,
      status: 429,
      headers: new Headers({ 'X-RateLimit-Reset': String(Math.floor(Date.now() / 1000) + 20) }),
    });
    let three: string[];
    beforeEach(() => {
      three = ['a', 'b', 'c'].map((name) => put(name, 'trace.zip'));
      jest.useFakeTimers();
    });
    afterEach(() => jest.useRealTimers());

    it('waits until the limit resets and sends the same trace again', async () => {
      (global.fetch as jest.Mock)
        .mockResolvedValueOnce({ ok: true, status: 201 })
        .mockResolvedValueOnce(limited());
      const done = upload(work, three);
      await jest.advanceTimersByTimeAsync(19_000);
      expect(uploaded()).toHaveLength(2);
      await jest.advanceTimersByTimeAsync(1_000);
      await done;
      expect(uploaded().map((name) => name[0])).toEqual(['a', 'b', 'b', 'c']);
      expect(core.warning).not.toHaveBeenCalled();
    });

    it('counts the wait on the clock of the API, not on that of the runner', async () => {
      const api = Date.now() - 50_000;
      const headers = new Headers({
        Date: new Date(api).toUTCString(),
        'X-RateLimit-Reset': String(Math.floor(api / 1000) + 40),
      });
      (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: false, status: 429, headers });
      const done = upload(work, three);
      await jest.advanceTimersByTimeAsync(39_000);
      expect(uploaded()).toHaveLength(1);
      await jest.advanceTimersByTimeAsync(1_000);
      await done;
      expect(uploaded()).toHaveLength(4);
    });

    it('counts the waits of the whole run', async () => {
      (global.fetch as jest.Mock)
        .mockResolvedValueOnce(limited())
        .mockResolvedValueOnce(limited())
        .mockResolvedValueOnce({ ok: true, status: 201 })
        .mockResolvedValue(limited());
      const done = upload(work, three);
      await jest.advanceTimersByTimeAsync(300_000);
      await done;
      expect(uploaded().map((name) => name[0])).toEqual(['a', 'a', 'a', 'b', 'b']);
    });

    it('waits at most three times a minute long, then says how many are missing', async () => {
      (global.fetch as jest.Mock)
        .mockResolvedValueOnce({ ok: true, status: 201 })
        .mockResolvedValueOnce({ ok: false, status: 429, headers: new Headers() })
        .mockResolvedValue({
          ok: false,
          status: 429,
          headers: new Headers({
            'X-RateLimit-Reset': String(Math.floor(Date.now() / 1000) + 900),
          }),
        });
      const done = upload(work, three);
      await jest.advanceTimersByTimeAsync(180_000);
      await done;
      expect(uploaded()).toHaveLength(5);
      expect(core.warning).toHaveBeenCalledTimes(1);
      expect(core.warning).toHaveBeenCalledWith(
        '2 trace file(s) were not uploaded: too many for one run'
      );
    });
  });
});
