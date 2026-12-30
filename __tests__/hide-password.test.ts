import * as exec from '@actions/exec';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { hidePasswordFields, hidePasswordInFolders, hideTestPassword } from '../src/hide-password';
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
    [
      'word in a pattern',
      'sunshine',
      'pattern: /sunshine/i getByText(/sunshine/) { name: /sunshine/gi })',
      'pattern: /***/i getByText(/***/) { name: /***/gi })',
    ],
    [
      'as JSON in a quoted string',
      `a"b\\c'd e`,
      JSON.stringify(JSON.stringify({ p: `a"b\\c'd e` })),
      '"{\\"p\\":\\"***\\"}"',
    ],
    [
      'a quote after a backslash, as JSON in a quoted string',
      'pw\\"12345',
      JSON.stringify(JSON.stringify('pw\\"12345')),
      '"\\"***\\""',
    ],
    ['cut with three dots', 'S3cretPassw0rd', 'text: S3cretPa... S3c...', 'text: *** S3c...'],
    [
      'cut inside a character',
      'S3cret"abcd',
      '?p=S3cret%2… "S3cret\\… S3cret%…',
      '?p=*** "*** ***',
    ],
    ['with dots in it', 'S3cret...abc', 'S3cret...abc S3cret...', '*** ***'],
    ['escaped for a pattern', "My'S-pw 9", '/\\x4dy\\x27S\\x2dpw\\x209/', '/***/'],
    ['plus in a pattern', 'a+b-cd1e', '/a\\+b-cd1e/', '/***/'],
    [
      'in an address inside an address',
      'Te%t"12 4',
      `?next=${encodeURIComponent(`/a?p=${encodeURIComponent('Te%t"12 4')}`)} ${encodeURIComponent(encodeURIComponent('Te%t"12 4')).slice(0, 18)}…`,
      '?next=%2Fa%3Fp%3D*** ***',
    ],
    [
      'word in an address inside an address',
      'sunshine',
      '?a=%253Dsunshine%2526',
      '?a=%253D***%2526',
    ],
    ['word after a cursor move', 'sunshine', '\x1b[1A\x1b[2Ksunshine', '***'],
    [
      'pieces of it in a suggested locator',
      'correct horse-9 battery',
      "1) <p>My correct horse-9 battery</p> aka getByText('My correct horse')\n2) <p>…</p> aka getByText('It is correct horse')\n3) <p>…</p> aka getByText('bat cor')",
      "1) <p>My ***</p> aka ***\n2) <p>…</p> aka ***\n3) <p>…</p> aka getByText('bat cor')",
    ],
    [
      'a piece of symbols in a suggested locator',
      '!!!@@##$$a',
      "<p>!!!@@##$$a</p> aka getByText('!!!@@')",
      '<p>***</p> aka ***',
    ],
    [
      'a piece with symbols in a suggested locator',
      'k7#Q!$%-pa9Lmzz',
      "<h1>A long…</h1> aka getByRole('heading', { name: 'A long k7#Q!$' })",
      '<h1>A long…</h1> aka ***',
    ],
    [
      'a middle or very short piece in a suggested locator',
      '2024!Summer-x',
      "<p>…</p> aka getByText('!Summe')\n<p>Is 2024!Summer-x</p> aka getByText('Is 202')",
      '<p>…</p> aka ***\n<p>Is ***</p> aka ***',
    ],
    [
      'a piece with fewer spaces in a suggested locator',
      'ab  cd  ef-12',
      "<p>…</p> aka getByText('ab cd')",
      '<p>…</p> aka ***',
    ],
    [
      'an escaped piece in a suggested locator',
      "don't-9-ok!",
      "<p>…</p> aka getByText('I don\\'t')",
      '<p>…</p> aka ***',
    ],
    ['plus and spaces at the start', '+  ab1', 'fill("+ ab1")', 'fill("***")'],
    ['plus at the start', '+ab1', 'x +ab1 %2Bab1', 'x *** ***'],
    ['only apostrophes', "''''x", `${"'".repeat(100)} ${"'".repeat(8)}x`, `${"'".repeat(100)} ***`],
    ['plus and space', 'a + + + b-c', `a${'+'.repeat(1000)} a+%2B+b-c`, `a${'+'.repeat(1000)} ***`],
    ['very long', 'aB3$'.repeat(2000), `x ${'aB3$'.repeat(2000)} y`, 'x *** y'],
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
      const text = `  Error: No tests found\nnet::ERR_CONNECTION_REFUSED at http://localhost:3000/\n    Error Context: ../greenci9-x/e2e-tests/error-context.md`;
      const shown = hide(text, pw);
      expect(shown).toContain(
        '  Error: No tests found\nnet::ERR_CONNECTION_REFUSED at http://localhost:3000/'
      );
      expect(shown).toContain('    Error Context: ../greenci9-x/e2e-tests/error-context.md');
    }
  );

  it('keeps the address and longer words of a URL', () => {
    const text = 'http://test.app/latest/testing';
    expect(hide(text, 'test')).toBe(text);
  });

  it.each([
    ['u@x.co', 'S3cretPassw0rd', 'utf8'],
    ['u@x.co', 'Pässw0rd-lång', 'utf8'],
    ['u@x.co', 'Pässw0rd-lång', 'latin1'],
    ['qa', 'demo1', 'utf8'],
    ['a', 'b1', 'utf8'],
    ['', 'test', 'utf8'],
  ] as const)(
    'hides the Base64 of an HTTP sign-in as "%s" with "%s" in %s',
    (name, pw, encoding) => {
      const code = Buffer.from(`${name}:${pw}`, encoding).toString('base64');
      expect(hide(`authorization: Basic ${code}\n{"a":"basic ${code}"}`, pw)).toBe(
        'authorization: Basic ***\n{"a":"basic ***"}'
      );
    }
  );

  it.each([
    ['Password123!', 'Received: "Password is required"'],
    ['staging-2024!', 'navigated to "https://staging-app.example.com/login"'],
    ['Contraseña1', "waiting for getByLabel('Contraseña')"],
  ])('keeps text that shares only a part with the password %s', (password, text) => {
    expect(hide(text, password)).toBe(text);
  });

  it.each([
    ['Received: "Correct7!Horse9 is required"', 'Received: "*** is required"'],
    [
      'navigated to "https://staging-app.example.com/login?p=Correct7%21Horse9"',
      'navigated to "https://staging-app.example.com/login?p=***"',
    ],
    ["waiting for getByLabel('Correct7!Horse9')", "waiting for getByLabel('***')"],
  ])('hides the whole password in the same kind of line: %s', (text, expected) => {
    expect(hide(text, 'Correct7!Horse9')).toBe(expected);
  });

  it('leaves other text after "basic"', () => {
    const text =
      'Basic Options, Basic Order, basic authentication, Basic OpenID, Basic dTpvdGhlcg==';
    expect(hide(text, 'S3cretPassw0rd')).toBe(text);
  });

  it('takes no long time on large output', () => {
    const text = `${'\\'.repeat(2e5)}${'\r'.repeat(2e5)}${"'".repeat(2e5)}${' '.repeat(2e5)}${'\\ '.repeat(60)}${'a b+ '.repeat(1e5)}`;
    const started = Date.now();
    for (const pw of [
      '\\'.repeat(60) + 'x',
      "'".repeat(40) + 'x',
      'a + + + bx1',
      '+ab1',
      '\\ '.repeat(12) + 'x',
    ])
      hide(text, pw);
    expect(Date.now() - started).toBeLessThan(10_000);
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
- slider "Password": "7"
- listbox "Password":
  - option "other-14"
- combobox "Password":
  - option "other-10" [selected]
  - 'button "one: other-11"'
- textbox "Password" [ref=e8]:
  - paragraph [ref=e9]: other-8
  - link "other-12":
    - /url: other-13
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
- slider "Password": ***
- listbox "Password":
  - text: ***
- combobox "Password":
  - text: ***
- textbox "Password" [ref=e8]:
  - text: ***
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

  it('hides it in the title of a test', () => {
    for (const name of ['a', 'b']) {
      fs.mkdirSync(path.join(work, name));
      fs.writeFileSync(
        path.join(work, name, 'error-context.md'),
        `# Test info\n\n- Name: ${name} >> with S3cretPassw0rd\n\n# Page snapshot\n\n- text: ${name}\n`
      );
    }
    const output = 'Error Context: a/error-context.md\nError Context: b/error-context.md';
    const shown = readPageSnapshot(output, work);
    expect(shown).toContain('a >> with ***');
    expect(shown).not.toContain('S3cret');
  });
});

describe('password fields with labels in other languages (GC-622)', () => {
  it.each([
    'Contraseña',
    'Contrasen\u0303a',
    'Mot de passe',
    'Senha',
    'Kennwort',
    'Passwort',
    'Palavra-passe',
    'Contrasena',
  ])('hides the value of %j', (label) => {
    expect(hidePasswordFields(`- textbox "${label}" [ref=e3]: geheim`)).toBe(
      `- textbox "${label}" [ref=e3]: ***`
    );
  });

  it('leaves other fields alone', () => {
    const tree = '- textbox "Resenha": boa';
    expect(hidePasswordFields(tree)).toBe(tree);
  });
});

describe('hidePasswordInFolders (GC-615)', () => {
  const env = (password: string) => ({ TEST_USER_PASSWORD: password });

  it.each([
    ['Correct7!Horse9', 'login-Correct7-Horse9-chromium'],
    ['Trail9pass!!', 'login-Trail9pass--chromium'],
    ['S3cretPassw0rd', 'login-S3cretPassw0rd-chromium'],
  ])('takes %s out of a result folder path', (password, folder) => {
    const out = hidePasswordInFolders(
      `Error Context: test-results/${folder}/error-context.md`,
      env(password)
    );
    expect(out).toContain('***');
    expect(out).not.toContain(folder);
    expect(out.endsWith('/error-context.md')).toBe(true);
  });

  it('takes it out of a folder name on its own', () => {
    expect(hidePasswordInFolders('a-Correct7-Horse9-b', env('Correct7!Horse9'), false)).toBe(
      'a-***-b'
    );
  });

  it('leaves the text of an output line alone', () => {
    const line = 'Received: "Correct7-Horse9"';
    expect(hidePasswordInFolders(line, env('Correct7!Horse9'))).toBe(line);
  });

  it.each(['', 'password', 'ab!1', '!!!!!!!!!'])('changes no path for the password %j', (p) => {
    const out = 'test-results/password-ab-1-x/error-context.md';
    expect(hidePasswordInFolders(out, env(p))).toBe(out);
  });
});

describe('hidePasswordInFolders edges (GC-615)', () => {
  const env = { TEST_USER_PASSWORD: ' Correct7!Horse9 ' };

  it('handles spaces around the password, Windows paths and repeats', () => {
    const out = hidePasswordInFolders(
      'test-results\\a-Correct7-Horse9-Correct7-Horse9\\error-context.md',
      env
    );
    expect(out).toBe('test-results\\a-***-***\\error-context.md');
  });

  it('leaves a short mixed password', () => {
    const out = 'x/ab1!cd2-y/error-context.md';
    expect(hidePasswordInFolders(out, { TEST_USER_PASSWORD: 'ab1!cd2' })).toBe(out);
  });
});
