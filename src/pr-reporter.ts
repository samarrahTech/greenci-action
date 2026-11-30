import * as github from '@actions/github';
import { PRContext, RunReport } from './types';
import { renderRejectedSection } from './assertion-lint';

const COMMENT_MARKER = '<!-- greenci-report -->';
/** Test titles listed across the whole comment, to stay far below GitHub's 65,536-character limit. */
const MAX_TITLES_IN_COMMENT = 100;

export async function postReport(
  token: string,
  prContext: PRContext,
  report: RunReport
): Promise<string> {
  const octokit = github.getOctokit(token);
  const body = buildReportBody(report);

  // Check for existing GreenCI comment to update
  const { data: comments } = await octokit.rest.issues.listComments({
    owner: prContext.owner,
    repo: prContext.repo,
    issue_number: prContext.prNumber,
  });

  const existingComment = comments.find((c) => c.body?.includes(COMMENT_MARKER));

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

/** One-line code span: markdown, HTML and mentions inside it render as text. */
function inertText(text: string): string {
  const oneLine = text
    .replace(/[\r\n]+/g, ' ')
    .replace(/`/g, "'")
    .trim();
  return '`' + oneLine + '`';
}

function buildReportBody(report: RunReport): string {
  const hasSuspectedBugs = (report.suspectedBugs?.length ?? 0) > 0;
  const statusEmoji = hasSuspectedBugs
    ? '🚨'
    : report.generationError ||
        report.testsFailed > 0 ||
        (report.testsGenerated === 0 && !report.skippedReason)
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
      body += `- \`${bug.filename}\` — ${bug.reasoning}\n`;
      if (bug.error) {
        const errorPreview = bug.error.split('\n').slice(0, 5).join('\n');
        body += `  <details><summary>Error output</summary>\n\n  \`\`\`\n  ${errorPreview}\n  \`\`\`\n  </details>\n`;
      }
    }
    body += `\nPlease review these before merging.\n\n`;
  }

  // Zero tests needs a reason, or a skipped diff, a failed generation and an
  // empty run all read the same.
  if (report.generationError) {
    body += `**GreenCI could not generate tests for this diff** (${report.generationError}). Your PR did not cause this; re-run the job to retry.\n\n`;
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
        test.passed && detail?.replacedExisting
          ? ' ♻️ **updated a spec file that was already in the repo**'
          : '';
      body += `- ${icon} \`${test.filename}\` (${dur}s)${replaced}\n`;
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
      if (!test.passed && test.error) {
        const errorPreview = test.error.split('\n').slice(0, 5).join('\n');
        body += `  <details><summary>Error</summary>\n\n  \`\`\`\n  ${errorPreview}\n  \`\`\`\n  </details>\n\n`;
      }
    }
    if (titlesOmitted)
      body += '\nTest titles of the remaining specs are left out to keep this comment short.\n';
    body += '\n';
  }

  // Healing evidence — what was changed and why, so heals are reviewable
  if (report.healedTests && report.healedTests.length > 0) {
    body += `### 🔧 Self-Healed Tests\n\n`;
    for (const healedTest of report.healedTests) {
      const reason = healedTest.verdict?.reasoning || healedTest.description;
      body += `- \`${healedTest.filename}\` — ${reason}\n`;
    }
    body += `\nHealed tests are committed to this PR — review the diff like any other change.\n\n`;
  }

  // Tautologies dropped before running — say so, or the count looks lower
  // than what the model proposed for no visible reason.
  body += renderRejectedSection(report.rejectedTests);

  // Committed files
  if (report.committedFiles.length > 0) {
    body += `### 📝 Committed Files\n\n`;
    for (const file of report.committedFiles) {
      body += `- \`${file}\`\n`;
    }
    body += '\n';
  }

  // Files analyzed
  if (report.filesChanged.length > 0) {
    body += `<details><summary>📂 Files Analyzed (${report.filesChanged.length})</summary>\n\n`;
    for (const file of report.filesChanged) {
      body += `- \`${file}\`\n`;
    }
    body += `</details>\n\n`;
  }

  body += `---\n`;
  body += `*Generated by [GreenCI](https://greenci.ai) 🌱*\n`;

  return body;
}
