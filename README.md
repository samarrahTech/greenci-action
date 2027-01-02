# 🌱 GreenCI — AI-Powered E2E Test Agent

GreenCI automatically generates, runs, and self-heals E2E tests for your pull requests using AI.

## How it Works

1. **Analyzes your PR** — Parses the diff to understand what changed (routes, components, APIs)
2. **Generates tests** — Sends context to an LLM to generate Playwright E2E tests
3. **Runs tests** — Executes the generated tests against your app
4. **Self-heals** — If tests fail, sends error context back to the LLM and retries
5. **Commits & reports** — Commits passing tests to your PR branch and posts a summary comment

## Quick Start

```yaml
# .github/workflows/greenci.yml
name: GreenCI E2E Tests

on:
  pull_request:
    types: [opened, synchronize]

# A new push cancels the older run of the same pull request. A commit made with
# the workflow's own token, such as GreenCI's test commit, cancels nothing.
concurrency:
  group: ${{ github.workflow }}-${{ github.event.pull_request.number }}
  cancel-in-progress: ${{ github.actor != 'github-actions[bot]' }}

permissions:
  contents: write      # required for auto-commit
  pull-requests: write # required for the PR comment

jobs:
  e2e:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          # GreenCI runs model-authored test code on this runner. By default
          # checkout leaves the repo token in .git/config, where that code can
          # read it. GreenCI commits via the API, not the git remote, so it
          # does not need the stored credential.
          persist-credentials: false

      - uses: actions/setup-node@v7
        with:
          node-version: '24'

      - run: npm ci

      - name: Start app
        run: npm run dev &
        env:
          PORT: 3000

      - name: Wait for app
        run: npx wait-on http://localhost:3000

      - uses: samarrahTech/greenci-action@v1
        with:
          api-key: ${{ secrets.GREENCI_API_KEY }}
        env:
          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
```

> **Set `persist-credentials: false` on checkout.**
> The tests GreenCI generates are model-authored and run on your runner. GreenCI
> strips its own credentials from the environment those tests execute in, but
> `actions/checkout` defaults to writing the repo token into `.git/config`,
> which is on disk and outside that boundary. GreenCI commits through the
> GitHub API, so turning this off costs nothing.

> **Runner requirement:** the action runs on Node 24 (`runs.using: node24`). GitHub-hosted runners already support it; self-hosted runners need [actions/runner](https://github.com/actions/runner/releases) v2.327.1 or newer, and GitHub Enterprise Server needs a release that ships that runner.

> **Use `pull_request`, not `pull_request_target`.**
> GreenCI reads the pull request's diff and passes it to a model. Under
> `pull_request_target` the job runs with repository secrets and write access
> while checking out untrusted head code, so anyone who can open a PR from a
> fork inherits them. GreenCI validates every generated test path and strips its
> own credentials from the environment the tests run in, but that does not make
> `pull_request_target` safe for this workflow.
>
> The same goes for a private repository that sends write tokens or secrets to
> pull requests from forks: code in the pull request can take them.
>
> GreenCI commits nothing on a pull request from a fork, whatever `auto-commit`
> says. Under `pull_request`, a fork run also gets a read-only token and no
> secrets by default, so restrict the workflow to branches in your own repository.

## Inputs

| Input | Description | Required | Default |
|-------|-------------|----------|---------|
| `api-key` | GreenCI API key (required for the hosted `greenci` provider; optional for BYO-LLM) | ❌ | — |
| `llm-provider` | `greenci` (hosted), `anthropic` or `openai` (BYO-LLM — your key, your bill; tests are generated and healed without the GreenCI API, but with `api-key` set, run results are still sent to it, and with `project-id` also traces); `bedrock`, `azure-openai`, `ollama` are on the roadmap and fail fast | ❌ | `greenci` |
| `llm-model` | LLM model to use with your own key (`llm-provider: anthropic` or `openai`; defaults: `claude-opus-4-8` / `gpt-4o`). For hosted requests GreenCI chooses the model: they ignore this input and log a warning | ❌ | `''` |
| `aws-region` | AWS region for Bedrock (reserved for future BYO-LLM support) | ❌ | `us-east-1` |
| `test-dir` | Directory to save generated tests | ❌ | `e2e` |
| `base-url` | App base URL for E2E tests. When you set it, it replaces `baseURL` from your own `playwright.config` for the run (for example, to test a preview deployment); leave it unset to keep your config's value | ❌ | `http://localhost:3000` |
| `max-retries` | Max self-healing retries | ❌ | `2` |
| `existing-suite` | PR runs: `run` also runs the specs already committed in `test-dir` that this run did not write, and lists them in the PR comment under "Your Existing Suite". Their failures fail the check like generated ones (see `fail-on-test-failure`); GreenCI does not heal or change them; files your Playwright config does not collect are left out. Specs run one file at a time, so a large suite adds minutes. `off` runs only the tests written in this run | ❌ | `off` |
| `auto-commit` | Auto-commit passing tests to PR. `true` or `false`, any casing. An empty or unreadable value (for example an undefined `vars.X`) means no commit, with a warning | ❌ | `true` |
| `fail-on-test-failure` | Fail the check when generated tests still fail after self-healing (PR runs). `false` reports the failures in the PR comment and keeps the check green | ❌ | `true` |
| `page-snapshot` | Send Playwright's accessibility snapshot of the failing page with self-heal requests; `false` leaves the snapshot out (the error output, which can quote page text, is still sent; trace uploads are controlled by `project-id`) | ❌ | `true` |
| `greenci-api-url` | GreenCI API endpoint | ❌ | `https://api.greenci.ai` |
| `mode` | Operation mode (`generate`, `bootstrap`, or `migrate`) | ❌ | `generate` |
| `journeys` | Bootstrap mode: critical user journeys in plain English, one per line (mention URL paths like `/login` to ground selectors in that page's real HTML). On PR runs, when set, they are also sent as requirements | ❌ | `''` |
| `requirements-file` | PR runs: path in the repo to a plain-text or Markdown file of product requirements (business rules), for example `.greenci/requirements.md`. Its text is sent with generate and self-heal requests, so tests check what the product should do and the healer can tell a broken rule from a broken test. A missing file logs a warning and the run continues. PR runs send the file as the base branch has it, read through the GitHub API with `github-token` (`contents: read`), so an edit to it in a pull request does not replace the reviewed rules: when the pull request changes the file, its copy is sent as well, as a separate block labelled as changed by the pull request and unreviewed (tests follow it where the two disagree); when the two versions do not fit together (over about 3,800 characters each), only the base branch's version is sent, with a note that the pull request changes the file, and the run logs a warning. If the base version cannot be read, the run logs a warning and labels the checkout's copy unreviewed only when the pull request changes that path. `journeys` are labelled unreviewed when the pull request changes a file under `.github/workflows`. Requirements (this file, then the pull request's copy of it, then `journeys`, then the PR description) are capped at 8,000 characters in all; the file gets the room first and the log says what was cut | ❌ | `''` |
| `pr-description` | PR runs: also send the pull request title and description as requirements. Whoever opens the PR (a person or an AI agent) writes that text, so the prompt labels it as unreviewed. `true` or `false`, any casing | ❌ | `false` |
| `project-id` | GreenCI project ID — enables trace uploads to the dashboard (copy it from your project page at app.greenci.ai). Not needed for usage per project: the API finds your project from the repository name. When set, it is used for that too; an ID that is not on your account logs a warning and the run goes on | ❌ | `''` |
| `github-token` | Token for PR comments and auto-commit | ❌ | `${{ github.token }}` |
| `cypress-dir` | Cypress tests directory (for migrate mode) | ❌ | `cypress/e2e` |

## Outputs

| Output | Description |
|--------|-------------|
| `tests-generated` | Number of tests generated |
| `tests-passed` | Number of tests passed |
| `tests-failed` | Number of tests failed |
| `report-url` | URL to the PR comment with full report |
| `existing-suite-passed` | Committed specs that passed (only with `existing-suite: run`) |
| `existing-suite-failed` | Committed specs that failed (only with `existing-suite: run`; `tests-failed` counts generated tests only) |

## Examples

### Bootstrap: generate a foundational suite for an app with no tests

You don't need to wait for PRs — describe your critical journeys in plain English and run once (e.g. via `workflow_dispatch`). GreenCI loads your key pages in a headless browser to ground its selectors, generates a spec per journey, runs and heals the suite against your app, and **opens a PR** with the verified-passing tests. Journeys behind a login get a ready-made sign-in setup — see below.

```yaml
name: GreenCI Bootstrap
on: workflow_dispatch
permissions:
  contents: write
  pull-requests: write
jobs:
  bootstrap:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false # see the note above
      - run: |
          npm ci
          npm run dev &
          npx wait-on http://localhost:3000
      - uses: samarrahTech/greenci-action@v1
        with:
          api-key: ${{ secrets.GREENCI_API_KEY }}
          mode: bootstrap
          base-url: http://localhost:3000
          journeys: |
            Sign in with email and password at /login
            Search for a job from the homepage and open a listing
            Post a new job at /jobs/new and reach the payment step
            Upload a resume from the profile page at /profile
        env:
          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
```

> **One-time repo setting:** for the action to open the PR, enable **Settings → Actions → General → "Allow GitHub Actions to create and approve pull requests"** (off by default on GitHub). If you forget, the suite is still committed to a `greenci/bootstrap-*` branch and the error tells you what to do.

Mention URL paths in a journey (like `/login`) and GreenCI loads that page in headless Chromium, signed out and in a fresh browser context, waits for it to load (plus up to 5 seconds for the network to go quiet), and gives the model the resulting page, so apps that build their pages in the browser are read as users see them. A page that redirects (for example a signed-out `/dashboard` sending you to `/login`) is captured under the path it landed on. If the browser cannot load a page, GreenCI falls back to the HTML your server returns. Pages behind a login are not captured. After the bootstrap PR merges, the default `generate` mode adds tests for what each PR changes and runs and heals only the specs it writes in that run; set `existing-suite: run` to also run your merged suite on each PR (it reports those specs but does not heal or change them).

#### Journeys behind a login

When journeys need a signed-in user, the bootstrap PR includes a ready-made `auth.setup.ts` (plus Playwright config wiring) that signs in before the suite and saves the session. To activate those tests: create a **dedicated test user** in your app, add `TEST_USER_EMAIL` and `TEST_USER_PASSWORD` as repository secrets, expose them as `env:` on the GreenCI step, and re-run the workflow. Until the secrets exist, `auth.setup.ts` prints a warning naming them and the authenticated specs fail for lack of a saved session; public specs still run. The action does not send these two secrets by themselves, but the error output, page snapshots and traces that it sends can contain what a test typed or a page showed; see [Data Sent to the GreenCI API](#data-sent-to-the-greenci-api). (OAuth-only and SSO logins cannot be automated through the form; use a [test-login hook](#oauth-and-sso-sign-in-test-login-hook) instead.)

#### OAuth and SSO sign-in: test-login hook

When sign-in goes through Google, GitHub, Okta or another identity provider, there is no email and password form to fill, and the provider blocks automated browsers. The usual answer is a **test-login hook**: an endpoint in your app, enabled only outside production, that starts a session for one dedicated test user.

**1. Add the endpoint to your app.** For example `POST /api/test-login`:

- Register the route only when a server-side flag is set (for example `ENABLE_TEST_LOGIN=true`), and never set that flag in production. A route that does not exist cannot be called.
- Require a secret in a header and compare it in constant time. When the secret is not configured or is empty, reject every request: an empty secret must never match an empty header.
- Start a session for one fixed test user. Do not accept a user id from the request.
- Set your normal session cookies on the response, exactly as a real sign-in does.

**2. Call it from `auth.setup.ts`.** The file is yours to edit. Replace the form steps, from `await page.goto(...)` through `await page.waitForURL(...)`, with the request below. Keep everything else, including the `storageState` line that follows:

```ts
const response = await page.request.post('/api/test-login', {
  headers: { 'x-test-login-secret': PASSWORD! },
});
if (!response.ok()) throw new Error(`test-login answered ${response.status()}`);
if ((await page.context().cookies()).length === 0) {
  throw new Error('test-login set no cookie, so there is no session to save');
}
```

`page.request` shares cookies with the page, so the saved session holds what the endpoint set. If your app keeps its session in `localStorage` instead of a cookie, replace the cookie check: open a page, write the token with `page.evaluate`, and only then let the `storageState` line run. Without a cookie or a stored token the saved session is empty and the signed-in specs run signed out.

**3. Set the two secrets.** GreenCI runs the sign-in setup only when `TEST_USER_EMAIL` and `TEST_USER_PASSWORD` are both set. With a hook, put the test user's email in `TEST_USER_EMAIL` and the hook secret in `TEST_USER_PASSWORD`, and expose both as `env:` on the GreenCI step, as for a form sign-in.

Limits:

- GreenCI does not create the endpoint and cannot check that it is disabled in production. That is your app's code.
- The app under test must run with the flag on: a preview or staging deployment, or the app started inside the workflow.
- Pages captured during bootstrap are still fetched signed out, so selectors for signed-in pages come from your journey descriptions and the first test run.

### Bring Your Own LLM (Anthropic or OpenAI)

With a BYO-LLM provider, the action calls your LLM provider directly from the runner to generate and heal tests. If you also set `api-key`, run results, which can quote your test code, are still sent to the GreenCI API, and with `project-id` also Playwright traces; see [Data Sent to the GreenCI API](#data-sent-to-the-greenci-api). You pay your provider directly; no GreenCI API key or quota is needed.

```yaml
- uses: samarrahTech/greenci-action@v1
  with:
    llm-provider: anthropic          # or: openai
    # llm-model: claude-opus-4-8     # optional override (openai default: gpt-4o)
  env:
    GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
    ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}   # or OPENAI_API_KEY
```

### Custom Test Directory and Base URL

```yaml
- uses: samarrahTech/greenci-action@v1
  with:
    api-key: ${{ secrets.GREENCI_API_KEY }}
    test-dir: tests/e2e
    base-url: http://localhost:8080
  env:
    GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
```

### Your own tests

You can write and keep your own Playwright specs in `test-dir`, next to the ones GreenCI writes. GreenCI treats them like this:

- **Context for the model.** On bootstrap and PR runs, the specs already in `test-dir` are sent with the request so the model does not write tests that duplicate yours. Up to 250,000 characters are sent; on PR runs specs that open a changed route go first, and the log names any spec left out.
- **Bootstrap never overwrites them.** If a journey produces a file with the same name as one of yours, the generated spec is committed alongside it under a new name, and the bootstrap PR lists the pair so you can keep the one you prefer.
- **PR runs may rewrite one.** When a change affects an existing spec, the model can update it in place, keeping its filename. The PR comment marks rewritten files, and the rewrite is a commit on your PR branch like any other, so you review it before it merges. With `auto-commit: false`, or on a pull request from a fork, nothing is committed.
- **They run on PRs only if you ask.** By default GreenCI runs only the specs it wrote in that run. Set `existing-suite: run` to also run your committed specs; they are listed under "Your Existing Suite" in the PR comment and their failures fail the check, but GreenCI never heals or changes them.

### Without Auto-Commit

```yaml
- uses: samarrahTech/greenci-action@v1
  with:
    api-key: ${{ secrets.GREENCI_API_KEY }}
    auto-commit: 'false'
  env:
    GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
```

### Using Outputs

```yaml
- uses: samarrahTech/greenci-action@v1
  id: greenci
  with:
    api-key: ${{ secrets.GREENCI_API_KEY }}
  env:
    GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}

- name: Check results
  if: steps.greenci.outputs.tests-failed != '0'
  run: echo "Some tests failed!"
```

### Faster runs: cache the Playwright browser

GreenCI checks whether Chromium already launches before it runs `playwright install --with-deps chromium`, which can take several minutes. Caching the browser download lets most runs skip that step:

```yaml
- uses: actions/cache@v6
  with:
    path: ~/.cache/ms-playwright
    key: playwright-${{ runner.os }}-${{ github.run_id }}
    restore-keys: playwright-${{ runner.os }}-
```

Place it before the GreenCI step. The key changes every run so the cache always saves the browser that run used, and `restore-keys` restores the newest one; a key tied to your lockfile would go stale when GreenCI installs a newer Playwright for you. If the cached browser cannot launch (for example, a system library is missing), GreenCI installs it as before and logs why.

### Larger suites: workers and sharding

GreenCI runs the specs it generates or heals one file at a time, in one worker, so it can tell you which file failed and why. Workers and shards do not change a GreenCI run. They apply to the job where you run the committed suite yourself with `npx playwright test`.

Before you add such a job, the repository needs:

- `@playwright/test` in `devDependencies` (bootstrap adds it; if GreenCI installed it only for a run, add it yourself);
- a committed `playwright.config.ts` with `baseURL` (bootstrap proposes one in the pull request).

**Workers.** Playwright runs spec files in parallel and uses half the runner's CPU cores by default: one worker on a 2-core runner, two on a 4-core runner. Set `workers` in your config only after the suite is stable on one worker. GreenCI has run each spec alone, never beside another, so tests that share data in one test account can collide the first time they run in parallel.

**Sharding.** Playwright's `--shard` splits the suite across parallel jobs:

```yaml
jobs:
  e2e:
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        shard: [1, 2, 3]
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false # these jobs run GreenCI-written tests too
      - uses: actions/setup-node@v7
        with:
          node-version: 24
      - run: npm ci
      - run: npx playwright install --with-deps chromium
      # Start your app here, the same way your GreenCI workflow does.
      - run: npx playwright test --shard=${{ matrix.shard }}/3
        env:
          TEST_USER_EMAIL: ${{ secrets.TEST_USER_EMAIL }}
          TEST_USER_PASSWORD: ${{ secrets.TEST_USER_PASSWORD }}
```

Playwright assigns whole spec files to shards, so job durations are not equal: one long file stays in one job. Start with two or three shards; more only helps once one shard takes longer than the job's setup.

Suites with signed-in specs: every shard runs the sign-in setup itself, so the shards sign in to the same test account at the same time. If your app limits sign-in attempts, allows one session per user, or rotates refresh tokens on every use, run the signed-in specs in one job without `--shard` and shard only the rest.

## Cypress → Playwright Migration

GreenCI can automatically migrate your Cypress E2E tests to Playwright:

```yaml
- uses: samarrahTech/greenci-action@v1
  with:
    api-key: ${{ secrets.GREENCI_API_KEY }}
    mode: migrate
    cypress-dir: cypress/e2e
    test-dir: e2e
  env:
    GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
```

This step replaces the GreenCI step of the [Quick Start](#quick-start) workflow; keep the rest of it, including `on: pull_request`, the `contents: write` and `pull-requests: write` permissions, and the steps that install and start your app. Without a pull request (for example on `workflow_dispatch`) nothing is committed or commented, so the converted files are lost with the runner. In migrate mode, `tests-passed` and `tests-failed` count the results of these specs, and a file that could not be converted counts as failed. When the migration is done, take the `mode: migrate` step out again.

### How Migration Works

1. **Scans** your Cypress test directory for `.cy.ts`, `.cy.js`, `.spec.ts`, `.spec.js` files
2. **Parses** each file to understand Cypress commands, test structure, fixtures, and custom commands
3. **Converts** using static rules for common patterns (`cy.get` → `page.locator`, `cy.visit` → `page.goto`, etc.)
4. **Refines** with LLM to handle complex patterns, improve selectors, and ensure proper async/await
5. **Writes** converted Playwright tests to `test-dir`, which must be a folder outside `cypress-dir`. A file that is already there is never changed, also when an earlier run converted it. Its Cypress test is listed as skipped, and the file is run and reported with the others. A file that is on the branch but not in this run's checkout, for example because it was pushed later, is listed and not run. To convert a test again, for example because it changed, delete its Playwright spec
6. **Runs** each converted spec once against your app (`base-url`), so start your app in the workflow if you want this check to mean something
7. **Heals** each converted spec that fails, as generated tests are healed: up to `max-retries` attempts per spec (`max-retries: 0` turns this off), and a healed version that passes replaces the converted file. A failure that looks like a bug in your app is flagged and not healed, and when nothing answers at `base-url` nothing is healed and the specs are reported as not run. With `auto-commit` on, every converted spec is committed whether or not it passes (nothing is committed on a pull request from a fork)
8. **Reports** a detailed migration summary as a PR comment

### Migration Report

The PR comment includes:
- ✅ Successfully converted files
- ⚠️ Files needing manual review (with specific notes)
- ❌ Failed conversions
- ⏭️ Existing files, which were not changed, with the result of their run
- 🏃 How each converted spec's run went: passed first time, healed (with the number of attempts), still failing (with the error), suspected app bug (with the healer's reasoning), or not run
- 📋 Next steps for completing the migration

### Supported Conversions

| Cypress | Playwright |
|---------|-----------|
| `cy.visit(url)` | `await page.goto(url)` |
| `cy.get(sel).click()` | `await page.locator(sel).click()` |
| `cy.get(sel).type(text)` | `await page.locator(sel).fill(text)` |
| `cy.contains(text)` | `page.getByText(text)` |
| `cy.get(sel).should('be.visible')` | `await expect(page.locator(sel)).toBeVisible()` |
| `cy.intercept(...)` | `await page.route(...)` |
| `cy.url().should('include', path)` | `await expect(page).toHaveURL(...)` |
| `describe/it` | `test.describe/test` |
| `before/beforeEach` | `test.beforeAll/test.beforeEach` |
| `Cypress.env('KEY')` | `process.env['KEY']` |

## Self-Healing

When a generated test fails, GreenCI sends the error context back to the LLM for correction:

1. First run fails → sends error message + test code + app context
2. LLM generates a corrected test
3. Corrected test runs again
4. Repeats up to `max-retries` times (default: 2)

## PR Comment

GreenCI posts a detailed summary comment on your PR:

- ✅/❌ Test results with pass/fail counts, and under each spec the titles of its tests
- ♻️ A marker on any passing spec that rewrote a test file already in the repo
- 🔧 Self-healed test count
- 📝 List of committed test files
- 📂 Files analyzed
- ⏱️ Total duration

## Data Sent to the GreenCI API

**BYO-LLM mode (`llm-provider: anthropic` or `openai`):** the payloads below (the requirements included) go directly from your runner to your chosen LLM provider under your own key; the action does not send them to the GreenCI API. If you also set `api-key` (for the dashboard), the action posts run results to the GreenCI API. Those include test filenames and verdict reasoning, which can quote your test code or page text (see "What the API keeps" below). With `project-id` set as well, it also uploads Playwright traces.

**Hosted mode (`llm-provider: greenci`, the default):** to generate and heal tests, the action sends the following to the GreenCI API (`greenci-api-url`, default `https://api.greenci.ai`):

- The PR diff (patch hunks of changed files) and the list of changed file paths
- Detected routes, component names, and API endpoint signatures
- The contents of your existing E2E test files (so generated tests match your conventions)
- On pull request runs, product requirements, when you set them: the text of `requirements-file`, your `journeys`, and, only with `pr-description: true`, the pull request title and description (8,000 characters in all, on generate and self-heal requests; not stored)
- The repository name (`owner/repo`) and, if set, `project-id`, so usage is counted against your project on the dashboard
- On bootstrap: the page content of the app pages your journeys name, as loaded in a headless browser without signing in (or the HTML your server returns, if the browser cannot load a page)
- On self-heal: the failing test's code, its error output, the PR diff on pull request runs (cut to 30,000 characters), and Playwright's accessibility snapshot of the page the test had reached when it failed, with the path of the test's last `page.goto` before the failing line when the source shows one (roles, labels and visible text, which can include the test user's data on signed-in pages; capped at 8,000 characters; the snapshot itself is not stored, but the heal verdict's short reasoning, which is stored and shown in the PR report, can quote it; set `page-snapshot: false` to leave the snapshot out; Playwright's error output can still quote text from the page). The value of `TEST_USER_PASSWORD` is replaced with `***` in the error output and in the snapshot, and so is the value of every snapshot field whose label says password (in English, German, French, Spanish or Portuguese); any other password that a test types can still be in both. A part of this password can also stay visible when the page or the test shortens or changes it, for example after a `maxlength` or when Playwright cuts a long result folder name, and that part can be enough to sign in. A password of only letters, or of fewer than 8 characters, is replaced only where it stands as a separate word outside of file paths and longer words. So use a dedicated test account with a long random password, not only letters, that the sign-in form accepts in full
- On migrate: your Cypress test source, once to convert it and again (its first 8,000 characters) with each heal of its converted spec
- If `project-id` and `api-key` are set: Playwright trace archives for the dashboard (these hold DOM snapshots and screenshots of failing pages, whatever `page-snapshot` is set to). Only the traces of failing and flaky tests in the specs of this run are sent. Those of setup files such as `auth.setup.ts`, and of files in a Playwright project that another project depends on, are not sent, because a trace holds what was typed, a password included; a spec that signs in by itself has it in its own trace. A trace also holds network requests with their cookies and headers, so the trace of a signed-in spec holds its session: use a test account made for this. On those pull request runs Playwright's output goes to the runner's temporary folder, whatever `outputDir` your Playwright config sets, and is deleted at the end, so a workflow step that keeps `test-results` finds nothing of these specs there

The GreenCI API forwards these to its LLM provider, a third party with its own data terms, to write or fix tests.

### What the API keeps

The GreenCI API uses the payloads above to generate or fix tests and does not write them to its database or storage. It does keep:

- **Run results**, for each run that generated at least one test (hosted runs, and BYO-LLM runs with `api-key` set): repository, branch, commit, PR number, test counts, run duration, self-heal and suspected-bug counts, and up to 50 verdicts, each with the test's filename, its classification and up to 4,096 characters of the model's reasoning.
- **Heal records** (hosted mode): the failing test's filename, the first 500 characters of its error, and the verdict with up to 500 characters of reasoning. Later heals made with the same API key read them, so the model can see earlier attempts.
- **Trace archives** (when `project-id` is set): each archive's expiry is fixed at upload from your plan at that time (30, 60, 90 or 365 days), and a daily job deletes expired archives.

Run results and heal records do not expire. They are kept until you delete your account, which deletes them, including records made with API keys you have revoked, or until you ask us to delete them (email privacy@greenci.ai). Verdict reasoning can quote your test code or text from the page under test. GreenCI does not train models on your code.

If your code may not leave your own infrastructure, GreenCI is not a fit: hosted mode sends it to the GreenCI API and its LLM provider, and BYO-LLM mode sends it to the LLM provider you choose.

## License

MIT
