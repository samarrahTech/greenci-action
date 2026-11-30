// Runs before any test module loads (including their imports).
// Strips GitHub Actions runtime env vars so @actions/github's Context
// constructor doesn't try to fs.existsSync(GITHUB_EVENT_PATH) at module
// load time — that read crashes when fs is jest-mocked because the mock
// const is still in TDZ during hoisted module init.
delete process.env.GITHUB_EVENT_PATH;
delete process.env.GITHUB_EVENT_NAME;
delete process.env.GITHUB_REPOSITORY;
delete process.env.GITHUB_REF;
delete process.env.GITHUB_SHA;
delete process.env.GITHUB_ACTIONS;

// No test may reach a real server. An unmocked fetch used to POST to the
// production GreenCI API with a fake key on every run, and tripped its
// brute-force alerts (GC-270). Loopback stays allowed for tests that start a
// local server; anything else fails loudly. Tests that assign their own
// global.fetch mock replace this guard.
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  let host = '';
  try {
    host = new URL(url).hostname;
  } catch {
    // not an absolute URL: treated as unmocked below, like any other host
  }
  if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(host)) {
    // Code under test often catches fetch errors (uploads are best effort),
    // so the rejection alone can go unseen: jest.after-env.js fails the test.
    (globalThis.__unmockedFetches ??= []).push(url);
    return Promise.reject(
      new Error(`Unmocked fetch to ${url} in a test. Mock fetch or the module that calls it.`)
    );
  }
  return realFetch(input, init);
};
