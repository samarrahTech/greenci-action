import * as core from '@actions/core';
import * as exec from '@actions/exec';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SPEC_RESULTS_DIR, specTraces, startSpecTraces } from '../src/spec-traces';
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
  const upload = (files = specTraces() ?? []) =>
    uploadTraces(path.join(work, SPEC_RESULTS_DIR), files, 'https://api.test', 'k', 'p1', 'r1');
  const put = (...parts: string[]) => {
    const file = path.resolve(work, ...parts);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'zip');
    return file;
  };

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
          const suite = { file, specs: [{ tests: [{ status, results: [{ attachments }] }] }] };
          return ran.nested ? { file, suites: [suite] } : suite;
        });
        atEnd(dir);
        if (args.includes('--reporter=line,json')) {
          const rootDir = fs.realpathSync(path.join(work, 'e2e'));
          const report = JSON.stringify({ config: { rootDir }, suites });
          expect(env.PLAYWRIGHT_JSON_OUTPUT_NAME).toBe(env.PLAYWRIGHT_JSON_OUTPUT_FILE);
          fs.writeFileSync(env.PLAYWRIGHT_JSON_OUTPUT_FILE, report);
        }
        return tests.some(({ status }) => (status ?? 'unexpected') === 'unexpected') ? 1 : 0;
      }
    );
  /** The result folders that are left after the run. */
  const kept = () => (fs.existsSync(path.join(work, SPEC_RESULTS_DIR)) ? inResults() : []);
  const inResults = () =>
    fs
      .readdirSync(path.join(work, SPEC_RESULTS_DIR), { recursive: true, encoding: 'utf8' })
      .filter((name) => path.basename(name) === 'error-context.md')
      .map((name) => path.dirname(name));
  const temporary = () => fs.readdirSync(process.env.RUNNER_TEMP!);
  const lastRun = () => (exec.exec as jest.Mock).mock.calls.at(-1);

  beforeEach(() => {
    jest.clearAllMocks();
    atEnd = () => {};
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
    expect(specTraces()).toEqual([]);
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
    expect(specTraces()).toEqual([]);
  });

  it('never uploads a file that another spec depends on, in any order and under any name', async () => {
    for (const order of [
      ['a.spec.ts', 'auth-setup.spec.ts'],
      ['auth-setup.spec.ts', 'a.spec.ts'],
    ]) {
      startSpecTraces(work, config);
      for (const name of order) {
        playwright(
          { folder: 'own' },
          ...(name === 'a.spec.ts'
            ? [{ file: 'auth-setup.spec.ts', folder: 'sign-in', status: 'expected' as const }]
            : [])
        );
        await runTests([spec(name)], config, work);
      }
      expect(specTraces()).toHaveLength(1);
      await upload();
      expect(uploaded()).toEqual([path.join('a.spec.ts', 'own', 'trace.zip')]);
      expect(kept()).toEqual([path.join('a.spec.ts', 'own')]);
      (global.fetch as jest.Mock).mockClear();
    }
    expect(core.info).toHaveBeenCalledWith(expect.stringContaining('output of a sign-in file'));
    startSpecTraces(work, config);
    playwright({});
    await runTests([spec('auth-setup.spec.ts')], config, work);
    expect(specTraces()).toHaveLength(1);
  });

  it('leaves out a trace that Playwright has deleted again', async () => {
    playwright({ gone: true }, { folder: 'b' });
    await runTests([spec('a.spec.ts')], config, work);
    expect(specTraces()).toEqual([
      path.join(work, SPEC_RESULTS_DIR, 'a.spec.ts', 'b', 'trace.zip'),
    ]);
  });

  it('takes the numbered traces of an old Playwright', async () => {
    playwright({ attached: 'trace-1.zip' });
    await runTests([spec('a.spec.ts')], config, work);
    expect(specTraces()).toHaveLength(1);
  });

  it('has nothing in the workspace while a sign-in can run, nor when a worker writes late', async () => {
    put('e2e', 'auth.setup.ts');
    let output = '';
    atEnd = (dir) => {
      output = dir;
      expect(fs.existsSync(path.join(work, 'test-results'))).toBe(false);
    };
    playwright({ file: 'auth.setup.ts', folder: 'sign-in' });
    await runAuthSetup(work, config);
    put(output, 'sign-in', 'error-context.md');
    await runTests([spec('a.spec.ts')], config, work);
    put(output, 'sign-in', 'error-context.md');
    expect(output.startsWith(realWork)).toBe(false);
    expect(kept()).toEqual([]);
    expect(temporary()).toHaveLength(2);
  });

  it('names the files where they are after the run', async () => {
    const context = path.join('fails-chromium', 'error-context.md');
    playwright({});
    const run = (exec.exec as jest.Mock).getMockImplementation()!;
    (exec.exec as jest.Mock).mockImplementation(async (cmd, args, options) => {
      atEnd = (dir) => {
        fs.writeFileSync(
          path.join(dir, context),
          '# Page snapshot\n\n```yaml\n- button "Save"\n```\n'
        );
        const shown = path.relative(realWork, path.join(dir, context));
        options.listeners.stdout(Buffer.from(`    Error Context: ${shown}\n`));
        options.listeners.stderr(Buffer.from(`see ${path.join(dir, context)}`));
      };
      return run(cmd, args, options);
    });
    const [result] = await runTests(
      [spec('a.spec.ts')],
      { ...config, sendPageSnapshot: true },
      work
    );
    const file = path.join(SPEC_RESULTS_DIR, 'a.spec.ts', context);
    expect(result.stdout).toBe(`    Error Context: ${file}\n`);
    expect(result.error).toBe(`see ${path.join(work, file)}`);
    expect(result.pageSnapshot).toContain('- button "Save"');
  });

  it('reports the test as it ran when its output cannot be copied', async () => {
    playwright({ status: 'expected' }, { folder: 'b', status: 'flaky' });
    // Node refuses to copy a pipe.
    atEnd = (dir) => void execFileSync('mkfifo', [path.join(dir, 'a-pipe')]);
    const [result] = await runTests([spec('a.spec.ts')], config, work);
    expect(result.passed).toBe(true);
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('was not kept'));
    expect(specTraces()).toEqual([]);
  });

  it('copies nothing through a link that a test made', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'greenci-outside-'));
    playwright({});
    atEnd = () => fs.symlinkSync(outside, path.join(work, 'test-results'));
    await runTests([spec('a.spec.ts')], config, work);
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('symbolic link'));
    expect(specTraces()).toEqual([]);
    fs.rmSync(outside, { recursive: true });
  });

  it.each(['expected', 'unexpected'] as const)(
    'neither uploads nor keeps the output of a setup file by its name (%s)',
    async (status) => {
      playwright({ status });
      await runTests([spec('login.setup.spec.ts')], config, work);
      expect(specTraces()).toEqual([]);
      expect(fs.existsSync(path.join(work, 'test-results'))).toBe(false);
    }
  );

  it('keeps every folder of the own tests next to those of a sign-in', async () => {
    playwright(
      { folder: 'failed' },
      { folder: 'passed', status: 'expected', nested: true },
      { file: 'auth.setup.ts', folder: 'sign-in' }
    );
    await runTests([spec('a.spec.ts')], config, work);
    expect(kept().sort()).toEqual([
      path.join('a.spec.ts', 'failed'),
      path.join('a.spec.ts', 'passed'),
    ]);
  });

  it('keeps nothing of a run whose report is missing: a sign-in can be in it', async () => {
    playwright({});
    const run = (exec.exec as jest.Mock).getMockImplementation()!;
    (exec.exec as jest.Mock).mockImplementation(async (cmd, args, options) => {
      const code = await run(cmd, args, options);
      fs.rmSync(options.env.PLAYWRIGHT_JSON_OUTPUT_FILE);
      return code;
    });
    await runTests([spec('a.spec.ts')], config, work);
    expect(kept()).toEqual([]);
  });

  it.each([
    ['its own setup file', ['auth.setup.ts']],
    ['a setup file elsewhere', []],
  ])(
    'runs the sign-in of %s apart from the specs, and keeps nothing of it',
    async (_label, setup) => {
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
      expect(lastRun()[1].join(' ')).toMatch(/auth.*--output=.*greenci-playwright-/);
      expect(fs.readdirSync(path.join(work, 'test-results'))).toEqual(['greenci']);
      expect(specTraces()).toHaveLength(1);
      expect(fs.existsSync(specTraces()![0])).toBe(true);
    }
  );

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
    expect(specTraces()).toEqual([]);
  });

  it('uploads nothing of a run without a report, and removes the reports', async () => {
    (exec.exec as jest.Mock).mockResolvedValue(1);
    await runTests([spec('a.spec.ts')], config, work);
    expect(specTraces()).toEqual([]);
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
      expect(specTraces()).toEqual([]);
    }
    (exec.exec as jest.Mock).mockRejectedValue(new Error('no npx'));
    await runTests([spec('a.spec.ts')], config, work);
    playwright({});
    await runTests([spec('a.spec.ts')], config, work);
    expect(temporary()).toEqual([]);
  });

  it('keeps a line break in a file name out of the log', async () => {
    await upload([put(SPEC_RESULTS_DIR, 'a\r\n::error::b.spec.ts', 'trace.zip')]);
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

  it('clears traces of an earlier run, and only those', () => {
    put(SPEC_RESULTS_DIR, 'old.spec.ts', 'trace.zip');
    put('test-results', 'own', 'trace.zip');
    startSpecTraces(work, config);
    startSpecTraces(work, config);
    expect(fs.readdirSync(path.join(work, 'test-results'))).toEqual(['own']);
  });

  it('refuses to clear or write through a link', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'greenci-outside-'));
    fs.mkdirSync(path.join(outside, 'greenci'));
    fs.symlinkSync(outside, path.join(work, 'test-results'));
    startSpecTraces(work, config);
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('symbolic link'));
    expect(fs.existsSync(path.join(outside, 'greenci'))).toBe(true);
    expect(specTraces()).toBeNull();
    (exec.exec as jest.Mock).mockResolvedValue(0);
    await runTests([spec('a.spec.ts')], config, work);
    expect(lastRun()[1].join(' ')).not.toContain('--output');
    fs.rmSync(outside, { recursive: true });
  });

  describe('when the API takes no more uploads (GC-521)', () => {
    const limited = () => ({
      ok: false,
      status: 429,
      headers: new Headers({ 'X-RateLimit-Reset': String(Math.floor(Date.now() / 1000) + 20) }),
    });
    let files: string[];
    beforeEach(() => {
      files = ['a', 'b', 'c'].map((name) => put(SPEC_RESULTS_DIR, name, 'trace.zip'));
      jest.useFakeTimers();
    });
    afterEach(() => jest.useRealTimers());

    it('waits until the limit resets and sends the same trace again', async () => {
      (global.fetch as jest.Mock)
        .mockResolvedValueOnce({ ok: true, status: 201 })
        .mockResolvedValueOnce(limited());
      const done = upload(files);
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
      const done = upload(files);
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
      const done = upload(files);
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
      const done = upload(files);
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
