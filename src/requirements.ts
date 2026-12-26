import * as core from '@actions/core';
import * as github from '@actions/github';
import * as fs from 'fs';
import * as path from 'path';
import { fenced } from './prompts';
import { isInsideRoot, realPathOrSelf } from './safe-paths';
import type { ChangedFile, PRContext } from './types';
import { cut } from './text';
import { parseJourneys } from './bootstrap-context';

/**
 * Product requirements sent with PR-run generate and heal requests (GC-246):
 * the `requirements-file`, the `journeys` input and, only with
 * `pr-description: true`, the PR title and body. Each source becomes its own
 * `### label` block with its text fenced, so text from one source (above all
 * the PR body, which whoever opens the PR writes) cannot pose as another.
 * The prompts (here and in greenci-api) tell the model which block is which.
 *
 * PR runs check out the PR, so the PR can change the requirements file, and
 * the workflow file that holds `journeys`; otherwise a PR could rewrite the
 * rules its own tests are checked against. So the requirements file is read
 * as the base branch has it (GitHub's contents API), and the PR's copy, when
 * the PR changes the file, is sent as a separate block labelled unreviewed,
 * like the PR description. A copy too long for its room is sent as GitHub's
 * diff of it, so that an edit far down the file is not cut off. A copy that differs though the PR does not list the
 * file (the checkout is on an older base commit) is not sent: the base
 * branch's text stands.
 *
 * Accepted limits:
 * - When the base version cannot be fetched (API error, a file over 1 MB),
 *   the checkout's copy is labelled by the PR's changed paths, as before.
 * - `journeys` and `requirements-file` are workflow inputs. A PR that edits
 *   any file under .github/workflows gets its journeys labelled unreviewed;
 *   inputs set elsewhere (a reusable workflow in another repo, a composite
 *   action) are not detected. A PR that repoints `requirements-file` to a
 *   file it adds leaves the reviewed rules out of its own run; that file is
 *   labelled unreviewed, with a warning.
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
/** Contains CHANGED_BY_PR's words: the prompts treat both the same. */
export const NOT_IN_BASE =
  ' (not in the base branch, so added or changed by this pull request; unreviewed)';
const REMOVED_BY_PR = 'This pull request removes or empties this file.';
const DIFF_NOTE =
  'Only the lines this pull request changes are shown, as a diff (- before, + after). The rest of the file is as in the base branch.\n';
/** Room kept for the PR's copy, which would otherwise be the first thing cut. */
const PR_COPY_ROOM = 3_000;
/** A file kept in Git LFS comes back from the API as this pointer, not its text. */
const LFS_POINTER = 'version https://git-lfs.github.com/spec/';

export interface RequirementsSource {
  label: string;
  text: string;
  /** Characters of the cap that earlier sources must leave for this one. */
  reserve?: number;
}

/** The requirements file's text, or undefined (with a warning) when it cannot be used. */
export function readRequirementsFile(
  workDir: string,
  file: string,
  /** No warning for a missing file (the base commit's version is used). */
  missingOk = false
): string | undefined {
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
    if (missing && missingOk) return undefined;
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

/** The requirements file's path from the repository root, with / separators. */
function repoPath(workDir: string, file: string): string {
  return path.relative(workDir, path.resolve(workDir, file)).split(path.sep).join('/');
}

/** The same with symlinks resolved: GitHub lists a change under the target's path. */
function realRepoPath(workDir: string, file: string): string {
  return repoPath(realPathOrSelf(workDir), realPathOrSelf(path.resolve(workDir, file)));
}

/**
 * The requirements file as the base branch has it now: `{ text }`, `{}` when it
 * is not a file there (absent, a directory, a symlink that leaves the repo),
 * or undefined when that could not be found out.
 */
export async function readBaseRequirementsFile(
  token: string,
  pr: Pick<PRContext, 'owner' | 'repo' | 'baseRef'>,
  workDir: string,
  file: string | undefined
): Promise<{ text?: string } | undefined> {
  if (!file?.trim()) return undefined;
  const relative = repoPath(workDir, file.trim());
  // Outside the repo: readRequirementsFile refuses it and says why.
  if (!relative || relative.startsWith('../') || path.isAbsolute(relative)) return undefined;
  try {
    const { data } = await github.getOctokit(token).rest.repos.getContent({
      owner: pr.owner,
      repo: pr.repo,
      path: relative,
      // The branch, not the event's base.sha: the checkout merges the PR into
      // the branch as it is now, which can be newer.
      ref: pr.baseRef,
    });
    // A symlink to a file in the repo comes back as that file.
    if (Array.isArray(data) || data.type !== 'file') return {};
    if (data.encoding !== 'base64') {
      // Over 1 MB the API sends no content.
      core.warning(
        `requirements-file ${file} could not be read at the base branch (${data.size} bytes); labelling it by the files the pull request changes.`
      );
      return undefined;
    }
    const bytes = Buffer.from(data.content, 'base64').subarray(0, MAX_FILE_BYTES);
    const text = bytes.toString('utf-8');
    if (text.startsWith(LFS_POINTER)) {
      core.warning(
        `requirements-file ${file} is in Git LFS, so it could not be read at the base branch; labelling it by the files the pull request changes.`
      );
      return undefined;
    }
    return { text };
  } catch (err) {
    if ((err as { status?: number })?.status === 404) return {};
    core.warning(
      `requirements-file ${file} could not be read at the base branch (${err instanceof Error ? err.message : err}); labelling it by the files the pull request changes.`
    );
    return undefined;
  }
}

/**
 * The sources, in priority order: the file, the journeys, the PR's copy of
 * the file when it differs from the base commit's, then the PR description.
 */
export function requirementSources(opts: {
  workDir: string;
  requirementsFile?: string;
  journeys?: string;
  pr?: { title?: string; body?: string | null };
  /** The files the PR changes (all of them, not only testable ones). */
  changedFiles?: Pick<ChangedFile, 'filename' | 'status' | 'patch'>[];
  /** The file at the base branch (readBaseRequirementsFile); undefined when not known. */
  base?: { text?: string };
}): RequirementsSource[] {
  const sources: RequirementsSource[] = [];
  const changed = new Map(
    (opts.changedFiles ?? []).map((f) => [path.posix.normalize(f.filename), f] as const)
  );
  const file = opts.requirementsFile?.trim();
  let prCopy: RequirementsSource | undefined;
  if (file) {
    const relative = repoPath(opts.workDir, file);
    // The label is the workflow author's path; keep it on one line.
    const label = `Requirements file: ${relative.replace(/[\r\n]+/g, ' ')}`;
    const change = changed.get(relative) ?? changed.get(realRepoPath(opts.workDir, file));
    if (opts.base) {
      const baseText = opts.base.text?.trim();
      const text = readRequirementsFile(opts.workDir, file, Boolean(baseText))?.trim();
      if (baseText) sources.push({ label, text: baseText });
      // Line endings aside: a Windows checkout may have turned LF into CRLF.
      const lf = (t?: string) => t?.replace(/\r\n/g, '\n') ?? '';
      if (lf(text) !== lf(baseText)) {
        if (baseText && !change) {
          core.info(
            `requirements-file ${relative} differs from the base branch, but this pull request does not change it; using the base branch's version.`
          );
        } else if (baseText && change) {
          const copyLabel = label + CHANGED_BY_PR;
          const copy = prCopyText(copyLabel, text, change);
          if (copy) {
            prCopy = { label: copyLabel, text: copy, reserve: PR_COPY_ROOM };
          } else {
            core.warning(
              `This pull request changes requirements-file ${relative}, but its copy is not in the checkout, so only the base branch's version is sent.`
            );
          }
        } else if (text) {
          if (!change) {
            core.warning(
              `requirements-file ${relative} is not in the repository at the base branch, so it is sent as unreviewed. ` +
                'Set the path as it is in the repository, not a path another step created.'
            );
          }
          prCopy = { label: label + NOT_IN_BASE, text };
        }
      }
    } else {
      const text = readRequirementsFile(opts.workDir, file)?.trim();
      if (text) sources.push({ label: label + (change ? CHANGED_BY_PR : ''), text });
    }
  }
  const journeys = parseJourneys(opts.journeys ?? '').join('\n');
  // Which workflow file holds the input is not known here: a change to any counts.
  const workflowChanged = [...changed.keys()].some((f) => f.startsWith('.github/workflows/'));
  if (journeys) {
    sources.push({
      label: JOURNEYS_LABEL + (workflowChanged ? CHANGED_BY_PR : ''),
      text: journeys,
    });
  }
  if (prCopy) sources.push(prCopy);
  if (opts.pr) {
    const title = opts.pr.title?.trim() ?? '';
    const body = opts.pr.body?.trim() ?? '';
    const text = [title && `Title: ${title}`, body].filter(Boolean).join('\n\n');
    if (text) sources.push({ label: PR_DESCRIPTION_LABEL, text });
  }
  return sources;
}

/**
 * What to send as the PR's copy: its text (undefined when the checkout does not
 * have it, as with a sparse checkout), the diff when the text does not fit in
 * the room kept for it, or undefined when there is neither.
 */
function prCopyText(
  label: string,
  text: string | undefined,
  change: Pick<ChangedFile, 'status' | 'patch'>
): string | undefined {
  if (change.status === 'removed' || text === '') return REMOVED_BY_PR;
  if (text && block(label, text).length <= PR_COPY_ROOM) return text;
  return change.patch ? DIFF_NOTE + change.patch : text;
}

function block(label: string, text: string): string {
  return `### ${label}\n` + fenced(text);
}

/**
 * The labelled blocks, joined, within MAX_REQUIREMENTS. Earlier sources get
 * the room first, less what a later source reserves, so the requirements file
 * is the last thing cut; a source that would get fewer than MIN_USEFUL characters is left out.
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
  // A source shorter than its reserve needs only its own length.
  const reserved = (s: RequirementsSource) =>
    Math.min(s.reserve ?? 0, block(s.label, s.text).length + 1);
  for (const [i, { label, text }] of sources.entries()) {
    const sep = blocks.length > 0 ? 1 : 0;
    const later = sources.slice(i + 1).reduce((sum, s) => sum + reserved(s), 0);
    const room = MAX_REQUIREMENTS - used - sep - later;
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
