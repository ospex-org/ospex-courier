import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { after, before, beforeEach, test } from 'node:test';
import pg from 'pg';
import { encodeFunctionData, type Abi, type Hex } from 'viem';
import type { HDAccount } from 'viem/accounts';
import { closeEach } from './support/close';
import { startHookedCourier, type CourierProcess, type HookControl } from './support/courier';
import { orderOn, postOrder as postOrderFrom, type Order } from './support/orders';
import { numbered } from './support/quiet';
import { startStack, type Stack } from './support/stack';

// The restore's pass is one decision: nothing it finds is written before its last read of F, and then all of it is
// written together. A database restored from a copy taken at a bet's intent, after a quiet spell of 300 blocks, so that
// the watermark's anchor and every block the pass finds lie more than 256 below F; F held by the rig at one height. In
// one history the intent's transaction was mined and filled, and the database that went on took the next bet at the next
// nonce: the pass closes the intent from the chain, then finds the next bet's transaction, which the copy does not hold.
// In the other the intent's transaction never reached the chain, the database that went on wrote it expired unmined and
// took the next bet at the same nonce: the pass finds that transaction, raises the watermark, and closes the intent
// expired unmined, its bet's total read at F. Where the pass's last read of F's own height answers another block, after
// every other read of the chain, nothing of the pass is written: no outcome, no incident line and no watermark; the next
// pass writes all of it. Where F is answered honestly, the first pass writes all of it; and where, F answered honestly,
// a later read fails twice, the pass ends unresolved and what its evidence earned before that read still commits. Under
// the restore's hold throughout: nothing is reserved, signed or handed off.

let stack: Stack;
let original: pg.Pool;
const pools: pg.Pool[] = [];
const url = () => stack.courier.url;

let from: Record<string, string> = {};
let nextAddress = 0;
beforeEach(() => {
  const n = nextAddress++;
  from = { 'x-forwarded-for': `198.18.252.${1 + (n % 250)}` };
});
const postOrder = (...a: Parameters<typeof postOrderFrom>) => postOrderFrom(a[0], a[1], a[2], a[3], a[4], a[5] ?? from);

let extra: Array<CourierProcess & { hooks: HookControl }> = [];
const lives = new Set<CourierProcess & { hooks?: HookControl }>();
const signed = () => {
  lives.add(stack.courier);
  for (const c of extra) lives.add(c);
  return [...lives].reduce((n, c) => n + (c.hooks?.signed.length ?? 0), 0);
};
const handOffs = () => stack.proxy.count('eth_sendRawTransaction');
const readByNumber = (at: number) => stack.proxy.counted.slice(at).map(numbered).filter((n): n is bigint => n !== null);

before(async () => {
  stack = await startStack('restored_pass', { hooked: true, blockTime: 2, sending: true });
  stack.proxy.finalFollows(1n);
  original = new pg.Pool({ connectionString: stack.databaseUrl, max: 2 });
});

after(() => closeEach(...extra.map((c) => () => c.stop()), ...pools.map((p) => () => p.end()), () => original?.end(), () => stack?.close()));

let nextAccount = 40;
async function fresh(): Promise<HDAccount> {
  const who = stack.rig.account(nextAccount++);
  await stack.rig.fund(who);
  return who;
}

async function until<T>(read: () => Promise<T>, done: (v: T) => boolean, ms: number, what: string): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (done(v)) return v;
    if (Date.now() > end) throw new Error(`${what}: still ${JSON.stringify(v)} after ${ms} ms; the couriers' last lines: ${[...extra.flatMap((c) => c.lines.slice(-6)), ...stack.courier.lines.slice(-4)].join(' | ')}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function quote(M: HDAccount, on: string): Promise<string> {
  const T = await stack.rig.time();
  const q: Order = { ...orderOn(stack.rig, M, { expiry: T + 3_000n, oddsTick: 204, riskAmount: 9_600n }), positionType: 0 };
  const posted = await postOrder(on, stack.rig, M, 'rest', q);
  assert.equal(posted.status, 201, JSON.stringify(posted.body));
  return String(posted.body.orderHash).toLowerCase();
}

async function bet(B: HDAccount, on: string): Promise<{ status: number; hash: string; body: Record<string, unknown> }> {
  const T = await stack.rig.time();
  const b: Order = { ...orderOn(stack.rig, B, { expiry: T + 30n, oddsTick: 196, riskAmount: 10_000n }), positionType: 1 };
  const taken = await postOrder(on, stack.rig, B, 'take', b);
  return { status: taken.status, hash: String(taken.body.orderHash).toLowerCase(), body: taken.body };
}

const crossState = async (pool: pg.Pool, h: string) => ((await pool.query<{ state: string }>('SELECT state FROM crosses WHERE bet_hash = $1', [h.toLowerCase()])).rows[0]?.state ?? null);
const signedRow = async (pool: pg.Pool, h: string) => (await pool.query<{ nonce: string | null; tx_hash: string | null }>('SELECT nonce::text AS nonce, tx_hash FROM crosses WHERE bet_hash = $1', [h.toLowerCase()])).rows[0];

/** Every table of the schema copied row for row, and every sequence where it stood: a copy as a dump restores it. */
async function copyDatabase(prefix: string): Promise<{ url: string; pool: pg.Pool }> {
  const made = await stack.db.createWithSchema(prefix);
  const to = new pg.Pool({ connectionString: made.url, max: 2 });
  pools.push(to);
  for (const table of ['runs', 'orders', 'stop_messages', 'stops', 'events', 'lanes', 'crosses', 'legs', 'conditions', 'accounts', 'games']) {
    const { rows } = await original.query<{ j: string }>(`SELECT coalesce(json_agg(t), '[]')::text AS j FROM ${table} t`);
    await to.query(`INSERT INTO ${table} SELECT * FROM json_populate_recordset(null::${table}, $1::json)`, [(rows[0] as { j: string }).j]);
  }
  for (const seq of ['runs_id_seq', 'stop_messages_id_seq', 'events_number_seq', 'conditions_id_seq', 'orders_record_number', 'lane_reservations']) {
    const { rows } = await original.query<{ last_value: string; is_called: boolean }>(`SELECT last_value::text AS last_value, is_called FROM ${seq}`);
    const r = rows[0] as { last_value: string; is_called: boolean };
    await to.query('SELECT setval($1, $2::bigint, $3)', [seq, r.last_value, r.is_called]);
  }
  return { url: made.url, pool: to };
}

/** The operator's command as the operator runs it, against the database named: its printed line and its exit. */
function operator(databaseUrl: string, args: string[]): Promise<{ out: string; status: number | null }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ['--import', 'tsx', 'scripts/operator.ts', ...args],
      { env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, ...stack.env, DATABASE_URL: databaseUrl }, encoding: 'utf8', timeout: 120_000 },
      (err, stdout, stderr) => resolve({ out: `${stdout}${stderr}`.trim(), status: err === null ? 0 : typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : null }),
    );
  });
}

/** The operator's shut on the copy before any courier starts on it: the restore's incident line. */
async function shut(copy: { url: string }): Promise<number> {
  const out = await operator(copy.url, ['shut', '--copy-time', new Date().toISOString()]);
  assert.equal(out.status, 0, out.out);
  const line = Number(/restore's incident is line (\d+)/.exec(out.out)?.[1]);
  assert.ok(Number.isSafeInteger(line) && line > 0, out.out);
  return line;
}

async function stopAll(): Promise<void> {
  signed();
  await stack.courier.stop();
  for (const c of extra) await c.stop();
  extra = [];
}

/** 300 empty blocks, two seconds apart on the chain's clock, and the chain on its clock again. */
async function quietSpell(): Promise<void> {
  await stack.rig.rpc('evm_setIntervalMining', [0]);
  await stack.rig.rpc('anvil_mine', ['0x12c', '0x2']);
  await stack.rig.rpc('evm_setIntervalMining', [2]);
}

const headNow = async () => BigInt((await stack.rig.rpc('eth_blockNumber', [])) as string);
const lanesOf = async (pool: pg.Pool) => (await pool.query<{ sender: string; reservation: string | null; held_bet: string | null; shut_line: string | null }>('SELECT sender, reservation::text AS reservation, held_bet, shut_line::text AS shut_line FROM lanes ORDER BY sender')).rows;
const outcomeLines = async (pool: pg.Pool, h: string) => (await pool.query(`SELECT 1 FROM events WHERE kind IN ('cross confirmed', 'cross reverted', 'cross expired unmined') AND bet_hash = $1`, [h])).rows.length;
const unassociated = async (pool: pg.Pool, tx: string) => (await pool.query<{ facts: Record<string, unknown> }>(`SELECT facts FROM events WHERE kind = 'incident' AND reason = 'RESTORE_UNASSOCIATED' AND lower(facts->>'txHash') = $1`, [tx.toLowerCase()])).rows;
const totalOf = (h: string) => encodeFunctionData({ abi: stack.rig.abis.OspexMatching as Abi, functionName: 's_filledRisk', args: [h as Hex] }).slice(2).toLowerCase();

interface Watermark {
  to: string;
  number: string | null;
  hash: string | null;
}
const watermarkOf = async (pool: pg.Pool, key: string): Promise<Watermark> => {
  const r = (await pool.query<{ nonce_to: string; n: string | null; h: string | null }>('SELECT verified_nonce_to::text AS nonce_to, verified_block_number::text AS n, verified_block_hash AS h FROM lanes WHERE sender = $1', [key.toLowerCase()])).rows[0];
  assert.ok(r !== undefined, "the key's lane");
  return { to: r.nonce_to, number: r.n, hash: r.h === null ? null : r.h.toLowerCase() };
};

/** The stack's own courier back on the database that was not restored: for the next timeline. */
async function backToTheOriginal(): Promise<void> {
  await stopAll();
  await stack.restartCourier({ hooked: true });
  await until(async () => (await original.query<{ held_bet: string | null; open_cross: string | null }>('SELECT held_bet, open_cross FROM lanes')).rows.every((r) => r.held_bet === null && r.open_cross === null), (v) => v, 90_000, 'the lane free');
}

/** What the restored courier says where its pass ended unresolved because F's own height, read again, held another block. */
const F_CHANGED_LINE = /under the restore's hold, lane 0x[0-9a-fA-F]+ is not yet reconciled: (nonce \d+: )?the final block's own height, read again, holds another block/;
const CHANGED_HASH = `0x${'cd'.repeat(32)}`;

/**
 * F's own height, read by number once `last` says the pass's last other read of the chain has been made, answered under
 * another hash, once. At that moment, inside the answer itself, the next read of the final block is held as it arrives:
 * the pass that made this read has ended before that read is made, and the next pass waits for the case's `release`.
 */
function changeTheLastRead(F: bigint, last: () => boolean): { changed: bigint[]; release(): void } {
  const changed: bigint[] = [];
  let held: { release(): void } | null = null;
  stack.proxy.rule('eth_getBlockByNumber', {
    kind: 'rewriteResult',
    result: (p, result) => {
      const n = typeof p[0] === 'string' && /^0x[0-9a-fA-F]+$/.test(p[0]) ? BigInt(p[0]) : null;
      if (n !== F || result === null || changed.length > 0 || !last()) return result;
      changed.push(n);
      held = stack.proxy.hold('eth_getBlockByNumber', (q) => q[0] === 'finalized');
      return { ...(result as Record<string, unknown>), hash: CHANGED_HASH };
    },
  });
  return {
    changed,
    release: () => {
      if (held !== null) held.release();
      else stack.proxy.rule('eth_getBlockByNumber', null);
    },
  };
}

/**
 * The restored history, up to the courier that starts on the copy, F held at one height: a copy at a bet's intent; on
 * the database that went on, the bet's transaction mined and filled (`found`), or kept from the chain and written expired
 * unmined (`unmined`), and then the next bet sent and filled; 300 blocks; the operator's shut on the copy.
 */
async function restoredHistory(kind: 'found' | 'unmined', label: string) {
  await backToTheOriginal();
  const hooks = stack.courier.hooks as HookControl;
  const key = stack.rig.accounts.sender.address;
  await quote(await fresh(), url());
  await hooks.arm('after-intent', 1);
  const b = await bet(await fresh(), url());
  assert.equal(b.status, 202, JSON.stringify(b.body));
  const atIntent = await hooks.reached('after-intent');
  const copy = await copyDatabase(`restored_pass_${label}`);
  assert.equal(await crossState(copy.pool, b.hash), 'intent');
  // The intent and the watermark's rise commit together: the intent's nonce is the watermark's.
  const atCopy = await watermarkOf(copy.pool, key);
  const n = BigInt(atCopy.to);
  if (kind === 'found') {
    await hooks.go(atIntent);
    await until(() => crossState(original, b.hash), (s) => s === 'confirmed', 90_000, 'B confirmed on the database that went on');
    assert.equal((await signedRow(original, b.hash))?.nonce, String(n), "B's transaction at the intent's nonce");
  } else {
    const withheld = stack.proxy.withhold();
    try {
      await hooks.go(atIntent);
      await until(() => crossState(original, b.hash), (s) => s === 'sent', 30_000, 'B sent, kept from the chain');
      await quietSpell();
      await until(() => crossState(original, b.hash), (s) => s === 'expired unmined', 120_000, 'B expired unmined on the database that went on');
    } finally {
      withheld.stop();
    }
  }
  // The next bet on the database that went on: a transaction of the key that the copy does not hold.
  await quote(await fresh(), url());
  const next = await bet(await fresh(), url());
  assert.equal(next.status, 202, JSON.stringify(next.body));
  await until(() => crossState(original, next.hash), (s) => s === 'confirmed', 90_000, 'the next bet confirmed on the database that went on');
  const nextRow = await signedRow(original, next.hash);
  assert.equal(nextRow?.nonce, String(kind === 'found' ? n + 1n : n), "the next bet's nonce");
  const nextTx = String(nextRow?.tx_hash).toLowerCase();
  const found = kind === 'found' ? BigInt(((await stack.rig.rpc('eth_getTransactionReceipt', [String((await signedRow(original, b.hash))?.tx_hash)])) as { blockNumber: Hex }).blockNumber) : null;
  const nextBlock = BigInt(((await stack.rig.rpc('eth_getTransactionReceipt', [nextTx])) as { blockNumber: Hex }).blockNumber);
  await stopAll();
  await quietSpell();
  const hold = await shut(copy);
  const F = (await headNow()) - 1n;
  stack.proxy.setFinal(F);
  const FHash = String(((await stack.rig.rpc('eth_getBlockByNumber', [`0x${F.toString(16)}`, false])) as { hash: string }).hash).toLowerCase();
  const anchor = BigInt(String(atCopy.number));
  assert.ok(F - anchor > 256n && F - nextBlock > 256n && (found === null || F - found > 256n), `the anchor and every block found more than 256 below F: ${anchor}, ${found}, ${nextBlock} and ${F}`);
  return { key, b, n, next, nextTx, copy, atCopy, hold, F, FHash, anchor, found, nextBlock };
}

type History = Awaited<ReturnType<typeof restoredHistory>>;

/** Anything the pass writes: the intent moved from intent, the incident line for the next bet's transaction, or the watermark moved. */
async function anyOfThePass(h: History): Promise<boolean> {
  return (await crossState(h.copy.pool, h.b.hash)) !== 'intent' || (await unassociated(h.copy.pool, h.nextTx)).length > 0 || JSON.stringify(await watermarkOf(h.copy.pool, h.key)) !== JSON.stringify(h.atCopy);
}

/** Every write of the pass, as the pass makes them at F: the intent's outcome, the next bet's transaction on the restore's incident, and the watermark at F. */
async function allOfThePass(h: History, kind: 'found' | 'unmined'): Promise<void> {
  assert.equal(await crossState(h.copy.pool, h.b.hash), kind === 'found' ? 'confirmed' : 'expired unmined', "the intent's outcome");
  assert.equal(await outcomeLines(h.copy.pool, h.b.hash), 1, 'one outcome line');
  const ended = (await h.copy.pool.query<{ tx_hash: string | null; hand_offs: number; final_block_number: string }>('SELECT tx_hash, hand_offs, final_block_number::text AS final_block_number FROM crosses WHERE bet_hash = $1', [h.b.hash])).rows[0];
  assert.equal(ended?.final_block_number, String(h.F), 'its final block, the one F the pass held');
  assert.equal(ended?.hand_offs, 0, 'the hand-offs the copy kept');
  if (kind === 'unmined') assert.equal(ended?.tx_hash, null, 'no transaction associated');
  const incident = await unassociated(h.copy.pool, h.nextTx);
  assert.equal(incident.length, 1, "the next bet's transaction, on the restore's incident once");
  assert.equal(incident[0]?.facts.nonce, String(kind === 'found' ? h.n + 1n : h.n), 'at its nonce');
  assert.equal(incident[0]?.facts.restoreLine, h.hold, "the restore's own incident line");
  assert.deepEqual(incident[0]?.facts.final, { number: String(h.F), hash: (incident[0]?.facts.final as { hash: string }).hash, time: (incident[0]?.facts.final as { time: string }).time }, 'at F');
  assert.equal(String((incident[0]?.facts.final as { hash: string }).hash).toLowerCase(), h.FHash, "at F's own hash");
  assert.deepEqual(await watermarkOf(h.copy.pool, h.key), { to: String(kind === 'found' ? h.n + 2n : h.n + 1n), number: String(h.F), hash: h.FHash }, 'the watermark raised to the count at F, anchored at F');
}

/**
 * Under the restore's hold, nothing signed or handed off since `before`: while the intent is open, the lanes as the copy
 * held them, with no new reservation; once the pass has closed it, every lane shut by the hold and none reserved.
 */
async function heldThroughout(h: History, before: { s: number; h: number; lanes: Awaited<ReturnType<typeof lanesOf>> }, intentClosed: boolean): Promise<void> {
  const lanes = await lanesOf(h.copy.pool);
  if (intentClosed) assert.ok(lanes.every((l) => l.reservation === null && l.held_bet === null && l.shut_line === String(h.hold)), `every lane shut by the restore's hold, none reserved: ${JSON.stringify(lanes)}`);
  else assert.deepEqual(lanes, before.lanes, 'no new reservation: the lanes hold what the copy held');
  assert.ok(lanes.every((l) => l.shut_line === String(h.hold)), `every lane shut by the restore's hold: ${JSON.stringify(lanes)}`);
  assert.deepEqual({ s: signed() - before.s, h: handOffs() - before.h }, { s: 0, h: 0 }, 'nothing signed or handed off');
}

for (const kind of ['found', 'unmined'] as const) {
  const story =
    kind === 'found'
      ? "the intent's transaction mined and filled, and the next bet at the next nonce, which the copy does not hold: the pass closes the intent from the chain, then finds the next bet's transaction"
      : "the intent's transaction kept from the chain, written expired unmined on the database that went on, and the next bet at the same nonce: the pass finds that transaction, raises the watermark, and closes the intent expired unmined at its bet's total at F";
  test(`the restore's pass, one decision (${kind}): a copy at a bet's intent; ${story}; 300 blocks, so that every block the pass shows lies more than 256 below F. The pass's last read of F's own height, after every other read of the chain, answers another block: nothing of the pass is written, neither the intent's outcome nor the incident line nor the watermark, and the rig's held final block says the change once; the next pass writes all of it, at F; nothing is reserved, signed or handed off`, async () => {
    const h = await restoredHistory(kind, `${kind}_changed`);
    // The pass's last other read of the chain: the next bet's transaction read by its hash, or the bet's total at F.
    const data = totalOf(h.b.hash);
    let at = stack.proxy.counted.length;
    const lastRead = () =>
      stack.proxy.counted
        .slice(at)
        .some((c) => (kind === 'found' ? c.method === 'eth_getTransactionByHash' && String(c.params?.[0]).toLowerCase() === h.nextTx : c.method === 'eth_call' && JSON.stringify(c.params ?? []).toLowerCase().includes(data)));
    const rule = changeTheLastRead(h.F, lastRead);
    try {
      const before = { s: signed(), h: handOffs(), lanes: await lanesOf(h.copy.pool) };
      at = stack.proxy.counted.length;
      const courier = await startHookedCourier({ ...stack.env, DATABASE_URL: h.copy.url });
      extra.push(courier);
      // The pass at its end: its last read of F answered another block and the pass said so, or it wrote what it found.
      await until(async () => (rule.changed.length > 0 && courier.lines.some((l) => F_CHANGED_LINE.test(l))) || (await anyOfThePass(h)), (v) => v, 180_000, "the pass's last read of F, and the pass's end");
      assert.deepEqual(rule.changed, [h.F], "F's own height read again after the pass's last other read, and answered another block, once");
      await stack.proxy.heldFinalChecked();
      const said = stack.proxy.heldFinalChanged();
      assert.equal(said.length, 1, `the held final block's change said once: ${said.join('; ')}`);
      assert.ok(said[0]?.includes(`held at ${h.F}`) && said[0].includes(CHANGED_HASH), String(said[0]));
      assert.equal(await crossState(h.copy.pool, h.b.hash), 'intent', "nothing of the pass written: the intent's outcome");
      assert.equal(await outcomeLines(h.copy.pool, h.b.hash), 0, 'no outcome line');
      assert.equal((await unassociated(h.copy.pool, h.nextTx)).length, 0, "nothing of the pass written: the next bet's transaction on the restore's incident");
      assert.deepEqual(await watermarkOf(h.copy.pool, h.key), h.atCopy, 'nothing of the pass written: the watermark as the copy held it');
      assert.ok(courier.lines.some((l) => F_CHANGED_LINE.test(l)), courier.lines.slice(-6).join(' | '));
      const read = readByNumber(at);
      assert.ok(read.includes(h.anchor), "the watermark's anchor read by number");
      assert.ok(read.includes(h.nextBlock), "the next bet's block read by number");
      await heldThroughout(h, before, false);
      // The next pass, F's own height answered honestly.
      rule.release();
      await until(() => anyOfThePass(h), (v) => v, 120_000, 'the next pass writes');
      await until(() => crossState(h.copy.pool, h.b.hash), (s) => s !== 'intent', 30_000, "the next pass writes the intent's outcome");
      await allOfThePass(h, kind);
      await heldThroughout(h, before, true);
    } finally {
      rule.release();
      stack.proxy.rule('eth_getBlockByNumber', null);
      stack.proxy.setFinal(null);
      await stopAll();
      await stack.restartCourier({ hooked: true });
    }
  });

  if (kind === 'unmined') {
    test("the restore's pass, one decision (unmined), ended unresolved: the same history, F's own height answered honestly, the bet's total at F refused twice by the node: the pass ends unresolved, and what its evidence earned commits at F, the next bet's transaction on the restore's incident and the watermark at the complete count; the intent stays open, with no outcome; the next pass, the total given, closes it expired unmined; nothing is reserved, signed or handed off", async () => {
      const h = await restoredHistory(kind, 'unmined_unresolved');
      const data = totalOf(h.b.hash);
      let refused = 0;
      stack.proxy.rule('eth_call', { kind: 'refuseIf', refuse: (p) => JSON.stringify(p).toLowerCase().includes(data) && (refused++, true), code: -32000, message: 'the node could not answer' });
      try {
        const before = { s: signed(), h: handOffs(), lanes: await lanesOf(h.copy.pool) };
        const courier = await startHookedCourier({ ...stack.env, DATABASE_URL: h.copy.url });
        extra.push(courier);
        await until(async () => refused, (n) => n >= 2, 180_000, "the bet's total refused twice");
        await until(async () => courier.lines.some((l) => /not yet reconciled: a read at the final block failed twice/.test(l)), (v) => v, 60_000, 'the pass ends unresolved, and says what it lacks');
        const incident = await unassociated(h.copy.pool, h.nextTx);
        assert.equal(incident.length, 1, "what the pass earned, committed though it ended unresolved: the next bet's transaction on the restore's incident");
        assert.deepEqual(await watermarkOf(h.copy.pool, h.key), { to: String(h.n + 1n), number: String(h.F), hash: h.FHash }, 'and the watermark at the complete count, anchored at F');
        assert.equal(await crossState(h.copy.pool, h.b.hash), 'intent', 'the intent stays open');
        assert.equal(await outcomeLines(h.copy.pool, h.b.hash), 0, 'no outcome line');
        await heldThroughout(h, before, false);
        stack.proxy.rule('eth_call', null);
        await until(() => crossState(h.copy.pool, h.b.hash), (s) => s !== 'intent', 120_000, 'the next pass, the total given');
        await allOfThePass(h, kind);
        await heldThroughout(h, before, true);
      } finally {
        stack.proxy.rule('eth_call', null);
        stack.proxy.setFinal(null);
        await stopAll();
        await stack.restartCourier({ hooked: true });
      }
    });
  }

  test(`the restore's pass, one decision (${kind}), its control: the same history, F's own height answered honestly at every read: the first pass writes all of it at F, the intent's outcome, the incident line and the watermark; the rig's held final block says no change; nothing is reserved, signed or handed off`, async () => {
    const h = await restoredHistory(kind, `${kind}_honest`);
    try {
      const before = { s: signed(), h: handOffs(), lanes: await lanesOf(h.copy.pool) };
      const at = stack.proxy.counted.length;
      const courier = await startHookedCourier({ ...stack.env, DATABASE_URL: h.copy.url });
      extra.push(courier);
      await until(() => crossState(h.copy.pool, h.b.hash), (s) => s !== 'intent', 180_000, "the pass writes the intent's outcome");
      await allOfThePass(h, kind);
      assert.ok(!courier.lines.some((l) => F_CHANGED_LINE.test(l)), 'no pass ended on a changed F');
      await stack.proxy.heldFinalChecked();
      assert.deepEqual(stack.proxy.heldFinalChanged(), [], 'the held final block unchanged');
      const read = readByNumber(at);
      assert.ok(read.includes(h.anchor), "the watermark's anchor read by number");
      assert.ok(read.includes(h.nextBlock), "the next bet's block read by number");
      assert.ok(read.includes(h.F), "F's own height read again");
      await heldThroughout(h, before, true);
    } finally {
      stack.proxy.setFinal(null);
      await stopAll();
      await stack.restartCourier({ hooked: true });
    }
  });
}
