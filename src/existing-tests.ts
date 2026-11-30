import * as fs from 'fs';
import * as path from 'path';
import { ALLOWED_SUFFIX } from './safe-paths';

const MAX_FILE_SIZE = 50 * 1024; // 50KB

export interface ExistingTest {
  filename: string;
  code: string;
}

/**
 * Reads existing test files from the test directory.
 * Skips files larger than 50KB to avoid token bloat.
 */
export function readExistingTests(workDir: string, testDir: string): ExistingTest[] {
  const fullPath = path.join(workDir, testDir);

  if (!fs.existsSync(fullPath)) {
    return [];
  }

  const results: ExistingTest[] = [];
  scanDirectory(fullPath, fullPath, results, MAX_FILE_SIZE);
  return results;
}

/**
 * Every spec file under the test directory, whatever its size, for running
 * (existing-suite: run). readExistingTests skips large files because it feeds
 * the prompt; a large spec still has to run. node_modules is never a spec.
 */
export function listCommittedSpecs(workDir: string, testDir: string): ExistingTest[] {
  const fullPath = path.join(workDir, testDir);
  if (!fs.existsSync(fullPath)) return [];
  const results: ExistingTest[] = [];
  scanDirectory(fullPath, fullPath, results, Infinity);
  return results.sort((a, b) => a.filename.localeCompare(b.filename));
}

function scanDirectory(
  dir: string,
  rootDir: string,
  results: ExistingTest[],
  maxSize: number
): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      scanDirectory(fullPath, rootDir, results, maxSize);
      continue;
    }

    if (!entry.isFile()) continue;
    // The suffixes a test path may have (safe-paths.ts), so a spec that can be
    // written and run can also be read and listed.
    if (!ALLOWED_SUFFIX.test(entry.name)) continue;

    try {
      const stats = fs.statSync(fullPath);
      if (stats.size > maxSize) continue;

      const code = fs.readFileSync(fullPath, 'utf-8');
      const relativePath = path.relative(rootDir, fullPath);
      results.push({ filename: relativePath, code });
    } catch {
      // Skip unreadable files
    }
  }
}

/**
 * Most characters of existing specs sent as prompt context. The GreenCI API
 * refuses a request body over 1 MB (413), and the rest of a request can take
 * a large share of it (a diff up to 100 KB, bootstrap pages up to 6 x 60 KB,
 * JSON escaping on top). Without a cap a growing suite eventually failed every
 * generate call, and with it the customer's check.
 */
export const MAX_EXISTING_CONTEXT = 250_000;

/** One spec's share of the budget, as formatExistingTestsForAPI renders it. */
function contextSize(t: ExistingTest): number {
  return t.filename.length + t.code.length + 20;
}

/**
 * Keep the existing specs that fit the budget, the preferred ones first (on a
 * PR run: those that open a route the diff touches). Returns the names left
 * out so the caller can log them.
 */
export function fitExistingTests(
  tests: ExistingTest[],
  prefer: (t: ExistingTest) => boolean = () => false,
  budget: number = MAX_EXISTING_CONTEXT
): { kept: ExistingTest[]; left: string[] } {
  const ordered = [...tests.filter(prefer), ...tests.filter((t) => !prefer(t))];
  const kept: ExistingTest[] = [];
  const left: string[] = [];
  let used = 0;
  for (const t of ordered) {
    const size = contextSize(t);
    if (used + size > budget) {
      left.push(t.filename);
      continue;
    }
    kept.push(t);
    used += size;
  }
  return { kept, left };
}

/**
 * Does the spec navigate to one of these routes? Route params (`/notes/:id`)
 * match on the part before the first one; the root route alone matches
 * nothing, since every spec mentions '/'.
 */
export function opensRoute(routes: string[]): (t: ExistingTest) => boolean {
  const stems = routes.map((r) => r.split('/:')[0]).filter((r) => r.length > 1);
  return (t) => stems.some((s) => ["'", '"', '`'].some((q) => t.code.includes(q + s)));
}

/**
 * Formats existing tests for the API's existingTests field.
 * Each string = "// filename: login.spec.ts\n{code}"
 */
export function formatExistingTestsForAPI(tests: ExistingTest[]): string[] {
  return tests.map((t) => `// filename: ${t.filename}\n${t.code}`);
}

export interface RenamedTest {
  from: string;
  to: string;
}
