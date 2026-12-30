import * as core from '@actions/core';
import * as fs from 'fs';
import * as path from 'path';
import { hidePasswordInFolders } from './hide-password';

const MAX_TRACE_SIZE = 50 * 1024 * 1024; // keep in sync with greenci-api /v1/traces

/** Per run. The API counts requests over one minute, so a wait of that length frees all of them. */
const MAX_WAITS = 3;
const MAX_WAIT_SECONDS = 60;

function secondsUntilReset(res: Response): number {
  // Against the clock of the API: the runner's own can be wrong.
  const now = Date.parse(res.headers?.get('Date') ?? '') || Date.now();
  const seconds = Number(res.headers?.get('X-RateLimit-Reset')) - Math.floor(now / 1000);
  return seconds > 0 ? Math.min(seconds, MAX_WAIT_SECONDS) : MAX_WAIT_SECONDS;
}

export async function uploadTraces(
  testResultsDir: string,
  /** In testResultsDir; their paths below it name them on the dashboard. */
  traceFiles: string[],
  apiUrl: string,
  apiKey: string,
  projectId: string,
  runId: string,
  /** The run's page-snapshot setting; false adds the notice below. */
  sendPageSnapshot = true
): Promise<void> {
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
    // A test with the password in its title puts it in the folder's name.
    const testFilename = hidePasswordInFolders(
      path.relative(testResultsDir, filePath),
      process.env,
      false
    );
    // A line break in a file name must not start a line of the log, where it could be a command.
    const label = testFilename.replace(/[\r\n]/g, ' ');
    try {
      // The API rejects traces over 50MB — skip early instead of base64-encoding them
      const { size } = fs.statSync(filePath);
      if (size > MAX_TRACE_SIZE) {
        core.warning(
          `Skipping ${label}: ${(size / 1024 / 1024).toFixed(1)}MB exceeds the 50MB trace limit`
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
        core.warning(`Trace upload failed for ${label}: ${res.status} ${res.statusText}`);
      } else {
        core.info(`  ✅ Uploaded ${label}`);
      }
    } catch (err) {
      core.warning(
        `Trace upload error for ${label}: ${hidePasswordInFolders(String(err instanceof Error ? err.message : err))}`
      );
    }
  }
}
