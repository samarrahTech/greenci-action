# Changelog

Customer-visible changes to greenci-action. Pin `@v1` to get the latest 1.x release. Each section below is also the text of its GitHub Release. Releases before 1.6.0 are on the [Releases page](https://github.com/samarrahTech/greenci-action/releases).

## v1.10.0

### Changed (read before upgrading)
- **On pull request runs that upload traces, `test-results` no longer holds the output of the specs GreenCI runs.** Playwright writes to the runner's temporary folder, whatever `outputDir` your config sets, and the folder is deleted at the end. A workflow step that keeps `test-results` finds nothing of these specs there.
- **Hosted requests ignore `llm-model` and log a warning.** GreenCI chooses the model. The input still works with your own Anthropic or OpenAI key.
- GreenCI no longer writes tests to a `test-dir` outside the checkout: it warns and skips them.
- Only traces of failing and flaky tests are uploaded, not those of passing tests, and their names on the dashboard start with the spec file.
- GreenCI updates only its own PR comment: one that starts with its marker and was written by the account of the token. Otherwise it posts a new one.

### Fixed
- **The test user's password is now filtered out of Playwright's output.** The value of `TEST_USER_PASSWORD` is replaced with `***` in the error output and page snapshots that go to heal requests, PR comments and logs. A password of only letters or under 8 characters is replaced only where it stands as a separate word, never in file paths or folder names. Your own test source is sent as written. In snapshots, fields labelled as a password (English, German, French, Spanish, Portuguese) lose their value. A part of the password can still show, for example after a `maxlength`, so use a dedicated test account. Traces are not filtered.
- Traces are uploaded for each failing or flaky spec, not only the last one, within the size and rate limits, and an upload refused for too many requests is retried. Setup files, and Playwright projects that others depend on, send none.
- The healer gets the page when an `expect()` fails because an element is missing or hidden, or on a page assertion. With recent Playwright it got none.
- The config, sign-in setup and test files that GreenCI writes no longer follow a link out of the repository, and a commit holds the code GreenCI wrote.
- Names, errors and explanations in reports are shown as plain text, so test or page text cannot add links, images or mentions. "Committed" is said only when the run committed something.
- With your own key, a heal or migration answer is used only when it holds exactly one test file that keeps at least one of the original test names.
- Every warning from the GreenCI API reaches the log.

### Docs
- With your own key, tests are generated and healed without the GreenCI API, but with `api-key` set, run results are still sent to it on pull request test runs, and with `project-id` also traces.

## v1.9.0

### Changed
- **Migrate mode: `tests-passed` and `tests-failed` now count run results.** `tests-passed` is the number of specs that passed their run, first time or once healed (before, it was the number converted). `tests-failed` is the number that still fail or look like an app bug, plus the files that could not be converted (before, only the latter). A Playwright file that was already at a Cypress test's target path is run and counted too. A spec that was not run counts in neither. If your workflow gates on these outputs in migrate mode, check the new numbers. `tests-generated` is unchanged.
- Migrate mode updates its PR comment on each run instead of posting a new one, and sets `report-url` to it.
- Migrate mode leaves a leading `test-dir` folder out of a converted spec's path: with `cypress-dir: cypress` and `test-dir: e2e`, `cypress/e2e/login.cy.ts` becomes `e2e/login.spec.ts`, not `e2e/e2e/login.spec.ts`. Before, the spec at the longer path was committed but never run.
- Migrate mode stops with an error, and changes nothing, when `test-dir` is `cypress-dir` or a folder in it. Before, a converted spec could replace its own Cypress test, and the next run converted the converted specs again. Set `test-dir` to a folder outside `cypress-dir`.
- When the AI refinement of a Cypress test fails, for example because the API cannot be reached, the converted spec is listed for manual review and starts with a TODO comment that says so. Before, it was reported as refined.

### Fixed
- **Migrate mode never replaces a spec that already exists.** Before, every run converted every Cypress test again and overwrote the file at the target path, including one you had written or edited. Now a file that is there stays as it is, also when an earlier run converted it. GreenCI runs it without healing it, and the migration comment shows the result. A file that is on the branch but not in the checkout, because the job was run again on an older commit or the file was pushed while the run was going, is listed as skipped and not run. A Cypress test that changes after its conversion is not converted again until you delete its Playwright spec.
- When the converted tests cannot be committed, for example because the workflow has no `contents: write` permission, the run no longer stops there: the outputs are set, and the migration comment says that nothing was committed (posting it needs `pull-requests: write`).
- Migrate mode does not read or write through symbolic links. A Cypress test or a target path that is or passes through a link is reported as failed, and a `cypress-dir` that is a link stops the run: set the real path. The commit holds the converted code itself, not what is on the runner's disk after the tests ran.
- A migration where every converted file needs manual review is now committed. Before, nothing was committed unless at least one file converted cleanly.
- When migrate mode heals a converted spec, the healer now gets the Cypress spec it was converted from (its first 8,000 characters) and is told to keep checking what it checks. Same in hosted and BYO-LLM modes.
- GreenCI finds its own PR comment also when the pull request has more than 30 comments. Before, it posted a new one on each run there.
- A migration comment for a large suite is cut to fit GitHub's comment size limit, as the PR-run comment is, instead of failing to post.
- A healed migrate spec whose healed code has no TODO or Cypress call left is no longer listed under "Items Needing Manual Review" with notes about the code the heal replaced. One that still has them stays listed, and the healed list says so.

## v1.8.0

### Added
- **Product requirements on PR runs.** New input `requirements-file` (a path in your repo, for example `.greenci/requirements.md`) sends your business rules with every generate and self-heal request, so tests check what the product should do, and the healer can call a failure a likely app bug when the app breaks a stated rule. `journeys`, when set, is sent the same way on PR runs. New input `pr-description` (default `false`) adds the pull request title and description; whoever opens the PR writes that text, so the prompt labels it as unreviewed. Each source is its own labelled block. The requirements file is read as the base branch has it, so an edit to it in a pull request does not replace the reviewed rules: its copy is sent as a separate block labelled unreviewed (or, when both versions do not fit, a note that the file changes), and so are `journeys` when the pull request changes a workflow file; together they are capped at 8,000 characters, the file first, and the log says what was cut. Same prompt in hosted and BYO-LLM modes.
- Usage is attributed to your GreenCI project from the repository name, with no input needed. `project-id`, when set, is sent too; an ID that is not on your account logs a warning instead of failing the run.
- Migrate mode now heals converted specs that fail their run, as generated tests are healed (up to `max-retries` attempts; a healed version that passes is what gets committed; a likely app bug is flagged, not healed), and the migration comment says per file whether it passed first time, was healed, still fails, looks like an app bug, or was not run because nothing answered at `base-url`.

### Changed
- BYO-LLM self-heal prompts now list the changed files, routes, components and API endpoints, as the hosted healer does.

### Fixed
- **A pull request from a fork no longer gets its tests committed to your own repository.** When such a run had a write token (`pull_request_target`, or a private repository that sends write tokens to fork runs), GreenCI committed to the branch of the same name in the base repository, which could be `main`. It now commits nothing, and says so in the log and in the pull request comment.
- A self-heal whose file could not be written (its path failed the test-dir checks) no longer counts as healed. The healer reran the old file and, if that passed, reported and committed a heal that never reached disk; it now stops healing that test and reports the failure.
- A journey that starts with a number, such as "2FA sign-in", keeps it. Only list markers ("- ", "1. ", "2) ") are stripped.

### Docs
- The README no longer says run results can be deleted from the dashboard. They are kept until you delete your account or ask privacy@greenci.ai to delete them.

## v1.7.0

### Changed
- **Bootstrap now renders your pages in a browser before generating.** The pages your journeys name are loaded in headless Chromium, signed out, and the model gets the DOM after the page's JavaScript ran (load, then up to 5 seconds of network idle). Before, it got the HTML the server returns, which for client-rendered apps (most Vite, Lovable and Bolt apps) is an empty root element. Each page gets a fresh browser context. A page that redirects (for example a signed-out page sending you to `/login`) is captured under the path it landed on, never under the one the journey named. A page the browser cannot load falls back to the server's HTML, and so does the whole capture when the browser does not start or takes too long. Playwright is now installed before the capture instead of after generation. The browser runs with the same credential-free environment as the tests.

### Added
- Migrate mode runs each converted spec once against your app and the migration comment shows which passed, with the error for those that failed. What gets committed does not change: converted specs are still committed whether or not they pass.
- **`existing-suite: run`** (opt-in): PR runs also run the specs already committed in `test-dir` that the run did not write, so a change that breaks an existing test shows up on the pull request. They are listed in the PR comment under "Your Existing Suite" and their failures fail the check (`fail-on-test-failure: false` keeps it report-only). They are not healed or changed. New outputs `existing-suite-passed` and `existing-suite-failed` carry the counts. With it set, a PR with no app code changes (for example a dependency bump) still runs the suite. The default, `off`, keeps today's behaviour.
- The PR comment lists the test titles of each generated spec, so you can see what it checks without opening the file. A passing spec that rewrote a test file already in the repo is marked, so a change to an existing test is not mistaken for a new one.

### Fixed
- A repo with a large committed suite no longer fails generation with HTTP 413. Every existing spec was sent as context, with no total limit, and past the API's 1 MB request limit every generate call failed, and with it the check. The context is now capped (250,000 characters); on PR runs the specs that open a route the change touches go first, and the log names the ones left out.
- The bootstrap pull request no longer says later pull requests keep the suite up to date: they write and run tests for each change, not the whole suite. Its journey list is now headed "Journeys you listed", and when a spec failed it says that journey is not covered yet.
- With the hosted provider, the self-healer now sees the pull request's code change when it decides whether a failing test is a test problem or a likely app bug. Before, it got only the changed file names (BYO-LLM heals already had the diff). Long diffs are cut to 30,000 characters. The diff is the same one already sent to generate tests.

### Docs
- README: bootstrap page capture described as it now works (headless Chromium, redirects, server-HTML fallback), and a new "Your own tests" section on keeping your own specs in `test-dir` and how GreenCI treats them.

## v1.6.0

### Changed (read before upgrading)
- **`base-url` now wins over `baseURL` in your own Playwright config.** If your workflow sets `base-url` and your repo has a `playwright.config`, tests run against `base-url`. Before, the config's value was used and the input was ignored. If you copied `base-url: http://localhost:3000` from the README but serve the app elsewhere through your config, either remove the input or set it to the right address. Leaving `base-url` unset keeps your config in charge. Projects in your config that point at a different app keep their own URL, and `webServer` is skipped when `base-url` is not a local address. (#49)
- **`auto-commit` with an empty or unreadable value no longer commits.** `auto-commit: ''` (for example a `vars.X` that is not defined) used to fall back to `true`. It now means no commit, with a warning. `true` and `false` are accepted in any casing; before, `True` silently meant `false`. (#50)
- **`page-snapshot` with an empty value turns snapshots off**, with a warning. Before, it meant "send". (#50)
- **`max-retries: 0` now reports failed tests.** Before, a run with failing tests and `max-retries: 0` reported 0 failed, in the PR comment and in the `tests-failed` output. If your workflow gates on `tests-failed`, it may start failing where it used to pass by mistake. (#53)
- **Failed generated tests now fail the check.** Before, a PR run could report "0 of 1 passing" in its comment and still finish green. Set `fail-on-test-failure: false` to keep the old report-only behavior. Bootstrap runs are unchanged. (#54)

### Fixed
- A run pointed at a preview deployment tested `localhost` instead when the repo had its own Playwright config. (#49)
- GreenCI no longer spends self-heal attempts when the app cannot be reached at all. The report names the address that did not answer. (#50)
- Running one spec no longer also runs other specs whose names contain it (`add.spec.ts` used to run `expenses-add.spec.ts` too) and report their failures against it. The sign-in setup is matched the same way. (#51)
- When the same test fails in several browsers, the healer now sees each browser's page when they differ, not just one. (#51)
- The healer is told which route the test last opened before it failed, so it stops blaming the wrong page. (#51)
- Playwright configs named `.mts`, `.cts` and `.cjs` are now recognised. Before, GreenCI wrote a second config next to them. (#49)
- A run with many long heal verdicts was dropped by the dashboard (HTTP 413). The action now sends at most 50 verdicts, suspected app bugs first, with long reasoning cut and marked. (#52)
- When the app is down, a suite with sign-in no longer tells you to check your test credentials. No spec is run and each test reports that nothing answered at the app's address. (#53)
- A bootstrap PR on a repo that did not have Playwright now adds `@playwright/test` to `devDependencies`, with the lockfile, so the merged PR no longer breaks `tsc` and lint. Works with npm, pnpm, Bun (`bun.lock`) and Yarn 2+ without Plug'n'Play; other setups keep the manual instructions. It is left out, with a warning, when the checkout's `package.json` or lockfile is not what the default branch holds. (#56)
- In a monorepo, running `e2e/add.spec.ts` no longer also runs `packages/app/e2e/add.spec.ts`. (#58)

### Added
- A warning when `page-snapshot: false` is set but a Playwright trace is uploaded (`project-id`): the trace still contains the failing page. (#52)
- One log line when `base-url` overrides your config, naming the address the tests use. (#50)

### Docs and smaller changes
- Monorepos: the sign-in setup runs only `<test-dir>/auth.setup.ts`, not every `auth.setup.ts` in the repository. Repositories that keep the setup elsewhere are unaffected. (#60)
- README: new section on workers and sharding for the committed suite. (#61)
- README: test-login hook for OAuth and SSO sign-in, replacing "ask us". (#62)
- README: examples use Node 24 and current checkout/setup-node/cache majors, and set `persist-credentials: false` in every job that runs generated tests. (#67)
