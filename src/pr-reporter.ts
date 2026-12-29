import * as core from '@actions/core';
import * as github from '@actions/github';
import { PRContext, RunReport } from './types';
import { renderRejectedSection } from './assertion-lint';
import { detailsBlock, inertText } from './text';

const COMMENT_MARKER = '<!-- greenci-report -->';
/** Test titles listed across the whole comment, to stay far below GitHub's 65,536-character limit. */
const MAX_TITLES_IN_COMMENT = 100;

export async function postReport(
  token: string,
  prContext: PRContext,
  report: RunReport
): Promise<string> {
  return postComment(token, prContext, buildReportBody(report), COMMENT_MARKER);
}

/**
 * Post a report comment cut to fit GitHub's limit, or update the one an
 * earlier run posted: it starts with the marker, and the token's own account
 * wrote it. Anyone can write the marker, and the author of a comment can edit
 * it later. Returns the comment's URL.
 */
export async function postComment(
  token: string,
  prContext: PRContext,
  report: string,
  marker: string
): Promise<string> {
  const octokit = github.getOctokit(token);
  const body = fitComment(report);

  // Check for existing GreenCI comment to update
  const comments = await octokit.paginate(octokit.rest.issues.listComments, {
    owner: prContext.owner,
    repo: prContext.repo,
    issue_number: prContext.prNumber,
    per_page: 100,
  });

  const candidates = comments.filter((c) => c.body?.startsWith(marker));
  const own = candidates.length > 0 ? await ownLogin(octokit) : '';
  const existingComment = candidates.find(
    ({ user }) => user?.login === own || (user?.type === 'Bot' && user.login === `${own}[bot]`)
  );

  if (existingComment) {
    const { data } = await octokit.rest.issues.updateComment({
      owner: prContext.owner,
      repo: prContext.repo,
      comment_id: existingComment.id,
      body,
    });
    return data.html_url;
  }

  const { data } = await octokit.rest.issues.createComment({
    owner: prContext.owner,
    repo: prContext.repo,
    issue_number: prContext.prNumber,
    body,
  });

  return data.html_url;
}

/**
 * The account the token writes as; the workflow's own when GitHub does not say.
 * GraphQL, because the REST endpoint refuses the workflow's own token.
 */
async function ownLogin(octokit: ReturnType<typeof github.getOctokit>): Promise<string> {
  try {
    const { viewer } = await octokit.graphql<{ viewer: { login: string } }>('{ viewer { login } }');
    return viewer.login;
  } catch (err) {
    const reason = err instanceof Error ? err.message : err;
    core.warning(
      `Could not ask GitHub which account this token is, so the report may be a new comment: ${reason}`
    );
    return 'github-actions[bot]';
  }
}

/** GitHub rejects a comment body over 65,536 characters; then the PR would get no report at all. */
const MAX_COMMENT = 65_000;

export function fitComment(body: string): string {
  if (body.length <= MAX_COMMENT) return body;
  const note =
    "\n\n…the rest of this report was cut to fit GitHub's comment size limit; see the workflow log.\n";
  const cut = body.lastIndexOf('\n', MAX_COMMENT - note.length);
  return body.slice(0, cut > 0 ? cut : MAX_COMMENT - note.length) + note;
}

function buildReportBody(report: RunReport): string {
  const hasSuspectedBugs = (report.suspectedBugs?.length ?? 0) > 0;
  const suite = report.existingSuite;
  const committed = report.committedFiles.length > 0;
  const statusEmoji = hasSuspectedBugs
    ? '🚨'
    : report.generationError ||
        report.testsFailed > 0 ||
        (suite?.failed ?? 0) > 0 ||
        (report.testsGenerated === 0 && !report.skippedReason && !report.noTestableChanges)
      ? '⚠️'
      : report.skippedReason && report.testsGenerated === 0
        ? '⏭️'
        : '✅';
  const duration = (report.duration / 1000).toFixed(1);

  let body = `${COMMENT_MARKER}\n`;
  body += `## ${statusEmoji} GreenCI E2E Test Report\n\n`;

  // Possible real regressions come first — they are the most important signal
  if (hasSuspectedBugs && report.suspectedBugs) {
    body += `### 🚨 Possible App Regressions Detected\n\n`;
    body += `The self-healer declined to "fix" ${report.suspectedBugs.length} failing test(s) because the failure looks like a real application bug, not a test problem:\n\n`;
    for (const bug of report.suspectedBugs) {
      body += `- ${inertText(bug.filename)} — ${inertText(bug.reasoning)}\n`;
      if (bug.error) body += detailsBlock('Error output', bug.error);
    }
    body += `\nPlease review these before merging.\n\n`;
  }

  // Zero tests needs a reason, or a skipped diff, a failed generation and an
  // empty run all read the same.
  if (report.generationError) {
    body += `**GreenCI could not generate tests for this diff** (${report.generationError}). Your PR did not cause this; re-run the job to retry.\n\n`;
  } else if (report.noTestableChanges) {
    body += `**No app code changed in this PR**, so no new tests were generated.\n\n`;
  } else if (report.skippedReason && report.testsGenerated === 0) {
    // The reason is model output the diff can steer: show it as inert text,
    // never as markdown (links, images, @mentions) under the bot's name.
    body += `**Nothing to test in this diff.** Model's reason: ${inertText(report.skippedReason)}\n\n`;
  }

  // Summary table
  body += `| Metric | Value |\n`;
  body += `|--------|-------|\n`;
  body += `| Tests Generated | ${report.testsGenerated} |\n`;
  body += `| Tests Passed | ✅ ${report.testsPassed} |\n`;
  body += `| Tests Failed | ${report.testsFailed > 0 ? '❌' : '✅'} ${report.testsFailed} |\n`;
  if (report.testsHealed > 0) {
    body += `| Tests Self-Healed | 🔧 ${report.testsHealed} |\n`;
  }
  if (suite && suite.results.length > 0) {
    body += `| Existing Suite | ✅ ${suite.passed} passed, ${suite.failed > 0 ? '❌' : '✅'} ${suite.failed} failed |\n`;
  }
  body += `| Duration | ${duration}s |\n\n`;

  // Test details
  if (report.tests.length > 0) {
    body += `### Test Results\n\n`;
    let titlesShown = 0;
    let titlesOmitted = false;
    for (const test of report.tests) {
      const icon = test.passed ? '✅' : '❌';
      const dur = (test.duration / 1000).toFixed(1);
      const detail = report.testDetails?.[test.filename];
      // Only a passing spec can reach the branch; a failing rewrite stays on
      // the runner and the file in the repo is untouched.
      const replaced =
        test.passed && detail?.replacedExisting && committed
          ? ' ♻️ **updated a spec file that was already in the repo**'
          : '';
      body += `- ${icon} ${inertText(test.filename)} (${dur}s)${replaced}\n`;
      // What the spec claims to check, so the reviewer can judge it without
      // opening the file. Titles are model output: inert text only. Capped
      // overall so a large run stays under GitHub's comment size limit.
      if (detail && titlesShown < MAX_TITLES_IN_COMMENT) {
        for (const title of detail.titles) {
          body += `  - ${inertText(title)}\n`;
        }
        titlesShown += detail.titles.length;
        if (detail.moreTitles > 0) body += `  - and ${detail.moreTitles} more\n`;
      } else if (detail && detail.titles.length > 0) {
        titlesOmitted = true;
      }
      if (!test.passed && test.error) body += detailsBlock('Error', test.error);
    }
    if (titlesOmitted)
      body += '\nTest titles of the remaining specs are left out to keep this comment short.\n';
    body += '\n';
  }

  if (suite) body += renderExistingSuite(suite);

  // Healing evidence — what was changed and why, so heals are reviewable
  if (report.healedTests && report.healedTests.length > 0) {
    body += `### 🔧 Self-Healed Tests\n\n`;
    for (const healedTest of report.healedTests) {
      const reason = healedTest.verdict?.reasoning || healedTest.description;
      body += `- ${inertText(healedTest.filename)} — ${inertText(reason)}\n`;
    }
    body += committed
      ? `\nHealed tests are committed to this PR — review the diff like any other change.\n\n`
      : '\nThe healed versions were not committed.\n\n';
  }

  // Tautologies dropped before running — say so, or the count looks lower
  // than what the model proposed for no visible reason.
  body += renderRejectedSection(report.rejectedTests);

  if (report.commitSkipped) body += `⚠️ ${report.commitSkipped}\n\n`;

  // Committed files
  if (report.committedFiles.length > 0) {
    body += `### 📝 Committed Files\n\n`;
    for (const file of report.committedFiles) {
      body += `- ${inertText(file)}\n`;
    }
    body += '\n';
  }

  // Files analyzed
  if (report.filesChanged.length > 0) {
    body += `<details><summary>📂 Files Analyzed (${report.filesChanged.length})</summary>\n\n`;
    for (const file of report.filesChanged) {
      body += `- ${inertText(file)}\n`;
    }
    body += `</details>\n\n`;
  }

  body += `---\n`;
  body += `*Generated by [GreenCI](https://greenci.ai) 🌱*\n`;

  return body;
}

/** Failing committed specs listed with their error, then by name only, then left out. */
const MAX_SUITE_FAILURES_WITH_ERROR = 20;
const MAX_SUITE_NAMES = 100;

/** existing-suite: run. Failures first, with their error; passing specs folded away. Capped. */
function renderExistingSuite(suite: NonNullable<RunReport['existingSuite']>): string {
  let body = `### 🧪 Your Existing Suite\n\n`;
  const notCollected = suite.notCollected?.length ?? 0;
  const skippedNote =
    notCollected > 0
      ? `${notCollected} file(s) in the test directory have no tests your Playwright config runs; they are not counted.\n\n`
      : '';
  if (suite.results.length === 0) {
    return body + 'No other committed specs were found in the test directory.\n\n' + skippedNote;
  }
  body += `${suite.results.length} spec(s) already committed in this repo, run unchanged: ✅ ${suite.passed} passed, ❌ ${suite.failed} failed.\n\n`;
  body += skippedNote;
  const failing = suite.results.filter((x) => !x.passed);
  failing.slice(0, MAX_SUITE_NAMES).forEach((r, i) => {
    body += `- ❌ ${inertText(r.filename)} (${(r.duration / 1000).toFixed(1)}s)\n`;
    if (r.error && i < MAX_SUITE_FAILURES_WITH_ERROR) body += detailsBlock('Error', r.error);
  });
  if (failing.length > MAX_SUITE_NAMES) {
    body += `- and ${failing.length - MAX_SUITE_NAMES} more failing spec(s), see the workflow log\n`;
  }
  if (suite.failed > 0) {
    body +=
      '\nGreenCI did not change these specs. A failure means this change broke the flow, the spec was already failing on the base branch, or the spec needs data or setup this run did not have.\n\n';
  }
  const passing = suite.results.filter((x) => x.passed);
  if (passing.length > 0) {
    body += `<details><summary>Passing (${passing.length})</summary>\n\n`;
    for (const r of passing.slice(0, MAX_SUITE_NAMES)) body += `- ✅ ${inertText(r.filename)}\n`;
    if (passing.length > MAX_SUITE_NAMES)
      body += `- and ${passing.length - MAX_SUITE_NAMES} more\n`;
    body += `</details>\n\n`;
  }
  return body;
}
