import * as core from '@actions/core';
import * as github from '@actions/github';
import * as fs from 'fs';
import * as path from 'path';
import { PRContext } from './types';
import { gitBlobSha } from './dev-dependency';

/** A file to commit; `path` is relative to the repository root. */
export interface FileToCommit {
  path: string;
  content: string;
}

type Octokit = ReturnType<typeof github.getOctokit>;

/**
 * Set when the pull request's branch is in another repository. The API calls
 * below name the base repository, so they would move the branch of the same
 * name there instead, which can be its `main`.
 */
export function forkCommitSkip(prContext: PRContext): string | undefined {
  const base = `${prContext.owner}/${prContext.repo}`;
  if (prContext.headRepo.toLowerCase() === base.toLowerCase()) return undefined;
  return 'The tests were not committed: this pull request comes from a fork, and GreenCI commits only to branches of this repository.';
}

/** Commits the files, as they are on disk, on top of the pull request's branch. */
export async function commitTests(
  token: string,
  prContext: PRContext,
  testFiles: string[],
  workDir: string
): Promise<string[]> {
  if (testFiles.length === 0) {
    core.info('No test files to commit');
    return [];
  }

  const skip = forkCommitSkip(prContext);
  if (skip) {
    core.warning(skip);
    return [];
  }

  const files: FileToCommit[] = [];
  for (const filePath of testFiles) {
    if (!fs.existsSync(filePath)) {
      core.warning(`Test file not found, skipping: ${filePath}`);
      continue;
    }
    files.push({
      path: path.relative(workDir, filePath),
      content: fs.readFileSync(filePath, 'utf-8'),
    });
  }

  const octokit = github.getOctokit(token);
  await commitOnto(octokit, prContext, await branchHead(octokit, prContext), files);
  return files.map((f) => f.path);
}

/**
 * Commits only the files that the pull request's branch does not have, and
 * returns the paths of the others as `existing`. The check reads the commit
 * that the new one is built on, and the ref moves only forward, so a file pushed
 * while the run was going is not replaced. The content comes from the caller:
 * the specs have run by now, and could have changed what is on disk.
 */
export async function commitNewFiles(
  token: string,
  prContext: PRContext,
  files: FileToCommit[]
): Promise<{ committed: string[]; existing: string[] }> {
  const skip = forkCommitSkip(prContext);
  if (skip) {
    core.warning(skip);
    return { committed: [], existing: [] };
  }

  const octokit = github.getOctokit(token);
  const head = await branchHead(octokit, prContext);
  const fresh: FileToCommit[] = [];
  const existing: string[] = [];
  for (const file of files) {
    if ((await entryAt(octokit, prContext, file.path, head)) !== null) existing.push(file.path);
    else fresh.push(file);
  }
  await commitOnto(octokit, prContext, head, fresh);
  return { committed: fresh.map((f) => f.path), existing };
}

async function branchHead(octokit: Octokit, prContext: PRContext): Promise<string> {
  const { data } = await octokit.rest.git.getRef({
    owner: prContext.owner,
    repo: prContext.repo,
    ref: `heads/${prContext.branch}`,
  });
  return data.object.sha;
}

async function commitOnto(
  octokit: Octokit,
  prContext: PRContext,
  parent: string,
  files: FileToCommit[]
): Promise<void> {
  if (files.length === 0) return;
  const { owner, repo } = prContext;
  const { data: commit } = await octokit.rest.git.getCommit({ owner, repo, commit_sha: parent });

  const treeItems: { path: string; mode: '100644'; type: 'blob'; sha: string }[] = [];
  for (const file of files) {
    const { data: blob } = await octokit.rest.git.createBlob({
      owner,
      repo,
      content: file.content,
      encoding: 'utf-8',
    });
    treeItems.push({
      path: file.path.split(path.sep).join('/'),
      mode: '100644',
      type: 'blob',
      sha: blob.sha,
    });
  }

  const { data: tree } = await octokit.rest.git.createTree({
    owner,
    repo,
    base_tree: commit.tree.sha,
    tree: treeItems,
  });
  const { data: newCommit } = await octokit.rest.git.createCommit({
    owner,
    repo,
    message: '🤖 GreenCI: Add AI-generated E2E tests',
    tree: tree.sha,
    parents: [parent],
  });
  await octokit.rest.git.updateRef({
    owner,
    repo,
    ref: `heads/${prContext.branch}`,
    sha: newCommit.sha,
  });

  core.info(`Committed ${files.length} test file(s) to ${prContext.branch}`);
}

/**
 * Whether the pull request's branch has something at the path now. The checkout
 * can be older: "Re-run jobs" checks out the commit of the first run.
 */
export async function isOnBranch(
  token: string,
  prContext: PRContext,
  relativePath: string
): Promise<boolean> {
  // The branch is in the fork, and nothing is committed there.
  if (forkCommitSkip(prContext)) return false;
  const octokit = github.getOctokit(token);
  return (await entryAt(octokit, prContext, relativePath, prContext.branch)) !== null;
}

/** Null when the ref has nothing there. Throws when the API cannot say: callers write on null. */
async function entryAt(octokit: Octokit, prContext: PRContext, relativePath: string, ref: string) {
  try {
    const { data } = await octokit.rest.repos.getContent({
      owner: prContext.owner,
      repo: prContext.repo,
      path: relativePath.split(path.sep).join('/'),
      ref,
    });
    return data;
  } catch (err) {
    if ((err as { status?: number }).status === 404) return null;
    throw err;
  }
}

/**
 * True when each file, as it was in the checkout before GreenCI changed it,
 * is byte-for-byte what the default branch holds now. The bootstrap PR is
 * built on the default branch and uploads whole files, so committing a file
 * that already existed is only safe under this condition. Otherwise the PR
 * would also carry whatever else differs: a checkout of another branch, a
 * dependency bump merged while the run was going, an earlier workflow step
 * that edited the file, line endings changed by the checkout, or a file that
 * is not tracked at all.
 */
export async function unchangedOnDefaultBranch(
  token: string,
  owner: string,
  repo: string,
  workDir: string,
  files: { path: string; before: Buffer }[]
): Promise<boolean> {
  const octokit = github.getOctokit(token);
  try {
    const { data: repoInfo } = await octokit.rest.repos.get({ owner, repo });
    for (const file of files) {
      const { data } = await octokit.rest.repos.getContent({
        owner,
        repo,
        path: path.relative(workDir, file.path).split(path.sep).join('/'),
        ref: repoInfo.default_branch,
      });
      if (Array.isArray(data) || data.type !== 'file' || data.sha !== gitBlobSha(file.before))
        return false;
    }
    return true;
  } catch {
    // Not on the default branch (404), or the API could not say: not proven.
    return false;
  }
}

/**
 * Bootstrap mode runs from workflow_dispatch with no PR context: commit the
 * generated suite to a new branch off the default branch and open a PR.
 * Returns the PR URL and the list of committed files.
 */
export async function createBootstrapPR(
  token: string,
  owner: string,
  repo: string,
  testFiles: string[],
  workDir: string,
  prBody: string
): Promise<{ prUrl: string; committedFiles: string[] }> {
  const octokit = github.getOctokit(token);

  const { data: repoInfo } = await octokit.rest.repos.get({ owner, repo });
  const defaultBranch = repoInfo.default_branch;

  const { data: baseRef } = await octokit.rest.git.getRef({
    owner,
    repo,
    ref: `heads/${defaultBranch}`,
  });
  const { data: baseCommit } = await octokit.rest.git.getCommit({
    owner,
    repo,
    commit_sha: baseRef.object.sha,
  });

  const branchName = `greenci/bootstrap-${process.env.GITHUB_RUN_ID || Date.now()}`;
  await octokit.rest.git.createRef({
    owner,
    repo,
    ref: `refs/heads/${branchName}`,
    sha: baseRef.object.sha,
  });

  const treeItems: { path: string; mode: '100644'; type: 'blob'; sha: string }[] = [];
  const committedFiles: string[] = [];

  for (const filePath of testFiles) {
    if (!fs.existsSync(filePath)) {
      core.warning(`Test file not found, skipping: ${filePath}`);
      continue;
    }
    const content = fs.readFileSync(filePath, 'utf-8');
    const relativePath = path.relative(workDir, filePath);
    const { data: blob } = await octokit.rest.git.createBlob({
      owner,
      repo,
      content,
      encoding: 'utf-8',
    });
    treeItems.push({ path: relativePath, mode: '100644', type: 'blob', sha: blob.sha });
    committedFiles.push(relativePath);
  }

  if (treeItems.length === 0) {
    throw new Error('Bootstrap produced no committable test files');
  }

  const { data: tree } = await octokit.rest.git.createTree({
    owner,
    repo,
    base_tree: baseCommit.tree.sha,
    tree: treeItems,
  });
  const { data: newCommit } = await octokit.rest.git.createCommit({
    owner,
    repo,
    message: '🤖 GreenCI: Bootstrap foundational E2E test suite',
    tree: tree.sha,
    parents: [baseRef.object.sha],
  });
  await octokit.rest.git.updateRef({
    owner,
    repo,
    ref: `heads/${branchName}`,
    sha: newCommit.sha,
  });

  let pr;
  try {
    const res = await octokit.rest.pulls.create({
      owner,
      repo,
      title: '🌱 GreenCI: Foundational E2E test suite',
      head: branchName,
      base: defaultBranch,
      body: prBody,
    });
    pr = res.data;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('not permitted to create')) {
      throw new Error(
        `Your test suite was committed to branch '${branchName}', but GitHub blocked the PR creation. ` +
          `Enable it under Settings → Actions → General → "Allow GitHub Actions to create and approve pull requests", ` +
          `then re-run — or open a PR from that branch manually. Nothing was lost.`,
        { cause: err }
      );
    }
    throw err;
  }

  core.info(`Opened bootstrap PR #${pr.number}: ${pr.html_url}`);
  return { prUrl: pr.html_url, committedFiles };
}
