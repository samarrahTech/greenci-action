import * as core from '@actions/core';
import * as exec from '@actions/exec';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  SPEC_RESULTS_DIR,
  clearSpecResults,
  ensureAuthSession,
  runTests,
} from '../src/test-runner';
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

describe('traces of a run with several specs (GC-595)', () => {
  let work: string;
  const uploaded = () =>
    (global.fetch as jest.Mock).mock.calls.map(([, init]) => JSON.parse(init.body).test_filename);
  const upload = () =>
    uploadTraces(
      path.join(work, SPEC_RESULTS_DIR),
      path.join(work, 'e2e'),
      'https://api.test',
      'k',
      'p1',
      'r1'
    );
  const put = (...parts: string[]) => write('zip', ...parts);
  const write = (content: string, ...parts: string[]) => {
    const file = path.join(work, ...parts);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };

  /** Like Playwright: empties its output folder on start, then leaves a trace per failure. */
  const playwright = (exitCode: number) =>
    (exec.exec as jest.Mock).mockImplementation(async (_cmd: string, args: string[]) => {
      const output = args.find((a) => a.startsWith('--output='))?.slice('--output='.length);
      const dir = path.join(work, output ?? 'test-results');
      fs.rmSync(dir, { recursive: true, force: true });
      if (exitCode !== 0) put(output ?? 'test-results', 'fails-chromium', 'trace.zip');
      return exitCode;
    });

  beforeEach(() => {
    jest.clearAllMocks();
    work = fs.mkdtempSync(path.join(os.tmpdir(), 'greenci-traces-'));
    global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 201 });
  });
  afterEach(() => fs.rmSync(work, { recursive: true, force: true }));

  it('uploads the traces of every failing spec, named after it', async () => {
    playwright(1);
    await runTests([spec('a.spec.ts'), spec('admin/a.spec.ts')], config, work);
    await upload();
    expect(uploaded().sort()).toEqual([
      path.join('a.spec.ts', 'fails-chromium', 'trace.zip'),
      path.join('admin', 'a.spec.ts', 'fails-chromium', 'trace.zip'),
    ]);
  });

  it('keeps no trace of a spec that passes when it runs again', async () => {
    playwright(1);
    await runTests([spec('a.spec.ts')], config, work);
    playwright(0);
    await runTests([spec('a.spec.ts')], config, work);
    await upload();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('never uploads a sign-in: not its own run, and not as a dependency of a spec', async () => {
    playwright(1);
    process.env.TEST_USER_EMAIL = 'a@b.test';
    process.env.TEST_USER_PASSWORD = 'x';
    try {
      await ensureAuthSession(work, config);
    } finally {
      delete process.env.TEST_USER_EMAIL;
      delete process.env.TEST_USER_PASSWORD;
    }
    expect(exec.exec).toHaveBeenCalled();
    put(SPEC_RESULTS_DIR, 'a.spec.ts', 'auth.setup.ts-authenticate-setup', 'trace.zip');
    put(SPEC_RESULTS_DIR, 'a.spec.ts', 'admin-login.setup.js-sign-in-setup-retry1', 'trace.zip');
    await upload();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('tells by the sources in it whose trace it is, when its folder name is shortened', async () => {
    const source = (file: string, form: string) =>
      form.replace('HASH', createHash('sha1').update(path.join(work, file)).digest('hex'));
    const spec = path.join('admin', 'a.spec.ts');
    const put = (name: string, content: string) =>
      write(content, SPEC_RESULTS_DIR, spec, name, 'trace.zip');
    put('admin-long-ba2d4-name-1', source('e2e/admin/a.spec.ts', 'src/HASH.ts'));
    put('admin-long-ba2d4-name-2', source('e2e/admin/a.spec.ts', 'resources/src@HASH.txt'));
    put('admin-long-ba2d4-name-3', source('e2e/auth.setup.ts', 'src/HASH.ts'));
    put('global-login-4', source('e2e/global-login.ts', 'resources/src@HASH.txt'));
    put('admin-long-ba2d4-name-5', 'no sources');
    put('admin-short-6', 'no sources');
    await upload();
    expect(uploaded().map((name) => path.basename(path.dirname(name)).slice(-1))).toEqual([
      '1',
      '2',
      '6',
    ]);
    expect(core.info).toHaveBeenCalledWith(expect.stringContaining('3 trace file(s) of setup'));
  });

  it.each(['real', 'link'])('knows the spec by its %s path', async (kind) => {
    const real = path.join(work, 'real');
    fs.mkdirSync(real);
    fs.writeFileSync(path.join(real, 'a.spec.ts'), '');
    fs.symlinkSync(real, path.join(work, 'link'));
    const source = kind === 'real' ? fs.realpathSync.native(real) : path.join(work, kind);
    const hash = createHash('sha1').update(path.join(source, 'a.spec.ts')).digest('hex');
    write(`src/${hash}.ts`, SPEC_RESULTS_DIR, 'a.spec.ts', 'long-ba2d4-name', 'trace.zip');
    await uploadTraces(
      path.join(work, SPEC_RESULTS_DIR),
      path.join(work, 'link'),
      'x',
      'k',
      'p',
      'r'
    );
    expect(uploaded()).toHaveLength(1);
  });

  it.each([{ projectId: undefined }, { apiKey: '' }])(
    'leaves the output folder of the repo alone without uploads (%j)',
    async (without) => {
      playwright(1);
      await runTests([spec('a.spec.ts')], { ...config, ...without }, work);
      const args: string[] = (exec.exec as jest.Mock).mock.calls[0][1];
      expect(args.join(' ')).not.toContain('--output');
    }
  );

  it('clears traces of an earlier run, and only those', () => {
    put(SPEC_RESULTS_DIR, 'old.spec.ts', 'trace.zip');
    put('test-results', 'own', 'trace.zip');
    clearSpecResults(work);
    clearSpecResults(work);
    expect(fs.readdirSync(path.join(work, 'test-results'))).toEqual(['own']);
  });

  it('refuses to clear through a link', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'greenci-outside-'));
    fs.mkdirSync(path.join(outside, 'greenci'));
    fs.symlinkSync(outside, path.join(work, 'test-results'));
    expect(() => clearSpecResults(work)).toThrow('symbolic link');
    expect(fs.existsSync(path.join(outside, 'greenci'))).toBe(true);
    fs.rmSync(outside, { recursive: true });
  });

  describe('when the API takes no more uploads (GC-521)', () => {
    const limited = () => ({
      ok: false,
      status: 429,
      headers: new Headers({ 'X-RateLimit-Reset': String(Math.floor(Date.now() / 1000) + 20) }),
    });
    beforeEach(() => {
      for (const name of ['a', 'b', 'c']) put(SPEC_RESULTS_DIR, name, 'trace.zip');
      jest.useFakeTimers();
    });
    afterEach(() => jest.useRealTimers());

    it('waits until the limit resets and sends the same trace again', async () => {
      (global.fetch as jest.Mock)
        .mockResolvedValueOnce({ ok: true, status: 201 })
        .mockResolvedValueOnce(limited());
      const done = upload();
      await jest.advanceTimersByTimeAsync(19_000);
      expect(uploaded()).toHaveLength(2);
      await jest.advanceTimersByTimeAsync(1_000);
      await done;
      expect(uploaded().map((name) => name[0])).toEqual(['a', 'b', 'b', 'c']);
      expect(core.warning).not.toHaveBeenCalled();
    });

    it('waits at most three times a minute long, then says how many are missing', async () => {
      (global.fetch as jest.Mock)
        .mockResolvedValueOnce({ ok: true, status: 201 })
        .mockResolvedValue({ ok: false, status: 429, headers: new Headers() });
      const done = upload();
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
