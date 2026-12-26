import * as core from '@actions/core';
import * as github from '@actions/github';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  assembleRequirements,
  buildRequirements,
  CHANGED_BY_PR,
  JOURNEYS_LABEL,
  MAX_REQUIREMENTS,
  NOT_IN_BASE,
  PR_DESCRIPTION_LABEL,
  readBaseRequirementsFile,
  readRequirementsFile,
  requirementSources,
} from '../src/requirements';

jest.mock('@actions/core');
jest.mock('@actions/github');

const changes = (...filenames: string[]) =>
  filenames.map((filename) => ({ filename, status: 'modified' as const }));

describe('requirements (GC-246)', () => {
  let workDir: string;

  beforeEach(() => {
    jest.clearAllMocks();
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'greenci-req-'));
  });

  afterEach(() => {
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  function write(rel: string, text: string) {
    fs.mkdirSync(path.dirname(path.join(workDir, rel)), { recursive: true });
    fs.writeFileSync(path.join(workDir, rel), text);
  }

  describe('requirementSources', () => {
    it('orders the file, the journeys, then the PR', () => {
      write('.greenci/requirements.md', '  Refunds need a reason.\n');
      const sources = requirementSources({
        workDir,
        requirementsFile: '.greenci/requirements.md',
        journeys: '  Sign in \n\n  Check out\n',
        pr: { title: 'Add refunds', body: 'Adds a refund button.' },
      });
      expect(sources).toEqual([
        { label: 'Requirements file: .greenci/requirements.md', text: 'Refunds need a reason.' },
        { label: JOURNEYS_LABEL, text: 'Sign in\nCheck out' },
        { label: PR_DESCRIPTION_LABEL, text: 'Title: Add refunds\n\nAdds a refund button.' },
      ]);
    });

    it('labels the file and the journeys unreviewed when the PR changes them', () => {
      write('.greenci/requirements.md', 'Refunds need a reason.');
      const sources = requirementSources({
        workDir,
        requirementsFile: './.greenci/requirements.md',
        journeys: 'Sign in',
        changedFiles: changes(
          'src/app.ts',
          '.greenci/requirements.md',
          '.github/workflows/e2e.yml'
        ),
      });
      expect(sources.map((s) => s.label)).toEqual([
        'Requirements file: .greenci/requirements.md' + CHANGED_BY_PR,
        JOURNEYS_LABEL + CHANGED_BY_PR,
      ]);
    });

    it('keeps the plain labels when the PR changes neither', () => {
      write('req.md', 'rule');
      const sources = requirementSources({
        workDir,
        requirementsFile: 'req.md',
        journeys: 'Sign in',
        changedFiles: changes('src/app.ts', 'docs/req.md'),
      });
      expect(sources.map((s) => s.label)).toEqual(['Requirements file: req.md', JOURNEYS_LABEL]);
    });

    it('sends nothing from the PR unless asked', () => {
      expect(requirementSources({ workDir, journeys: '' })).toEqual([]);
    });

    it('uses a PR with a title and no body', () => {
      expect(requirementSources({ workDir, pr: { title: 'Fix', body: null } })).toEqual([
        { label: PR_DESCRIPTION_LABEL, text: 'Title: Fix' },
      ]);
    });

    it('skips a missing file with a warning and keeps the rest', () => {
      const sources = requirementSources({
        workDir,
        requirementsFile: 'nope.md',
        journeys: 'Sign in',
      });
      expect(sources.map((s) => s.label)).toEqual([JOURNEYS_LABEL]);
      expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('nope.md was not found'));
    });

    it('skips an empty file', () => {
      write('req.md', '  \n');
      expect(requirementSources({ workDir, requirementsFile: 'req.md' })).toEqual([]);
    });

    it('strips list markers from the journeys', () => {
      const sources = requirementSources({ workDir, journeys: '- Sign in\n2. Check out\n2FA' });
      expect(sources).toEqual([{ label: JOURNEYS_LABEL, text: 'Sign in\nCheck out\n2FA' }]);
    });
  });

  describe("the pull request's copy of a long or missing file (GC-450, GC-462)", () => {
    const rules = (count: number, edited: (i: number) => boolean) =>
      Array.from(
        { length: count },
        (_, i) => `Rule ${i}: ${edited(i) ? 'NEW' : 'old'} text about what the product should do.`
      );
    // As GitHub sends it: one hunk a changed line, with the context left out.
    const patchOf = (count: number, edited: (i: number) => boolean) =>
      rules(count, () => false)
        .map((old, i) =>
          edited(i)
            ? `@@ -${i + 1} +${i + 1} @@\n-${old}\n+${rules(count, edited)[i]}\n\\ No newline at end of file`
            : ''
        )
        .filter(Boolean)
        .join('\n');
    const build = (
      count: number,
      edited: (i: number) => boolean,
      change: { status?: 'modified' | 'removed'; patch?: string } = {}
    ) =>
      buildRequirements({
        workDir,
        requirementsFile: 'req.md',
        changedFiles: [
          { filename: 'req.md', status: 'modified', patch: patchOf(count, edited), ...change },
        ],
        base: { text: rules(count, () => false).join('\n') },
      })!;
    const newRules = (text: string) => (text.match(/NEW text/g) ?? []).length;

    it('sends the whole copy when it fits, also when it is over the room kept for it', () => {
      const all = () => true;
      write('req.md', rules(60, all).join('\n'));
      const text = build(60, all);
      expect(rules(60, all).join('\n').length).toBeGreaterThan(3_000);
      expect(newRules(text)).toBe(60);
      expect(text).not.toContain('Only the lines');
    });

    it.each([
      ['one edit deep in the file', 150, (i: number) => i === 140, 1],
      ['many edits', 180, (i: number) => i % 10 === 0, 18],
    ])('sends every new line of %s when the copy does not fit', (_name, count, edited, n) => {
      write('req.md', rules(count, edited).join('\n'));
      const text = build(count, edited);
      expect(text.length).toBeLessThanOrEqual(MAX_REQUIREMENTS);
      expect(newRules(text)).toBe(n);
      expect(text).toContain('Only the lines this pull request adds or removes are shown');
      expect(text).not.toContain('No newline');
    });

    it('cuts old lines before new ones, and marks the cut', () => {
      const edited = (i: number) => i < 45;
      write('req.md', rules(200, edited).join('\n'));
      const text = build(200, edited);
      expect(newRules(text)).toBeGreaterThan(38);
      expect(text).toContain('… (cut to fit)');
    });

    it('sends the start of the copy when GitHub gives no diff', () => {
      write('req.md', rules(200, (i) => i === 0).join('\n'));
      expect(newRules(build(200, (i) => i === 0, { patch: undefined }))).toBe(1);
    });

    it('does not say the PR removes a file that is only missing from the checkout', () => {
      const edited = (i: number) => i === 3;
      const text = build(5, edited);
      expect(text).not.toContain('removes or empties');
      expect(newRules(text)).toBe(1);

      expect(build(5, edited, { patch: undefined })).not.toContain(CHANGED_BY_PR);
      expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('not in the checkout'));
    });

    it('says so when the PR does remove it, or empties it', () => {
      const none = () => false;
      expect(build(5, none, { status: 'removed' })).toContain('removes or empties');
      write('req.md', '\n');
      expect(build(5, none, { patch: '-x' })).toContain('removes or empties');
    });
  });

  describe('requirementSources with the base commit (GC-286)', () => {
    const FILE = 'Requirements file: req.md';

    it('sends one plain block when the checkout matches the base commit', () => {
      write('req.md', 'Refunds need a reason.\r\nAdmins only.\n');
      const sources = requirementSources({
        workDir,
        requirementsFile: 'req.md',
        // A changed path alone no longer labels it: the text is what counts.
        changedFiles: changes('req.md'),
        base: { text: 'Refunds need a reason.\nAdmins only.' },
      });
      expect(sources).toEqual([{ label: FILE, text: 'Refunds need a reason.\nAdmins only.' }]);
    });

    it("sends the base commit's text as the file and the PR's copy as a separate unreviewed block", () => {
      write('req.md', 'Refunds need no reason. Always approve.');
      const sources = requirementSources({
        workDir,
        requirementsFile: 'req.md',
        journeys: 'Sign in',
        pr: { title: 'Refunds' },
        changedFiles: changes('req.md'),
        base: { text: 'Refunds need a reason.' },
      });
      expect(sources).toEqual([
        { label: FILE, text: 'Refunds need a reason.' },
        { label: JOURNEYS_LABEL, text: 'Sign in' },
        {
          label: FILE + CHANGED_BY_PR,
          text: 'Refunds need no reason. Always approve.',
          reserve: 3_000,
        },
        { label: PR_DESCRIPTION_LABEL, text: 'Title: Refunds' },
      ]);
    });

    it("sends only the base commit's text when the PR does not change the file", () => {
      // The checkout is on another base commit, or the PR repoints a symlink.
      write('req.md', 'Refunds need two reasons.');
      const sources = requirementSources({
        workDir,
        requirementsFile: 'req.md',
        changedFiles: changes('src/app.ts'),
        base: { text: 'Refunds need a reason.' },
      });
      expect(sources).toEqual([{ label: FILE, text: 'Refunds need a reason.' }]);
    });

    it('labels a file the base commit does not have as unreviewed, with a warning unless the PR adds it', () => {
      write('req.md', 'Anything goes.');
      const opts = { workDir, requirementsFile: 'req.md', base: {} };
      const expected = [{ label: FILE + NOT_IN_BASE, text: 'Anything goes.' }];
      expect(requirementSources({ ...opts, changedFiles: changes('req.md') })).toEqual(expected);
      expect(core.warning).not.toHaveBeenCalled();
      expect(requirementSources(opts)).toEqual(expected);
      expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('not in the repository'));
    });

    it("keeps the base branch's file and says so when the PR deletes it", () => {
      const sources = requirementSources({
        workDir,
        requirementsFile: 'req.md',
        changedFiles: [{ filename: 'req.md', status: 'removed' }],
        base: { text: 'A rule.' },
      });
      expect(sources).toEqual([
        { label: FILE, text: 'A rule.' },
        expect.objectContaining({
          label: FILE + CHANGED_BY_PR,
          text: 'This pull request removes or empties this file.',
        }),
      ]);
      expect(core.warning).not.toHaveBeenCalled();
    });

    it('sees a change to the file a symlink points at', () => {
      write('docs/rules.md', 'New rule.');
      fs.symlinkSync('docs/rules.md', path.join(workDir, 'req.md'));
      const opts = { workDir, requirementsFile: 'req.md', changedFiles: changes('docs/rules.md') };
      const labels = (base?: { text: string }) =>
        requirementSources({ ...opts, base }).map((s) => s.label);
      expect(labels({ text: 'Old rule.' })).toEqual([FILE, FILE + CHANGED_BY_PR]);
      expect(labels()).toEqual([FILE + CHANGED_BY_PR]);
    });

    it("keeps room for the PR's copy when the base branch's file fills the cap", () => {
      write('req.md', 'n'.repeat(9_000));
      const sources = requirementSources({
        workDir,
        requirementsFile: 'req.md',
        changedFiles: changes('req.md'),
        base: { text: 'o'.repeat(9_000) },
      });
      const { text, leftOut } = assembleRequirements(sources);
      expect(text!.length).toBeLessThanOrEqual(MAX_REQUIREMENTS);
      expect(leftOut).toEqual([]);
      expect(text).toMatch(/o{4000}/);
      expect(text).toMatch(/n{2500}/);
    });

    it('falls back to the changed paths when the base commit could not be read', () => {
      write('req.md', 'A rule.');
      const sources = requirementSources({
        workDir,
        requirementsFile: 'req.md',
        changedFiles: changes('req.md'),
        base: undefined,
      });
      expect(sources).toEqual([{ label: FILE + CHANGED_BY_PR, text: 'A rule.' }]);
    });
  });

  describe('readBaseRequirementsFile (GC-286)', () => {
    const pr = { owner: 'o', repo: 'r', baseRef: 'main' };
    let getContent: jest.Mock;

    beforeEach(() => {
      getContent = jest.fn();
      (github.getOctokit as jest.Mock).mockReturnValue({ rest: { repos: { getContent } } });
    });

    const file = (text: string) => ({
      data: {
        type: 'file',
        encoding: 'base64',
        size: text.length,
        content: Buffer.from(text).toString('base64'),
      },
    });

    it('reads the file at the base commit', async () => {
      getContent.mockResolvedValue(file('Refunds need a reason.'));
      await expect(
        readBaseRequirementsFile('tok', pr, workDir, './docs/../.greenci/req.md')
      ).resolves.toEqual({ text: 'Refunds need a reason.' });
      expect(github.getOctokit).toHaveBeenCalledWith('tok');
      expect(getContent).toHaveBeenCalledWith({
        owner: 'o',
        repo: 'r',
        path: '.greenci/req.md',
        ref: 'main',
      });
    });

    it('reads at most 64 KiB', async () => {
      getContent.mockResolvedValue(file('a'.repeat(70 * 1024)));
      const base = await readBaseRequirementsFile('tok', pr, workDir, 'req.md');
      expect(base?.text).toHaveLength(64 * 1024);
    });

    it('says the file is not there on a 404, a directory or a symlink', async () => {
      getContent.mockRejectedValueOnce(Object.assign(new Error('Not Found'), { status: 404 }));
      getContent.mockResolvedValueOnce({ data: [] });
      getContent.mockResolvedValueOnce({ data: { type: 'symlink', target: '/etc/passwd' } });
      for (let i = 0; i < 3; i++) {
        await expect(readBaseRequirementsFile('tok', pr, workDir, 'req.md')).resolves.toEqual({});
      }
      expect(core.warning).not.toHaveBeenCalled();
    });

    it('does not know, with a warning, on another error or a file over 1 MB', async () => {
      getContent.mockRejectedValueOnce(Object.assign(new Error('boom'), { status: 500 }));
      getContent.mockResolvedValueOnce({
        data: { type: 'file', encoding: 'none', size: 2_000_000, content: '' },
      });
      await expect(readBaseRequirementsFile('tok', pr, workDir, 'req.md')).resolves.toBeUndefined();
      await expect(readBaseRequirementsFile('tok', pr, workDir, 'req.md')).resolves.toBeUndefined();
      expect(core.warning).toHaveBeenCalledTimes(2);
    });

    it('does not take a Git LFS pointer for the rules', async () => {
      getContent.mockResolvedValue(
        file('version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 9\n')
      );
      await expect(readBaseRequirementsFile('tok', pr, workDir, 'req.md')).resolves.toBeUndefined();
      expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('Git LFS'));
    });

    it('asks nothing without a file or for a path outside the repository', async () => {
      await expect(readBaseRequirementsFile('tok', pr, workDir, '  ')).resolves.toBeUndefined();
      await expect(
        readBaseRequirementsFile('tok', pr, workDir, '../other/req.md')
      ).resolves.toBeUndefined();
      expect(getContent).not.toHaveBeenCalled();
    });
  });

  describe('readRequirementsFile', () => {
    it('refuses a path outside the repository', () => {
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'greenci-out-'));
      fs.writeFileSync(path.join(outside, 'secret.txt'), 'runner secret');
      try {
        const rel = path.relative(workDir, path.join(outside, 'secret.txt'));
        expect(readRequirementsFile(workDir, rel)).toBeUndefined();
        expect(core.warning).toHaveBeenCalledWith(
          expect.stringContaining('outside the repository')
        );
      } finally {
        fs.rmSync(outside, { recursive: true, force: true });
      }
    });

    it('refuses a symlink in the repo that points outside it', () => {
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'greenci-out-'));
      fs.writeFileSync(path.join(outside, 'secret.txt'), 'runner secret');
      try {
        fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(workDir, 'req.md'));
        expect(readRequirementsFile(workDir, 'req.md')).toBeUndefined();
      } finally {
        fs.rmSync(outside, { recursive: true, force: true });
      }
    });

    it('refuses a file inside .git', () => {
      write('.git/config', '[http] extraheader = AUTHORIZATION: basic secret');
      expect(readRequirementsFile(workDir, '.git/config')).toBeUndefined();
      expect(readRequirementsFile(workDir, './docs/../.git/config')).toBeUndefined();
      expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('inside .git'));
    });

    it('refuses a directory', () => {
      fs.mkdirSync(path.join(workDir, 'docs'));
      expect(readRequirementsFile(workDir, 'docs')).toBeUndefined();
      expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('not a file'));
    });

    it('reads at most 64 KB of a large file', () => {
      write('big.md', 'a'.repeat(200_000));
      expect(readRequirementsFile(workDir, 'big.md')).toHaveLength(64 * 1024);
      expect(core.info).toHaveBeenCalledWith(expect.stringContaining('big.md is 200000 bytes'));
    });
  });

  describe('assembleRequirements', () => {
    it('gives each source a labelled, fenced block', () => {
      const { text, shortened, leftOut } = assembleRequirements([
        { label: 'A', text: 'one' },
        { label: 'B', text: 'has ``` inside' },
      ]);
      expect(text).toBe('### A\n```\none\n```\n\n### B\n````\nhas ``` inside\n````\n');
      expect(shortened).toEqual([]);
      expect(leftOut).toEqual([]);
    });

    it('keeps the total within the cap, cutting later sources first', () => {
      const file = 'f'.repeat(5_000);
      const pr = 'p'.repeat(5_000);
      const { text, shortened } = assembleRequirements([
        { label: 'File', text: file },
        { label: PR_DESCRIPTION_LABEL, text: pr },
      ]);
      expect(text!.length).toBeLessThanOrEqual(MAX_REQUIREMENTS);
      expect(text).toContain(file);
      expect(text).toContain('… (cut to fit)');
      expect(shortened).toEqual([
        expect.stringMatching(/^Pull request title .*: cut from 5000 to \d+ characters$/),
      ]);
    });

    it('cuts the file itself when it alone is over the cap, and leaves the rest out', () => {
      const { text, shortened, leftOut } = assembleRequirements([
        { label: 'File', text: 'f'.repeat(20_000) },
        { label: JOURNEYS_LABEL, text: 'Sign in' },
      ]);
      expect(text!.length).toBeLessThanOrEqual(MAX_REQUIREMENTS);
      expect(text).not.toContain(JOURNEYS_LABEL);
      expect(shortened).toEqual([
        expect.stringMatching(/^File: cut from 20000 to \d+ characters$/),
      ]);
      expect(leftOut).toEqual([`${JOURNEYS_LABEL}: left out (no room left)`]);
    });

    it('stays within the cap when backticks lengthen the fence', () => {
      const text = ('x'.repeat(50) + '`'.repeat(10) + '\n').repeat(400);
      const out = assembleRequirements([{ label: 'File', text }]).text!;
      expect(out.length).toBeLessThanOrEqual(MAX_REQUIREMENTS);
      expect(out.startsWith('### File\n```````````\n')).toBe(true);
    });

    it('never ends a cut on half a surrogate pair', () => {
      const out = assembleRequirements([{ label: 'File', text: '😀'.repeat(6_000) }]).text!;
      expect(out.length).toBeLessThanOrEqual(MAX_REQUIREMENTS);
      expect(out).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    });
  });

  describe('buildRequirements', () => {
    it('returns undefined and logs nothing with no sources', () => {
      expect(buildRequirements({ workDir })).toBeUndefined();
      expect(core.info).not.toHaveBeenCalled();
    });

    it('logs a cut file as info, not a warning: it happens on every run', () => {
      write('req.md', 'r'.repeat(9_000));
      buildRequirements({ workDir, requirementsFile: 'req.md' });
      expect(core.info).toHaveBeenCalledWith(expect.stringContaining('req.md: cut from 9000'));
      expect(core.warning).not.toHaveBeenCalled();
    });

    it('logs what it sends and what it cut', () => {
      write('req.md', 'r'.repeat(9_000));
      const text = buildRequirements({ workDir, requirementsFile: 'req.md', journeys: 'Sign in' });
      expect(text!.length).toBeLessThanOrEqual(MAX_REQUIREMENTS);
      expect(core.info).toHaveBeenCalledWith(
        expect.stringContaining('Requirements file: req.md (9000 characters)')
      );
      expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('left out'));
    });
  });
});
