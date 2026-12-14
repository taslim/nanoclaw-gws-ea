import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  buildShardPlan,
  CHROME_HEAVY_FILES,
  LINK_CLI_TEST_FILES,
  loadTimings,
  parseShardSpec,
  SHELL_TEST_FILES,
  shardNeedsLink,
  shardNeedsShells,
  splitShardFiles,
} from './ci-shard.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

function hostTestFiles(): string[] {
  return ['src', 'setup', 'scripts', '.claude'].flatMap((dir) =>
    existsSync(path.join(ROOT, dir)) ? findTestFiles(path.join(ROOT, dir)) : [],
  );
}

function findTestFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...findTestFiles(full));
    } else if (entry.name.endsWith('.test.ts')) {
      results.push(path.relative(ROOT, full).replaceAll('\\', '/'));
    }
  }
  return results;
}

describe('ci-shard', () => {
  it('partitions every file into exactly one shard deterministically regardless of input order', () => {
    const files = [
      'src/a.test.ts',
      'src/b.test.ts',
      'src/c.test.ts',
      'src/d.test.ts',
      'src/e.test.ts',
      'src/f.test.ts',
    ];
    const timings = {
      'src/a.test.ts': 200_000,
      'src/b.test.ts': 120_000,
      'src/c.test.ts': 110_000,
      'src/d.test.ts': 80_000,
    };

    const plan1 = buildShardPlan(files, timings, 4);
    const plan2 = buildShardPlan([...files].reverse(), timings, 4);

    expect(plan1).toEqual(plan2);
    const flattened = plan1.shards.flat();
    expect(flattened).toHaveLength(files.length);
    expect(new Set(flattened)).toEqual(new Set(files));

    // Top 4 slowest files land on 4 distinct shards.
    for (const heavy of ['src/a.test.ts', 'src/b.test.ts', 'src/c.test.ts', 'src/d.test.ts']) {
      const shardsWithHeavy = plan1.shards.filter((shard) => shard.includes(heavy));
      expect(shardsWithHeavy).toHaveLength(1);
    }
    const heavyShardIndexes = ['src/a.test.ts', 'src/b.test.ts', 'src/c.test.ts', 'src/d.test.ts'].map((heavy) =>
      plan1.shards.findIndex((shard) => shard.includes(heavy)),
    );
    expect(new Set(heavyShardIndexes).size).toBe(4);
  });

  it('includes unknown/new test files with a positive default weight', () => {
    const plan = buildShardPlan(
      ['src/brand-new.test.ts', 'src/existing.test.ts'],
      { 'src/existing.test.ts': 5_000 },
      2,
    );
    expect(plan.shards.flat().sort()).toEqual(['src/brand-new.test.ts', 'src/existing.test.ts']);
    expect(plan.weightsMs[0]).toBeGreaterThan(0);
    expect(plan.weightsMs[1]).toBeGreaterThan(0);
  });

  it('detects shards that require external shell packages', () => {
    expect(shardNeedsShells(['src/other.test.ts'])).toBe(false);
    for (const file of SHELL_TEST_FILES) {
      expect(shardNeedsShells(['src/other.test.ts', file])).toBe(true);
    }
  });

  it('detects shards that run the real Link CLI', () => {
    expect(shardNeedsLink(['src/other.test.ts'])).toBe(false);
    for (const file of LINK_CLI_TEST_FILES) {
      expect(shardNeedsLink(['src/other.test.ts', file])).toBe(true);
    }
  });

  it('parses valid shard specs and rejects invalid ones', () => {
    expect(parseShardSpec('2/4')).toEqual({ index: 2, total: 4 });
    expect(() => parseShardSpec('0/4')).toThrow();
    expect(() => parseShardSpec('5/4')).toThrow();
    expect(() => parseShardSpec('abc')).toThrow();
  });

  it('loads the checked-in CI timings file cleanly and spreads Chrome-heavy suites evenly', () => {
    const timings = loadTimings();
    expect(Object.keys(timings).length).toBeGreaterThan(20);
    const chromeFiles = [...CHROME_HEAVY_FILES];
    const plan = buildShardPlan(chromeFiles, timings, 4);
    const counts = plan.shards.map((shard) => shard.length);
    expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(1);
  });

  it('splits shard files into disjoint parallel and sequential Chrome lists', () => {
    const sample = [
      'src/a.test.ts',
      'src/modules/gws-ea-browser/fill-native.test.ts',
      'src/b.test.ts',
      'src/modules/gws-ea-browser/watch-runtime.test.ts',
    ];
    expect(splitShardFiles(sample)).toEqual({
      parallelFiles: ['src/a.test.ts', 'src/b.test.ts'],
      chromeFiles: [
        'src/modules/gws-ea-browser/fill-native.test.ts',
        'src/modules/gws-ea-browser/watch-runtime.test.ts',
      ],
    });
  });

  it('registers every host test file that launches native Chrome in CHROME_HEAVY_FILES', () => {
    for (const file of CHROME_HEAVY_FILES) {
      expect(existsSync(path.join(ROOT, file)), `missing Chrome suite: ${file}`).toBe(true);
    }
    const missing = hostTestFiles().filter(
      (file) =>
        file !== 'scripts/ci-shard.test.ts' &&
        !CHROME_HEAVY_FILES.has(file) &&
        /\b(?:process\.env\.GWS_EA_BROWSER_TEST_CHROME|chromium\.launch)\b/u.test(
          readFileSync(path.join(ROOT, file), 'utf8'),
        ),
    );
    expect(missing).toEqual([]);
  });

  it('registers every host test file that runs the real Link CLI in LINK_CLI_TEST_FILES', () => {
    for (const file of LINK_CLI_TEST_FILES) {
      expect(existsSync(path.join(ROOT, file)), `missing Link CLI suite: ${file}`).toBe(true);
    }
    const missing = hostTestFiles().filter(
      (file) =>
        file !== 'scripts/ci-shard.test.ts' &&
        !LINK_CLI_TEST_FILES.has(file) &&
        /\bprocess\.env\.GWS_EA_LINK_CLI_TEST_INSTALL\b/u.test(readFileSync(path.join(ROOT, file), 'utf8')),
    );
    expect(missing).toEqual([]);
  });
});
