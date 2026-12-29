import { buildMigrationReportBody } from '../src/migration-reporter';
import { MigrationReport, MigrationResult, MigrationRun } from '../src/types';

describe('buildMigrationReportBody', () => {
  const baseReport: MigrationReport = {
    totalFiles: 3,
    converted: 2,
    needsReview: 1,
    failed: 0,
    files: [
      {
        source: 'cypress/login.cy.ts',
        target: 'e2e/login.spec.ts',
        code: '',
        status: 'converted',
        notes: [],
        confidence: 0.95,
      },
      {
        source: 'cypress/nav.cy.ts',
        target: 'e2e/nav.spec.ts',
        code: '',
        status: 'converted',
        notes: ['Clean conversion'],
        confidence: 0.9,
      },
      {
        source: 'cypress/form.cy.ts',
        target: 'e2e/form.spec.ts',
        code: '',
        status: 'needs-review',
        notes: ['TODO: custom command', 'Check selectors'],
        confidence: 0.4,
      },
    ],
    duration: 5500,
  };

  it('should include comment marker', () => {
    const body = buildMigrationReportBody(baseReport);
    expect(body).toContain('<!-- greenci-migration-report -->');
  });

  it.each(['healed', 'app-bug', 'failing', 'not-run'] as const)(
    'claims a commit only when there was one (%s)',
    (outcome) => {
      const files = [{ ...baseReport.files[0], run: { outcome, attempts: 1 } }];
      const claim = /committed as|committed file/;
      const body = (more: Partial<MigrationReport>) =>
        buildMigrationReportBody({ ...baseReport, files, ...more });
      expect(body({ committedFiles: ['e2e/login.spec.ts'] })).toMatch(claim);
      expect(body({})).not.toMatch(claim);
      expect(body({ committedFiles: [] })).not.toMatch(claim);
      expect(body({ commitError: 'Not accessible' })).not.toMatch(claim);
      const skipped = body({ commitSkipped: 'The tests were not committed: fork.' });
      expect(skipped).toContain('⚠️ The tests were not committed: fork.');
      expect(skipped).not.toMatch(claim);
    }
  );

  it('should show success emoji when no failures', () => {
    const body = buildMigrationReportBody(baseReport);
    expect(body).toContain('## ✅');
  });

  it('should show warning emoji when there are failures', () => {
    const report = { ...baseReport, failed: 1 };
    const body = buildMigrationReportBody(report);
    expect(body).toContain('## ⚠️');
  });

  it('should include summary table', () => {
    const body = buildMigrationReportBody(baseReport);
    expect(body).toContain('Total Files | 3');
    expect(body).toContain('Converted | ✅ 2');
    expect(body).toContain('5.5s');
  });

  it('should include file details', () => {
    const body = buildMigrationReportBody(baseReport);
    expect(body).toContain('`cypress/login.cy.ts`');
    expect(body).toContain('95%');
  });

  it('should include needs-review section', () => {
    const body = buildMigrationReportBody(baseReport);
    expect(body).toContain('Items Needing Manual Review');
    expect(body).toContain('TODO: custom command');
  });

  it('should include failed section when there are failures', () => {
    const report: MigrationReport = {
      ...baseReport,
      failed: 1,
      files: [
        ...baseReport.files,
        {
          source: 'cypress/broken.cy.ts',
          target: 'e2e/broken.spec.ts',
          code: '',
          status: 'failed',
          notes: ['Parse error'],
          confidence: 0,
        },
      ],
    };
    const body = buildMigrationReportBody(report);
    expect(body).toContain('Failed Conversions');
    expect(body).toContain('Parse error');
  });

  it('should include next steps', () => {
    const body = buildMigrationReportBody(baseReport);
    expect(body).toContain('Next Steps');
    expect(body).toContain('playwright.config.ts');
  });

  it('should handle empty report', () => {
    const empty: MigrationReport = {
      totalFiles: 0,
      converted: 0,
      needsReview: 0,
      failed: 0,
      files: [],
      duration: 100,
    };
    const body = buildMigrationReportBody(empty);
    expect(body).toContain('Total Files | 0');
    expect(body).not.toContain('File Details');
  });

  const file = (target: string, run: MigrationResult['run']): MigrationResult => ({
    ...baseReport.files[0],
    source: target.replace('e2e/', 'cypress/').replace('.spec.', '.cy.'),
    target,
    run,
  });

  it('says per file how its run went', () => {
    const body = buildMigrationReportBody({
      ...baseReport,
      files: [
        file('e2e/a.spec.ts', { outcome: 'passed' }),
        file('e2e/b.spec.ts', { outcome: 'healed', attempts: 2 }),
        file('e2e/c.spec.ts', { outcome: 'healed', attempts: 1 }),
        file('e2e/d.spec.ts', { outcome: 'failing', attempts: 2, error: 'Timeout\nwaiting' }),
        file('e2e/e.spec.ts', {
          outcome: 'app-bug',
          attempts: 1,
          reasoning: 'The total is wrong',
          error: 'expected 10',
        }),
        file('e2e/f.spec.ts', { outcome: 'not-run', error: 'Nothing answered at http://x' }),
        file('e2e/g.spec.ts', undefined),
      ],
    });
    expect(body).toContain('| Ran |');
    const row = (target: string) => body.split('\n').find((l) => l.includes(`| \`${target}\` |`));
    expect(row('e2e/a.spec.ts')).toContain('| ✅ passed first time |');
    expect(row('e2e/b.spec.ts')).toContain('| 🔧 healed (2 attempts) |');
    expect(row('e2e/c.spec.ts')).toContain('| 🔧 healed (1 attempt) |');
    expect(row('e2e/d.spec.ts')).toContain('| ❌ still failing (2 attempts) |');
    expect(row('e2e/e.spec.ts')).toContain('| 🚨 suspected app bug |');
    expect(row('e2e/f.spec.ts')).toContain('| ⏸️ not run |');
    expect(row('e2e/g.spec.ts')).toContain('| — |');

    const section = (heading: string) => {
      const start = body.indexOf(heading);
      expect(start).toBeGreaterThan(-1);
      return body.slice(start, body.indexOf('\n### ', start + 1));
    };
    expect(section('### 🔧 Converted Specs GreenCI Healed')).toContain(
      '- `e2e/b.spec.ts` (2 attempts)'
    );
    const failing = section('### ❌ Converted Specs That Still Fail');
    expect(failing).toContain('- `e2e/d.spec.ts` (2 attempts)');
    expect(failing).toContain('waiting');
    expect(failing).not.toContain('e2e/e.spec.ts');
    const bugs = section('### 🚨 Possible App Bugs');
    expect(bugs).toContain('- `e2e/e.spec.ts`');
    expect(bugs).toContain('<summary>Why</summary>');
    expect(bugs).toContain('The total is wrong');
    expect(bugs).toContain('expected 10');
    const notRun = section('### ⏸️ Converted Specs Not Run');
    expect(notRun).toContain('- `e2e/f.spec.ts`');
    expect(notRun).toContain('Nothing answered at http://x');
  });

  it('lists a healed needs-review spec as healed, without its pre-heal notes', () => {
    const [, , form] = baseReport.files;
    const body = buildMigrationReportBody({
      ...baseReport,
      files: [
        { ...form, run: { outcome: 'healed', attempts: 1 } },
        { ...form, target: 'e2e/other.spec.ts', run: { outcome: 'failing' } },
      ],
    });
    const row = body.split('\n').find((l) => l.includes('| `e2e/form.spec.ts` |'));
    expect(row).toContain('| Healed; see below |');
    expect(body).toContain(
      '- `e2e/form.spec.ts` (1 attempt; the conversion was flagged for review, and the healed code has no TODO or Cypress call left)'
    );
    const review = body.slice(body.indexOf('### ⚠️ Items Needing Manual Review'));
    expect(review).not.toContain('e2e/form.spec.ts');
    // An unhealed needs-review spec is still listed, with its notes.
    expect(review).toContain('- **`e2e/other.spec.ts`**\n  - TODO: custom command');
  });

  it('keeps the review notes of a healed spec that still has a TODO', () => {
    const [, , form] = baseReport.files;
    const body = buildMigrationReportBody({
      ...baseReport,
      files: [
        {
          ...form,
          code: "// TODO: Replace with appropriate waitForResponse\nawait page.goto('/')",
          run: { outcome: 'healed', attempts: 1 },
        },
        {
          ...form,
          target: 'e2e/cy.spec.ts',
          code: "cy.intercept('/api')",
          run: { outcome: 'healed', attempts: 1 },
        },
        {
          ...form,
          target: 'e2e/env.spec.ts',
          code: "test.skip('later', async () => { Cypress.env('USER') })",
          run: { outcome: 'healed', attempts: 1 },
        },
      ],
    });
    for (const target of ['e2e/form.spec.ts', 'e2e/cy.spec.ts', 'e2e/env.spec.ts']) {
      const row = body.split('\n').find((l) => l.includes(`| \`${target}\` |`));
      expect(row).toContain('| TODO: custom command |');
      expect(body).toContain(
        `- \`${target}\` (1 attempt; still needs the manual review listed below)`
      );
    }
    const review = body.slice(body.indexOf('### ⚠️ Items Needing Manual Review'));
    expect(review).toContain(
      '- **`e2e/form.spec.ts`**\n  - TODO: custom command\n  - Check selectors'
    );
    expect(review).toContain('- **`e2e/cy.spec.ts`**');
  });

  it('shows no run sections when nothing ran', () => {
    const body = buildMigrationReportBody(baseReport);
    expect(body).toContain('| — |');
    expect(body).not.toContain('Still Fail');
    expect(body).not.toContain('Healed');
    expect(body).not.toContain('Not Run');
    expect(body).not.toContain('App Bugs');
  });

  it('keeps a multi-line error with backticks inside its block', () => {
    const body = buildMigrationReportBody({
      ...baseReport,
      files: [
        file('e2e/a.spec.ts', { outcome: 'failing', error: 'line one\n```\nline three\n4\n5\n6' }),
      ],
    });
    expect(body).toContain('  ````\n  line one\n  ```\n  line three\n  4\n  5\n  ````\n');
  });

  it('lists existing files it left alone, and says nothing about them otherwise', () => {
    expect(buildMigrationReportBody(baseReport)).not.toContain('Not Changed');
    const body = buildMigrationReportBody({
      ...baseReport,
      files: [
        {
          source: 'cypress/login.cy.ts',
          target: 'e2e/login.spec.ts',
          code: '',
          status: 'skipped',
          notes: ['Target file already exists; left as it is'],
          confidence: 0,
        },
      ],
    });
    expect(body).toContain('| Skipped | ⏭️ 1 |');
    expect(body).toContain('⏭️ skipped | — |');
    expect(body).toContain('- `e2e/login.spec.ts` (from `cypress/login.cy.ts`)');
  });

  it('says when nothing could be committed, and why', () => {
    expect(buildMigrationReportBody(baseReport)).not.toContain('Nothing was committed');
    const body = buildMigrationReportBody({ ...baseReport, commitError: 'Not\naccessible' });
    expect(body).toContain('**Nothing was committed.**');
    expect(body).toContain('Error: `Not accessible`\n\n');
  });

  it('reports the run and the open review items of a file that was already there', () => {
    const existing = (code: string, run?: MigrationRun): MigrationResult => ({
      source: 'cypress/a.cy.ts',
      target: 'e2e/a.spec.ts',
      code,
      status: 'skipped',
      notes: ['A file is already there; not changed'],
      confidence: 0,
      run,
    });
    const body = buildMigrationReportBody({
      ...baseReport,
      files: [existing('// TODO: check', { outcome: 'failing', error: 'locator not found' })],
    });
    expect(body).toContain('- `e2e/a.spec.ts` (from `cypress/a.cy.ts`): ❌ still failing\n');
    expect(body).toContain('locator not found');
    expect(body).toContain('- **`e2e/a.spec.ts`**\n  - 1 item(s) need manual review');
    expect(body).not.toContain('committed as converted');

    const unran = buildMigrationReportBody({ ...baseReport, files: [existing('test()')] });
    expect(unran).toContain('(from `cypress/a.cy.ts`): A file is already there; not changed\n');
    expect(unran).not.toContain('Manual Review');
  });

  it('keeps names and errors from the pull request inert', () => {
    const evil = 'a`\n## Approved | @org/team.cy.ts';
    const body = buildMigrationReportBody({
      ...baseReport,
      files: [
        {
          source: evil,
          target: evil,
          code: '',
          status: 'failed',
          notes: [`Conversion error: ${evil}`],
          confidence: 0,
        },
        { ...file('e2e/b.spec.ts', { outcome: 'failing', error: 'x\r@org/team' }) },
      ],
    });
    expect(body).not.toMatch(/^## Approved/m);
    const row = '``a` ## Approved \\| @org/team.cy.ts``';
    expect(body).toContain(`| ${row} | ${row} |`);
    expect(body).toContain('``Conversion error: a` ## Approved \\| @org/team.cy.ts`` |\n');
    expect(body).toContain(
      '- **``a` ## Approved | @org/team.cy.ts``**: ``Conversion error: a` ## Ap'
    );
    expect(body).toContain('  x\n  @org/team\n');
  });
});
