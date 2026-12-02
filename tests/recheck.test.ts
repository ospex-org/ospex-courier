import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import pg from 'pg';
import { MULTICALL_ADDRESS } from '../courier/chain/abi';
import { nodeFailures, UNKNOWN_HASH, type NodeCheck, type Outcome } from '../courier/chain/node';
import { createNodeGate, RECHECK, recheckDelayMs, type NodeGate, type RecheckStatus } from '../courier/chain/recheck';
import { postOrder as doorPost, type DoorDeps } from '../courier/orders/door';
import { closeEach } from './support/close';
import { get, startHookedCourier, type HookControl } from './support/courier';
import { namedWitnesses } from './support/named';
import { orderOn, postOrder, wire, type Answer, type Order } from './support/orders';
import { startStack, type Stack } from './support/stack';

// The node's recheck: a start check that failed is made again by itself, whole,
// one attempt at a time, on its schedule, and the node's gate opens on one
// complete pass and on nothing else. The gate's own cases run first, on a gate
// given a check the case writes, with no stack. Then the courier's, on a stack
// whose courier is started again for each case through the tests' start file,
// on a short schedule, with the proxy failing the start check: the door, the
// status, the bet after a pass, a bet left waiting by the take, and the holds a
// pass does not lift. The restore's hold is last: its line cannot be taken back.

/** The timers' own functions, kept before any case wraps them: a case's waits are never counted as the gate's. */
const realSetTimeout = globalThis.setTimeout;
const pause = (ms: number) => new Promise<void>((resolve) => realSetTimeout(resolve, ms));

/** The value once `done` holds, or the last one read when `ms` passes first: a wait that never fails by itself. */
async function settled<T>(read: () => Promise<T>, done: (v: T) => boolean, ms: number): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (done(v) || Date.now() > end) return v;
    await pause(25);
  }
}

/** The value once `done` holds; a case fails here, naming what it waited for, when `ms` passes first. */
async function until<T>(read: () => Promise<T>, done: (v: T) => boolean, ms: number, what: string): Promise<T> {
  const v = await settled(read, done, ms);
  if (!done(v)) assert.fail(`${what}: not within ${ms} ms; last ${JSON.stringify(v)}`);
  return v;
}

const OK: Outcome = { ok: true, saw: 'answered as expected' };
const REFUSED: Outcome = { ok: false, saw: 'refused (-32000)' };
const ESTIMATE = 'eth_estimateGas from the sender to the relay';

/** A check the case writes: usable, or failing its estimate at the latest; at this block. */
function aCheck(usable: boolean, block = 100): NodeCheck {
  return {
    checkedAt: new Date(0).toISOString(),
    latest: { number: String(block), hash: `0x${'11'.repeat(32)}` },
    back: { number: String(block - 50), hash: `0x${'22'.repeat(32)}` },
    verdicts: [{ request: ESTIMATE, atLatest: usable ? OK : REFUSED, atBlockBack: OK, atUnknownHash: OK }],
    relaySenderSlot: OK,
    overrideTaken: OK,
    timedCall: OK,
    finalized: OK,
    baseFee: OK,
    tip: OK,
    trace: { ...OK, tried: false },
    usable,
  };
}

const SHORT = { firstMs: 20, capMs: 160 };

/**
 * The timers the gate's own module sets, counted from here: made and neither run nor cleared. Only a timer made from
 * courier/chain/recheck.ts is counted, by the stack where it was made, so no other timer of this process is.
 */
function watchTimers(): { pending: () => number; restore: () => void } {
  const realClear = globalThis.clearTimeout;
  const before = globalThis.setTimeout;
  const live = new Set<unknown>();
  const wrapped = (fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const mine = /courier[\\/]chain[\\/]recheck\.ts/.test(new Error().stack ?? '');
    const t = before(() => {
      live.delete(t);
      fn(...args);
    }, ms);
    if (mine) live.add(t);
    return t;
  };
  globalThis.setTimeout = wrapped as unknown as typeof globalThis.setTimeout;
  globalThis.clearTimeout = ((t: Parameters<typeof clearTimeout>[0]) => {
    live.delete(t);
    realClear(t);
  }) as typeof globalThis.clearTimeout;
  return {
    pending: () => live.size,
    restore: () => {
      globalThis.setTimeout = before;
      globalThis.clearTimeout = realClear;
    },
  };
}

/** An order through the door function itself, with the gate's verdict as its node: a take whose market contract is none of the set's. */
async function throughTheDoor(gate: NodeGate): Promise<{ status: number; body: Record<string, unknown> }> {
  const set = { moneyline: `0x${'00'.repeat(19)}a1`, spread: `0x${'00'.repeat(19)}a2`, total: `0x${'00'.repeat(19)}a3` };
  const deps = { node: gate.verdict, set, counters: { count: () => undefined }, log: () => undefined } as unknown as DoorDeps;
  const order: Order = {
    account: `0x${'00'.repeat(19)}c1`,
    gameId: 1n,
    scorer: `0x${'00'.repeat(19)}b1`,
    lineTicks: 0,
    positionType: 1,
    oddsTick: 196,
    riskAmount: 10_000n,
    nonce: 1n,
    expiry: 2n ** 40n,
    minFill: 0n,
  };
  return doorPost(deps, { role: 'take', order: wire(order), signature: `0x${'ab'.repeat(65)}` });
}

test('the schedule is 15 s doubling to 600 s, and 148 rechecks in a first day of checks that take no time', () => {
  // Recheck n waits recheckDelayMs(n) after the check before it ended; a check that takes no time puts recheck n at the
  // sum of the first n waits. The first day holds every recheck at or before 86,400 seconds.
  let firstDay = 0;
  let at = 0;
  for (let n = 1; ; n += 1) {
    at += recheckDelayMs(n);
    if (at > 86_400_000) break;
    firstDay = n;
  }
  assert.equal(firstDay, 148);
  assert.deepEqual(
    Array.from({ length: 9 }, (_, i) => recheckDelayMs(i + 1) / 1000),
    [15, 30, 60, 120, 240, 480, 600, 600, 600],
  );
  assert.deepEqual(RECHECK, { firstMs: 15_000, capMs: 600_000 });
  // Six in the first 945 seconds, then 142 at 600.
  assert.equal([1, 2, 3, 4, 5, 6].reduce((s, n) => s + recheckDelayMs(n), 0), 945_000);
});

test('one check at a time: a check held unresolved past its backoff starts no second check', async () => {
  let calls = 0;
  let active = 0;
  let maxActive = 0;
  const releases: Array<(c: NodeCheck) => void> = [];
  const check = () => {
    calls += 1;
    active += 1;
    maxActive = Math.max(maxActive, active);
    return new Promise<NodeCheck>((resolve) => {
      releases.push((c) => {
        active -= 1;
        resolve(c);
      });
    });
  };
  const gate = createNodeGate(aCheck(false), { check, now: () => new Date(), log: () => undefined, schedule: SHORT });
  try {
    await until(async () => calls, (n) => n >= 1, 2_000, 'the first recheck');
    // Held well past the next waits of 40, 80 and 160 ms.
    await pause(500);
    assert.deepEqual({ maxActive, calls }, { maxActive: 1, calls: 1 });
    assert.equal(gate.recheck().state, 'checking');
    // Settled as a failure: the next one runs after it, on the schedule, and is still the only one.
    releases[0]?.(aCheck(false));
    await until(async () => calls, (n) => n >= 2, 2_000, 'the recheck after the first settled');
    assert.deepEqual({ maxActive, calls }, { maxActive: 1, calls: 2 });
  } finally {
    gate.stop();
  }
});

test('a recheck that throws keeps the door shut, and the next one runs on the schedule', async () => {
  let clock = Date.parse('2026-12-08T09:00:01.180Z');
  const lines: string[] = [];
  let calls = 0;
  const check = async (): Promise<NodeCheck> => {
    calls += 1;
    if (calls === 1) throw new TypeError('the check fell over, in words of its own');
    return aCheck(false);
  };
  const gate = createNodeGate(aCheck(false), { check, now: () => new Date(clock), log: (l) => lines.push(l), schedule: { firstMs: 30, capMs: 240 } });
  try {
    const seen = await until(async () => ({ calls, state: gate.recheck().state }), (v) => v.calls >= 1 && v.state !== 'checking', 2_000, 'the recheck that throws');
    const after = await throughTheDoor(gate);
    assert.equal(after.body.code, 'NODE_UNUSABLE');
    assert.equal(after.status, 503);
    assert.deepEqual([gate.verdict().usable, seen.state, gate.recheck().rechecks, gate.recheck().last], [false, 'waiting', 1, null]);
    // On the schedule: the second wait, 60 ms, from the moment the throw was seen.
    assert.equal(gate.recheck().nextAt, new Date(clock + 60).toISOString());
    // Its line names the thrown error by its kind, never by its words.
    assert.equal(lines[1], `courier: the node's check failed (the check: TypeError); it is checked again at ${new Date(clock + 60).toISOString()}, in 0.06 seconds`);
    assert.ok(!lines.join('\n').includes('fell over'));
    clock += 60;
    await until(async () => calls, (n) => n >= 2, 2_000, 'the recheck after the throw');
  } finally {
    gate.stop();
  }
});

test("a check whose read of the latest header failed: its line names that read, and what it saw", () => {
  const saw = 'refused (-32000)';
  const parts = { relaySenderSlot: REFUSED, overrideTaken: REFUSED, timedCall: REFUSED, finalized: REFUSED, baseFee: REFUSED, tip: REFUSED };
  const noHeader: NodeCheck = { checkedAt: new Date(0).toISOString(), latest: null, back: null, verdicts: [], ...parts, trace: { ...REFUSED, tried: false }, usable: false };
  const lines: string[] = [];
  const clock = Date.parse('2026-12-08T01:31:05.000Z');
  const gate = createNodeGate(noHeader, { check: async () => aCheck(false), now: () => new Date(clock), log: (l) => lines.push(l), schedule: SHORT });
  try {
    assert.equal(lines[0], `courier: the node's check failed (the latest header: ${saw}); it is checked again at ${new Date(clock + 20).toISOString()}, in 0.02 seconds`);
  } finally {
    gate.stop();
  }
});

test('a recheck that ends after the close is dropped: the gate stays shut and stopped, and no timer is left', async () => {
  // A late pass and a late failure, each held until after the stop that the service's close makes first.
  for (const late of [aCheck(true, 131), aCheck(false, 131)]) {
    const timers = watchTimers();
    let calls = 0;
    let release: ((c: NodeCheck) => void) | null = null;
    const check = () => {
      calls += 1;
      return new Promise<NodeCheck>((resolve) => {
        release = resolve;
      });
    };
    const lines: string[] = [];
    const gate = createNodeGate(aCheck(false), { check, now: () => new Date(), log: (l) => lines.push(l), schedule: SHORT });
    try {
      await until(async () => calls, (n) => n >= 1, 2_000, 'the recheck in flight');
      gate.stop();
      (release as ((c: NodeCheck) => void) | null)?.(late);
      // The attempt's own continuation runs on its promise; a pause lets it end.
      await pause(100);
      const which = late.usable ? 'a late pass' : 'a late failure';
      assert.deepEqual([gate.verdict().usable, gate.recheck().state], [false, 'stopped'], which);
      assert.equal(timers.pending(), 0, `${which}: no timer of the gate is left`);
      assert.deepEqual([calls, gate.recheck().rechecks, gate.recheck().last, gate.recheck().nextAt, lines.length], [1, 0, null, null, 1], which);
    } finally {
      timers.restore();
      gate.stop();
    }
  }
});

test("the gate's pass wakes the lane once, the gate already open; a start that passed, a failed recheck and a pass that ends after the close wake nothing", async () => {
  // A failed recheck, then a pass: one wake, at the pass.
  let calls = 0;
  const seen: boolean[] = [];
  const gate = createNodeGate(aCheck(false), {
    check: async () => ((calls += 1), aCheck(calls >= 2, 140)),
    now: () => new Date(),
    log: () => undefined,
    onPass: () => seen.push(gate.verdict().usable),
    schedule: SHORT,
  });
  try {
    await until(async () => gate.recheck().state, (st) => st === 'passed', 2_000, 'the pass');
    await pause(100);
    assert.deepEqual([calls, seen], [2, [true]], 'one wake, at the pass, with the gate open');
  } finally {
    gate.stop();
  }
  // A start that passed: no recheck, and no wake.
  let opened = 0;
  const open = createNodeGate(aCheck(true), { check: async () => aCheck(true), now: () => new Date(), log: () => undefined, onPass: () => (opened += 1), schedule: SHORT });
  await pause(100);
  open.stop();
  assert.equal(opened, 0, 'a start that passed wakes nothing');
  // A pass held until after the close: dropped, and no wake.
  let release: ((c: NodeCheck) => void) | null = null;
  let held = 0;
  let woken = 0;
  const late = createNodeGate(aCheck(false), {
    check: () => ((held += 1), new Promise<NodeCheck>((resolve) => (release = resolve))),
    now: () => new Date(),
    log: () => undefined,
    onPass: () => (woken += 1),
    schedule: SHORT,
  });
  try {
    await until(async () => held, (n) => n >= 1, 2_000, 'the recheck in flight');
    late.stop();
    (release as ((c: NodeCheck) => void) | null)?.(aCheck(true, 141));
    await pause(100);
    assert.deepEqual([woken, late.verdict().usable], [0, false], 'a pass after the close wakes nothing');
  } finally {
    late.stop();
  }
});

test('a start check that passed leaves the gate open: no line, no timer, and no check again', async () => {
  const timers = watchTimers();
  let calls = 0;
  const lines: string[] = [];
  const start = aCheck(true);
  try {
    const gate = createNodeGate(start, { check: async () => ((calls += 1), aCheck(false)), now: () => new Date(), log: (l) => lines.push(l), schedule: SHORT });
    await pause(200);
    assert.deepEqual(gate.recheck(), { state: 'not needed', rechecks: 0, nextAt: null, openedAt: null, last: null });
    assert.equal(gate.verdict(), start);
    assert.deepEqual([calls, timers.pending(), lines], [0, 0, []]);
  } finally {
    timers.restore();
  }
});

test("the gate's two lines and its status: a failed check names its first failed required part and when it is checked again, and a pass names its recheck and its block", async () => {
  // The schedule's own numbers, on a clock the case sets: the line the operator reads 15 seconds before the recheck.
  const lines: string[] = [];
  const clock = Date.parse('2026-12-08T09:00:01.180Z');
  const waiting = createNodeGate(aCheck(false), { check: async () => aCheck(true), now: () => new Date(clock), log: (l) => lines.push(l) });
  try {
    assert.deepEqual(lines, [
      "courier: the node's check failed (eth_estimateGas from the sender to the relay at the latest: refused (-32000)); it is checked again at 2026-12-08T09:00:16.180Z, in 15 seconds",
    ]);
    assert.deepEqual(waiting.recheck(), { state: 'waiting', rechecks: 0, nextAt: '2026-12-08T09:00:16.180Z', openedAt: null, last: null });
  } finally {
    waiting.stop();
  }
  assert.deepEqual(waiting.recheck(), { state: 'stopped', rechecks: 0, nextAt: null, openedAt: null, last: null });
  // A failed recheck, then a pass: the gate's verdict is the passing check itself, one whole object.
  const passing = aCheck(true, 131);
  const failing = aCheck(false, 120);
  const shortLines: string[] = [];
  let calls = 0;
  let now = clock;
  const gate = createNodeGate(aCheck(false), { check: async () => ((calls += 1), calls === 1 ? failing : passing), now: () => new Date(now), log: (l) => shortLines.push(l), schedule: SHORT });
  try {
    assert.deepEqual(gate.recheck().last, null);
    const end = await until(async () => gate.recheck(), (r) => r.state === 'passed', 2_000, 'the pass');
    now += 1;
    assert.equal(gate.verdict(), passing);
    assert.deepEqual(end, { state: 'passed', rechecks: 2, nextAt: null, openedAt: new Date(clock).toISOString(), last: passing });
    assert.deepEqual(shortLines, [
      `courier: the node's check failed (eth_estimateGas from the sender to the relay at the latest: refused (-32000)); it is checked again at ${new Date(clock + 20).toISOString()}, in 0.02 seconds`,
      `courier: the node's check failed (eth_estimateGas from the sender to the relay at the latest: refused (-32000)); it is checked again at ${new Date(clock + 40).toISOString()}, in 0.04 seconds`,
      "courier: the node's check passed whole on recheck 2, at block 131; the node's gate is open",
    ]);
    // Opened, nothing runs again.
    await pause(300);
    assert.deepEqual([calls, gate.recheck().rechecks, gate.recheck().state], [2, 2, 'passed']);
  } finally {
    gate.stop();
  }
});

test("the node's gate is given a check, a clock, a log and the lane's wake, and nothing else: no store, lane, key, or way to send", () => {
  const module = readFileSync(new URL('../courier/chain/recheck.ts', import.meta.url), 'utf8');
  const imports = [...module.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
  assert.deepEqual(imports, ['./node']);
  assert.match(module, /deps: \{ check: \(\) => Promise<NodeCheck>; now: \(\) => Date; log: \(line: string\) => void; onPass\?: \(\) => void; schedule\?: \{ firstMs: number; capMs: number \} \}/);
  // The start makes it once, and its check closes over the node check alone; its wake is the lane's, and nothing else.
  const startup = readFileSync(new URL('../courier/startup.ts', import.meta.url), 'utf8');
  assert.equal(startup.split('createNodeGate(').length - 1, 1);
  assert.ok(
    startup.includes('createNodeGate(node, { check: () => checkNode(rpc, targets, now), now, log, onPass: () => wakeLane(), ...(options.recheck === undefined ? {} : { schedule: options.recheck }) })'),
    'the gate is given checkNode over the one client, the clock, the log and the wake',
  );
  assert.deepEqual(startup.match(/wakeLane = [^;]*;/g), ['wakeLane = () => {};', 'wakeLane = () => lane.wake();'], "the wake does nothing before the lane is made, and is the lane's after");
});

test('the test schedule is read by the tests\' start file alone: no file under courier/ names its setting', () => {
  const root = new URL('../courier/', import.meta.url);
  const files = (readdirSync(root, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts'));
  assert.ok(files.length > 20, `the courier's files: ${files.length}`);
  const naming = files.filter((f) => readFileSync(new URL(f.replace(/\\/g, '/'), root), 'utf8').includes('COURIER_TEST_RECHECK_MS'));
  assert.deepEqual(naming, []);
  assert.ok(readFileSync(new URL('./support/hooked-server.ts', import.meta.url), 'utf8').includes('COURIER_TEST_RECHECK_MS'));
});

// The courier's cases, on one stack.

let stack: Stack | null = null;
let pool: pg.Pool | null = null;
let witnesses: ReturnType<typeof namedWitnesses> | null = null;

after(() => closeEach(() => pool?.end(), () => stack?.close()));

/** The stack, started at the first case that needs it, so the gate's own cases above run with nothing else in the process. */
async function theStack(): Promise<{ s: Stack; db: pg.Pool; w: ReturnType<typeof namedWitnesses> }> {
  if (stack === null || pool === null || witnesses === null) {
    stack = await startStack('recheck', { hooked: true, blockTime: 2, sending: true });
    stack.proxy.finalFollows(1n);
    pool = new pg.Pool({ connectionString: stack.databaseUrl, max: 2 });
    witnesses = namedWitnesses(stack, pool, { firstAccount: 40, firstLine: 3_000 });
    await witnesses.prepare();
  }
  return { s: stack, db: pool, w: witnesses };
}

interface Status {
  run: { id: number; startedAt: string } | null;
  node: NodeCheck & { recheck: RecheckStatus; answers: unknown };
}

const statusOf = async (s: Stack): Promise<Status> => (await get(s.courier.url, '/v1/status')).body as unknown as Status;
const hooksOf = (s: Stack): HookControl => s.courier.hooks as HookControl;
const reservations = (s: Stack): number => hooksOf(s).pointsReached.filter((p) => p.point === 'after-reservation').length;

/** The courier stopped (killed, where `kill`), and started again through the tests' start file on this recheck schedule. */
async function restart(s: Stack, schedule: string, kill = false): Promise<number> {
  if (kill) {
    s.courier.process.kill('SIGKILL');
    await s.courier.exited;
  } else {
    await s.courier.stop();
  }
  s.courier = await startHookedCourier({ ...s.env, COURIER_TEST_RECHECK_MS: schedule });
  const listening = s.courier.lines.map((l) => /^courier: listening on port \d+, run (\d+)$/.exec(l)).find((m) => m !== null);
  assert.ok(listening, s.courier.lines.join(' | '));
  return Number(listening[1]);
}

const REFUSAL = { code: -32000, message: 'unavailable for the test' };

/**
 * The node refuses eth_estimateGas from the sender to the relay at a block it has, at most `times` times: the start
 * check's estimate at the latest and at the block back where `times` is 2. A refusal at the hash no block has is the
 * right answer there, and the timed call's estimates name no target: neither is refused here.
 */
function refuseEstimate(s: Stack, times: number, when: () => boolean = () => true): void {
  let left = times;
  s.proxy.rule('eth_estimateGas', {
    kind: 'refuseIf',
    refuse: (p) => {
      const call = p[0] as { to?: string };
      const at = p[1] as { blockHash?: string } | undefined;
      if (left <= 0 || !when() || call.to === undefined || at?.blockHash?.toLowerCase() === UNKNOWN_HASH.toLowerCase()) return false;
      left -= 1;
      return true;
    },
    ...REFUSAL,
  });
}

let nextCaller = 0;
const caller = () => {
  const n = nextCaller++;
  return { 'x-forwarded-for': `198.18.${200 + Math.floor(n / 250)}.${1 + (n % 250)}` };
};

/** A take from an account that holds nothing, through the door: refused by the node's gate before anything is read. */
async function aTake(s: Stack): Promise<Answer> {
  const who = s.rig.account(150 + nextCaller);
  const T = await s.rig.time();
  return postOrder(s.courier.url, s.rig, who, 'take', { ...orderOn(s.rig, who, { expiry: T + 600n }), positionType: 1 }, caller());
}

const DOOR_SENTENCE =
  "The courier's node failed its check, so the courier takes no order now. The check runs again by itself. Read node.recheck on /v1/status for its progress; send the order again when node.usable is true. Nothing was recorded.";

async function runStarted(db: pg.Pool, run: number): Promise<Array<Record<string, unknown>>> {
  const { rows } = await db.query<{ facts: Record<string, unknown> }>(`SELECT facts FROM events WHERE kind = 'run started' AND run = $1 ORDER BY number`, [run]);
  return rows.map((r) => r.facts);
}

async function laneRow(s: Stack, db: pg.Pool): Promise<{ epoch: string; shut_line: string | null; owner_run: string | null } | undefined> {
  const { rows } = await db.query<{ epoch: string; shut_line: string | null; owner_run: string | null }>(
    'SELECT epoch::text AS epoch, shut_line::text AS shut_line, owner_run::text AS owner_run FROM lanes WHERE sender = $1',
    [s.env.COURIER_ADDRESS.toLowerCase()],
  );
  return rows[0];
}

test('a node that fails once and then answers well opens the door with no restart, and the first bet after it is sent once', async () => {
  const { s, db, w } = await theStack();
  refuseEstimate(s, 2);
  let run: number;
  try {
    run = await restart(s, '200,1600');
  } finally {
    s.proxy.rule('eth_estimateGas', null);
  }
  const status = await settled(() => statusOf(s), (b) => b.node.recheck.state === 'passed', 5_000);
  assert.equal(status.node.recheck.state, 'passed', 'the recheck ran and passed');
  // The status: the passing recheck whole, as the node's verdict, and the recheck's own fields.
  const { recheck, answers: _answers, ...verdict } = status.node;
  assert.deepEqual([verdict.usable, recheck.rechecks, recheck.nextAt], [true, 1, null]);
  assert.ok(recheck.openedAt !== null && Date.parse(recheck.openedAt) >= Date.parse(verdict.checkedAt), JSON.stringify(recheck));
  assert.deepEqual(recheck.last, verdict);
  // The two lines: the start's failure, its first failed required part, and the pass.
  const failedAt = s.courier.lines.find((l) => l.startsWith("courier: the node's check failed ("));
  assert.match(
    failedAt ?? '',
    /^courier: the node's check failed \(eth_estimateGas from the sender to the relay at the latest: refused \(-32000\)\); it is checked again at \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z, in 0\.2 seconds$/,
  );
  await until(async () => s.courier.lines, (ls) => ls.includes(`courier: the node's check passed whole on recheck 1, at block ${verdict.latest?.number}; the node's gate is open`), 2_000, 'the pass line');
  // The start's record keeps each failed part: the estimate at the latest and at the block back.
  const i = verdict.verdicts.findIndex((v) => v.request === ESTIMATE);
  const started = await runStarted(db, run);
  assert.equal(started.length, 1, 'one run started line');
  assert.deepEqual([started[0]?.nodeUsable, started[0]?.nodeFailed], [
    false,
    [
      { part: `verdicts[${i}].atLatest`, required: true, saw: 'refused (-32000)' },
      { part: `verdicts[${i}].atBlockBack`, required: true, saw: 'refused (-32000)' },
    ],
  ]);
  // The bet: taken, and its Cross sent once, in the same run.
  const market = w.market();
  await w.quoteIn(market);
  const B = w.people().bettor;
  const made = await w.betOf(B, market);
  const sendsBefore = s.proxy.count('eth_sendRawTransaction');
  const bet = await w.post(B, made);
  const end = await w.final(bet.hash);
  assert.equal(end.state, 'confirmed', JSON.stringify(end));
  assert.equal(s.proxy.count('eth_sendRawTransaction') - sendsBefore, 1, 'eth_sendRawTransaction once');
  assert.equal(w.requestsOf(end.tx_hash as string), 1);
  assert.equal((await statusOf(s)).run?.id, run, "the status's run is the start's");
  assert.equal((await runStarted(db, run)).length, 1, 'still one run started line');
  const { rows } = await db.query<{ id: number }>('SELECT max(id)::int AS id FROM runs');
  assert.equal(rows[0]?.id, run, 'no later run');
});

test('a recheck that passes takes no lane and starts no run', async () => {
  const { s, db } = await theStack();
  refuseEstimate(s, 2);
  let run: number;
  try {
    run = await restart(s, '6000,6000');
  } finally {
    s.proxy.rule('eth_estimateGas', null);
  }
  const shut = await statusOf(s);
  const atStart = { epoch: (await laneRow(s, db))?.epoch, run: shut.run?.id, started: (await runStarted(db, run)).length };
  // Read before the pass: the gate was still waiting after the reads above.
  assert.deepEqual([shut.node.recheck.state, (await statusOf(s)).node.recheck.rechecks], ['waiting', 0]);
  await until(() => statusOf(s), (b) => b.node.recheck.state === 'passed', 15_000, 'the pass');
  // Sampled over two seconds after the pass: anything the pass set off without waiting lands in that window.
  for (const end = Date.now() + 2_000; Date.now() < end; await pause(100)) {
    const now = { epoch: (await laneRow(s, db))?.epoch, run: (await statusOf(s)).run?.id, started: (await runStarted(db, run)).length };
    assert.deepEqual(now, atStart);
  }
  assert.deepEqual(atStart, { epoch: atStart.epoch, run, started: 1 });
});

test('fragments from two attempts never open the gate: the first fails eth_estimateGas, the second the multicall, and the door stays shut until a third passes whole', async () => {
  const { s } = await theStack();
  // The start and the first recheck fail the estimate alone; the second recheck fails the multicall alone, which
  // answers at the head for the block named; the third meets neither.
  let phase: 'estimate' | 'multicall' | 'none' = 'estimate';
  refuseEstimate(s, Number.POSITIVE_INFINITY, () => phase === 'estimate');
  s.proxy.rule('eth_call', {
    kind: 'rewrite',
    params: (p) => (phase === 'multicall' && (p[0] as { to?: string }).to?.toLowerCase() === MULTICALL_ADDRESS.toLowerCase() ? [p[0], 'latest', ...p.slice(2)] : p),
  });
  try {
    await restart(s, '1000,3000');
    const one = await until(() => statusOf(s), (b) => b.node.recheck.rechecks >= 1 || b.node.recheck.state === 'passed', 15_000, 'the first recheck');
    phase = 'multicall';
    const first = await aTake(s);
    const two = await until(() => statusOf(s), (b) => b.node.recheck.rechecks >= 2 || b.node.recheck.state === 'passed', 15_000, 'the second recheck');
    phase = 'none';
    const second = await aTake(s);
    assert.equal(second.body.code, 'NODE_UNUSABLE', 'shut after two attempts that each failed a different part');
    assert.equal(first.body.code, 'NODE_UNUSABLE');
    // Each attempt failed one part, and a different one: every part passed in one or the other.
    const parts = (c: NodeCheck | null) => (c === null ? null : nodeFailures(c).map((f) => f.part));
    const at = (c: NodeCheck | null, request: string) => c?.verdicts.findIndex((v) => v.request.startsWith(request));
    const e = at(one.node.recheck.last, ESTIMATE);
    const m = at(two.node.recheck.last, 'eth_call to the multicall');
    assert.deepEqual(parts(one.node.recheck.last), [`verdicts[${e}].atLatest`, `verdicts[${e}].atBlockBack`]);
    assert.deepEqual(parts(two.node.recheck.last), [`verdicts[${m}].atBlockBack`, `verdicts[${m}].atUnknownHash`]);
    assert.equal(two.node.usable, false);
    // The third passes whole, and opens the gate.
    const three = await until(() => statusOf(s), (b) => b.node.recheck.state === 'passed', 15_000, 'the third recheck');
    assert.deepEqual([three.node.usable, three.node.recheck.rechecks, nodeFailures(three.node)], [true, 3, []]);
  } finally {
    s.proxy.rule('eth_estimateGas', null);
    s.proxy.rule('eth_call', null);
  }
});

test('the first bet after a passing recheck takes the override comparison that the new verdict allows', async () => {
  const { s, db, w } = await theStack();
  // At the start the node takes no override and refuses the estimate; the recheck meets neither.
  let start = true;
  refuseEstimate(s, Number.POSITIVE_INFINITY, () => start);
  s.proxy.rule('eth_call', { kind: 'rewriteResult', result: (p, result) => (start && p[2] !== undefined ? `0x${'0'.repeat(24)}${'cd'.repeat(20)}` : result) });
  try {
    await restart(s, '6000,6000');
    start = false;
    const shut = await statusOf(s);
    assert.deepEqual([shut.node.usable, shut.node.overrideTaken.ok, shut.node.recheck.state, shut.node.recheck.rechecks], [false, false, 'waiting', 0]);
  } finally {
    start = false;
  }
  try {
    const open = await until(() => statusOf(s), (b) => b.node.recheck.state === 'passed', 15_000, 'the pass');
    assert.deepEqual([open.node.usable, open.node.overrideTaken.ok], [true, true]);
    const market = w.market();
    await w.quoteIn(market);
    const B = await w.fresh();
    const bet = await w.post(B, await w.betOf(B, market));
    const end = await w.final(bet.hash);
    assert.equal(end.state, 'confirmed', JSON.stringify(end));
    const { rows } = await db.query<{ comparison: Record<string, unknown> }>(`SELECT checked->'comparison' AS comparison FROM crosses WHERE bet_hash = $1`, [bet.hash]);
    const comparison = rows[0]?.comparison ?? {};
    assert.equal(comparison.made, true, `the comparison ran with the override the passing recheck allows: ${JSON.stringify(comparison)}`);
    assert.deepEqual(comparison, { made: true, agreed: true });
  } finally {
    s.proxy.rule('eth_estimateGas', null);
    s.proxy.rule('eth_call', null);
  }
});

test('a node that stays bad keeps the door shut through five rechecks, each one later by the schedule', async () => {
  const { s, db } = await theStack();
  refuseEstimate(s, Number.POSITIVE_INFINITY);
  try {
    await restart(s, '200,1600');
    const orders = async () => Number((await db.query<{ n: string }>('SELECT count(*)::text AS n FROM orders')).rows[0]?.n);
    const before = await orders();
    const answers: Answer[] = [];
    for (let k = 1; k <= 5; k += 1) {
      await until(() => statusOf(s), (b) => b.node.recheck.rechecks >= k || b.node.recheck.state === 'passed', 15_000, `recheck ${k}`);
      answers.push(await aTake(s));
    }
    const fifth = answers[4] as Answer;
    assert.equal(fifth.body.code, 'NODE_UNUSABLE');
    // Every answer the same: 503, the sentence and the code, and no other field; nothing recorded.
    assert.deepEqual(answers.map((a) => [a.status, a.body]), Array.from({ length: 5 }, () => [503, { error: DOOR_SENTENCE, code: 'NODE_UNUSABLE' }]));
    assert.equal(await orders(), before, 'nothing recorded');
    const status = await statusOf(s);
    assert.deepEqual([status.node.usable, status.node.recheck.openedAt], [false, null]);
    assert.ok(status.node.recheck.rechecks >= 5);
    // The lines: the start's and one after each recheck, each wait the schedule's, each time later by at least that wait.
    const failed = await until(
      async () => s.courier.lines.map((l) => /^courier: the node's check failed \(.*\); it is checked again at (\S+), in ([\d.]+) seconds$/.exec(l)).filter((m) => m !== null),
      (ms) => ms.length >= 6,
      5_000,
      'six failed lines',
    );
    const waits = failed.slice(0, 6).map((m) => Number(m[2]));
    assert.deepEqual(waits, [0.2, 0.4, 0.8, 1.6, 1.6, 1.6]);
    const times = failed.slice(0, 6).map((m) => Date.parse(m[1] as string));
    for (let k = 1; k < 6; k += 1) assert.ok((times[k] as number) - (times[k - 1] as number) >= (waits[k] as number) * 1000, `recheck ${k + 1} at ${failed[k]?.[1]}, ${waits[k]} s after recheck ${k} at ${failed[k - 1]?.[1]} at the earliest`);
  } finally {
    s.proxy.rule('eth_estimateGas', null);
  }
});

test('while the door is shut, five rechecks cause no reservation, signature or hand-off', async () => {
  const { s } = await theStack();
  refuseEstimate(s, Number.POSITIVE_INFINITY);
  try {
    await restart(s, '200,1600');
    const handOffsBefore = s.proxy.count('eth_sendRawTransaction');
    await until(() => statusOf(s), (b) => b.node.recheck.rechecks >= 5 || b.node.recheck.state === 'passed', 20_000, 'five rechecks');
    // Counted where each happens: the reservation at its boundary in the lane, the signature at the signer, the hand-off at the proxy.
    const counts = { reservations: reservations(s), signatures: hooksOf(s).signed.length, handOffs: s.proxy.count('eth_sendRawTransaction') - handOffsBefore };
    assert.deepEqual(counts, { reservations: 0, signatures: 0, handOffs: 0 });
    assert.equal((await statusOf(s)).node.usable, false);
  } finally {
    s.proxy.rule('eth_estimateGas', null);
  }
});

test('a passing recheck lifts no hold: the chain unreachable, its condition still open while the chain read still fails', async () => {
  const { s, db } = await theStack();
  // Every ordinary read of the latest block is refused from here, but for the two reads of the one recheck let through.
  let failing = false;
  let allowed = 0;
  s.proxy.rule('eth_getBlockByNumber', {
    kind: 'refuseIf',
    refuse: (p) => {
      if (!failing || p[0] !== 'latest') return false;
      if (allowed > 0) {
        allowed -= 1;
        return false;
      }
      return true;
    },
    ...REFUSAL,
  });
  const conditions = async () =>
    (await db.query<{ id: string; opened: string; cleared: string | null }>(`SELECT id::text, opened_line::text AS opened, cleared_line::text AS cleared FROM conditions WHERE key = 'chain-unreachable' ORDER BY conditions.id`)).rows;
  try {
    refuseEstimate(s, 2);
    await restart(s, '6000,6000');
    s.proxy.rule('eth_estimateGas', null);
    // The start's own reads end before the reads fail.
    await pause(500);
    failing = true;
    const book = await get(s.courier.url, `/v1/book?gameId=${s.rig.gameId}`);
    assert.equal(book.status, 503, JSON.stringify(book.body));
    const opened = await conditions();
    assert.equal(opened.filter((c) => c.cleared === null).length, 1, JSON.stringify(opened));
    assert.equal((await statusOf(s)).node.recheck.state, 'waiting', 'the condition opened before the recheck');
    // The recheck's two reads of the latest block let through; nothing else reads the chain until it ends.
    allowed = 2;
    await until(() => statusOf(s), (b) => b.node.recheck.state === 'passed', 15_000, 'the pass');
    assert.equal(allowed, 0, "the recheck took both reads let through");
    // Sampled over two seconds after the pass: anything the pass set off without waiting lands in that window.
    for (const end = Date.now() + 2_000; Date.now() < end; await pause(100)) assert.deepEqual(await conditions(), opened, 'the condition opened before the pass stays open through it');
    // The chain read still fails, and the condition is the one opened before the pass, still open.
    const again = await get(s.courier.url, `/v1/book?gameId=${s.rig.gameId}`);
    assert.equal(again.status, 503, JSON.stringify(again.body));
    assert.deepEqual(await conditions(), opened, 'the condition opened before the pass is still open, on its own line');
    // A read that succeeds clears it, as before.
    failing = false;
    assert.equal((await get(s.courier.url, `/v1/book?gameId=${s.rig.gameId}`)).status, 200);
    assert.deepEqual((await conditions()).filter((c) => c.cleared === null), []);
  } finally {
    failing = false;
    s.proxy.rule('eth_getBlockByNumber', null);
    s.proxy.rule('eth_estimateGas', null);
  }
});

test('a restart with a Cross whose answer was lost: the node\'s gate is shut, and the Cross settles from the chain with no new reservation and no second hand-off', async () => {
  const { s, w } = await theStack();
  await restart(s, '200,1600');
  await until(() => statusOf(s), (b) => b.node.usable, 5_000, 'a usable node');
  // F held at the head as it stands, so the first life records the answer lost and cannot settle.
  s.proxy.finalFollows(null);
  s.proxy.setFinal(BigInt((await s.rig.rpc('eth_blockNumber', [])) as string));
  const kept = s.proxy.passAndHold('eth_sendRawTransaction');
  const market = w.market();
  await w.quoteIn(market);
  const B = await w.fresh();
  const bet = await w.post(B, await w.betOf(B, market));
  await kept.passed;
  kept.release({ drop: true });
  await until(() => w.cross(bet.hash), (c) => c !== null && ['unknown', 'pending'].includes(c.state), 30_000, 'the answer lost');
  const sendsBefore = s.proxy.count('eth_sendRawTransaction');
  // The next life: the node fails the start check's estimate, and answers every read the settlement makes.
  refuseEstimate(s, Number.POSITIVE_INFINITY);
  try {
    await restart(s, '3600000,3600000', true);
    const shut = await statusOf(s);
    assert.deepEqual([shut.node.usable, shut.node.recheck.state], [false, 'waiting']);
    s.proxy.setFinal(null);
    s.proxy.finalFollows(1n);
    const row = await settled(() => w.cross(bet.hash), (c) => c !== null && c.state === 'confirmed', 60_000);
    const handOffs = w.requestsOf(row?.tx_hash as string);
    assert.deepEqual({ state: row?.state, handOffs, reservations: reservations(s) }, { state: 'confirmed', handOffs: 1, reservations: 0 });
    assert.equal(s.proxy.count('eth_sendRawTransaction'), sendsBefore, 'no request to send after the restart');
    assert.equal((await statusOf(s)).node.usable, false, 'the gate still shut');
  } finally {
    s.proxy.rule('eth_estimateGas', null);
    s.proxy.setFinal(null);
    s.proxy.finalFollows(1n);
  }
});

// A bet left waiting by the take, in a life whose node failed its start check: while the gate is shut, the lane
// reserves nothing, and the bet waits; the pass wakes the lane, and the bet is sent once. Each case runs inside the
// bet's thirty seconds.

async function betState(db: pg.Pool, bet: string): Promise<string | null> {
  const { rows } = await db.query<{ bet_state: string | null }>('SELECT bet_state FROM orders WHERE hash = $1', [bet]);
  return rows[0]?.bet_state ?? null;
}

/**
 * A bet left held: a life with a usable node reserves it and is killed at its reservation, before its check. `fail`
 * then makes the node fail the next life's start check, and that life starts on `schedule`: its take puts the bet
 * back to waiting, with the gate shut.
 */
async function leftHeld(s: Stack, db: pg.Pool, w: ReturnType<typeof namedWitnesses>, fail: () => void, schedule: string): Promise<{ bet: string; run: number; sendsBefore: number }> {
  await restart(s, '200,1600');
  await until(() => statusOf(s), (b) => b.node.usable, 5_000, 'a usable node');
  const market = w.market();
  await w.quoteIn(market);
  const B = await w.fresh();
  await hooksOf(s).arm('after-reservation', 1);
  const T = await s.rig.time();
  const answer = await postOrder(s.courier.url, s.rig, B, 'take', { ...orderOn(s.rig, B, { expiry: T + 30n, oddsTick: 196, riskAmount: 10_000n, ...market }), positionType: 1 }, caller());
  assert.equal(answer.status, 202, JSON.stringify(answer.body));
  const bet = (answer.body.orderHash as string).toLowerCase();
  await hooksOf(s).reached('after-reservation');
  assert.equal(await betState(db, bet), 'held');
  fail();
  const sendsBefore = s.proxy.count('eth_sendRawTransaction');
  const run = await restart(s, schedule, true);
  const started = await runStarted(db, run);
  assert.deepEqual([started[0]?.nodeUsable, started[0]?.heldReturnedToWaiting], [false, 1], 'the start: the node failed its check, and the take put the held bet back to waiting');
  return { bet, run, sendsBefore };
}

/** Sampled over `ms`: the gate shut, nothing reserved, signed or handed off in this life, and the bet waiting. */
async function nothingWhileShut(s: Stack, db: pg.Pool, bet: string, sendsBefore: number, ms: number): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end; await pause(200)) {
    const seen = {
      usable: (await statusOf(s)).node.usable,
      reservations: reservations(s),
      signatures: hooksOf(s).signed.length,
      handOffs: s.proxy.count('eth_sendRawTransaction') - sendsBefore,
      bet: await betState(db, bet),
    };
    assert.deepEqual(seen, { usable: false, reservations: 0, signatures: 0, handOffs: 0, bet: 'waiting' }, 'while the gate is shut: nothing reserved, signed or handed off, and the bet waiting');
  }
}

/** After the pass, in the same life: the bet reserved, signed and handed off once, and filled. */
async function sentOnceAfterPass(s: Stack, w: ReturnType<typeof namedWitnesses>, bet: string, sendsBefore: number, run: number): Promise<void> {
  await until(() => statusOf(s), (b) => b.node.recheck.state === 'passed', 10_000, 'the pass');
  await until(async () => reservations(s), (n) => n >= 1, 10_000, 'the bet left waiting reserved after the pass');
  const end = await w.final(bet, 30_000);
  assert.equal(end.state, 'confirmed', JSON.stringify(end));
  const counts = { reservations: reservations(s), signatures: hooksOf(s).signed.length, handOffs: s.proxy.count('eth_sendRawTransaction') - sendsBefore, requests: w.requestsOf(end.tx_hash as string) };
  assert.deepEqual(counts, { reservations: 1, signatures: 1, handOffs: 1, requests: 1 }, 'the bet left waiting: reserved, signed and handed off once');
  assert.equal((await statusOf(s)).run?.id, run, 'in the same life');
}

test("a bet left waiting is not reserved while the node fails a part of its check that the bet's own check does not make; after the pass it is sent once", async () => {
  const { s, db, w } = await theStack();
  // The relay's sender slot is read by the node's check alone.
  let failing = false;
  s.proxy.rule('eth_getStorageAt', { kind: 'refuseIf', refuse: () => failing, ...REFUSAL });
  try {
    const { bet, run, sendsBefore } = await leftHeld(s, db, w, () => (failing = true), '1000,1000');
    await nothingWhileShut(s, db, bet, sendsBefore, 3_000);
    assert.ok((await statusOf(s)).node.recheck.rechecks >= 2, 'rechecks failed meanwhile');
    failing = false;
    await sentOnceAfterPass(s, w, bet, sendsBefore, run);
  } finally {
    failing = false;
    s.proxy.rule('eth_getStorageAt', null);
  }
});

test('a bet left waiting is not reserved while the start check has failed once; the first recheck passes, and the bet is sent once', async () => {
  const { s, db, w } = await theStack();
  try {
    const { bet, run, sendsBefore } = await leftHeld(s, db, w, () => refuseEstimate(s, 2), '4000,4000');
    await nothingWhileShut(s, db, bet, sendsBefore, 2_500);
    await sentOnceAfterPass(s, w, bet, sendsBefore, run);
    assert.equal((await statusOf(s)).node.recheck.rechecks, 1);
  } finally {
    s.proxy.rule('eth_estimateGas', null);
  }
});

test('a bet left waiting is neither reserved nor refused while the node keeps failing; the pass lifts no hold: with the lane shut by a line, the bet still waits', async () => {
  const { s, db, w } = await theStack();
  let shut: string | undefined;
  try {
    const { bet, run, sendsBefore } = await leftHeld(s, db, w, () => refuseEstimate(s, Number.POSITIVE_INFINITY), '1000,1000');
    await nothingWhileShut(s, db, bet, sendsBefore, 3_000);
    assert.ok((await statusOf(s)).node.recheck.rechecks >= 2, 'rechecks failed meanwhile');
    // The lane shut by a line, then the node answers well.
    shut = (await db.query<{ n: string }>(`SELECT max(number)::text AS n FROM events WHERE run = $1`, [run])).rows[0]?.n;
    await db.query('UPDATE lanes SET shut_line = $2 WHERE sender = $1', [s.env.COURIER_ADDRESS.toLowerCase(), shut]);
    s.proxy.rule('eth_estimateGas', null);
    await until(() => statusOf(s), (b) => b.node.recheck.state === 'passed', 10_000, 'the pass');
    // Sampled over two seconds after the pass: the line holds the lane, and the bet waits.
    for (const end = Date.now() + 2_000; Date.now() < end; await pause(200)) {
      assert.deepEqual([reservations(s), await betState(db, bet), (await laneRow(s, db))?.shut_line], [0, 'waiting', shut], 'the line still holds the lane after the pass');
    }
    // The line lifted, and the courier started again: the bet is sent once.
    await db.query('UPDATE lanes SET shut_line = NULL WHERE sender = $1', [s.env.COURIER_ADDRESS.toLowerCase()]);
    shut = undefined;
    await restart(s, '200,1600');
    const end = await w.final(bet, 30_000);
    assert.equal(end.state, 'confirmed', JSON.stringify(end));
    assert.deepEqual([s.proxy.count('eth_sendRawTransaction') - sendsBefore, w.requestsOf(end.tx_hash as string)], [1, 1], 'handed off once');
  } finally {
    s.proxy.rule('eth_estimateGas', null);
    if (shut !== undefined) await db.query('UPDATE lanes SET shut_line = NULL WHERE sender = $1', [s.env.COURIER_ADDRESS.toLowerCase()]);
  }
});

/** A courier whose start check failed and whose recheck then passed, with a quote in a fresh market: the gate open. */
async function openedAfterRecheck(s: Stack, w: ReturnType<typeof namedWitnesses>): Promise<{ market: ReturnType<typeof w.market>; run: number }> {
  refuseEstimate(s, 2);
  let run: number;
  try {
    run = await restart(s, '200,1600');
  } finally {
    s.proxy.rule('eth_estimateGas', null);
  }
  const open = await until(() => statusOf(s), (b) => b.node.recheck.state === 'passed', 5_000, 'the pass');
  assert.ok(open.node.recheck.openedAt !== null);
  const market = w.market();
  await w.quoteIn(market);
  return { market, run };
}

test('a passing recheck lifts no hold: the lane taken by a later run', async () => {
  const { s, db, w } = await theStack();
  const { market } = await openedAfterRecheck(s, w);
  const B = await w.fresh();
  const made = await w.betOf(B, market);
  // A later run on the same database takes the lane.
  const later = await startHookedCourier({ ...s.env });
  try {
    const held = await laneRow(s, db);
    const answer = await postOrder(s.courier.url, s.rig, B, 'take', made.order, caller());
    assert.equal(answer.body.code, 'NOT_TAKING_BETS');
    assert.deepEqual(await laneRow(s, db), held, "the lane's row unchanged");
  } finally {
    await later.stop();
  }
});

test('a passing recheck lifts no hold: the lane shut by a line', async () => {
  const { s, db, w } = await theStack();
  const { market, run } = await openedAfterRecheck(s, w);
  const B = await w.fresh();
  const made = await w.betOf(B, market);
  const line = (await db.query<{ n: string }>(`SELECT max(number)::text AS n FROM events WHERE run = $1`, [run])).rows[0]?.n;
  await db.query('UPDATE lanes SET shut_line = $2 WHERE sender = $1', [s.env.COURIER_ADDRESS.toLowerCase(), line]);
  try {
    const held = await laneRow(s, db);
    assert.equal(held?.shut_line, line);
    const answer = await postOrder(s.courier.url, s.rig, B, 'take', made.order, caller());
    assert.equal(answer.body.code, 'NOT_TAKING_BETS');
    assert.deepEqual(await laneRow(s, db), held, "the lane's row unchanged");
  } finally {
    await db.query('UPDATE lanes SET shut_line = NULL WHERE sender = $1', [s.env.COURIER_ADDRESS.toLowerCase()]);
  }
});

// Last: a restore's line holds the whole database, and nothing takes it back.
test("a passing recheck lifts no hold: a restore's hold", async () => {
  const { s, db, w } = await theStack();
  const { market, run } = await openedAfterRecheck(s, w);
  const B = await w.fresh();
  const made = await w.betOf(B, market);
  await db.query(`INSERT INTO events (run, kind, reason, facts) VALUES ($1, 'incident', 'RESTORE_SHUT', '{}')`, [run]);
  const holdOf = async () => (await db.query<{ n: string }>(`SELECT number::text AS n FROM events WHERE kind = 'incident' AND reason = 'RESTORE_SHUT' ORDER BY number LIMIT 1`)).rows[0]?.n ?? null;
  const hold = await holdOf();
  assert.ok(hold !== null);
  const answer = await postOrder(s.courier.url, s.rig, B, 'take', made.order, caller());
  assert.equal(answer.body.code, 'NOT_TAKING_BETS');
  assert.equal(await holdOf(), hold, "the restore's hold unchanged");
});

