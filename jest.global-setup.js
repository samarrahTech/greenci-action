// Run from a git hook (the pre-commit test run), git exports GIT_DIR,
// GIT_INDEX_FILE and friends for the outer repository. Tests that create
// scratch repositories must not inherit them. A test file's process.env is a
// sandbox copy, so code under test that spawns git without an explicit env
// still sees the real one; clearing it here, in the parent process before the
// workers start, reaches both.
module.exports = () => {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('GIT_')) delete process.env[name];
  }
};
