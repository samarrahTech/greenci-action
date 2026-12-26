import * as core from '@actions/core';
import * as exec from '@actions/exec';
import * as path from 'path';
import { execFileSync } from 'child_process';
import {
  parseJourneys,
  collectPaths,
  sanitizeHtml,
  fetchPages,
  renderPages,
  RENDER_SCRIPT,
} from '../src/bootstrap-context';

jest.mock('@actions/core');
jest.mock('@actions/exec');

describe('parseJourneys', () => {
  it('splits lines and strips list markers', () => {
    const input = `- Sign in with email and password
1. Post a job at /jobs/new and reach payment
* Search for dental hygienist jobs

`;
    expect(parseJourneys(input)).toEqual([
      'Sign in with email and password',
      'Post a job at /jobs/new and reach payment',
      'Search for dental hygienist jobs',
    ]);
  });

  it('keeps a leading number that is not a list marker', () => {
    expect(parseJourneys('2FA sign-in with a code\n1.5x faster checkout\n3) Log out')).toEqual([
      '2FA sign-in with a code',
      '1.5x faster checkout',
      'Log out',
    ]);
  });
});

describe('parseJourneys markers', () => {
  it.each([
    ['-5% off', ['-5% off']],
    ['**Checkout** flow', ['**Checkout** flow']],
    ['- 1. Sign in', ['Sign in']],
    ['1.Sign in', ['Sign in']],
    ['-Sign in', ['Sign in']],
    ['-/login works', ['/login works']],
    ['1./checkout', ['/checkout']],
    ['---', []],
    ['1.', []],
  ])('parses %j', (line, expected) => {
    expect(parseJourneys(line)).toEqual(expected);
  });
});

describe('collectPaths', () => {
  it('always includes the root and extracts mentioned paths', () => {
    const paths = collectPaths([
      'Sign in at /login with a password',
      'Post a job at /jobs/new, then pay',
    ]);
    expect(paths).toContain('/');
    expect(paths).toContain('/login');
    expect(paths).toContain('/jobs/new');
  });

  it('caps the number of pages', () => {
    const journeys = Array.from({ length: 20 }, (_, i) => `Visit /page-${i}`);
    expect(collectPaths(journeys).length).toBeLessThanOrEqual(6);
  });
});

describe('sanitizeHtml', () => {
  it('strips scripts, styles, and comments and collapses whitespace', () => {
    const html = `<html><head><style>.a{color:red}</style></head>
      <body>  <script>alert(1)</script> <!-- note -->
      <button>  Post   Job </button></body></html>`;
    const out = sanitizeHtml(html);
    expect(out).not.toContain('alert');
    expect(out).not.toContain('color:red');
    expect(out).not.toContain('note');
    expect(out).toContain('<button> Post Job </button>');
  });

  it('caps output length', () => {
    expect(sanitizeHtml('x'.repeat(100_000)).length).toBeLessThanOrEqual(50_000);
  });
});

describe('fetchPages', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = jest.fn();
  });

  it('fetches root plus mentioned paths and skips failures', async () => {
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce({ ok: true, text: async () => '<body>home</body>' })
      .mockResolvedValueOnce({ ok: false, status: 404 });

    const pages = await fetchPages('http://localhost:3000', ['Log in at /login']);
    expect(pages).toHaveLength(1);
    expect(pages[0].url).toBe('/');
    expect(pages[0].html).toContain('home');
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('404'));
  });

  it('files a server redirect under the path it landed on', async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      redirected: true,
      url: 'http://localhost:3000/login',
      text: async () => '<form>login</form>',
    });
    const pages = await fetchPages('http://localhost:3000', ['Visit the homepage']);
    expect(pages).toEqual([{ url: '/login', html: '<form>login</form>' }]);
  });

  it('survives network errors', async () => {
    (global.fetch as jest.Mock).mockRejectedValue(new Error('ECONNREFUSED'));
    const pages = await fetchPages('http://localhost:3000', ['Visit the homepage']);
    expect(pages).toEqual([]);
  });
});

describe('fetchPages with a browser render (workDir given)', () => {
  const marker = '__GREENCI_RENDER__';
  const renderOutput = (out: Record<string, unknown>, code = 0) => {
    (exec.exec as jest.Mock).mockImplementationOnce(
      async (_cmd: string, _args: string[], opts: exec.ExecOptions) => {
        opts.listeners?.stdout?.(Buffer.from(`noise\n${marker}${JSON.stringify(out)}\n`));
        return code;
      }
    );
  };

  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = jest.fn();
  });

  it('uses the rendered DOM and does not fetch', async () => {
    renderOutput({
      'http://localhost:3000/': { html: '<div id="root"><button>Add note</button></div>' },
      'http://localhost:3000/login': { status: 404 },
    });

    const pages = await fetchPages('http://localhost:3000', ['Log in at /login'], '/repo');

    expect(pages).toEqual([{ url: '/', html: '<div id="root"><button>Add note</button></div>' }]);
    expect(global.fetch).not.toHaveBeenCalled();
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('HTTP 404'));
    const [cmd, args, opts] = (exec.exec as jest.Mock).mock.calls[0];
    expect(cmd).toBe('node');
    expect(args[0]).toBe('-e');
    expect(opts.cwd).toBe('/repo');
    expect(JSON.parse(opts.env.GREENCI_RENDER_URLS)).toEqual([
      'http://localhost:3000/',
      'http://localhost:3000/login',
    ]);
  });

  it('never passes the action credentials to the browser', async () => {
    process.env.GITHUB_TOKEN = 'ghs_secret';
    try {
      renderOutput({});
      (global.fetch as jest.Mock).mockRejectedValue(new Error('down'));
      await fetchPages('http://localhost:3000', ['home'], '/repo');
      const opts = (exec.exec as jest.Mock).mock.calls[0][2];
      expect(opts.env.GITHUB_TOKEN).toBeUndefined();
    } finally {
      delete process.env.GITHUB_TOKEN;
    }
  });

  it('files a redirected page under the path it landed on, not the one asked for', async () => {
    renderOutput({
      'http://localhost:3000/': { html: '<h1>home</h1>' },
      'http://localhost:3000/dashboard': { redirectedTo: '/login', html: '<form>login</form>' },
    });

    const pages = await fetchPages('http://localhost:3000', ['Open /dashboard'], '/repo');

    expect(pages).toEqual([
      { url: '/', html: '<h1>home</h1>' },
      { url: '/login', html: '<form>login</form>' },
    ]);
    expect(global.fetch).not.toHaveBeenCalled();
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining('sent the browser to /login (a page behind a login?)')
    );
  });

  it('lists a page once when a redirect lands on a path a journey also names', async () => {
    renderOutput({
      'http://localhost:3000/': { html: '<h1>home</h1>' },
      'http://localhost:3000/dashboard': { redirectedTo: '/login', html: '<form>login</form>' },
      'http://localhost:3000/login': { html: '<form>login</form>' },
    });
    const pages = await fetchPages(
      'http://localhost:3000',
      ['Open /dashboard, then /login'],
      '/repo'
    );
    expect(pages.map((p) => p.url)).toEqual(['/', '/login']);
  });

  it('says so when a render came back empty, then tries the server HTML', async () => {
    renderOutput({ 'http://localhost:3000/': { html: '<script>x</script>' } });
    (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, text: async () => '<p>ssr</p>' });

    const pages = await fetchPages('http://localhost:3000', ['home'], '/repo');

    expect(pages).toEqual([{ url: '/', html: '<p>ssr</p>' }]);
    expect(core.info).toHaveBeenCalledWith(expect.stringContaining('rendered nothing'));
  });

  it('fetches a page the browser could not load', async () => {
    renderOutput({ 'http://localhost:3000/': { error: 'Timeout 20000ms exceeded' } });
    (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, text: async () => '<p>ssr</p>' });

    const pages = await fetchPages('http://localhost:3000', ['home'], '/repo');

    expect(pages).toEqual([{ url: '/', html: '<p>ssr</p>' }]);
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('Could not render'));
  });

  it('falls back to fetch for every page when the browser does not start', async () => {
    (exec.exec as jest.Mock).mockImplementationOnce(
      async (_c: string, _a: string[], opts: exec.ExecOptions) => {
        opts.listeners?.stderr?.(Buffer.from("Error: Cannot find module '@playwright/test'\n"));
        return 1;
      }
    );
    (global.fetch as jest.Mock).mockResolvedValue({ ok: true, text: async () => '<p>ssr</p>' });

    const pages = await fetchPages('http://localhost:3000', ['Log in at /login'], '/repo');

    expect(pages.map((p) => p.url)).toEqual(['/', '/login']);
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining("Cannot find module '@playwright/test'")
    );
  });

  it('falls back when exec itself throws', async () => {
    (exec.exec as jest.Mock).mockRejectedValueOnce(new Error('spawn node ENOENT'));
    expect(await renderPages(['http://localhost:3000/'], '/repo')).toBeNull();
  });

  it('does not render without a workDir (old callers)', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({ ok: true, text: async () => '<p>x</p>' });
    await fetchPages('http://localhost:3000', ['home']);
    expect(exec.exec).not.toHaveBeenCalled();
  });
});

describe('RENDER_SCRIPT', () => {
  // The script is a string run with node -e: prove it parses and, without
  // @playwright/test resolvable, fails the way renderPages expects (non-zero,
  // one line on stderr), rather than with a syntax error.
  it('is valid JavaScript that fails cleanly when Playwright is missing', () => {
    let status = 0;
    let stderr = '';
    try {
      execFileSync(process.execPath, ['-e', RENDER_SCRIPT], {
        cwd: path.parse(process.cwd()).root,
        env: { PATH: process.env.PATH ?? '', NODE_PATH: '' },
        stdio: 'pipe',
      });
    } catch (err) {
      const e = err as { status: number; stderr: Buffer };
      status = e.status;
      stderr = e.stderr.toString();
    }
    expect(status).not.toBe(0);
    // One line naming the module, not node's loader stack trace.
    expect(stderr.trim()).toBe("Error: Cannot find module '@playwright/test'");
  });
});
