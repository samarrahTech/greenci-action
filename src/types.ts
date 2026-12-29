import type { RejectedTest } from './assertion-lint';

export type OperationMode = 'generate' | 'generate-only' | 'migrate' | 'bootstrap';

/** PR runs: also run the specs already committed in test-dir ('run'), or not ('off'). */
export type ExistingSuiteMode = 'off' | 'run';

export interface ActionConfig {
  apiKey: string;
  llmProvider: LLMProvider;
  llmModel: string;
  awsRegion: string;
  testDir: string;
  baseUrl: string;
  /** The workflow set `base-url` itself (not the default): it overrides a repo config's baseURL. */
  baseUrlExplicit?: boolean;
  maxRetries: number;
  /** Failed generated tests fail the check (default). False: report only. */
  failOnTestFailure?: boolean;
  autoCommit: boolean;
  sendPageSnapshot: boolean;
  greenCIApiUrl: string;
  mode: OperationMode;
  cypressDir: string;
  journeys: string;
  /** PR runs only. Unset means 'off'. */
  existingSuite?: ExistingSuiteMode;
  /** `requirements-file`: a path in the repo whose text is sent as product requirements. */
  requirementsFile?: string;
  /** `pr-description`: also send the PR title and body as requirements (untrusted text; default false). */
  prDescription?: boolean;
  /** `owner/repo` (GITHUB_REPOSITORY): the API attributes usage to the matching project. */
  repository?: string;
  /** `project-id`, when set: trace uploads, and usage attribution on the API. */
  projectId?: string;
}

export type LLMProvider =
  'greenci' | 'anthropic' | 'openai' | 'bedrock' | 'azure-openai' | 'ollama';

export interface ChangedFile {
  filename: string;
  status: FileStatus;
  additions: number;
  deletions: number;
  patch?: string;
  previousFilename?: string;
}

export type FileStatus = 'added' | 'modified' | 'removed' | 'renamed' | 'copied';

export interface PRContext {
  owner: string;
  repo: string;
  prNumber: number;
  baseSha: string;
  /** The base branch's name. */
  baseRef: string;
  headSha: string;
  branch: string;
  /** "owner/name" of the repository that `branch` is in: another one for a fork, '' when that was deleted. */
  headRepo: string;
  /** From the pull_request event payload; sent only with `pr-description: true`. */
  title?: string;
  body?: string | null;
}

export interface ChangeContext {
  routes: RouteChange[];
  components: ComponentChange[];
  apiEndpoints: APIEndpointChange[];
  modifiedFiles: ChangedFile[];
  summary: string;
  existingTests?: string[];
  /** Labelled product requirements (see requirements.ts), at most 8,000 characters. */
  requirements?: string;
}

export interface RouteChange {
  path: string;
  file: string;
  method?: string;
  isNew: boolean;
}

export interface ComponentChange {
  name: string;
  file: string;
  isNew: boolean;
  props?: string[];
}

export interface APIEndpointChange {
  path: string;
  method: string;
  file: string;
  isNew: boolean;
}

export interface GeneratedTest {
  filename: string;
  code: string;
  description: string;
  confidence: number;
  /** Present on tests returned by the heal endpoint */
  verdict?: HealVerdict;
}

export interface HealVerdict {
  classification: 'test-issue' | 'app-bug-suspected';
  confidence: number;
  reasoning: string;
}

export interface SuspectedBug {
  filename: string;
  reasoning: string;
  error?: string;
}

export interface TestResult {
  filename: string;
  passed: boolean;
  duration: number;
  error?: string;
  stdout?: string;
  /** Accessibility tree of the page the failing spec had reached (see readPageSnapshot). */
  pageSnapshot?: string;
  /** Set when the failure is that nothing answered at this origin (see unreachable.ts). `error` already says so. */
  unreachable?: string;
}

export interface SelfHealRequest {
  test: GeneratedTest;
  error: string;
  /** Accessibility tree of the page the failing run reached (see readPageSnapshot). Page data, not part of the error. */
  pageSnapshot?: string;
  attempt: number;
  context: ChangeContext;
}

/** What the PR comment says about one generated spec beyond pass/fail. */
export interface TestDetail {
  /** The spec's test(...) titles, in order (model output: render as inert text). */
  titles: string[];
  /** Titles past the cap, counted so the comment can say "and N more". */
  moreTitles: number;
  /** The file existed before this run (a person's spec, or one committed on an earlier push) and this run rewrote it. */
  replacedExisting: boolean;
}

/** The committed specs a PR run ran besides the ones it wrote (existing-suite: run). */
export interface ExistingSuiteReport {
  results: TestResult[];
  passed: number;
  failed: number;
  /** Spec files Playwright reported "No tests found" for: the repo's config does not run them. */
  notCollected?: string[];
}

export interface RunReport {
  testsGenerated: number;
  testsPassed: number;
  testsFailed: number;
  testsHealed: number;
  filesChanged: string[];
  duration: number;
  tests: TestResult[];
  committedFiles: string[];
  /** Set when the pull request comes from a fork: why its tests were not committed. */
  commitSkipped?: string;
  /** Healed tests with their verdicts, for evidence in the PR report */
  healedTests?: GeneratedTest[];
  /** Failures the healer classified as likely real app regressions */
  suspectedBugs?: SuspectedBug[];
  /** Generated tests dropped before running: no assertion that could fail */
  rejectedTests?: RejectedTest[];
  /** The model declined the diff: nothing in it is observable in a browser. */
  skippedReason?: string;
  /** Generation failed on GreenCI's side (not the PR's fault); the run was skipped. */
  generationError?: string;
  /** Per spec filename (as in `tests`): its test titles and whether it replaced a committed file. */
  testDetails?: Record<string, TestDetail>;
  /** Per spec filename (as in `tests`): its code as generated, or as healed once a heal passed. A passing spec is committed from here. */
  specCode?: Record<string, string>;
  /** Set when existing-suite is 'run': the committed specs this run did not write. */
  existingSuite?: ExistingSuiteReport;
  /** The PR changed no file GreenCI writes tests for, so none were generated. */
  noTestableChanges?: boolean;
}

/** What a generate call produced. Zero tests is normal when either note is set. */
export interface GenerateResult {
  tests: GeneratedTest[];
  /** The model answered NO_TESTS: the diff has nothing a browser test can observe. */
  skippedReason?: string;
  /** No usable test code came back even after a retry. */
  generationError?: string;
}

export interface ILLMClient {
  generateTests(context: ChangeContext, config: ActionConfig): Promise<GenerateResult>;
  healTest(request: SelfHealRequest, config: ActionConfig): Promise<GeneratedTest>;
  migrateTest?(
    cypressSource: string,
    staticConversion: string,
    config: ActionConfig
  ): Promise<string>;
  bootstrapTests?(
    journeys: string[],
    pages: { url: string; html: string }[],
    config: ActionConfig,
    existingTests?: string[]
  ): Promise<GeneratedTest[]>;
}

export interface CypressCommand {
  type: string;
  selector?: string;
  args?: string[];
  chained?: CypressCommand[];
  raw: string;
}

export interface CypressTestBlock {
  type: 'describe' | 'it' | 'before' | 'beforeEach' | 'after' | 'afterEach';
  title?: string;
  body: string;
  children?: CypressTestBlock[];
}

export interface CypressFileInfo {
  filePath: string;
  commands: string[];
  testBlocks: CypressTestBlock[];
  customCommands: string[];
  fixtures: string[];
  aliases: string[];
  envVars: string[];
  rawSource: string;
}

export interface MigrationResult {
  source: string;
  target: string;
  code: string;
  /** The Cypress source it was converted from. */
  original?: string;
  /** skipped: a file is already at the target. It was not changed; `code` is its content. */
  status: 'converted' | 'needs-review' | 'failed' | 'skipped';
  notes: string[];
  confidence: number;
  /** The converted spec's run against the app (and its heal); absent when Playwright could not be set up. */
  run?: MigrationRun;
}

/**
 * passed: passed its first run. healed: failed, and a heal that passed
 * replaced the converted code. failing: still fails (heals ran out, were
 * off, or could not apply). app-bug: the healer judged the failure a likely
 * app regression and did not heal it. not-run: nothing answered at the app.
 */
export interface MigrationRun {
  outcome: 'passed' | 'healed' | 'failing' | 'app-bug' | 'not-run';
  /** Heal requests sent for this spec. */
  attempts?: number;
  /** The failure as it stands (failing, app-bug), or why it did not run (not-run). */
  error?: string;
  /** app-bug: the healer's reasoning. */
  reasoning?: string;
}

export interface MigrationReport {
  totalFiles: number;
  converted: number;
  needsReview: number;
  failed: number;
  files: MigrationResult[];
  duration: number;
  /** Paths this run committed; none when nothing was. */
  committedFiles?: string[];
  /** Why the converted files could not be committed. */
  commitError?: string;
  /** Set when the pull request comes from a fork: why its specs were not committed. */
  commitSkipped?: string;
}
