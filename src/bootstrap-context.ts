import * as core from '@actions/core';
import * as exec from '@actions/exec';
import { buildTestEnv } from './test-env';

export interface BootstrapPage {
  url: string;
  html: string;
}

const MAX_PAGES = 6;
const MAX_HTML_PER_PAGE = 50_000;

/** Parse the multiline `journeys` input into individual journey descriptions. */
export function parseJourneys(input: string): string[] {
  return (
    input
      .split('\n')
      // List markers ("- ", "* ", "1. ", "2) ", also nested), not text that starts like one:
      // "2FA sign-in", "-5% off" and "**Checkout**" stay whole. A line of only markers is dropped.
      .map((line) =>
        line.replace(/^\s*(?:(?:[-*]+|\d+[.)])(?:\s+|$)|(?:-|\d+[.)])(?=[\p{L}/"'(]))+/u, '').trim()
      )
      .filter(Boolean)
  );
}

/**
 * Collect the URL paths to fetch for grounding: the app root plus any
 * absolute paths mentioned in the journey text (e.g. "/jobs/new").
 */
export function collectPaths(journeys: string[]): string[] {
  const paths = new Set<string>(['/']);
  const pathRegex = /(?:^|\s|\(|"|')(\/[a-zA-Z0-9\-_./?=&]*)/g;
  for (const journey of journeys) {
    let match: RegExpExecArray | null;
    while ((match = pathRegex.exec(journey)) !== null) {
      const p = match[1].replace(/[.,)]+$/, '');
      if (p.length > 1) paths.add(p);
    }
  }
  return [...paths].slice(0, MAX_PAGES);
}

/** Strip scripts/styles/svg/comments and collapse whitespace so real DOM structure fits the prompt. */
export function sanitizeHtml(html: string): string {
  const stripped = html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<svg[\s\S]*?<\/svg>/gi, '<svg/>')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return stripped.slice(0, MAX_HTML_PER_PAGE);
}

/** What the headless render returned for one URL. */
export type RenderedPage =
  { html: string; redirectedTo?: string } | { status: number } | { error: string };

const RENDER_MARKER = '__GREENCI_RENDER__';
const RENDER_LAUNCH_MS = 30_000;
/** goto (20 s) + network idle (5 s) + content and close. */
const RENDER_PAGE_BUDGET_MS = 30_000;

/**
 * Runs in `node -e` from the repo, so it uses the repo's own
 * @playwright/test (bootstrap installs it first, see ensurePlaywright). It
 * loads each page in Chromium, lets client-side code run (load, then network
 * idle for a few seconds at most: apps with websockets or polling never go
 * idle), and prints the resulting DOM. URLs come in through the environment.
 */
export const RENDER_SCRIPT = `
const urls = JSON.parse(process.env.GREENCI_RENDER_URLS || '[]');
// A wedged browser must not hang the job: give up and let fetch() take over.
setTimeout(() => { console.error('Error: page rendering timed out'); process.exit(1); },
  ${RENDER_LAUNCH_MS} + urls.length * ${RENDER_PAGE_BUDGET_MS}).unref();
(async () => {
  const { chromium } = require('@playwright/test');
  const browser = await chromium.launch({ timeout: ${RENDER_LAUNCH_MS} });
  const out = {};
  try {
    for (const url of urls) {
      // A fresh context per page, as each test gets: no cookies, storage or
      // service worker carried over from the page before.
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        const res = await page.goto(url, { waitUntil: 'load', timeout: 20000 });
        if (res && !res.ok()) { out[url] = { status: res.status() }; continue; }
        await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
        // A redirect (often a signed-out page sending you to /login) is not
        // this page: its DOM is filed under the path it landed on.
        const landed = new URL(page.url());
        const html = await page.content();
        out[url] =
          landed.pathname !== new URL(url).pathname
            ? { redirectedTo: landed.pathname, html }
            : { html };
      } catch (e) {
        out[url] = { error: String((e && e.message) || e).split('\\n')[0].slice(0, 300) };
      } finally {
        await context.close().catch(() => {});
      }
    }
  } finally {
    await browser.close();
  }
  process.stdout.write('\\n${RENDER_MARKER}' + JSON.stringify(out) + '\\n');
})().catch((e) => { console.error(String(e).split('\\n')[0]); process.exit(1); });
`;

/**
 * Load the pages in headless Chromium so client-rendered apps (Vite, Lovable,
 * Bolt) give the model their real DOM, not the empty shell their server
 * returns. Null when the browser could not run at all; the caller then falls
 * back to fetch().
 */
export async function renderPages(
  urls: string[],
  workDir: string
): Promise<Map<string, RenderedPage> | null> {
  let stdout = '';
  let stderr = '';
  try {
    const code = await exec.exec('node', ['-e', RENDER_SCRIPT], {
      cwd: workDir,
      silent: true,
      ignoreReturnCode: true,
      // The app's own JavaScript runs in this browser: never hand it the
      // action's credentials (see test-env.ts).
      env: buildTestEnv(process.env, { GREENCI_RENDER_URLS: JSON.stringify(urls) }),
      listeners: {
        stdout: (d: Buffer) => (stdout += d.toString()),
        stderr: (d: Buffer) => (stderr += d.toString()),
      },
    });
    const at = stdout.lastIndexOf(RENDER_MARKER);
    if (code !== 0 || at === -1) {
      const reason = stderr.split('\n').find((l) => l.trim()) ?? `exit code ${code}`;
      core.warning(
        `Could not render pages in a browser (${reason.trim().slice(0, 200)}); falling back to the HTML the server returns`
      );
      return null;
    }
    const line = stdout.slice(at + RENDER_MARKER.length).split('\n')[0];
    return new Map(Object.entries(JSON.parse(line) as Record<string, RenderedPage>));
  } catch (err) {
    core.warning(
      `Could not render pages in a browser (${err instanceof Error ? err.message : err}); falling back to the HTML the server returns`
    );
    return null;
  }
}

/**
 * Capture the app's key pages so generated selectors are grounded in the
 * real DOM. With `workDir` (bootstrap, after Playwright is installed) each
 * page is rendered in headless Chromium first; a page the browser could not
 * load, or a browser that would not start, falls back to a plain fetch of
 * the server's HTML. Non-fatal per page: a 404 path just gets skipped.
 */
export async function fetchPages(
  baseUrl: string,
  journeys: string[],
  workDir?: string
): Promise<BootstrapPage[]> {
  const pages: BootstrapPage[] = [];
  // One entry per path: a redirect target can also be a path a journey names.
  const addPage = (url: string, html: string) => {
    if (!pages.some((p) => p.url === url)) pages.push({ url, html });
  };
  const paths = collectPaths(journeys);
  const urlOf = (p: string) => new URL(p, baseUrl).toString();
  const rendered = workDir ? await renderPages(paths.map(urlOf), workDir) : null;
  for (const path of paths) {
    const url = urlOf(path);
    const r = rendered?.get(url);
    if (r && 'status' in r) {
      core.warning(`Skipping ${url}: HTTP ${r.status}`);
      continue;
    }
    if (r && 'html' in r && r.redirectedTo !== undefined) {
      // Never file another page's markup under the path the journey named.
      const html = sanitizeHtml(r.html);
      if (html) addPage(r.redirectedTo, html);
      core.warning(
        `${url} sent the browser to ${r.redirectedTo} (a page behind a login?); captured it as ${r.redirectedTo}, not as ${path}`
      );
      continue;
    }
    if (r && 'html' in r) {
      const html = sanitizeHtml(r.html);
      if (html) {
        addPage(path, html);
        core.info(`📄 Rendered ${url} (${html.length} chars)`);
        continue;
      }
      core.info(`📄 ${url} rendered nothing; trying the server's HTML`);
    }
    if (r && 'error' in r) {
      core.warning(`Could not render ${url} (${r.error}); fetching the server's HTML instead`);
    }
    try {
      const res = await fetch(url, { headers: { Accept: 'text/html' }, redirect: 'follow' });
      if (!res.ok) {
        core.warning(`Skipping ${url}: HTTP ${res.status}`);
        continue;
      }
      const html = sanitizeHtml(await res.text());
      // A server redirect is filed under where it landed, as in the browser.
      const landed = res.redirected && res.url ? new URL(res.url).pathname : path;
      if (html) {
        addPage(landed, html);
        core.info(
          landed === path
            ? `📄 Captured ${url} (${html.length} chars)`
            : `📄 ${url} redirected to ${landed}; captured it as ${landed} (${html.length} chars)`
        );
      }
    } catch (err) {
      core.warning(`Could not fetch ${url}: ${err instanceof Error ? err.message : err}`);
    }
  }
  return pages;
}
