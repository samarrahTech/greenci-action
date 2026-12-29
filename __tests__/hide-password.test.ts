import * as exec from '@actions/exec';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { hidePasswordFields, hideTestPassword } from '../src/hide-password';
import { readPageSnapshot, runPlaywrightFile, runTests } from '../src/test-runner';
import type { ActionConfig } from '../src/types';

jest.mock('@actions/core');
jest.mock('@actions/exec');

const hide = (text: string, password: string | undefined) =>
  hideTestPassword(text, { TEST_USER_PASSWORD: password });

describe('hideTestPassword (GC-609)', () => {
  const odd = `a"b'c: #d\\e &é+f`;
  it.each([
    ['call log', 'S3cretPassw0rd', '  - fill("S3cretPassw0rd")', '  - fill("***")'],
    ['more than once', 'S3cretPassw0rd', 'S3cretPassw0rd S3cretPassw0rd', '*** ***'],
    [
      'colored difference',
      'S3cretPassw0rd',
      '\x1b[31m"S3cret\x1b[7mPa\x1b[27mssw0rd"\x1b[39m',
      '"***"',
    ],
    [
      'outside the basic plane',
      'pä😀ss-w9',
      'fill("pä😀ss-w9") p%C3%A4%F0%9F%98%80ss-w9',
      'fill("***") ***',
    ],
    ['as typed', odd, `fill("${odd}")`, 'fill("***")'],
    ['in a quoted string', odd, `Received: ${JSON.stringify(odd)}`, 'Received: "***"'],
    ['in a URL', odd, `/?p=${encodeURIComponent(odd)}&x=1`, '/?p=***&x=1'],
    [
      'in a URL as the browser writes it',
      odd,
      `/?p=${encodeURIComponent(odd).replace(/'/g, '%27').toLowerCase()}`,
      '/?p=***',
    ],
    ['in a submitted form', odd, `/?${new URLSearchParams({ p: odd })}`, '/?p=***'],
    [
      'in HTML',
      `a"b&c<d>e'f`,
      '<input value="a&quot;b&amp;c&lt;d&gt;e&#39;f">',
      '<input value="***">',
    ],
    ['pattern characters', 'a.b*c(d)[e]$^|{2}/-?', 'x a.b*c(d)[e]$^|{2}/-? y', 'x *** y'],
    ['in a locator', `My'S-pw9`, `getByText('My\\'S-pw9')`, `getByText('***')`],
    ['in a quoted key of the page', `My'S: pw9`, `- 'button "My''S: pw9"'`, `- 'button "***"'`],
    ['in a pattern', 'S3$Pw9.x', 'pattern: /S3\\$Pw9\\.x/', 'pattern: /***/'],
    [
      'as JSON in a URL',
      odd,
      `/?q=${encodeURIComponent(JSON.stringify({ p: odd }))}`,
      '/?q=%7B%22p%22%3A%22***%22%7D',
    ],
    ['word in a pattern', 'sunshine', 'pattern: /sunshine/', 'pattern: /***/'],
    ['with white space collapsed', 'Horse9  staple', 'Horse9 staple', '***'],
    [
      'cut by Playwright',
      'S3cretPassw0rd',
      '<div>now S3cretPas…</div> S3c…',
      '<div>now ***</div> S3c…',
    ],
    [
      'many backslashes',
      '\\'.repeat(30) + 'x',
      `${'\\'.repeat(5000)} ${'\\'.repeat(60)}x`,
      `${'\\'.repeat(5000)} ***`,
    ],
    ['colored word', 'sunshine', '"user \x1b[7msunsh\x1b[27min\x1b[7me\x1b[27m"', '"user ***"'],
    [
      'word in a URL',
      'sunshine',
      'at http://app.test/reset/sunshine?q=%22sunshine%22',
      'at http://app.test/reset/***?q=%22***%22',
    ],
    ['word after an escaped line break', 'sunshine', '"a\\nsunshine"', '"a\\n***"'],
    [
      'a secret saved with a line break',
      'S3cretPassw0rd\n',
      'fill("S3cretPassw0rd")',
      'fill("***")',
    ],
  ])('replaces it: %s', (_, password, text, expected) => {
    expect(hide(text, password)).toBe(expected);
  });

  it.each(['test', 'Password', 'e2e'])(
    'keeps paths and longer words with the password %s',
    (pw) => {
      const text = `Error: No ${pw}s found\n  ${pw}-results/my-${pw}/x.md\n  a.${pw}.ts ${pw}.spec.ts e2e/${pw}/a b.${pw} c`;
      expect(hide(text, pw)).toBe(text);
      expect(hide(`fill("${pw}") /?p=${pw}&x`, pw)).toBe('fill("***") /?p=***&x');
    }
  );

  it.each(['Error', 'tests', 'found', 'net', 'e2e-tests', 'greenci9'])(
    'keeps what the action reads in the output with the password %s',
    (pw) => {
      const text = `Error: No tests found\nnet::ERR_CONNECTION_REFUSED at http://localhost:3000/\n    Error Context: ../greenci9-x/e2e-tests/error-context.md`;
      const shown = hide(text, pw);
      expect(shown).toContain(
        'No tests found\nnet::ERR_CONNECTION_REFUSED at http://localhost:3000/'
      );
      expect(shown).toContain('    Error Context: ../greenci9-x/e2e-tests/error-context.md');
    }
  );

  it('keeps the address and longer words of a URL', () => {
    const text = 'http://test.app/latest/testing';
    expect(hide(text, 'test')).toBe(text);
  });

  it('finds a mixed password inside other text', () => {
    expect(hide('xTest1234x', 'Test1234')).toBe('x***x');
  });

  it.each([undefined, '', ' \n'])('changes nothing without a password (%j)', (password) => {
    expect(hide('a b\n', password)).toBe('a b\n');
  });
});

describe('hidePasswordFields (GC-609)', () => {
  it('leaves out the values of fields labelled as a password, in every form of the tree', () => {
    const tree = `- text: "Password:"
- textbox "Password:" [ref=e2]:
  - /placeholder: Enter it
  - text: other-1
- 'textbox "New password: again" [ref=e3]': "other: 2"
- textbox "The \\"password\\"": other-3
- searchbox "Passwort" [active] [ref=e4]: other-4
- combobox "PASSWORD": other-5
- textbox "Password" [ref=e5]
- textbox "Email" [ref=e6]: a@b.co
- spinbutton "Password": other-7
- textbox "Password" [ref=e8]:
  - paragraph [ref=e9]: other-8
- group:
  - textbox "Password": other-6
  - text: Forgot it?
- link "Reset password":
  - text: Reset`;
    expect(hidePasswordFields(tree)).toBe(`- text: "Password:"
- textbox "Password:" [ref=e2]:
  - /placeholder: Enter it
  - text: ***
- 'textbox "New password: again" [ref=e3]': ***
- textbox "The \\"password\\"": ***
- searchbox "Passwort" [active] [ref=e4]: ***
- combobox "PASSWORD": ***
- textbox "Password" [ref=e5]
- textbox "Email" [ref=e6]: a@b.co
- spinbutton "Password": ***
- textbox "Password" [ref=e8]:
  - paragraph [ref=e9]: ***
- group:
  - textbox "Password": ***
  - text: Forgot it?
- link "Reset password":
  - text: Reset`);
  });
});

describe('a failing spec that typed the password (GC-609)', () => {
  let work: string;
  beforeEach(() => {
    work = fs.mkdtempSync(path.join(os.tmpdir(), 'gc609-'));
    process.env.TEST_USER_PASSWORD = 'S3cretPassw0rd';
  });
  afterEach(() => {
    delete process.env.TEST_USER_PASSWORD;
    fs.rmSync(work, { recursive: true, force: true });
  });

  it('is reported without it, also where a long line is cut', async () => {
    const context = path.join('test-results', 'login', 'error-context.md');
    fs.mkdirSync(path.join(work, 'e2e'), { recursive: true });
    fs.writeFileSync(path.join(work, 'e2e', 'login.spec.ts'), '');
    fs.mkdirSync(path.dirname(path.join(work, context)), { recursive: true });
    fs.writeFileSync(
      path.join(work, context),
      `# Page snapshot\n\n\`\`\`yaml\n- textbox: S3cretPassw0rd\n- textbox "Password": other\n- text: ${'x'.repeat(286)}S3cretPassw0rd\n\`\`\`\n`
    );
    (exec.exec as jest.Mock).mockImplementation(async (_cmd, _args, options) => {
      options.listeners.stdout(Buffer.from('fill("S3cret'));
      options.listeners.stdout(Buffer.from(`Passw0rd")\n    Error Context: ${context}\n`));
      options.listeners.stderr(Buffer.from('typed S3cretPassw0rd'));
      return 1;
    });
    const config = { testDir: 'e2e', baseUrl: '', sendPageSnapshot: true } as ActionConfig;
    const test = { filename: 'login.spec.ts', code: '', description: '', confidence: 1 };
    const [result] = await runTests([test], config, work);
    expect(result.passed).toBe(false);
    expect(result.error).toBe('typed ***');
    expect(result.stdout).toContain('fill("***")');
    expect(result.pageSnapshot).toContain('- textbox: ***\n- textbox "Password": ***');
    expect(JSON.stringify(result)).not.toContain('S3cret');
  });

  it('hides the password of the environment it runs with, also when a character is split', async () => {
    (exec.exec as jest.Mock).mockImplementation(async (_cmd, _args, options) => {
      const typed = Buffer.from('typed Pässw0rd-9');
      for (const stream of [options.listeners.stdout, options.listeners.stderr]) {
        stream(typed.subarray(0, 8));
        stream(typed.subarray(8));
      }
      return 1;
    });
    const env = { TEST_USER_PASSWORD: 'Pässw0rd-9' };
    const run = await runPlaywrightFile('a', work, { baseUrl: '' } as ActionConfig, env);
    expect([run.stdout, run.stderr]).toEqual(['typed ***', 'typed ***']);
  });

  it('hides another password in the page when the password is the label', () => {
    process.env.TEST_USER_PASSWORD = 'Password';
    const tree = '# Page snapshot\n\n```yaml\n- textbox "Password" [ref=e3]: other\n```\n';
    fs.writeFileSync(path.join(work, 'error-context.md'), tree);
    expect(readPageSnapshot('Error Context: error-context.md', work)).toBe(
      '- textbox "***" [ref=e3]: ***'
    );
  });
});
