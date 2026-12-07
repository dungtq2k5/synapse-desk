/**
 * @file What the machine was doing during a run: one CSV row per source every
 * 5 s, beside the run's report.
 *
 * - **host:** the 1-minute load average and the memory in use (total minus
 *   available, from `/proc/meminfo`).
 * - **each service:** the stack spawns every service as its own process group
 *   (`readPids()`), so a group's CPU and resident memory are the sums over
 *   its processes — `npm`, Node and any worker it forks. CPU is the time used
 *   since the previous sample, so a service's first row has none.
 * - **each store:** `docker stats --no-stream` for the `synapsedesk-*`
 *   containers.
 *
 * `cpu` is a percentage of one core (as `docker stats` counts), so a
 * single-threaded process saturates at 100; the host's is the load average.
 */

import { execFile } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { loadavg } from 'node:os';
import { promisify } from 'node:util';
import { readPids } from '../system/utils/stack';

const INTERVAL_MS = 5_000;
const run = promisify(execFile);

type Row = {
  source: string;
  name: string;
  /** Absent on a service's first sample: its CPU is a difference between two. */
  cpu?: number;
  memMb: number;
};

/** Kernel clock ticks per second (`getconf CLK_TCK`), what `/proc/<pid>/stat` counts in. */
const TICKS_PER_SECOND = 100;
/** Each group's CPU ticks at the previous sample, to difference against. */
const previous = new Map<number, { ticks: number; at: number }>();

/** A process's user + system CPU ticks so far; 0 once it has exited. */
function ticksOf(pid: number): number {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // After the parenthesized command name (which may hold spaces): field 3
    // onward, so utime and stime (fields 14 and 15) are at 11 and 12.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return Number(fields[11]) + Number(fields[12]);
  } catch {
    return 0;
  }
}

/**
 * Per process group the stack started: the CPU used since the previous sample
 * (from `/proc/<pid>/stat`, since `ps`'s `pcpu` averages over a process's
 * whole life) and the resident memory now.
 */
async function services(): Promise<Row[]> {
  const groups = new Map(readPids().map((entry) => [entry.pid, entry.pkg]));
  const { stdout } = await run('ps', ['-e', '-o', 'pid=,pgid=,rss=']);
  const totals = new Map<number, { ticks: number; rssKb: number }>();
  for (const line of stdout.trim().split('\n')) {
    const [pid, pgid, rss] = line.trim().split(/\s+/).map(Number);
    if (!groups.has(pgid)) continue;
    const total = totals.get(pgid) ?? { ticks: 0, rssKb: 0 };
    total.ticks += ticksOf(pid);
    total.rssKb += rss;
    totals.set(pgid, total);
  }
  const now = Date.now();
  return [...totals].map(([pgid, total]) => {
    const before = previous.get(pgid);
    previous.set(pgid, { ticks: total.ticks, at: now });
    return {
      source: 'service',
      name: groups.get(pgid) as string,
      cpu: before
        ? ((total.ticks - before.ticks) /
            TICKS_PER_SECOND /
            ((now - before.at) / 1000)) *
          100
        : undefined,
      memMb: total.rssKb / 1024,
    };
  });
}

/** Docker's figures for the dev stores. */
async function stores(): Promise<Row[]> {
  const { stdout } = await run('docker', [
    'stats',
    '--no-stream',
    '--format',
    '{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}',
  ]);
  return stdout
    .trim()
    .split('\n')
    .filter((line) => line.startsWith('synapsedesk-'))
    .map((line) => {
      const [name, cpu, usage] = line.split('\t');
      return {
        source: 'store',
        name,
        cpu: Number.parseFloat(cpu),
        memMb: toMb(usage.split('/')[0].trim()),
      };
    });
}

/**
 * Docker's human sizes in MiB.
 *
 * @example toMb('1.5GiB') // 1536
 */
export function toMb(size: string): number {
  const match = /^([\d.]+)\s*([KMG]i?B|B)$/.exec(size);
  if (!match) throw new Error(`Unreadable docker memory size: ${size}`);
  const unit = { B: 1 / 1024 ** 2, KiB: 1 / 1024, MiB: 1, GiB: 1024 }[
    match[2].replace(/^([KMG])B$/, '$1iB')
  ];
  if (unit === undefined) throw new Error(`Unknown size unit: ${size}`);
  return Number(match[1]) * unit;
}

function host(): Row {
  const meminfo = readFileSync('/proc/meminfo', 'utf8');
  const kb = (key: string): number =>
    Number(new RegExp(`^${key}:\\s+(\\d+)`, 'm').exec(meminfo)?.[1]);
  return {
    source: 'host',
    name: 'host',
    cpu: loadavg()[0],
    memMb: (kb('MemTotal') - kb('MemAvailable')) / 1024,
  };
}

/**
 * Samples every 5 s into `csv` until the returned stop is called. A failed
 * sample is written as a row naming the error rather than dropped: a gap in
 * the CSV would read as an idle machine.
 */
export function startSampler(csv: string): () => void {
  writeFileSync(csv, 'time,source,name,cpu,mem_mb\n');
  const sample = async (): Promise<void> => {
    const time = new Date().toISOString();
    try {
      const rows = [host(), ...(await services()), ...(await stores())];
      appendFileSync(
        csv,
        rows
          .map(
            (row) =>
              `${time},${row.source},${row.name},${row.cpu?.toFixed(1) ?? ''},${row.memMb.toFixed(0)}\n`,
          )
          .join(''),
      );
    } catch (error) {
      appendFileSync(
        csv,
        `${time},error,${String(error).replace(/[,\n]/g, ' ')},,\n`,
      );
    }
  };
  void sample();
  const timer = setInterval(() => void sample(), INTERVAL_MS);
  return () => clearInterval(timer);
}
