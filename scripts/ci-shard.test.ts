import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import {
  buildShardPlan,
  CHROME_HEAVY_FILES,
  estimateShardMs,
  LINK_CLI_TEST_FILES,
  loadTimings,
  parseShardSpec,
  SHELL_TEST_FILES,
  shardNeedsLink,
  shardNeedsShells,
  splitShardFiles,
  timingsFromReports,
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
    expect(plan.shards.map((shard) => shard.length)).toEqual([1, 1]);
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

  it('counts Chrome files across two lanes and parallel files across the workers, but never below the longest', () => {
    const chrome = ['executor', 'judge', 'fill-native'].map((name) => `src/modules/gws-ea-browser/${name}.test.ts`);
    const parallel = ['src/a.test.ts', 'src/b.test.ts', 'src/c.test.ts', 'src/d.test.ts'];
    const seconds = (files: readonly string[], each: number) =>
      estimateShardMs(files, Object.fromEntries(files.map((file) => [file, each * 1000 - 800]))) / 1000;

    expect(seconds(chrome, 40)).toBe(80);
    expect(seconds(parallel, 40)).toBe(40);
    expect(seconds(parallel.slice(0, 1), 40)).toBe(40);
  });

  it('keeps the suites that need the same install together when nothing else is in the way', () => {
    const plan = buildShardPlan([...SHELL_TEST_FILES, 'src/a.test.ts', 'src/b.test.ts'], {}, 2);
    expect(plan.shards.filter((shard) => shardNeedsShells(shard))).toHaveLength(1);
  });

  it('balances the checked-in timings to within a few seconds across the shards CI runs', () => {
    const { jobs } = parse(readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8')) as {
      jobs: { test: { strategy: { matrix: { shard: number[] } } } };
    };
    const { shard } = jobs.test.strategy.matrix;
    // Each job takes its own number out of the job total, so a gap would drop that shard's tests.
    expect(shard).toEqual(shard.map((_, index) => index + 1));

    const { estimatesMs } = buildShardPlan(hostTestFiles(), loadTimings(), shard.length);
    expect(Math.max(...estimatesMs) - Math.min(...estimatesMs)).toBeLessThan(10_000);
  });

  it('records the slowest time of each file over a second, by its path in the repository', () => {
    const at = (name: string, ms: number) => ({ name, startTime: 1_000, endTime: 1_000 + ms });
    expect(
      timingsFromReports([
        { testResults: [at('/home/runner/work/repo/repo/src/a.test.ts', 2_000), at(`${ROOT}src/b.test.ts`, 3_000)] },
        { testResults: [at('/home/runner/work/repo/repo/src/a.test.ts', 4_000), at(`${ROOT}src/c.test.ts`, 900)] },
      ]),
    ).toEqual({ 'src/a.test.ts': 4_000, 'src/b.test.ts': 3_000 });
  });

  it('splits shard files into the parallel list and two Chrome lanes of about the same length', () => {
    const sample = [
      'src/a.test.ts',
      'src/modules/gws-ea-browser/fill-native.test.ts',
      'src/b.test.ts',
      'src/modules/gws-ea-browser/watch-runtime.test.ts',
      'src/modules/gws-ea-browser/judge.test.ts',
    ];
    const timings = { 'src/modules/gws-ea-browser/fill-native.test.ts': 9_000 };
    expect(splitShardFiles(sample, timings)).toEqual({
      parallelFiles: ['src/a.test.ts', 'src/b.test.ts'],
      chromeLanes: [
        ['src/modules/gws-ea-browser/fill-native.test.ts'],
        ['src/modules/gws-ea-browser/judge.test.ts', 'src/modules/gws-ea-browser/watch-runtime.test.ts'],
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
        /\b(?:process\.env\.GWS_EA_BROWSER_TEST_CHROME|chromium\.launch|purchaseTestChrome)\b/u.test(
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
