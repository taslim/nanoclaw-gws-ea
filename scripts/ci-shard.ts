import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DEFAULT_TIMINGS_PATH = path.join(ROOT, '.github/ci-test-timings.json');
/** What a file the timings do not list usually takes: only files over a second are recorded. */
const UNLISTED_FILE_MS = 250;

/**
 * How a shard spends its time, measured on the hosted runners: Vitest runs the parallel files on one worker per core,
 * then the Chrome files in two lanes, and every file costs a fresh worker and its imports before its first test.
 */
const PARALLEL_WORKERS = 4;
const CHROME_LANES = 2;
const FILE_OVERHEAD_MS = 800;
const SHELL_INSTALL_MS = 14_000;
const LINK_INSTALL_MS = 9_000;

/**
 * Only these host test suites invoke external shells (`zsh`, `fish`) or `lsof`.
 * Shards that contain none of them skip `apt-get install` entirely.
 */
export const SHELL_TEST_FILES = new Set<string>(['src/gws-ea/cli-completion.test.ts', 'src/gws-ea/cutover.test.ts']);

export const LINK_CLI_TEST_FILES = new Set<string>([
  'src/modules/gws-ea-connections/host-process.test.ts',
  'src/modules/gws-ea-connections/link-cli-real.test.ts',
]);

/**
 * Suites that launch real native Chrome processes. Each shard runs its own in two lanes, one suite at a time in each and
 * every lane on its own Xvfb display: windows sharing a display hide one another, and a hidden window stops drawing. A
 * third lane slows the tests by about 14%, towards their timeouts; the second by about 3%.
 */
export const CHROME_HEAVY_FILES = new Set<string>([
  'src/modules/gws-ea-browser/payment-submit.test.ts',
  'src/modules/gws-ea-browser/e2e-flows.test.ts',
  'src/modules/gws-ea-browser/executor.test.ts',
  'src/modules/gws-ea-browser/real-site-pages.test.ts',
  'src/modules/gws-ea-browser/judge.test.ts',
  'src/modules/gws-ea-browser/judge-eval.test.ts',
  'src/modules/gws-ea-browser/purchase.test.ts',
  'src/modules/gws-ea-browser/purchase-known-checkout.test.ts',
  'src/modules/gws-ea-browser/purchase-unfinished-pages.test.ts',
  'src/modules/gws-ea-browser/purchase-unrelated-notices.test.ts',
  'src/modules/gws-ea-browser/document-gate-native.test.ts',
  'src/modules/gws-ea-browser/credential-native.test.ts',
  'src/modules/gws-ea-browser/fill-native.test.ts',
  'src/modules/gws-ea-browser/socket-hold-native.test.ts',
  'src/modules/gws-ea-browser/watch-runtime.test.ts',
  'src/modules/gws-ea-browser/web/page.test.ts',
  'src/modules/gws-ea-artifacts/web/view.test.ts',
  'src/modules/gws-ea-connections/web/page.test.ts',
  'src/modules/gws-ea-browser/index.lifecycle.test.ts',
  'src/modules/gws-ea-browser/signed-out.test.ts',
  'src/modules/gws-ea-browser/files-native.test.ts',
  'src/modules/gws-ea-browser/authentication-submit.test.ts',
  'src/modules/gws-ea-browser/sign-in-mail.test.ts',
  'src/modules/gws-ea-web/kit/kit.test.ts',
  'src/modules/gws-ea-browser/management-native.test.ts',
  'scripts/browser-live-check/probes.test.ts',
  'src/modules/gws-ea-browser/chrome-processes.test.ts',
  'src/modules/gws-ea-browser/connection.test.ts',
  'src/modules/gws-ea-connections/device-sign-in.test.ts',
]);

export interface ShardPlan {
  readonly shards: readonly (readonly string[])[];
  /** How long each shard is expected to take beyond the setup every shard shares. */
  readonly estimatesMs: readonly number[];
}

export function loadTimings(timingsPath: string = DEFAULT_TIMINGS_PATH): Readonly<Record<string, number>> {
  const raw = JSON.parse(readFileSync(timingsPath, 'utf8')) as unknown;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`Expected JSON object in ${timingsPath}`);
  }
  const result: Record<string, number> = {};
  for (const [file, value] of Object.entries(raw)) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      result[file] = value;
    }
  }
  return result;
}

export function estimateShardMs(shardFiles: readonly string[], timings: Readonly<Record<string, number>>): number {
  return measureShard(shardFiles, timings).ms;
}

/** How long a shard takes, and how much of that it would need if its workers and lanes were never idle. */
function measureShard(
  shardFiles: readonly string[],
  timings: Readonly<Record<string, number>>,
): { readonly ms: number; readonly busyMs: number } {
  const { parallelFiles, chromeLanes } = splitShardFiles(shardFiles, timings);
  const totalMs = (files: readonly string[]) => files.reduce((sum, file) => sum + fileMs(file, timings), 0);
  const parallelMs = totalMs(parallelFiles) / PARALLEL_WORKERS;
  const installMs =
    (shardNeedsShells(shardFiles) ? SHELL_INSTALL_MS : 0) + (shardNeedsLink(shardFiles) ? LINK_INSTALL_MS : 0);
  return {
    ms:
      installMs +
      Math.max(parallelMs, ...parallelFiles.map((file) => fileMs(file, timings))) +
      Math.max(...chromeLanes.map(totalMs)),
    busyMs: installMs + parallelMs + totalMs(chromeLanes.flat()) / CHROME_LANES,
  };
}

function fileMs(file: string, timings: Readonly<Record<string, number>>): number {
  return (timings[file] ?? UNLISTED_FILE_MS) + FILE_OVERHEAD_MS;
}

/**
 * Assigns the files, longest first, each to the least busy shard among those that would still finish within `limitMs`.
 * Undefined when a file fits none of them.
 */
function fillShards(
  longestFirst: readonly string[],
  timings: Readonly<Record<string, number>>,
  totalShards: number,
  limitMs: number,
): string[][] | undefined {
  const buckets: string[][] = Array.from({ length: totalShards }, () => []);
  for (const file of longestFirst) {
    let best: { bucket: string[]; costMs: number } | undefined;
    for (const bucket of buckets) {
      const { ms, busyMs } = measureShard([...bucket, file], timings);
      // What the file adds counts again, so a suite follows the install it needs instead of repeating it elsewhere.
      const costMs = busyMs + (busyMs - measureShard(bucket, timings).busyMs);
      if (ms <= limitMs && (!best || costMs < best.costMs)) best = { bucket, costMs };
    }
    if (!best) return undefined;
    best.bucket.push(file);
  }
  return buckets;
}

/**
 * Deterministically assigns every discovered test file to one of `totalShards` shards, within the shortest time limit
 * (to about 1%) that every file fits.
 *
 * Throws if the resulting partition drops or duplicates any file.
 */
export function buildShardPlan(
  files: readonly string[],
  timings: Readonly<Record<string, number>>,
  totalShards: number,
): ShardPlan {
  if (!Number.isInteger(totalShards) || totalShards < 1) {
    throw new Error(`Invalid shard count: ${totalShards}`);
  }

  const uniqueFiles = [...new Set(files.map((f) => f.trim()).filter(Boolean))];
  if (uniqueFiles.length !== files.filter((f) => f.trim().length > 0).length) {
    throw new Error('Duplicate test file paths passed to buildShardPlan');
  }

  const longestFirst = uniqueFiles
    .map((file) => ({ file, aloneMs: estimateShardMs([file], timings) }))
    .sort((a, b) => b.aloneMs - a.aloneMs || a.file.localeCompare(b.file))
    .map(({ file }) => file);

  // One shard could take every file within the time they take together, so the search always starts with a plan.
  let tooShortMs = 0;
  let enoughMs = estimateShardMs(uniqueFiles, timings);
  let buckets = fillShards(longestFirst, timings, totalShards, enoughMs);
  while (enoughMs - tooShortMs > enoughMs / 100) {
    const limitMs = (tooShortMs + enoughMs) / 2;
    const attempt = fillShards(longestFirst, timings, totalShards, limitMs);
    if (attempt) [buckets, enoughMs] = [attempt, limitMs];
    else tooShortMs = limitMs;
  }
  if (!buckets) throw new Error('No shard plan holds every test file');

  for (const bucket of buckets) {
    bucket.sort();
  }

  // Prove the shards partition the exact discovered set with zero omissions or duplicates.
  const assigned = new Set<string>();
  let totalAssigned = 0;
  for (const bucket of buckets) {
    for (const file of bucket) {
      if (assigned.has(file)) {
        throw new Error(`Shard partition duplicate: ${file}`);
      }
      assigned.add(file);
      totalAssigned++;
    }
  }
  if (totalAssigned !== uniqueFiles.length) {
    throw new Error(`Shard partition mismatch: assigned ${totalAssigned} of ${uniqueFiles.length} files`);
  }

  return { shards: buckets, estimatesMs: buckets.map((bucket) => estimateShardMs(bucket, timings)) };
}

export function shardNeedsShells(shardFiles: readonly string[]): boolean {
  return shardFiles.some((file) => SHELL_TEST_FILES.has(file));
}

export function shardNeedsLink(shardFiles: readonly string[]): boolean {
  return shardFiles.some((file) => LINK_CLI_TEST_FILES.has(file));
}

/** Separates the files that may share the cores from the Chrome suites, longest first into the shorter lane. */
export function splitShardFiles(
  shardFiles: readonly string[],
  timings: Readonly<Record<string, number>>,
): { readonly parallelFiles: readonly string[]; readonly chromeLanes: readonly (readonly string[])[] } {
  const lanes = Array.from({ length: CHROME_LANES }, () => ({ files: [] as string[], ms: 0 }));
  const chromeFiles = shardFiles.filter((file) => CHROME_HEAVY_FILES.has(file));
  for (const file of chromeFiles.sort((a, b) => fileMs(b, timings) - fileMs(a, timings) || a.localeCompare(b))) {
    const shorter = lanes.reduce((best, lane) => (lane.ms < best.ms ? lane : best));
    shorter.files.push(file);
    shorter.ms += fileMs(file, timings);
  }
  return {
    parallelFiles: shardFiles.filter((file) => !CHROME_HEAVY_FILES.has(file)),
    chromeLanes: lanes.map((lane) => lane.files),
  };
}

export function parseShardSpec(spec: string): { index: number; total: number } {
  const match = /^(\d+)\/(\d+)$/.exec(spec.trim());
  if (!match) {
    throw new Error(`Expected <index>/<total> shard spec, got: ${spec}`);
  }
  const index = Number(match[1]);
  const total = Number(match[2]);
  if (!Number.isInteger(index) || !Number.isInteger(total) || index < 1 || index > total) {
    throw new Error(`Shard spec out of range: ${spec}`);
  }
  return { index, total };
}

function discoverVitestFiles(): string[] {
  const stdout = execFileSync('pnpm', ['exec', 'vitest', 'list', '--filesOnly'], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && line.endsWith('.test.ts'));
}

/** One Vitest JSON report: when each file's first test started and its last one ended. */
interface VitestReport {
  readonly testResults: readonly { readonly name: string; readonly startTime: number; readonly endTime: number }[];
}

/** The files worth recording from a full run's reports, slowest first. */
export function timingsFromReports(reports: readonly VitestReport[], root: string = ROOT): Record<string, number> {
  const timings = new Map<string, number>();
  for (const { testResults } of reports) {
    for (const { name, startTime, endTime } of testResults) {
      // The checkout sits at another path on the runner, so a file is known by its path under the repository's name.
      const file = name.startsWith(root) ? name.slice(root.length) : name.replace(/^.*\/work\/[^/]+\/[^/]+\//u, '');
      timings.set(file, Math.max(timings.get(file) ?? 0, Math.round(endTime - startTime)));
    }
  }
  return Object.fromEntries(
    [...timings].filter(([, ms]) => ms >= 1_000).sort(([a, x], [b, y]) => y - x || a.localeCompare(b)),
  );
}

function describeShard(index: number, plan: ShardPlan, timings: Readonly<Record<string, number>>): string {
  const { parallelFiles, chromeLanes } = splitShardFiles(plan.shards[index]!, timings);
  const seconds = Math.round(plan.estimatesMs[index]! / 1000);
  return `shard ${index + 1}/${plan.shards.length}: ${parallelFiles.length} parallel + ${chromeLanes.map((lane) => lane.length).join(' + ')} chrome files, about ${seconds}s\n`;
}

const USAGE = `Usage: ci-shard.ts plan <index/total> <directory for the file lists>
       ci-shard.ts estimate <total>
       ci-shard.ts record <directory of Vitest JSON reports>`;

function main(args: readonly string[]): void {
  const [command, arg, listDir] = args;
  if (!command || !arg) throw new Error(USAGE);

  if (command === 'record') {
    const reports = readdirSync(arg, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.json'))
      .map((file) => JSON.parse(readFileSync(path.join(arg, file), 'utf8')) as VitestReport);
    if (reports.length === 0) throw new Error(`No JSON reports in ${arg}`);
    writeFileSync(DEFAULT_TIMINGS_PATH, `${JSON.stringify(timingsFromReports(reports), null, 2)}\n`, 'utf8');
    return;
  }

  if (command === 'estimate') {
    const timings = loadTimings();
    const plan = buildShardPlan(discoverVitestFiles(), timings, Number(arg));
    process.stdout.write(plan.shards.map((_, index) => describeShard(index, plan, timings)).join(''));
    return;
  }

  if (command === 'plan') {
    if (!listDir) throw new Error(USAGE);
    const { index, total } = parseShardSpec(arg);
    const timings = loadTimings();
    const plan = buildShardPlan(discoverVitestFiles(), timings, total);
    const shardFiles = plan.shards[index - 1]!;
    if (shardFiles.length === 0) throw new Error(`Shard ${arg} has no test files`);
    const { parallelFiles, chromeLanes } = splitShardFiles(shardFiles, timings);
    mkdirSync(listDir, { recursive: true });
    const writeList = (name: string, files: readonly string[]) =>
      writeFileSync(path.join(listDir, name), files.map((file) => `${file}\n`).join(''), 'utf8');
    writeList('parallel', parallelFiles);
    chromeLanes.forEach((lane, index) => writeList(`chrome-${index + 1}`, lane));
    // Standard output is the step's outputs, so the estimate goes beside it.
    process.stderr.write(describeShard(index - 1, plan, timings));
    process.stdout.write(`needs_shells=${shardNeedsShells(shardFiles)}\nneeds_link=${shardNeedsLink(shardFiles)}\n`);
    return;
  }

  throw new Error(USAGE);
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main(process.argv.slice(2));
}
