import * as core from '@actions/core';
import * as github from '@actions/github';
import * as fs from 'fs';
import * as path from 'path';
import { PRContext } from './types';
import { gitBlobSha } from './dev-dependency';

/**
 * Commits the files on top of the pull request's branch and returns their
 * paths from `workDir`. With `onExisting`, only new files are committed: one
 * that the branch already has is left out and passed to it. The check reads the
 * commit that the new one is built on, and the ref moves only forward, so a file
 * pushed while the run was going is not replaced.
 */
export async function commitTests(
  token: string,
  prContext: PRContext,
  testFiles: string[],
  workDir: string,
  onExisting?: (relativePath: string) => void
): Promise<string[]> {
  if (testFiles.length === 0) {
    core.info('No test files to commit');
    return [];
  }

  const octokit = github.getOctokit(token);
  const committedFiles: string[] = [];

  // Get the current commit tree
  const { data: ref } = await octokit.rest.git.getRef({
    owner: prContext.owner,
    repo: prContext.repo,
    ref: `heads/${prContext.branch}`,
  });

  const { data: commit } = await octokit.rest.git.getCommit({
    owner: prContext.owner,
    repo: prContext.repo,
    commit_sha: ref.object.sha,
  });

  // Create blobs for each test file
  const treeItems: { path: string; mode: '100644'; type: 'blob'; sha: string }[] = [];

  for (const filePath of testFiles) {
    if (!fs.existsSync(filePath)) {
      core.warning(`Test file not found, skipping: ${filePath}`);
      continue;
    }

    const relativePath = path.relative(workDir, filePath);
    if (onExisting && (await existsAt(octokit, prContext, relativePath, ref.object.sha))) {
      onExisting(relativePath);
      continue;
    }
    const content = fs.readFileSync(filePath, 'utf-8');

    const { data: blob } = await octokit.rest.git.createBlob({
      owner: prContext.owner,
      repo: prContext.repo,
      content,
      encoding: 'utf-8',
    });

    treeItems.push({
      path: relativePath,
      mode: '100644',
      type: 'blob',
      sha: blob.sha,
    });

    committedFiles.push(relativePath);
  }

  if (treeItems.length === 0) return [];

  // Create tree
  const { data: tree } = await octokit.rest.git.createTree({
    owner: prContext.owner,
    repo: prContext.repo,
    base_tree: commit.tree.sha,
    tree: treeItems,
  });

  // Create commit
  const { data: newCommit } = await octokit.rest.git.createCommit({
    owner: prContext.owner,
    repo: prContext.repo,
    message: '🤖 GreenCI: Add AI-generated E2E tests',
    tree: tree.sha,
    parents: [ref.object.sha],
  });

  // Update reference
  await octokit.rest.git.updateRef({
    owner: prContext.owner,
    repo: prContext.repo,
    ref: `heads/${prContext.branch}`,
    sha: newCommit.sha,
  });

  core.info(`Committed ${committedFiles.length} test file(s) to ${prContext.branch}`);
  return committedFiles;
}

/** Throws when the API cannot say, because the caller writes the file on false. */
async function existsAt(
  octokit: ReturnType<typeof github.getOctokit>,
  prContext: PRContext,
  relativePath: string,
  commitSha: string
): Promise<boolean> {
  try {
    await octokit.rest.repos.getContent({
      owner: prContext.owner,
      repo: prContext.repo,
      path: relativePath.split(path.sep).join('/'),
      ref: commitSha,
    });
    return true;
  } catch (err) {
    if ((err as { status?: number }).status === 404) return false;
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
