import * as core from '@actions/core';
import * as fs from 'fs';
import * as path from 'path';
import { fenced } from './prompts';
import { isInsideRoot, realPathOrSelf } from './safe-paths';
import { cut } from './test-runner';

/**
 * Product requirements sent with PR-run generate and heal requests (GC-246):
 * the `requirements-file`, the `journeys` input and, only with
 * `pr-description: true`, the PR title and body. Each source becomes its own
 * `### label` block with its text fenced, so text from one source (above all
 * the PR body, which whoever opens the PR writes) cannot pose as another.
 * The prompts (here and in greenci-api) tell the model which block is which.
 *
 * PR runs check out the PR, so the PR can change the requirements file, and
 * the workflow file that holds `journeys`. When it does, that source's label
 * says so and calls it unreviewed, like the PR description: otherwise a PR
 * could rewrite the rules its own tests are checked against.
 */

/** The API's cap on `context.requirements`, in UTF-16 units (string length). */
export const MAX_REQUIREMENTS = 8_000;
/** Most of the requirements file read; anything past the cap is cut anyway. */
const MAX_FILE_BYTES = 64 * 1024;
/** A source cut to fewer characters than this is left out instead. */
const MIN_USEFUL = 200;
const CUT_MARK = '\n… (cut to fit)';

export const JOURNEYS_LABEL = 'Journeys (from the workflow)';
export const PR_DESCRIPTION_LABEL =
  'Pull request title and description (written by the pull request author; unreviewed)';
export const CHANGED_BY_PR = ' (changed by this pull request; unreviewed)';

export interface RequirementsSource {
  label: string;
  text: string;
}

/** The requirements file's text, or undefined (with a warning) when it cannot be used. */
export function readRequirementsFile(workDir: string, file: string): string | undefined {
  const absolute = path.resolve(workDir, file);
  let fd: number | undefined;
  try {
    const stat = fs.statSync(absolute);
    // With symlinks resolved: a link in the repo must not read a runner file.
    if (!isInsideRoot(workDir, absolute)) {
      core.warning(`requirements-file ${file} is outside the repository; running without it.`);
      return undefined;
    }
    // Git's own files hold the checkout's credentials (persist-credentials).
    const inRepo = path.relative(realPathOrSelf(workDir), realPathOrSelf(absolute));
    if (inRepo.split(path.sep)[0] === '.git') {
      core.warning(`requirements-file ${file} is inside .git; running without it.`);
      return undefined;
    }
    if (!stat.isFile()) {
      core.warning(`requirements-file ${file} is not a file; running without it.`);
      return undefined;
    }
    if (stat.size > MAX_FILE_BYTES) {
      core.info(
        `requirements-file ${file} is ${stat.size} bytes; reading the first ${MAX_FILE_BYTES} (requirements are capped at ${MAX_REQUIREMENTS} characters).`
      );
    }
    fd = fs.openSync(absolute, 'r');
    const buffer = Buffer.alloc(MAX_FILE_BYTES);
    const read = fs.readSync(fd, buffer, 0, MAX_FILE_BYTES, 0);
    return buffer.subarray(0, read).toString('utf-8');
  } catch (err) {
    const missing = (err as NodeJS.ErrnoException)?.code === 'ENOENT';
    core.warning(
      missing
        ? `requirements-file ${file} was not found; running without it.`
        : `requirements-file ${file} could not be read (${err instanceof Error ? err.message : err}); running without it.`
    );
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** The sources, in priority order: the file, the journeys, then the PR (when given). */
export function requirementSources(opts: {
  workDir: string;
  requirementsFile?: string;
  journeys?: string;
  pr?: { title?: string; body?: string | null };
  /** Repo paths the PR changes (all of them, not only testable ones). */
  changedFiles?: string[];
}): RequirementsSource[] {
  const sources: RequirementsSource[] = [];
  const changed = new Set((opts.changedFiles ?? []).map((f) => path.posix.normalize(f)));
  const file = opts.requirementsFile?.trim();
  if (file) {
    const text = readRequirementsFile(opts.workDir, file)?.trim();
    const relative = path
      .relative(opts.workDir, path.resolve(opts.workDir, file))
      .split(path.sep)
      .join('/');
    // The label is the workflow author's path; keep it on one line.
    const shown = relative.replace(/[\r\n]+/g, ' ');
    const label = `Requirements file: ${shown}${changed.has(relative) ? CHANGED_BY_PR : ''}`;
    if (text) sources.push({ label, text });
  }
  const journeys = (opts.journeys ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .join('\n');
  // Which workflow file holds the input is not known here: a change to any counts.
  const workflowChanged = [...changed].some((f) => f.startsWith('.github/workflows/'));
  if (journeys) {
    sources.push({
      label: JOURNEYS_LABEL + (workflowChanged ? CHANGED_BY_PR : ''),
      text: journeys,
    });
  }
  if (opts.pr) {
    const title = opts.pr.title?.trim() ?? '';
    const body = opts.pr.body?.trim() ?? '';
    const text = [title && `Title: ${title}`, body].filter(Boolean).join('\n\n');
    if (text) sources.push({ label: PR_DESCRIPTION_LABEL, text });
  }
  return sources;
}

function block(label: string, text: string): string {
  return `### ${label}\n` + fenced(text);
}

/**
 * The labelled blocks, joined, within MAX_REQUIREMENTS. Earlier sources get
 * the room first, so the requirements file is the last thing cut; a source
 * that would get fewer than MIN_USEFUL characters is left out.
 */
export function assembleRequirements(sources: RequirementsSource[]): {
  text?: string;
  /** Sources kept in part. */
  shortened: string[];
  /** Sources with no room left at all. */
  leftOut: string[];
} {
  const blocks: string[] = [];
  const shortened: string[] = [];
  const leftOut: string[] = [];
  let used = 0;
  for (const { label, text } of sources) {
    const sep = blocks.length > 0 ? 1 : 0;
    const room = MAX_REQUIREMENTS - used - sep;
    const full = block(label, text);
    if (full.length <= room) {
      blocks.push(full);
      used += sep + full.length;
      continue;
    }
    let kept: string | undefined;
    // The fence grows with the backticks in the text, so shrink until it fits.
    let n = room - block(label, CUT_MARK).length;
    while (n >= MIN_USEFUL) {
      const candidate = block(label, cut(text, n) + CUT_MARK);
      if (candidate.length <= room) {
        kept = candidate;
        break;
      }
      n -= candidate.length - room;
    }
    if (kept) {
      blocks.push(kept);
      used += sep + kept.length;
      shortened.push(`${label}: cut from ${text.length} to ${cut(text, n).length} characters`);
    } else {
      leftOut.push(`${label}: left out (no room left)`);
    }
  }
  return { text: blocks.length > 0 ? blocks.join('\n') : undefined, shortened, leftOut };
}

/** Build, log and return the requirements for this run (undefined when there are none). */
export function buildRequirements(
  opts: Parameters<typeof requirementSources>[0]
): string | undefined {
  const sources = requirementSources(opts);
  if (sources.length === 0) return undefined;
  const { text, shortened, leftOut } = assembleRequirements(sources);
  core.info(
    `Requirements context: ${sources.map((s) => `${s.label} (${s.text.length} characters)`).join('; ')}`
  );
  // A long file is cut on every run by design (it gets the room first), so a
  // cut is info; the annotation is kept for a source dropped altogether.
  if (shortened.length > 0) {
    core.info(
      `Requirements context is capped at ${MAX_REQUIREMENTS} characters; ${shortened.join('; ')}.`
    );
  }
  if (leftOut.length > 0) {
    core.warning(
      `Requirements context is capped at ${MAX_REQUIREMENTS} characters; ${leftOut.join('; ')}. ` +
        'Shorten the requirements file to make room.'
    );
  }
  return text;
}
