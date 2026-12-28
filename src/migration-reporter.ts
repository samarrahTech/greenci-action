import { MigrationReport, MigrationResult, MigrationRun } from './types';
import { leftovers } from './playwright-converter';
import { inertText } from './pr-reporter';

const STATUS_ICON: Record<MigrationResult['status'], string> = {
  converted: '✅',
  'needs-review': '⚠️',
  failed: '❌',
  skipped: '⏭️',
};

export const MIGRATION_COMMENT_MARKER = '<!-- greenci-migration-report -->';

/** True for a result with a converted spec on disk: to run, and to commit. */
export function hasConvertedSpec(file: MigrationResult): boolean {
  return file.status === 'converted' || file.status === 'needs-review';
}

/** True for a file that was at the target before this run converted anything to it. */
export function isExisting(file: MigrationResult): boolean {
  return file.status === 'skipped';
}

/** A path as a code span, also inside a table cell. A pull request chooses its file names. */
function codeSpan(p: string): string {
  return inertText(p).replace(/\|/g, '\\|');
}

export function buildMigrationReportBody(report: MigrationReport): string {
  const duration = (report.duration / 1000).toFixed(1);
  const skipped = report.files.filter(isExisting);
  const statusEmoji = report.failed === 0 ? '✅' : '⚠️';

  let body = `${MIGRATION_COMMENT_MARKER}\n`;
  body += `## ${statusEmoji} GreenCI Cypress → Playwright Migration Report\n\n`;

  // Summary
  body += `| Metric | Value |\n`;
  body += `|--------|-------|\n`;
  body += `| Total Files | ${report.totalFiles} |\n`;
  body += `| Converted | ✅ ${report.converted} |\n`;
  body += `| Needs Review | ⚠️ ${report.needsReview} |\n`;
  body += `| Failed | ❌ ${report.failed} |\n`;
  if (skipped.length > 0) body += `| Skipped | ⏭️ ${skipped.length} |\n`;
  body += `| Duration | ${duration}s |\n\n`;

  if (report.commitError !== undefined) {
    body += `> ⚠️ **Nothing was committed.** The converted files are not on this branch, also where a section below says they are. Give the workflow \`contents: write\` permission if it does not have it, and run it again. Error: ${inertText(report.commitError)}\n\n`;
  }
  if (report.commitSkipped) body += `⚠️ ${report.commitSkipped}\n\n`;
  const fate = report.commitSkipped ? 'They were not committed' : 'They are committed as converted';

  // File details
  if (report.files.length > 0) {
    body += `### File Details\n\n`;
    body += `| Source | Target | Status | Confidence | Ran | Notes |\n`;
    body += `|--------|--------|--------|------------|-----|-------|\n`;

    for (const file of report.files) {
      const statusIcon = STATUS_ICON[file.status];
      const confidence = file.status === 'skipped' ? '—' : `${Math.round(file.confidence * 100)}%`;
      const notes = clearedByHeal(file)
        ? 'Healed; see below'
        : file.notes.length > 0
          ? noteText(file, file.notes[0])
          : '-';
      const ran = runLabel(file.run);
      body += `| ${codeSpan(file.source)} | ${codeSpan(file.target)} | ${statusIcon} ${file.status} | ${confidence} | ${ran} | ${notes} |\n`;
    }
    body += '\n';
  }

  const withOutcome = (o: MigrationRun['outcome']) =>
    report.files.filter((f) => !isExisting(f) && f.run?.outcome === o);

  const healed = withOutcome('healed');
  if (healed.length > 0) {
    body += `### 🔧 Converted Specs GreenCI Healed\n\n`;
    body += `These failed their first run and the self-healer fixed them. ${report.commitSkipped ? 'The healed versions were not committed' : 'The committed file is the healed version; review it against the Cypress original'}:\n\n`;
    for (const file of healed) {
      const flagged =
        file.status !== 'needs-review'
          ? ''
          : clearedByHeal(file)
            ? '; the conversion was flagged for review, and the healed code has no TODO or Cypress call left'
            : '; still needs the manual review listed below';
      body += `- ${codeSpan(file.target)} (${attemptsText(file.run)}${flagged})\n`;
    }
    body += '\n';
  }

  const bugs = withOutcome('app-bug');
  if (bugs.length > 0) {
    body += `### 🚨 Possible App Bugs\n\n`;
    body += `These fail in a way the self-healer judged a likely bug in the app, not in the test, so it did not change them. ${fate}:\n\n`;
    for (const file of bugs) {
      body += `- ${codeSpan(file.target)}\n`;
      if (file.run?.reasoning) body += detailsBlock('Why', file.run.reasoning);
      if (file.run?.error) body += detailsBlock('Error', file.run.error);
    }
    body += '\n';
  }

  const failing = withOutcome('failing');
  if (failing.length > 0) {
    body += `### ❌ Converted Specs That Still Fail\n\n`;
    body += `These failed when run and were not healed. ${fate}; fix them before relying on them:\n\n`;
    for (const file of failing) {
      const tried = file.run?.attempts ? ` (${attemptsText(file.run)})` : '';
      body += `- ${codeSpan(file.target)}${tried}\n`;
      if (file.run?.error) body += detailsBlock('Error', file.run.error);
    }
    body += '\n';
  }

  const notRun = withOutcome('not-run');
  if (notRun.length > 0) {
    body += `### ⏸️ Converted Specs Not Run\n\n`;
    body += `Nothing answered at the app, so these were not checked or healed. ${fate}:\n\n`;
    for (const file of notRun) {
      body += `- ${codeSpan(file.target)}\n`;
      if (file.run?.error) body += detailsBlock('Error', file.run.error);
    }
    body += '\n';
  }

  // Manual review items. A healed file with nothing left to review is
  // listed above instead: its notes are about code the heal replaced.
  const reviewFiles = report.files.filter((f) => f.status === 'needs-review' && !clearedByHeal(f));
  // An earlier run may have converted it with something left to review.
  const existingToReview = skipped.filter((f) => leftovers(f.code).notes.length > 0);
  if (reviewFiles.length + existingToReview.length > 0) {
    body += `### ⚠️ Items Needing Manual Review\n\n`;
    for (const file of [...reviewFiles, ...existingToReview]) {
      body += `- **${codeSpan(file.target)}**\n`;
      for (const note of isExisting(file) ? leftovers(file.code).notes : file.notes) {
        body += `  - ${note}\n`;
      }
    }
    body += '\n';
  }

  if (skipped.length > 0) {
    body += `### ⏭️ Existing Files, Not Changed\n\n`;
    body += `A file was already at each of these paths: one you wrote, or one an earlier run converted. GreenCI did not change it, also when its Cypress test has changed since, and ran it if this run's checkout has it. To convert a test again, delete its Playwright file and run the migration again:\n\n`;
    for (const file of skipped) {
      const result = file.run ? runLabel(file.run) : file.notes[0];
      body += `- ${codeSpan(file.target)} (from ${codeSpan(file.source)}): ${result}\n`;
      if (file.run?.error) body += detailsBlock('Error', file.run.error);
    }
    body += '\n';
  }

  // Failed items
  const failedFiles = report.files.filter((f) => f.status === 'failed');
  if (failedFiles.length > 0) {
    body += `### ❌ Failed Conversions\n\n`;
    for (const file of failedFiles) {
      body += `- **${codeSpan(file.source)}**: ${noteText(file, file.notes.join('; '))}\n`;
    }
    body += '\n';
  }

  // Tips
  body += `### 📋 Next Steps\n\n`;
  body += `1. Review converted files, especially those marked with ⚠️\n`;
  body += `2. Set up \`playwright.config.ts\` if not already present\n`;
  body += `3. Install Playwright: \`npm install -D @playwright/test && npx playwright install\`\n`;
  body += `4. Run converted tests: \`npx playwright test\`\n`;
  body += `5. Remove Cypress dependencies when migration is complete\n`;
  body += `6. Look for \`// TODO:\` comments in converted files for items needing manual fixes\n\n`;

  body += `---\n`;
  body += `*Generated by [GreenCI](https://greenci.ai) 🌱*\n`;

  return body;
}

/**
 * A healed spec whose code no longer has what conversion flags (see
 * leftovers). A heal fixes the failing step, which often leaves the rest.
 */
function clearedByHeal(file: MigrationResult): boolean {
  return file.run?.outcome === 'healed' && leftovers(file.code).notes.length === 0;
}

/** A failure's note holds error text, which can quote a file name. */
function noteText(file: MigrationResult, note: string): string {
  return file.status === 'failed' ? codeSpan(note) : note;
}

function runLabel(run: MigrationRun | undefined): string {
  switch (run?.outcome) {
    case 'passed':
      return '✅ passed first time';
    case 'healed':
      return `🔧 healed (${attemptsText(run)})`;
    case 'failing':
      return run.attempts ? `❌ still failing (${attemptsText(run)})` : '❌ still failing';
    case 'app-bug':
      return '🚨 suspected app bug';
    case 'not-run':
      return '⏸️ not run';
    default:
      return '—';
  }
}

function attemptsText(run: MigrationRun | undefined): string {
  const n = run?.attempts ?? 0;
  return `${n} attempt${n === 1 ? '' : 's'}`;
}

/**
 * First lines of a text (an error, the healer's reasoning), folded and kept
 * inside the list item: every line indented, and a fence longer than any
 * backtick run in the text so it cannot close the block early.
 */
function detailsBlock(summary: string, text: string): string {
  const lines = text.split(/\r\n?|\n/).slice(0, 5);
  let longest = 0;
  for (const run of lines.join('\n').match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  const fence = '`'.repeat(Math.max(3, longest + 1));
  const indented = lines.map((l) => `  ${l}`).join('\n');
  return `  <details><summary>${summary}</summary>\n\n  ${fence}\n${indented}\n  ${fence}\n  </details>\n\n`;
}
