import * as core from '@actions/core';
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { ALLOWED_SUFFIX, realPathOrSelf } from './safe-paths';

const MAX_TRACE_SIZE = 50 * 1024 * 1024; // keep in sync with greenci-api /v1/traces

/** Per run. The API counts requests over one minute, so a wait of that length frees all of them. */
const MAX_WAITS = 3;
const MAX_WAIT_SECONDS = 60;

/** The names in a zip are listed at its end. */
const ZIP_NAMES_MAX = 1024 * 1024;

function zipNames(file: string): string {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const { size } = fs.fstatSync(fd);
    const end = Buffer.alloc(Math.min(size, ZIP_NAMES_MAX));
    fs.readSync(fd, end, 0, end.length, size - end.length);
    return end.toString('latin1');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * False for a trace of another file, such as an auth.setup.ts that ran as a
 * dependency of the spec: it holds the password that was typed. A trace names
 * its source files by the SHA-1 of their paths. One without sources is judged
 * by its folder, whose name Playwright shortens around a hash when it is long.
 */
function isOfItsSpec(trace: string, testResultsDir: string, specsDir: string): boolean {
  const parts = path.relative(testResultsDir, trace).split(path.sep);
  const spec = path.join(
    specsDir,
    ...parts.slice(0, parts.findIndex((part) => ALLOWED_SUFFIX.test(part)) + 1)
  );
  const names = zipNames(trace);
  const sha1 = (file: string) => createHash('sha1').update(file).digest('hex');
  if (names.includes(sha1(spec)) || names.includes(sha1(realPathOrSelf(spec)))) return true;
  if (/src[/@][0-9a-f]{40}/.test(names)) return false;
  return !parts.some((part) => /\.setup\.[cm]?[jt]sx?-|-[0-9a-f]{5}-/.test(part));
}

function findZipFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...findZipFiles(full));
    else if (entry.name.endsWith('.zip')) results.push(full);
  }
  return results;
}

function secondsUntilReset(res: Response): number {
  const seconds = Number(res.headers?.get('X-RateLimit-Reset')) - Math.floor(Date.now() / 1000);
  return seconds > 0 ? Math.min(seconds, MAX_WAIT_SECONDS) : MAX_WAIT_SECONDS;
}

export async function uploadTraces(
  /** One folder per spec, named like it (see SPEC_RESULTS_DIR). */
  testResultsDir: string,
  specsDir: string,
  apiUrl: string,
  apiKey: string,
  projectId: string,
  runId: string,
  /** The run's page-snapshot setting; false adds the notice below. */
  sendPageSnapshot = true
): Promise<void> {
  const found = findZipFiles(testResultsDir);
  const traceFiles = found.filter((file) => isOfItsSpec(file, testResultsDir, specsDir));
  if (traceFiles.length < found.length) {
    core.info(
      `🔐 ${found.length - traceFiles.length} trace file(s) of setup files stay here: they can hold a password`
    );
  }
  if (traceFiles.length === 0) {
    core.info('📦 No trace files found to upload.');
    return;
  }

  // page-snapshot: false stops the page going out with heal requests. A trace
  // archive holds the same page and more, so when one is about to be sent,
  // say so, rather than leave the opt-out looking wider than it is. Only
  // here, where there is a trace to send: a green run uploads nothing.
  if (!sendPageSnapshot) {
    core.warning(
      `page-snapshot is false, but project-id is set: ${traceFiles.length} Playwright trace archive(s) are still uploaded, ` +
        'and they contain DOM snapshots and screenshots of failing pages. Remove project-id to keep page content on the runner.'
    );
  }

  core.info(`📦 Uploading ${traceFiles.length} trace file(s) to GreenCI dashboard...`);

  let waits = 0;
  for (const [index, filePath] of traceFiles.entries()) {
    const testFilename = path.relative(testResultsDir, filePath);
    try {
      // The API rejects traces over 50MB — skip early instead of base64-encoding them
      const { size } = fs.statSync(filePath);
      if (size > MAX_TRACE_SIZE) {
        core.warning(
          `Skipping ${testFilename}: ${(size / 1024 / 1024).toFixed(1)}MB exceeds the 50MB trace limit`
        );
        continue;
      }
      const fileBase64 = fs.readFileSync(filePath).toString('base64');
      const request = {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          project_id: projectId,
          run_id: runId,
          test_filename: testFilename,
          file_base64: fileBase64,
        }),
      };
      let res = await fetch(`${apiUrl}/v1/traces`, request);
      while (res.status === 429 && waits < MAX_WAITS) {
        waits++;
        const seconds = secondsUntilReset(res);
        core.info(`  ⏳ GreenCI takes no more uploads this minute; waiting ${seconds} seconds`);
        await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
        res = await fetch(`${apiUrl}/v1/traces`, request);
      }
      if (res.status === 429) {
        core.warning(
          `${traceFiles.length - index} trace file(s) were not uploaded: too many for one run`
        );
        return;
      }

      if (!res.ok) {
        core.warning(`Trace upload failed for ${testFilename}: ${res.status} ${res.statusText}`);
      } else {
        core.info(`  ✅ Uploaded ${testFilename}`);
      }
    } catch (err) {
      core.warning(
        `Trace upload error for ${testFilename}: ${err instanceof Error ? err.message : err}`
      );
    }
  }
}
