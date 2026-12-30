import * as core from '@actions/core';
import * as exec from '@actions/exec';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runTests } from '../src/test-runner';
import { uploadTraces } from '../src/trace-uploader';
import type { ActionConfig } from '../src/types';

jest.mock('@actions/core');
jest.mock('@actions/exec');

const PASSWORD = 'Correct7!Horse9';
const FORM = 'Correct7-Horse9';
const folder = `login-with-${FORM}-chromium`;
let work: string;
const saved = process.env.TEST_USER_PASSWORD;

beforeEach(() => {
  jest.clearAllMocks();
  process.env.TEST_USER_PASSWORD = PASSWORD;
  work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'folders-')));
  fs.mkdirSync(path.join(work, 'e2e'));
  fs.mkdirSync(path.join(work, 'test-results', folder), { recursive: true });
  // no "- Name:" line, so the header falls back to the folder name
  fs.writeFileSync(
    path.join(work, 'test-results', folder, 'error-context.md'),
    '# Page snapshot\n\n- text: one\n'
  );
  fs.mkdirSync(path.join(work, 'test-results', `${folder}2`), { recursive: true });
  fs.writeFileSync(
    path.join(work, 'test-results', `${folder}2`, 'error-context.md'),
    '# Page snapshot\n\n- text: two\n'
  );
});
afterEach(() => {
  if (saved === undefined) delete process.env.TEST_USER_PASSWORD;
  else process.env.TEST_USER_PASSWORD = saved;
  fs.rmSync(work, { recursive: true, force: true });
});

const run = (code: number) => {
  (exec.exec as jest.Mock).mockImplementation(async (_c, args: string[], o) => {
    if (args.includes('test'))
      o.listeners.stdout(
        Buffer.from(
          `    Error Context: test-results/${folder}/error-context.md\n    Error Context: test-results/${folder}2/error-context.md\n`
        )
      );
    return args.includes('test') ? code : 0;
  });
  const config = { testDir: 'e2e', baseUrl: '', sendPageSnapshot: true } as unknown as ActionConfig;
  return runTests([{ filename: 'login.spec.ts', code: "test('a', () => {});" }], config, work);
};
const logged = () =>
  [core.info, core.warning].flatMap((f) => (f as jest.Mock).mock.calls.flat()).join('\n');

it('failing spec: no folder form in snapshot, error, stdout or log', async () => {
  const [r] = await run(1);
  expect(r.pageSnapshot).toContain('text: one');
  expect(r.pageSnapshot).toContain('# login-with-***-chromium');
  for (const out of [r.pageSnapshot, r.error, r.stdout, logged()]) expect(out).not.toContain(FORM);
});

it('passing spec: no folder form in stdout', async () => {
  const [r] = await run(0);
  expect(r.stdout).toContain('login-with-***-chromium');
});

it('trace upload log does not name the password folder', async () => {
  const file = path.join(work, 'test-results', folder, 'trace.zip');
  fs.writeFileSync(file, 'x');
  const fetchMock = jest.fn().mockResolvedValue({ ok: true, status: 200 });
  global.fetch = fetchMock as unknown as typeof fetch;
  await uploadTraces(path.join(work, 'test-results'), [file], 'http://x.invalid', 'k', 'p', 'r');
  expect(logged()).toContain('login-with-***-chromium');
  expect(logged()).not.toContain(FORM);
  expect(JSON.parse(fetchMock.mock.calls[0][1].body).test_filename).not.toContain(FORM);
});

it('two projects of one test: the folder in the header is hidden', async () => {
  for (const [dir, text] of [
    [folder, 'one'],
    [`${folder}2`, 'two'],
  ])
    fs.writeFileSync(
      path.join(work, 'test-results', dir, 'error-context.md'),
      `# Test info\n\n- Name: same\n\n# Page snapshot\n\n- text: ${text}\n`
    );
  const [r] = await run(1);
  expect(r.pageSnapshot).toContain('# same (login-with-***-chromium)');
});
