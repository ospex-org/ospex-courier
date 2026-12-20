import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { cpus, freemem, totalmem } from 'node:os';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import pg from 'pg';
import { isAddress, type Hex } from 'viem';
import type { HoldPoint } from '../../courier/check/hooks';
import { allJournals, allRigTimelines, atCaseEnd, starting, type JournalEntry } from './journal';
import { testKeystoreFor } from './keystore';

// The courier under test, started as its own process through its real entry
// (courier/server.ts), against the chain and the database the test names. The
// tests speak to it over HTTP, as the maker and a bettor would.

const ROOT = new URL('../../', import.meta.url);

export interface CourierProcess {
  port: number;
  url: string;
  lines: string[];
  process: ChildProcess;
  /** Resolves with the exit code once the process has exited. */
  exited: Promise<number | null>;
  stop(): Promise<number | null>;
}

export interface CourierEnv {
  DATABASE_URL: string;
  POLYGON_RPC_URL: string;
  SIGNPOST_ADDRESS: string;
  BETTING_ENTRY_ID: string;
  COURIER_ADDRESS: string;
  DOOR_ACCOUNTS: string;
  PORT?: string;
  COURIER_LOW_POL?: string;
  PUBLISHED_REPORTERS_FILE?: string;
  /**
   * The key's two settings. Left out, the child is given the run's test keystore for COURIER_ADDRESS, where that is
   * one of the local chain's test accounts (tests/support/keystore.ts); given, even empty, they are used as given.
   */
  COURIER_KEYSTORE_JSON?: string;
  COURIER_KEYSTORE_PASSWORD?: string;
  /** The node's recheck on a test's schedule, `first,cap` in milliseconds: read by the tests' start file alone. */
  COURIER_TEST_RECHECK_MS?: string;
}

/** The key's two settings for the child alone: the run's test keystore for the courier's address, unless the test gave its own. */
function keystoreSettings(env: CourierEnv): Record<string, string> {
  if ('COURIER_KEYSTORE_JSON' in env || 'COURIER_KEYSTORE_PASSWORD' in env) return {};
  let store: ReturnType<typeof testKeystoreFor> = null;
  try {
    store = isAddress(env.COURIER_ADDRESS) ? testKeystoreFor(env.COURIER_ADDRESS) : null;
  } catch {
    store = null;
  }
  return store === null ? {} : { COURIER_KEYSTORE_JSON: store.json, COURIER_KEYSTORE_PASSWORD: store.password };
}

/** Starts the courier; resolves when it listens, or rejects with its refusal line when it does not start. */
export async function startCourier(env: CourierEnv): Promise<CourierProcess> {
  return launch('courier/server.ts', env, false);
}

/** A hold point reached by the courier under test: where, for which bet, and its number, which `go` lets on. */
export interface Held {
  held: number;
  point: HoldPoint;
  bet: Hex | null;
}

/** The test's side of the lane's hooks, over the IPC channel to the courier started through the tests' start file. */
export interface HookControl {
  /** Arms a hold point for its next `times` reaches (or every one); resolves once the courier has it. */
  arm(point: HoldPoint, times?: number | 'all'): Promise<void>;
  disarm(point: HoldPoint): Promise<void>;
  /** The next hold reached, at this point where one is named, in the order they were reached. */
  reached(point?: HoldPoint): Promise<Held>;
  /** Every hook point this process reached, in order, armed or not: a count at a point, never waited on and never held. */
  pointsReached: Array<{ point: HoldPoint; bet: Hex | null }>;
  /** Lets the check held there go on. */
  go(held: Held): Promise<void>;
  /**
   * Plants the test faults: a skew of one quote's predicted pull, quotes taken as live, a lower ceiling on one
   * transaction's gas; an order of the ready Cross changed before it is sealed; and the signer's seams.
   */
  fault(f: {
    skewPull?: Record<string, bigint>;
    listAsLive?: string[];
    transactionGasCap?: bigint | null;
    unhashBeforeSeal?: boolean;
    signer?: { substitute?: 'look-alike' | 'earlier' | null; tamper?: 'reorder' | 'swap' | 'gas' | null; envelope?: { to?: string; value?: bigint; data?: Hex } | null };
  }): Promise<void>;
  /** What the check observed at the boundary between the candidates and the listing, in order. */
  observed: Array<{ what: 'candidates' | 'walk input'; hashes: string[] }>;
  /** Every transaction the signer signed in this process, refused, dropped and unmined ones included, in the order signed: its bytes, held in this memory only. */
  signed: Hex[];
  /**
   * The same attempts, each beside the fields of the sealed send the signer was handed for it (its nonce, gas limit,
   * fee cap and tip, as text), as the signer's seams saw them; null where what it was handed had no such fields.
   */
  attempts: Array<{ raw: Hex; sealed: { nonce: string; gasLimit: string; maxFeePerGas: string; maxPriorityFeePerGas: string } | null }>;
  /** Each try the signer's seam made at changing a sealed send in place, and what came of it. */
  tampered: Array<{ how: string; result: string }>;
}

/**
 * Starts the courier through the tests' start file (tests/support/hooked-server.ts), the same service with the lane's
 * hooks passed in, driven over the IPC channel. `holds` arms points before the service starts, as `point:count`
 * pieces joined by commas (count `all` for every reach).
 */
export async function startHookedCourier(env: CourierEnv, holds = ''): Promise<CourierProcess & { hooks: HookControl }> {
  const courier = await launch('tests/support/hooked-server.ts', { ...env, ...(holds === '' ? {} : { COURIER_TEST_HOLDS: holds }) }, true);
  return courier as CourierProcess & { hooks: HookControl };
}

async function launch(entry: string, env: CourierEnv & { COURIER_TEST_HOLDS?: string }, ipc: boolean): Promise<CourierProcess> {
  // The key's two settings are set here, for this child alone: never from this machine's environment.
  const childEnv: Record<string, string | undefined> = { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, PORT: '0', ...keystoreSettings(env), ...env };
  // The start's window opens before the child does: from here until it listens, the proxies decode the multicall's
  // probes, the rigs' new heads are watched, and the machine's load is taken at both ends.
  starting.open += 1;
  const watching = allRigTimelines()
    .filter((t) => !t.closed)
    .map((t) => t.watch());
  loop.reset();
  const startLoad = loadNow();
  let windowOpen = true;
  const closeWindow = () => {
    if (!windowOpen) return;
    windowOpen = false;
    starting.open -= 1;
    record.listenLoad = loadNow();
    for (const stop of watching) stop();
  };
  const child = spawn(process.execPath, ['--import', 'tsx', entry], {
    cwd: ROOT,
    env: childEnv,
    stdio: ipc ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'],
  });
  const lines: string[] = [];
  // When each line arrived, for the print of a failed case alone: the lines themselves are what the tests read.
  const times: number[] = [];
  const record: Started = {
    number: started.length + 1,
    entry,
    child,
    lines,
    times,
    url: null,
    databaseUrl: childEnv.DATABASE_URL,
    launchedAt: startLoad.at,
    listeningAt: null,
    exitedAt: null,
    startLoad,
    listenLoad: null,
    processes: null,
    verdictsAtStart: null,
    evidencePrinted: false,
    hooks: null,
    from: 0,
    withheld: withheldOf(childEnv),
  };
  started.push(record);
  child.once('exit', () => {
    record.exitedAt = Date.now();
    closeWindow();
  });
  const hooks = ipc ? control(child, () => lines) : null;
  record.hooks = hooks;
  // The courier never outlives the test process; the listener leaves with the child, so a file that starts many
  // couriers does not pile listeners on the process.
  const onExit = () => {
    if (child.exitCode === null) child.kill();
  };
  process.once('exit', onExit);
  child.once('exit', () => process.off('exit', onExit));
  let buffer = '';
  const onData = (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    const parts = buffer.split(/\r?\n/);
    buffer = parts.pop() ?? '';
    const kept = parts.filter((l) => l !== '');
    lines.push(...kept);
    for (let i = 0; i < kept.length; i += 1) times.push(Date.now());
    // The machine's processes, taken once, as the line of a failed node check arrives; never at a start that passes.
    if (record.processes === null && kept.some((l) => CHECK_FAILED.test(l))) record.processes = processesNow(Date.now());
  };
  child.stdout?.on('data', onData);
  child.stderr?.on('data', onData);
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));

  let port: number;
  try {
    port = await new Promise<number>((resolve, reject) => {
      const look = () => {
        const listening = lines.find((l) => /^courier: listening on port (\d+)/.test(l));
        if (listening) return resolve(Number(/port (\d+)/.exec(listening)?.[1]));
        const refused = lines.find((l) => l.startsWith('courier did not start:'));
        if (refused) return reject(new CourierDidNotStart(refused, lines));
      };
      child.stdout?.on('data', look);
      child.stderr?.on('data', look);
      exited.then(() => reject(new CourierDidNotStart(lines.find((l) => l.startsWith('courier did not start:')) ?? `the process exited with ${child.exitCode}`, lines)));
      setTimeout(() => reject(new Error(`the courier did not listen within 60 seconds; its lines: ${lines.join(' | ')}`)), 60_000).unref();
    });
  } finally {
    record.listeningAt = Date.now();
    closeWindow();
  }
  record.url = `http://127.0.0.1:${port}`;
  // A start whose node check failed: its verdicts read from its status at once, while it runs, and the tools' versions
  // read for the print. Nothing is read for a start that passed, so no passing case's requests change.
  if (startFailed(record)) {
    record.verdictsAtStart = (await statusOf(record.url)).node;
    void toolsOnce();
  }

  return {
    port,
    url: `http://127.0.0.1:${port}`,
    lines,
    process: child,
    exited,
    async stop() {
      if (child.exitCode !== null) return child.exitCode;
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
      timer.unref();
      const code = await exited;
      clearTimeout(timer);
      return code;
    },
    ...(hooks === null ? {} : { hooks }),
  };
}

// A failed case prints its couriers. For each courier this test process started: the lines it wrote since the case
// before this one ended (the first case gets its start's lines), each with the time it arrived; and, while it still
// runs, what its status address says of its node check and its lane: the parts of the check that did not pass,
// whether the lane takes bets, and the line that shut it, read whole from the courier's database. So a post answered
// 503 NODE_UNUSABLE or NOT_TAKING_BETS where the case expected otherwise says why. Where the check failed, the first
// failed case prints it whole, every part with its verdict, and the requests it made, each with its times and the
// block it named. From the courier's database: each lane's row (its held bet, reservation, epoch and watermark), and
// each Cross made in the case or open in a lane, with the nonce proof its send recorded. From each chain proxy's
// journal (tests/support/journal.ts): every change of its rules in the case, the final block it held by number and by
// hash, and any request that crossed a change; and, in order, the courier's reads of the key's count, of a block's
// header and of a receipt: the block each named, and the number, hash or count each answer gave. All of it is read
// after the case has failed, never during a case: no case's requests, waits or expected values change, and a case
// that passes prints nothing but a start's evidence, below. The print fails no case.
//
// A start whose node check failed is printed whole once, at the end of the case it fell in, whether that case passed
// or failed, and before the file's close can drop its database or end its processes (printStartEvidence): the head and
// the tools' versions; the machine's load at the start itself, taken as it was launched and as it listened; the
// machine's processes by image name, process id and memory alone, taken as the failed check's line arrived; its verdicts,
// read from its status as it began to listen; every request of its start through each proxy, with the block reference
// exactly as it carried it and what each answer said, the check's two headers whole, and the multicall's probes of each
// call beside the header its reference names; what the rig did to its chain from ten seconds before the start to its
// end, and the chain's new heads as the chain announced them, on the same clock; and, from its database, a count of
// each life's admissions, Crosses, signatures and sends, with the reservations its Crosses hold (a life's every
// reservation is not on record, and the print says so), so that work before the failed start is told from work
// after it. And where a file's close finds its sends do not match its records, the same print of the couriers, their
// records and the journals is made there, before the database is dropped (printAtClose, tests/support/stack.ts).

/** Where a start's node check failed: its own line, written before it listens. */
const CHECK_FAILED = /^courier: the node does not honour every request the pre-check makes at a block's hash/;

/** The machine's load at one moment, as this test process sees it: every core's times, the free memory, and when. */
interface Load {
  at: number;
  idle: number;
  total: number;
  cores: number;
  freeMb: number;
  totalMb: number;
  /** The longest delay of this test process's own event loop since the latest start began, in ms; null where not measured. */
  loopMaxMs: number | null;
}

/** This test process's event-loop delay, measured throughout and reset at each start. */
const loop = monitorEventLoopDelay({ resolution: 10 });
loop.enable();

function loadNow(): Load {
  let idle = 0;
  let total = 0;
  const cs = cpus();
  for (const c of cs) {
    idle += c.times.idle;
    total += c.times.idle + c.times.user + c.times.sys + c.times.irq + c.times.nice;
  }
  const max = loop.max;
  return { at: Date.now(), idle, total, cores: cs.length, freeMb: Math.round(freemem() / 1_048_576), totalMb: Math.round(totalmem() / 1_048_576), loopMaxMs: Number.isFinite(max) && max > 0 ? Math.round(max / 1e6) : null };
}

interface Started {
  number: number;
  entry: string;
  child: ChildProcess;
  lines: string[];
  times: number[];
  /** Its address, once it listens. */
  url: string | null;
  /** The database it was given, where the line that shut its lane is read. */
  databaseUrl: string | undefined;
  /** When it was started, and when it listened: its node check is made between the two. When it exited, once it has. */
  launchedAt: number;
  listeningAt: number | null;
  exitedAt: number | null;
  /** The machine's load as it was launched and as it listened. */
  startLoad: Load;
  listenLoad: Load | null;
  /** The machine's processes, taken as its failed node check's line arrived; null where no such line came. */
  processes: Promise<ProcessList> | null;
  /** Its node check, read from its status as it began to listen, where the check failed; null otherwise. */
  verdictsAtStart: (Record<string, unknown> & { verdicts?: unknown }) | null;
  /** Whether its start's evidence has been printed. */
  evidencePrinted: boolean;
  /** The test's end of its hooks, where it was started through the tests' start file: its signer's record across its life. */
  hooks: HookControl | null;
  /** How many of its lines there were when the last case ended. */
  from: number;
  /** The values it was handed that a print never carries, each with the name printed in its place. */
  withheld: Array<[string, string]>;
}

const started: Started[] = [];

/** The machine's processes at one moment, by image name, process id and memory alone, with the times that place it. */
interface ProcessList {
  /** When the failed node check's line reached this test process, when the list was asked for, and when it was answered. */
  verdictAt: number;
  askedAt: number;
  answeredAt: number;
  rows: Array<{ image: string; pid: string; memory: string }> | null;
  /** Why there are no rows, where there are none. */
  note: string | null;
}

/**
 * The machine's processes, by image name, process id and memory: on Windows `tasklist /FO CSV /NH`, whose session's
 * name and number are left out; elsewhere `ps` with the same three fields. Never a command line, a window title or a
 * user name, since another program's arguments can carry its key while it runs. Taken only where a start's node check
 * failed, so that a start that passes makes no request and runs no command it did not before.
 */
function processesNow(verdictAt: number): Promise<ProcessList> {
  const askedAt = Date.now();
  const windows = process.platform === 'win32';
  const [file, args] = windows ? ['tasklist', ['/FO', 'CSV', '/NH']] : ['ps', ['-e', '-o', 'pid=,rss=,comm=']];
  return new Promise((resolve) =>
    execFile(file, args, { timeout: 10_000, encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1_048_576 }, (err, out) => {
      const answeredAt = Date.now();
      if (err !== null) return resolve({ verdictAt, askedAt, answeredAt, rows: null, note: `not taken (${err.name})` });
      const rows = out.split(/\r?\n/).flatMap((l) => {
        if (windows) {
          const w = /^"([^"]*)","(\d+)","[^"]*","[^"]*","([^"]*)"$/.exec(l.trim());
          return w === null ? [] : [{ image: w[1] as string, pid: w[2] as string, memory: w[3] as string }];
        }
        const w = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(l);
        // A name that is a path (as on macOS) is cut to its last part: a path can carry a user's name.
        const name = w === null ? '' : (w[3] as string).trim();
        return w === null ? [] : [{ image: process.platform === 'darwin' ? (name.split('/').pop() ?? name) : name, pid: w[1] as string, memory: `${w[2] as string} K` }];
      });
      resolve({ verdictAt, askedAt, answeredAt, rows, note: rows.length === 0 ? 'taken, but no row of it was read' : null });
    }),
  );
}

/** Whether a courier's node check failed at its start, by its own line. */
function startFailed(s: Started): boolean {
  return s.lines.some((l) => CHECK_FAILED.test(l));
}

/** The head and the tools' versions, read once for this test process: never a path, an address or a setting's value. */
let tools: Promise<string> | null = null;
function toolsOnce(): Promise<string> {
  tools ??= (async () => {
    const run = (file: string, args: string[]) =>
      new Promise<string>((resolve) => execFile(file, args, { cwd: ROOT, timeout: 10_000, encoding: 'utf8' }, (err, out) => resolve(err === null ? out.trim() : `not read (${err.name})`)));
    const pkg = (name: string) => {
      try {
        return (JSON.parse(readFileSync(new URL(`node_modules/${name}/package.json`, ROOT), 'utf8')) as { version?: string }).version ?? 'no version';
      } catch {
        return 'not read';
      }
    };
    const head = await run('git', ['--no-optional-locks', 'rev-parse', 'HEAD']);
    const changed = await run('git', ['--no-optional-locks', 'status', '--porcelain']);
    const anvil = (await run('anvil', ['--version'])).split(/\r?\n/).join('; ');
    const tree = changed.startsWith('not read') ? changed : changed === '' ? 'the tree clean' : `${changed.split(/\r?\n/).length} paths changed in the tree`;
    return `head ${head}, ${tree}; node ${process.version}; ${anvil}; tsx ${pkg('tsx')}, viem ${pkg('viem')}, pg ${pkg('pg')}`;
  })();
  return tools;
}

/** Of one courier's lines in one case, at most the first so many and the last so many are printed. */
const PRINT_FIRST = 40;
const PRINT_LAST = 160;
/** A longer line is cut, saying so. */
const PRINT_WIDTH = 2_000;

/** When the case before this one ended: the window of a failed case's print starts there. */
let caseFrom = Date.now();

// At each case's end (tests/support/journal.ts): where the case failed, or a final block it held changed, the print of
// its couriers, their records and the proxies' journals; the evidence of each start whose node check failed and is not
// yet printed, whether the case failed or not; and the marks the next case's print starts from.
atCaseEnd(async (failed, t) => {
  const ends = started.map((s) => s.lines.length);
  const now = Date.now();
  try {
    const say = (m: string) => t.diagnostic?.(m);
    if (failed) await printSince(say, now);
    for (const s of started) if (!s.evidencePrinted && startFailed(s)) await printStartEvidence(say, s);
  } catch (err) {
    try {
      t.diagnostic?.(`the couriers' print failed (${err instanceof Error ? err.name : typeof err}); the case's own failure stands`);
    } catch {
      // Nothing more is said.
    }
  } finally {
    started.forEach((s, i) => {
      s.from = ends[i] ?? s.lines.length;
    });
    caseFrom = Date.now();
  }
});

/** The print of a failed case, or of a close that fails: each courier's lines since the case before ended and its status, their records, and the proxies' journals. */
async function printSince(say: (message: string) => void, now: number): Promise<void> {
  const databases = new Set<string>();
  for (const s of started) {
    if ((await printCourier(say, s)) && s.databaseUrl !== undefined) databases.add(s.databaseUrl);
  }
  for (const url of databases) await printRecords(say, url, caseFrom, started.find((s) => s.databaseUrl === url)?.withheld ?? []);
  await printJournals(say, caseFrom, now);
}

/**
 * The print a file's close makes where its sends do not match its records, before its database is dropped and while
 * the proxies' journals still stand: as a failed case's, since the last case ended, with each start's evidence not yet
 * printed. Its lines go to the run's output, as the close's own lines do. It fails nothing.
 */
export async function printAtClose(): Promise<void> {
  const say = (m: string) => console.log(`# ${m}`);
  try {
    await printSince(say, Date.now());
    for (const s of started) if (!s.evidencePrinted && startFailed(s)) await printStartEvidence(say, s);
  } catch (err) {
    say(`the close's print failed (${err instanceof Error ? err.name : typeof err}); the close's own failure stands`);
  }
}

/** One courier's print for a failed case: its lines since the case before ended, and its status while it runs. Says whether it printed. */
async function printCourier(say: (message: string) => void, s: Started): Promise<boolean> {
  const running = s.child.exitCode === null && s.child.signalCode === null;
  const from = s.from <= s.lines.length ? s.from : 0;
  const end = s.lines.length;
  if (end === from && !running) return false;
  const state = running ? 'running' : `exited (${s.child.signalCode ?? s.child.exitCode})`;
  say(`the courier ${s.number} (${s.entry}, process ${s.child.pid ?? 'without an id'}, ${state}): ${end - from} line${end - from === 1 ? '' : 's'} since the case before this one ended`);
  const cut = end - from > PRINT_FIRST + PRINT_LAST;
  const headEnd = cut ? from + PRINT_FIRST : end;
  const tailStart = cut ? end - PRINT_LAST : end;
  const show = (i: number) => say(`  ${clock(s.times[i])} ${printable(s.lines[i] ?? '', s.withheld)}`);
  for (let i = from; i < headEnd; i += 1) show(i);
  if (cut) say(`  … ${tailStart - headEnd} lines left out …`);
  for (let i = tailStart; i < end; i += 1) show(i);
  if (running && s.url !== null) {
    const status = await statusOf(s.url);
    say(`the courier ${s.number}'s status: ${printable(status.text, s.withheld)}`);
    if (status.shutLines.length > 0) say(`the courier ${s.number}'s lane shut by: ${printable(await linesOf(s.databaseUrl, status.shutLines), s.withheld)}`);
    if (status.node !== null && status.node.usable === false && !s.evidencePrinted) {
      s.verdictsAtStart ??= status.node;
      await printStartEvidence(say, s);
    }
  }
  return true;
}

/** A start's node check whole, as read from its status: every part with its verdict, the passing ones too. */
function printVerdicts(say: (message: string) => void, s: Started, node: Record<string, unknown> & { verdicts?: unknown }): void {
  const part = (v: unknown) => (typeof v === 'object' && v !== null ? `${(v as { ok?: unknown }).ok === true ? 'passed' : 'FAILED'}: ${String((v as { saw?: unknown }).saw)}` : String(v));
  say(`the courier ${s.number}'s node check, whole: usable ${String(node.usable)}; made at ${String(node.checkedAt)}; latest ${JSON.stringify(node.latest)}; back ${JSON.stringify(node.back)}`);
  for (const v of Array.isArray(node.verdicts) ? (node.verdicts as Array<Record<string, unknown>>) : []) {
    say(`  ${String(v.request)}: at latest ${part(v.atLatest)}; at the block back ${part(v.atBlockBack)}; at the unknown hash ${part(v.atUnknownHash)}`);
  }
  for (const name of ['relaySenderSlot', 'overrideTaken', 'timedCall', 'finalized', 'baseFee', 'tip', 'trace']) say(`  ${name}: ${part(node[name])}`);
}

/** A load's two ends as one line: the busy share of all the cores together over the window (not each core's), the free memory at each end, and this process's own event-loop delay. */
function loadLine(a: Load, b: Load | null): string {
  if (b === null) return `at its launch, ${clock(a.at)}: ${a.freeMb} MB free of ${a.totalMb} MB, ${a.cores} cores; no reading at its end`;
  const busy = b.total > a.total ? Math.round((1 - (b.idle - a.idle) / (b.total - a.total)) * 100) : null;
  return (
    `from its launch at ${clock(a.at)} to ${clock(b.at)} (${b.at - a.at} ms): the ${a.cores} cores together busy ${busy === null ? 'an unread share' : `${busy}%`} of the time; ` +
    `${a.freeMb} MB free at the launch and ${b.freeMb} MB at the end, of ${a.totalMb} MB; this test process's event loop delayed at most ${b.loopMaxMs === null ? 'an unmeasured time' : `${b.loopMaxMs} ms`}`
  );
}

/**
 * How a failed start's print is read, word for word as its readers hold it: what a test-side decode attributes, and what
 * bounds the moment a new block became latest. Printed with each failed start's evidence, after its first line.
 */
const READING = [
  'Replacement attribution words: "An agreeing test-side decode attributes a courier comparison defect only for the same failing probe, with its captured header/request and failed comparator identified—not merely because `usable:false`. A differing decode shows disagreement on the courier-facing path; validate request construction/header association before exonerating the courier. Node-versus-proxy attribution stays open. Malformed replies, timeouts and missing captures stay separate/unresolved."',
  'Clock/window words: "Proxy arrival/answer times are observation bounds, not the courier\'s clock or an exact node sample. An old-head reply may be in flight when latest changes: its answer-arrival is not a safe lower bound. Use the corresponding latest-request start conservatively, up to receipt of the new-head announcement, or a causally identified rig-mine interval; label missing bounds."',
];

/**
 * A start whose node check failed, its evidence printed whole, once: the tools and the head, the load, its verdicts,
 * every request of its start through each proxy with the check's two headers and each multicall's probes beside the
 * header named, the rig's actions and the chain's new heads on the same clock, and each life's count on its database.
 */
async function printStartEvidence(say: (message: string) => void, s: Started): Promise<void> {
  s.evidencePrinted = true;
  const to = s.listeningAt ?? s.exitedAt ?? Date.now();
  say(`the courier ${s.number}'s node check failed at its start, from ${clock(s.launchedAt)} to ${clock(to)}: its evidence, as the start made it (tests/support/courier.ts)`);
  for (const passage of READING) say(`  how it is read: ${passage}`);
  say(`  the tools: ${await toolsOnce()}; the database server ${await serverVersion(s.databaseUrl)}`);
  say(`  the load: ${loadLine(s.startLoad, s.listenLoad)}`);
  await printProcesses((m) => say(`  ${m}`), s);
  if (s.verdictsAtStart === null) say(`  its verdicts: not read (its status was not read while it ran)`);
  else printVerdicts((m) => say(`  ${m}`), s, s.verdictsAtStart);
  const latest = s.verdictsAtStart?.latest as { hash?: string } | null | undefined;
  const back = s.verdictsAtStart?.back as { hash?: string } | null | undefined;
  for (const j of allJournals()) {
    const made = j.entries.filter((e) => e.arrivedAt >= s.launchedAt && e.arrivedAt <= to);
    if (made.length === 0) continue;
    say(`  the requests of its start through ${j.label}: ${made.length}, each with its block reference as it carried it, and the times it arrived at the proxy and the proxy answered it (bounds of what the proxy saw, not the courier's own clock)`);
    for (const e of made.slice(0, 160)) say(`    ${entryLine(e)}`);
    if (made.length > 160) say(`    … ${made.length - 160} more left out …`);
    const whole = (hash: string | undefined) => {
      const e = hash === undefined ? undefined : made.find((x) => x.header !== null && x.header.hash === hash.toLowerCase());
      return e?.header == null ? 'not in the journal of its start' : `block ${e.header.number} ${e.header.hash} time ${e.header.time} parent ${e.header.parent}`;
    };
    say(`  the check's two headers, as answered: latest ${whole(latest?.hash)}; the block back ${whole(back?.hash)}`);
  }
  for (const r of allRigTimelines()) {
    const from = s.launchedAt - 10_000;
    const mode = [...r.actions].reverse().find((a) => a.at < from && /^evm_(setIntervalMining|setAutomine)/.test(a.what));
    const actions = r.actions.filter((a) => a.at >= from && a.at <= to + 1_000);
    const heads = r.heads.filter((h) => h.at >= s.launchedAt && h.at <= to + 1_000);
    if (actions.length === 0 && heads.length === 0 && r.closed) continue;
    say(`  ${r.label}, from ten seconds before the start to a second after it: the mining set last before that by ${mode === undefined ? 'nothing the rig kept' : `${mode.what}, at ${clock(mode.at)}`}; ${actions.length} action${actions.length === 1 ? '' : 's'}`);
    for (const a of actions) say(`    ${clock(a.at)} to ${a.done === null ? 'not done' : clock(a.done)} ${printable(a.what, [])}${a.answer === null ? '' : `: ${printable(a.answer, [])}`}`);
    if (r.headsUnwatched !== null) say(`    the chain's new heads not watched: ${r.headsUnwatched}`);
    else say(`    the chain's new heads as it announced them in the start (an announcement not seen is no proof that no head changed): ${heads.length === 0 ? 'none announced' : heads.map((h) => `${clock(h.at)} block ${h.number} ${h.hash} time ${h.time} parent ${h.parent}`).join('; ')}`);
  }
  if (s.databaseUrl !== undefined) await census(say, s.databaseUrl, s);
}

/** The machine's processes at a failed start, one a line, with how long after the check's failed line they were taken. */
async function printProcesses(say: (message: string) => void, s: Started): Promise<void> {
  if (s.processes === null) {
    say(`the machine's processes: not taken (no line of a failed check arrived from it)`);
    return;
  }
  const p = await s.processes;
  const when =
    `an observation after the verdict, not at it: asked for ${p.askedAt - p.verdictAt} ms after the check's failed line reached this test process (at ${clock(p.verdictAt)}), ` +
    `and answered ${p.answeredAt - p.askedAt} ms after that (at ${clock(p.answeredAt)})`;
  if (p.rows === null || p.rows.length === 0) {
    say(`the machine's processes: ${p.note ?? 'not read'}; ${when}`);
    return;
  }
  say(`the machine's processes, by image name, process id and memory alone, ${when}: ${p.rows.length}`);
  for (const r of p.rows) say(`  ${printable(r.image, s.withheld)} ${r.pid} ${r.memory}`);
}

/** The database server's version, by its own setting, read with a wait of 5 seconds. */
async function serverVersion(databaseUrl: string | undefined): Promise<string> {
  if (databaseUrl === undefined) return 'not read: no database';
  const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 5_000, query_timeout: 5_000 });
  try {
    await client.connect();
    return `${(await client.query<{ server_version: string }>('SHOW server_version')).rows[0]?.server_version ?? 'unknown'}`;
  } catch (err) {
    return `not read: ${err instanceof Error ? err.name : typeof err}`;
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** A life's run, by its own line as it began to listen; null where it never listened. */
const runOf = (lines: readonly string[]): string | null => {
  for (const l of lines) {
    const m = /^courier: listening on port \d+, run (\d+)/.exec(l);
    if (m !== null) return m[1] as string;
  }
  return null;
};

/** The lanes a life took, each at its epoch, by its own lines. */
const takesOf = (lines: readonly string[]): Array<{ lane: string; epoch: string }> =>
  lines.flatMap((l) => {
    const m = /^courier: lane (0x[0-9a-fA-F]{40}) taken at epoch (\d+)/.exec(l);
    return m === null ? [] : [{ lane: (m[1] as string).toLowerCase(), epoch: m[2] as string }];
  });

/**
 * Each life on one database, counted from its records and its lines while the database stands: its admissions and its
 * recorded refusals by its run's lines of events, its refusals before admission by its own lines, the Crosses made under
 * the lanes it took and their states, with the reservations those Crosses hold (not every reservation it made, which is
 * not on record, and is printed as not captured), its signatures at its signer where its hooks were open (else its
 * Crosses' signed records), and the sends of its Crosses' transactions at the proxies, with every send in its window. The
 * failing life is named, so work before the failed start is told from work after it. No count here is called complete.
 */
async function census(say: (message: string) => void, databaseUrl: string, failing: Started): Promise<void> {
  const lives = started.filter((x) => x.databaseUrl === databaseUrl);
  const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 5_000, query_timeout: 5_000 });
  const sends = allJournals().flatMap((j) => j.entries.filter((e) => e.method === 'eth_sendRawTransaction'));
  try {
    await client.connect();
    say(`  each life on its database, counted at this case's end, before the database or its processes are gone: ${lives.length}`);
    for (const life of lives) {
      const run = runOf(life.lines);
      const takes = takesOf(life.lines);
      const named = `life ${life.number}${life === failing ? ' (this start)' : ''}${run === null ? ', which never listened' : `, run ${run}`}, from ${clock(life.launchedAt)} to ${life.exitedAt === null ? 'now' : clock(life.exitedAt)}`;
      const refusedLines = life.lines.flatMap((l) => {
        const m = /^refused before admission: (\S+ \S+) (\S+)/.exec(l);
        return m === null ? [] : [`${m[1]} ${m[2]}`];
      });
      const refused = Object.entries(refusedLines.reduce<Record<string, number>>((o, k) => ((o[k] = (o[k] ?? 0) + 1), o), {}))
        .map(([k, n]) => `${n} ${k}`)
        .join(', ');
      const events = run === null ? [] : (await client.query<{ kind: string; n: string }>('SELECT kind, count(*)::text AS n FROM events WHERE run = $1 GROUP BY kind ORDER BY kind', [run])).rows;
      const kinds = Object.fromEntries(events.map((e) => [e.kind, Number(e.n)]));
      const crosses =
        takes.length === 0
          ? []
          : (
              await client.query<{ state: string; tx_hash: string | null; hand_offs: number; reservation: string | null }>(
                'SELECT state, tx_hash, hand_offs, reservation::text AS reservation FROM crosses WHERE (lane, epoch::text) IN (SELECT * FROM unnest($1::text[], $2::text[])) ORDER BY crosses.reservation',
                [takes.map((t) => t.lane), takes.map((t) => t.epoch)],
              )
            ).rows;
      const states = Object.entries(crosses.reduce<Record<string, number>>((o, c) => ((o[c.state] = (o[c.state] ?? 0) + 1), o), {}))
        .map(([k, n]) => `${n} ${k}`)
        .join(', ');
      const hashes = new Set(crosses.map((c) => c.tx_hash?.toLowerCase()).filter((h): h is string => typeof h === 'string'));
      const own = sends.filter((e) => e.tx !== null && hashes.has(e.tx)).length;
      const inWindow = sends.filter((e) => e.arrivedAt >= life.launchedAt && e.arrivedAt <= (life.exitedAt ?? Date.now())).length;
      const signatures = life.hooks !== null ? `${life.hooks.signed.length} at its signer` : `${hashes.size} by its Crosses' signed records (its signer not open to the test: not every attempt of it)`;
      // A reservation precedes its Cross. The courier keeps only a lane's current reservation and writes no line per
      // reservation, and its refusal lines do not carry one: so a life's reservations are not all on record, and only
      // those its Crosses hold are printed, as those.
      const held = crosses.map((c) => c.reservation).filter((r): r is string => r !== null);
      const reservations =
        `the reservation numbers its Crosses hold, those only: ${held.length === 0 ? 'none, as it made no Cross' : held.join(', ')}; ` +
        `every reservation it made: not captured, because the courier keeps only a lane's current reservation and writes no line per reservation, and its refusal lines do not carry one`;
      say(
        `    ${named}: admitted ${kinds['order received'] ?? 0}; refused on record ${(kinds['order refused'] ?? 0) + (kinds['bet refused'] ?? 0)}; refused before admission ${refusedLines.length}${refused === '' ? '' : ` (${refused})`}; ` +
          `lanes taken ${takes.length === 0 ? 'none' : takes.map((t) => `${t.lane} at epoch ${t.epoch}`).join(', ')}; ${reservations}; Crosses made under them ${crosses.length}${states === '' ? '' : ` (${states})`}, recorded hand-offs ${crosses.reduce((n, c) => n + c.hand_offs, 0)}; ` +
          `signatures ${signatures}; sends of its Crosses' transactions at the proxies ${own}; sends of any transaction while it lived ${inWindow}`,
      );
    }
  } catch (err) {
    say(`  each life on its database: not counted (${err instanceof Error ? err.name : typeof err})`);
  } finally {
    await client.end().catch(() => undefined);
  }
}

/**
 * One request of a journal, as printed: its number, times, method, the block reference exactly as it carried it (or the
 * block or transaction it named), the call it made, how it was answered and what its answer said; and, for a multicall
 * whose probes were read, the probes beside the header its reference names.
 */
function entryLine(e: JournalEntry): string {
  const at = e.ref !== null ? ` at ${e.ref}` : e.named !== null ? ` at ${e.named}` : e.tx !== null ? ` of ${e.tx}` : '';
  const call = e.call === null ? '' : ` (${e.call})`;
  let probe = '';
  if (e.probe !== undefined) {
    const p = 'undecoded' in e.probe ? `not decoded: ${e.probe.undecoded}` : `block ${e.probe.number} time ${e.probe.time} parent ${e.probe.parent}`;
    const h = e.against?.header ?? null;
    const named = h === null ? 'no header of that hash in the journal' : `block ${h.number} time ${h.time} parent ${h.parent}`;
    probe = `; its probes: ${p}; the header its reference names: ${named}${e.against?.differs === true ? '; THEY DIFFER' : e.against?.differs === false ? '; they agree' : ''}`;
  }
  return printable(`#${e.n} ${clock(e.arrivedAt)} to ${e.answeredAt === null ? 'not answered' : clock(e.answeredAt)} ${e.method}${at}${call}: ${e.how}${e.answer === null ? '' : `, ${e.answer}`}${probe}`, []);
}

/** The reads a failed case prints from each journal, in order: the key's count, a block's header, and a receipt. */
const READS = new Set(['eth_getTransactionCount', 'eth_getBlockByNumber', 'eth_getBlockByHash', 'eth_getTransactionReceipt']);

/** Each proxy's journal in the case's window: its rule changes, with any request that crossed one, and the courier's reads. */
async function printJournals(say: (message: string) => void, from: number, to: number): Promise<void> {
  for (const j of allJournals()) {
    const changes = j.rules.filter((r) => r.at >= from && r.at <= to);
    const reads = j.entries.filter((e) => e.arrivedAt >= from && e.arrivedAt <= to && READS.has(e.method));
    if (changes.length === 0 && reads.length === 0) continue;
    say(`${j.label}: ${changes.length} change${changes.length === 1 ? '' : 's'} of its rules and ${reads.length} read${reads.length === 1 ? '' : 's'} of a count, a header or a receipt in the case`);
    for (const r of changes) {
      const held = r.finalNumber === undefined ? '' : `; block ${r.finalNumber}'s hash on the chain now: ${(await j.blockHash(r.finalNumber)) ?? 'not read'}`;
      say(printable(`  ${clock(r.at)} the rule changed: ${r.what}${held}`, []));
      for (const e of j.entries.filter((x) => x.arrivedAt < r.at && (x.answeredAt === null || x.answeredAt > r.at))) say(`    crossed it: ${entryLine(e)}`);
    }
    const cut = reads.length > PRINT_FIRST + PRINT_LAST;
    const shown = cut ? [...reads.slice(0, PRINT_FIRST), null, ...reads.slice(reads.length - PRINT_LAST)] : reads;
    for (const e of shown) say(e === null ? `  … ${reads.length - PRINT_FIRST - PRINT_LAST} reads left out …` : `  ${entryLine(e)}`);
  }
}

/** From a courier's database: each lane's row, and each Cross made since `from` or open or held in a lane, with the nonce proof its send recorded. */
async function printRecords(say: (message: string) => void, databaseUrl: string, from: number, withheld: Array<[string, string]>): Promise<void> {
  const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 5_000, query_timeout: 5_000 });
  try {
    await client.connect();
    const lanes = await client.query(
      `SELECT sender, epoch::text AS epoch, owner_run::text AS owner_run, held_bet, reservation::text AS reservation, open_cross, reserved_at, shut_line::text AS shut_line,
              verified_nonce_to::text AS verified_nonce_to, verified_block_number::text AS verified_block_number, verified_block_hash
       FROM lanes ORDER BY sender`,
    );
    for (const r of lanes.rows) say(printable(`the lane, from the courier's database: ${JSON.stringify(r)}`, withheld));
    const crosses = await client.query(
      `SELECT bet_hash, lane, epoch::text AS epoch, reservation::text AS reservation, state, nonce::text AS nonce, tx_hash, hand_offs, node_answer,
              block_number::text AS pre_check_block, block_hash AS pre_check_hash, checked -> 'send' -> 'nonce' AS nonce_proof,
              receipt_block_number::text AS receipt_block, receipt_block_hash, final_block_number::text AS final_block, final_block_hash, not_sent_reason, created_at
       FROM crosses
       WHERE created_at >= to_timestamp($1::double precision / 1000)
          OR bet_hash IN (SELECT open_cross FROM lanes WHERE open_cross IS NOT NULL UNION SELECT held_bet FROM lanes WHERE held_bet IS NOT NULL)
       ORDER BY created_at LIMIT 10`,
      [from],
    );
    for (const r of crosses.rows) say(printable(`a Cross, from the courier's database: ${JSON.stringify(r)}`, withheld));
    if (crosses.rows.length === 0) say("no Cross was made in the case, and none is open or held in a lane, by the courier's database");
  } catch (err) {
    say(`the courier's database not read: ${err instanceof Error ? err.name : typeof err}`);
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** The time a line arrived, UTC, to the millisecond. */
function clock(ms: number | undefined): string {
  return ms === undefined ? '--:--:--.---' : new Date(ms).toISOString().slice(11, 23);
}

/** A courier's key settings, as the print withholds them: only values long enough not to be found by chance. */
function withheldOf(env: Record<string, string | undefined>): Array<[string, string]> {
  const named: Array<[string, string | undefined]> = [
    ['the keystore', env.COURIER_KEYSTORE_JSON],
    ['the keystore password', env.COURIER_KEYSTORE_PASSWORD],
  ];
  return named.filter((n): n is [string, string] => typeof n[1] === 'string' && n[1].length >= 8);
}

/**
 * A line as printed. CI's log is public: a value the courier was handed for its key never goes into it, nor a URL's
 * user and password, though no line of the courier's is known to carry either.
 */
function printable(line: string, withheld: Array<[string, string]>): string {
  let out = line;
  for (const [name, value] of withheld) out = out.split(value).join(`<${name}>`);
  out = out.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1<user and password>@');
  return out.length > PRINT_WIDTH ? `${out.slice(0, PRINT_WIDTH)} … (${out.length - PRINT_WIDTH} characters cut)` : out;
}

/** What the print reads of the status: the node check, and the lane. */
interface StatusRead {
  node?: (Record<string, unknown> & { verdicts?: unknown }) | null;
  sender?: { lane?: unknown; lanes?: unknown; restoreHold?: unknown };
}

/**
 * The status address, read once with a wait of 5 seconds: the node check's parts that did not pass, and the lane; and
 * the numbers of the lines that shut a lane, or the database, where any did.
 */
async function statusOf(url: string): Promise<{ text: string; shutLines: number[]; node: (Record<string, unknown> & { verdicts?: unknown }) | null }> {
  let answered: number | null = null;
  try {
    const res = await fetch(`${url}/v1/status`, { signal: AbortSignal.timeout(5_000) });
    answered = res.status;
    const text = await res.text();
    let body: StatusRead;
    try {
      body = JSON.parse(text) as StatusRead;
    } catch {
      return { text: `answered ${answered}, not as JSON: ${text.slice(0, 300)}`, shutLines: [], node: null };
    }
    const lineOf = (v: unknown): number | null => {
      const line = typeof v === 'object' && v !== null ? (v as { line?: unknown }).line : undefined;
      return typeof line === 'number' && Number.isSafeInteger(line) ? line : null;
    };
    const lanesRead = body.sender?.lanes;
    const lanes = Array.isArray(lanesRead) ? (lanesRead as unknown[]) : [];
    const shutLines = [...new Set([...lanes.map((l) => lineOf(typeof l === 'object' && l !== null ? (l as { shut?: unknown }).shut : null)), lineOf(body.sender?.restoreHold)])].filter((n): n is number => n !== null);
    const node = body.node ?? null;
    const notOk = (v: unknown): boolean => typeof v === 'object' && v !== null && (v as { ok?: unknown }).ok === false;
    const nodeCheck =
      node === null
        ? null
        : {
            usable: node.usable,
            checkedAt: node.checkedAt,
            latest: node.latest,
            back: node.back,
            failing: {
              ...Object.fromEntries(Object.entries(node).filter(([, v]) => notOk(v))),
              verdicts: (Array.isArray(node.verdicts) ? (node.verdicts as unknown[]) : []).filter((v) => typeof v === 'object' && v !== null && Object.values(v as Record<string, unknown>).some(notOk)),
            },
          };
    return { text: JSON.stringify({ answered, nodeCheck, lane: body.sender?.lane ?? null, lanes: body.sender?.lanes ?? null, restoreHold: body.sender?.restoreHold ?? null }), shutLines, node };
  } catch (err) {
    return { text: `not read${answered === null ? '' : ` (answered ${answered})`}: ${err instanceof Error ? err.name : typeof err}`, shutLines: [], node: null };
  }
}

/** The lines of these numbers, read whole from the courier's database with a wait of 5 seconds: when, what, why, and their facts. */
async function linesOf(databaseUrl: string | undefined, numbers: number[]): Promise<string> {
  if (databaseUrl === undefined) return 'not read: the courier was given no database';
  const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 5_000, query_timeout: 5_000 });
  try {
    await client.connect();
    // Ordered by the column itself, a number: the text output has a name of its own, so the order is never by text.
    const { rows } = await client.query<{ line: string; at: Date; kind: string; reason: string | null; facts: unknown }>(
      'SELECT number::text AS line, at, kind, reason, facts FROM events WHERE number = ANY($1::bigint[]) ORDER BY number',
      [numbers],
    );
    return JSON.stringify(rows.map((r) => ({ line: Number(r.line), at: r.at.toISOString(), kind: r.kind, reason: r.reason, facts: r.facts })));
  } catch (err) {
    return `not read: ${err instanceof Error ? err.name : typeof err}`;
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** The test's end of the hooks' channel. */
function control(child: ChildProcess, lines: () => readonly string[]): HookControl {
  let id = 0;
  const acks = new Map<number, { resolve: () => void; reject: (err: Error) => void }>();
  const helds: Held[] = [];
  const pointsReached: HookControl['pointsReached'] = [];
  const waiters: Array<{ point: HoldPoint | undefined; resolve: (h: Held) => void; reject: (err: Error) => void }> = [];
  const observed: HookControl['observed'] = [];
  const signed: Hex[] = [];
  const attempts: HookControl['attempts'] = [];
  const tampered: HookControl['tampered'] = [];
  // A courier that exits while the test waits on it fails the wait at once, saying how it exited and its last lines:
  // a hold it can no longer reach, or an acknowledgement it can no longer send, is never waited for.
  let gone: Error | null = null;
  child.once('exit', (code, signal) => {
    const err = new Error(`the courier exited (${signal ?? code}) while the test waited on it; its last lines: ${lines().slice(-8).join(' | ')}`);
    gone = err;
    for (const w of waiters.splice(0)) w.reject(err);
    for (const a of acks.values()) a.reject(err);
    acks.clear();
  });
  child.on('message', (raw: unknown) => {
    const m = raw as {
      type: string;
      id?: number;
      held?: number;
      point?: HoldPoint;
      bet?: Hex | null;
      what?: 'candidates' | 'walk input';
      hashes?: string[];
      raw?: Hex;
      sealed?: HookControl['attempts'][number]['sealed'];
      how?: string;
      result?: string;
    };
    if (m.type === 'signed' && m.raw !== undefined) {
      signed.push(m.raw);
      attempts.push({ raw: m.raw, sealed: m.sealed ?? null });
    } else if (m.type === 'tampered') {
      tampered.push({ how: m.how ?? '', result: m.result ?? '' });
    } else if (m.type === 'ack' && m.id !== undefined) {
      acks.get(m.id)?.resolve();
      acks.delete(m.id);
    } else if (m.type === 'held') {
      const h: Held = { held: m.held as number, point: m.point as HoldPoint, bet: m.bet ?? null };
      const w = waiters.findIndex((x) => x.point === undefined || x.point === h.point);
      if (w >= 0) waiters.splice(w, 1)[0]?.resolve(h);
      else helds.push(h);
    } else if (m.type === 'reached') {
      pointsReached.push({ point: m.point as HoldPoint, bet: m.bet ?? null });
    } else if (m.type === 'observe') {
      observed.push({ what: m.what as 'candidates' | 'walk input', hashes: m.hashes ?? [] });
    }
  });
  const ask = (m: Record<string, unknown>) =>
    new Promise<void>((resolve, reject) => {
      if (gone !== null) return reject(gone);
      const n = ++id;
      acks.set(n, { resolve, reject });
      child.send({ ...m, id: n }, (err) => {
        if (err !== null) {
          acks.delete(n);
          reject(err);
        }
      });
    });
  return {
    arm: (point, times = 1) => ask({ type: 'arm', point, times }),
    disarm: (point) => ask({ type: 'disarm', point }),
    pointsReached,
    reached(point) {
      const i = helds.findIndex((h) => point === undefined || h.point === point);
      if (i >= 0) return Promise.resolve(helds.splice(i, 1)[0] as Held);
      if (gone !== null) return Promise.reject(gone);
      return new Promise<Held>((resolve, reject) => waiters.push({ point, resolve, reject }));
    },
    go: (held) => ask({ type: 'go', held: held.held }),
    fault: (f) =>
      ask({
        type: 'fault',
        ...(f.skewPull === undefined ? {} : { skewPull: Object.fromEntries(Object.entries(f.skewPull).map(([k, v]) => [k, v.toString()])) }),
        ...(f.listAsLive === undefined ? {} : { listAsLive: f.listAsLive }),
        ...(f.transactionGasCap === undefined ? {} : { transactionGasCap: f.transactionGasCap === null ? null : f.transactionGasCap.toString() }),
        ...(f.unhashBeforeSeal === undefined ? {} : { unhashBeforeSeal: f.unhashBeforeSeal }),
        ...(f.signer === undefined
          ? {}
          : {
              signer: {
                ...(f.signer.substitute === undefined ? {} : { substitute: f.signer.substitute }),
                ...(f.signer.tamper === undefined ? {} : { tamper: f.signer.tamper }),
                ...(f.signer.envelope === undefined
                  ? {}
                  : { envelope: f.signer.envelope === null ? null : { ...(f.signer.envelope.to === undefined ? {} : { to: f.signer.envelope.to }), ...(f.signer.envelope.value === undefined ? {} : { value: f.signer.envelope.value.toString() }), ...(f.signer.envelope.data === undefined ? {} : { data: f.signer.envelope.data }) } }),
              },
            }),
      }),
    observed,
    signed,
    attempts,
    tampered,
  };
}

export class CourierDidNotStart extends Error {
  constructor(
    readonly line: string,
    readonly lines: string[],
  ) {
    super(line);
    this.name = 'CourierDidNotStart';
  }
}

/** GET a path on the courier, from this machine. */
export async function get(url: string, path: string, headers: Record<string, string> = {}): Promise<{ status: number; body: Record<string, unknown>; headers: Headers }> {
  const res = await fetch(`${url}${path}`, { headers });
  const text = await res.text();
  return { status: res.status, body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>), headers: res.headers };
}
