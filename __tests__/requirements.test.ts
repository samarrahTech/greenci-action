import * as core from '@actions/core';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  assembleRequirements,
  buildRequirements,
  CHANGED_BY_PR,
  JOURNEYS_LABEL,
  MAX_REQUIREMENTS,
  PR_DESCRIPTION_LABEL,
  readRequirementsFile,
  requirementSources,
} from '../src/requirements';

jest.mock('@actions/core');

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
        changedFiles: ['src/app.ts', '.greenci/requirements.md', '.github/workflows/e2e.yml'],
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
        changedFiles: ['src/app.ts', 'docs/req.md'],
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
