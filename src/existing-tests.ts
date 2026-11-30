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
