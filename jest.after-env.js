// Fails the test that made an unmocked fetch (see jest.setup.js, GC-270).
afterEach(() => {
  const urls = globalThis.__unmockedFetches ?? [];
  globalThis.__unmockedFetches = [];
  if (urls.length > 0) {
    throw new Error(`Test made unmocked fetch call(s) to: ${urls.join(', ')}`);
  }
});
