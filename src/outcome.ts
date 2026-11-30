import * as core from '@actions/core';
import { ActionConfig, RunReport } from './types';

/**
 * How a PR run ends. A run whose generated tests fail used to finish green:
 * the PR comment said 0 of 1 passing while the check said success, so nobody
 * who trusts the check looked. Failed tests now fail the check, unless the
 * workflow asks for report-only with `fail-on-test-failure: false`.
 */
export function concludeRun(
  report: Pick<RunReport, 'testsFailed' | 'testsPassed' | 'testsGenerated' | 'existingSuite'>,
  config: ActionConfig
): void {
  core.info(`🌱 GreenCI complete: ${report.testsPassed}/${report.testsGenerated} tests passing`);
  const suite = report.existingSuite;
  if (suite) {
    core.info(
      `🧪 Existing suite: ${suite.passed}/${suite.passed + suite.failed} committed specs passing`
    );
  }
  const existingFailed = suite?.failed ?? 0;
  if (report.testsFailed === 0 && existingFailed === 0) return;

  const parts: string[] = [];
  if (report.testsFailed > 0) {
    parts.push(
      `${report.testsFailed} test(s) failed${config.maxRetries > 0 ? ' after self-healing attempts' : ''}`
    );
  }
  if (existingFailed > 0) {
    parts.push(`${existingFailed} committed spec(s) from your existing suite failed`);
  }
  const message = parts.join('; ');
  if (config.failOnTestFailure === false) {
    core.warning(`${message} (fail-on-test-failure is false, so the check stays green)`);
  } else {
    core.setFailed(
      `${message}. See the GreenCI report on the pull request. Set fail-on-test-failure: false to report without failing the check.`
    );
  }
}
