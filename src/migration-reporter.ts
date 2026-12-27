import { MigrationReport, MigrationResult, MigrationRun } from './types';
import { leftovers } from './playwright-converter';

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

export function buildMigrationReportBody(report: MigrationReport): string {
  const duration = (report.duration / 1000).toFixed(1);
  const skipped = report.files.filter((f) => f.status === 'skipped');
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
    body += `> ⚠️ **Nothing was committed.** The converted files are not on this branch, also where a section below says they are. Give the workflow \`contents: write\` permission if it does not have it, and run it again. Error: ${report.commitError.replace(/\s+/g, ' ')}\n\n`;
  }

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
          ? file.notes[0]
          : '-';
      const ran = runLabel(file.run);
      body += `| \`${file.source}\` | \`${file.target}\` | ${statusIcon} ${file.status} | ${confidence} | ${ran} | ${notes} |\n`;
    }
    body += '\n';
  }

  const withOutcome = (o: MigrationRun['outcome']) =>
    report.files.filter((f) => f.run?.outcome === o);

  const healed = withOutcome('healed');
  if (healed.length > 0) {
    body += `### 🔧 Converted Specs GreenCI Healed\n\n`;
    body += `These failed their first run and the self-healer fixed them. The committed file is the healed version; review it against the Cypress original:\n\n`;
    for (const file of healed) {
      const flagged =
        file.status !== 'needs-review'
          ? ''
          : clearedByHeal(file)
            ? '; the conversion was flagged for review, and the healed code has no TODO or Cypress call left'
            : '; still needs the manual review listed below';
      body += `- \`${file.target}\` (${attemptsText(file.run)}${flagged})\n`;
    }
    body += '\n';
  }

  const bugs = withOutcome('app-bug');
  if (bugs.length > 0) {
    body += `### 🚨 Possible App Bugs\n\n`;
    body += `These fail in a way the self-healer judged a likely bug in the app, not in the test, so it did not change them. They are committed as converted:\n\n`;
    for (const file of bugs) {
      body += `- \`${file.target}\`\n`;
      if (file.run?.reasoning) body += detailsBlock('Why', file.run.reasoning);
      if (file.run?.error) body += detailsBlock('Error', file.run.error);
    }
    body += '\n';
  }

  const failing = withOutcome('failing');
  if (failing.length > 0) {
    body += `### ❌ Converted Specs That Still Fail\n\n`;
    body += `These failed when run and were not healed. They are committed as converted; fix them before relying on them:\n\n`;
    for (const file of failing) {
      const tried = file.run?.attempts ? ` (${attemptsText(file.run)})` : '';
      body += `- \`${file.target}\`${tried}\n`;
      if (file.run?.error) body += detailsBlock('Error', file.run.error);
    }
    body += '\n';
  }

  const notRun = withOutcome('not-run');
  if (notRun.length > 0) {
    body += `### ⏸️ Converted Specs Not Run\n\n`;
    body += `Nothing answered at the app, so these were not checked or healed. They are committed as converted:\n\n`;
    for (const file of notRun) {
      body += `- \`${file.target}\`\n`;
      if (file.run?.error) body += detailsBlock('Error', file.run.error);
    }
    body += '\n';
  }

  // Manual review items. A healed file with nothing left to review is
  // listed above instead: its notes are about code the heal replaced.
  const reviewFiles = report.files.filter((f) => f.status === 'needs-review' && !clearedByHeal(f));
  if (reviewFiles.length > 0) {
    body += `### ⚠️ Items Needing Manual Review\n\n`;
    for (const file of reviewFiles) {
      body += `- **\`${file.target}\`**\n`;
      for (const note of file.notes) {
        body += `  - ${note}\n`;
      }
    }
    body += '\n';
  }

  if (skipped.length > 0) {
    body += `### ⏭️ Existing Files Left Alone\n\n`;
    body += `A file is already at each of these paths, for example one you wrote, one an earlier run converted, or one from another Cypress test with the same target. GreenCI does not replace it, so the Cypress test was not converted. To convert it, rename or remove the existing file and run the migration again:\n\n`;
    for (const file of skipped) {
      body += `- \`${file.target}\` (from \`${file.source}\`)\n`;
    }
    body += '\n';
  }

  // Failed items
  const failedFiles = report.files.filter((f) => f.status === 'failed');
  if (failedFiles.length > 0) {
    body += `### ❌ Failed Conversions\n\n`;
    for (const file of failedFiles) {
      body += `- **\`${file.source}\`**: ${file.notes.join('; ')}\n`;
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
  const lines = text.split('\n').slice(0, 5);
  let longest = 0;
  for (const run of lines.join('\n').match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  const fence = '`'.repeat(Math.max(3, longest + 1));
  const indented = lines.map((l) => `  ${l}`).join('\n');
  return `  <details><summary>${summary}</summary>\n\n  ${fence}\n${indented}\n  ${fence}\n  </details>\n\n`;
}
