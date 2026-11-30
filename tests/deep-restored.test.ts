import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { after, before, beforeEach, test } from 'node:test';
import pg from 'pg';
import { encodeFunctionData, type Abi, type Hex } from 'viem';
import type { HDAccount } from 'viem/accounts';
import { RELAY_SENDER_SLOT } from '../courier/chain/abi';
import { closeEach } from './support/close';
import { startHookedCourier, type CourierProcess, type HookControl } from './support/courier';
import { testKeystoreFor } from './support/keystore';
import { orderOn, postOrder as postOrderFrom, type Order } from './support/orders';
import { numbered } from './support/quiet';
import { startStack, type Stack } from './support/stack';
import { postStop as postStopFrom, stopMessage } from './support/stops';

// A database restored from an older copy, after a quiet spell, through the whole courier on the rig: every anchor the
// restored courier's decisions stand on lies more than 256 blocks below F. A found intent whose bet's total at F the node
// cannot give, twice; a copy at a bet's signed record, with a stop recorded after the copy and lost with it, the relay's
// sender rotated to a new key before the restored courier starts; and a copy at a bet's intent whose transaction never
// reached the chain, the database that went on having written it expired unmined, an outcome lost with the restore. In
// each, reconciliation finishes from the chain, while every lane, the newly rotated key's among them, stays shut by the
// restore's hold: nothing is reserved, signed or handed off, the door takes no bet, and the clear is refused. The copies,
// the operator's shut and the counts across every process's life are restore.test.ts's own.

let stack: Stack;
let original: pg.Pool;
const pools: pg.Pool[] = [];
const url = () => stack.courier.url;

let from: Record<string, string> = {};
let nextAddress = 0;
beforeEach(() => {
  const n = nextAddress++;
  from = { 'x-forwarded-for': `198.18.244.${1 + (n % 250)}` };
});
const postOrder = (...a: Parameters<typeof postOrderFrom>) => postOrderFrom(a[0], a[1], a[2], a[3], a[4], a[5] ?? from);
const postStop = (...a: Parameters<typeof postStopFrom>) => postStopFrom(a[0], a[1], a[2], a[3], a[4], a[5] ?? from);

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
  stack = await startStack('deep_restored', {
    hooked: true,
    blockTime: 2,
    sending: true,
    sendsApart: { copies: "this file's couriers on copies of the database send through the stack's proxy and keep their records in the copies" },
  });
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

/** The clear of a lane on the copy, refused: the lane is shut at a restore, and its shut line stays. */
async function clearRefused(copy: { url: string; pool: pg.Pool }, lane: string): Promise<void> {
  const shutLine = async () => (await copy.pool.query<{ s: string | null }>('SELECT shut_line::text AS s FROM lanes WHERE sender = $1', [lane.toLowerCase()])).rows[0]?.s ?? null;
  const before = await shutLine();
  const clear = await operator(copy.url, ['clear', '--lane', lane, '--found', 'the restore and its recovery, read whole']);
  assert.equal(clear.status, 1, clear.out);
  assert.match(clear.out, /shut at a restore/);
  assert.equal(await shutLine(), before, 'the restore hold retained');
}

async function stopAll(): Promise<void> {
  signed();
  await stack.courier.stop();
  for (const c of extra) await c.stop();
  extra = [];
}

/** The relay's sender set to `who`, as the timelock's call leaves it, and `who` funded with POL. */
async function setRelaySender(who: string): Promise<void> {
  await stack.rig.rpc('anvil_setBalance', [who, '0x56bc75e2d63100000']);
  await stack.rig.rpc('anvil_setStorageAt', [stack.rig.addresses.relay, `0x${RELAY_SENDER_SLOT.toString(16)}`, `0x${who.slice(2).toLowerCase().padStart(64, '0')}`]);
}

/** 300 empty blocks, two seconds apart on the chain's clock, and the chain on its clock again. */
async function quietSpell(): Promise<void> {
  await stack.rig.rpc('evm_setIntervalMining', [0]);
  await stack.rig.rpc('anvil_mine', ['0x12c', '0x2']);
  await stack.rig.rpc('evm_setIntervalMining', [2]);
}

const lanesOf = async (pool: pg.Pool) => (await pool.query<{ sender: string; reservation: string | null; held_bet: string | null; shut_line: string | null }>('SELECT sender, reservation::text AS reservation, held_bet, shut_line::text AS shut_line FROM lanes ORDER BY sender')).rows;
const zeroReservations = async (pool: pg.Pool) => ((await pool.query<{ n: string }>('SELECT count(*)::text AS n FROM lanes WHERE reservation IS NOT NULL')).rows[0] as { n: string }).n;
const outcomeLines = async (pool: pg.Pool, h: string) => (await pool.query(`SELECT 1 FROM events WHERE kind IN ('cross confirmed', 'cross reverted', 'cross expired unmined') AND bet_hash = $1`, [h])).rows.length;
const watermarkAnchor = async (pool: pg.Pool, key: string) => BigInt(String((await pool.query<{ n: string }>('SELECT verified_block_number::text AS n FROM lanes WHERE sender = $1', [key.toLowerCase()])).rows[0]?.n));
const totalOf = (h: string) => encodeFunctionData({ abi: stack.rig.abis.OspexMatching as Abi, functionName: 's_filledRisk', args: [h as Hex] }).slice(2).toLowerCase();

/** The stack's own courier back on the database that was not restored, the relay's sender its own key: for the next timeline. */
async function backToTheOriginal(): Promise<void> {
  await stopAll();
  await setRelaySender(stack.rig.accounts.sender.address);
  await stack.restartCourier({ hooked: true });
  await until(async () => (await original.query<{ held_bet: string | null; open_cross: string | null }>('SELECT held_bet, open_cross FROM lanes')).rows.every((r) => r.held_bet === null && r.open_cross === null), (v) => v, 90_000, 'the lane free');
}

test("a copy taken at the bet's intent, its transaction then sent and filled by the courier that went on, and 300 blocks before the restored courier starts: the bet's total at F, which the found intent's outcome is held to, refused twice by the node, leaves the intent unresolved, with no mark, no outcome line and nothing reserved, signed or handed off; given at a later look, the Cross is confirmed with the totals the database that went on recorded, the watermark's anchor and the block found more than 256 below F, each read by number with F's own height again; the hold stands, and the clear is refused", async () => {
  await backToTheOriginal();
  const hooks = stack.courier.hooks as HookControl;
  await quote(await fresh(), url());
  await hooks.arm('after-intent', 1);
  const b = await bet(await fresh(), url());
  assert.equal(b.status, 202, JSON.stringify(b.body));
  const atIntent = await hooks.reached('after-intent');
  const copy = await copyDatabase('deep_restored_total');
  assert.equal(await crossState(copy.pool, b.hash), 'intent');
  await hooks.go(atIntent);
  await until(() => crossState(original, b.hash), (s) => s === 'confirmed', 90_000, 'B confirmed on the database that went on');
  const settled = (await original.query<{ tx_hash: string; recorded: Record<string, unknown> }>('SELECT tx_hash, recorded FROM crosses WHERE bet_hash = $1', [b.hash])).rows[0] as { tx_hash: string; recorded: Record<string, unknown> };
  await stopAll();
  await shut(copy);
  const key = stack.rig.accounts.sender.address;
  const anchor = await watermarkAnchor(copy.pool, key);
  const found = BigInt(((await stack.rig.rpc('eth_getTransactionReceipt', [settled.tx_hash])) as { blockNumber: Hex }).blockNumber);
  await quietSpell();
  let refused = 0;
  const data = totalOf(b.hash);
  stack.proxy.rule('eth_call', { kind: 'refuseIf', refuse: (p) => JSON.stringify(p).toLowerCase().includes(data) && (refused++, true), code: -32000, message: 'the node could not answer' });
  try {
    const before = { s: signed(), h: handOffs(), lanes: await lanesOf(copy.pool) };
    const at = stack.proxy.counted.length;
    const courier = await startHookedCourier({ ...stack.env, DATABASE_URL: copy.url });
    extra.push(courier);
    await until(async () => refused, (n) => n >= 2, 120_000, "the bet's total refused twice");
    await until(async () => courier.lines.some((l) => /not yet reconciled: .*failed twice/.test(l)), (v) => v, 60_000, 'the recovery says what it lacks');
    const row = (await copy.pool.query<{ state: string; hand_offs: number; tx_hash: string | null }>('SELECT state, hand_offs, tx_hash FROM crosses WHERE bet_hash = $1', [b.hash])).rows[0];
    assert.deepEqual(row, { state: 'intent', hand_offs: 0, tx_hash: null }, 'unresolved, with nothing associated');
    assert.equal(await outcomeLines(copy.pool, b.hash), 0, 'no outcome line');
    assert.deepEqual(await lanesOf(copy.pool), before.lanes, 'no new reservation: the lanes hold what the copy held');
    assert.deepEqual({ s: signed() - before.s, h: handOffs() - before.h }, { s: 0, h: 0 }, 'nothing signed or handed off');
    stack.proxy.rule('eth_call', null);
    await until(() => crossState(copy.pool, b.hash), (s) => s === 'confirmed', 120_000, 'settled once the total is given');
    const ended = (await copy.pool.query<{ tx_hash: string; hand_offs: number; recorded: Record<string, unknown>; final_block_number: string }>('SELECT tx_hash, hand_offs, recorded, final_block_number::text AS final_block_number FROM crosses WHERE bet_hash = $1', [b.hash])).rows[0];
    assert.deepEqual({ tx: ended?.tx_hash, handOffs: ended?.hand_offs, totals: ended?.recorded.totals }, { tx: settled.tx_hash, handOffs: 0, totals: settled.recorded.totals }, "the found transaction, the hand-offs the copy kept, and the totals the database that went on recorded");
    const F = BigInt(String(ended?.final_block_number));
    assert.ok(F - anchor > 256n && F - found > 256n, `the anchor and the found block more than 256 below F: ${anchor}, ${found} and ${F}`);
    const read = readByNumber(at);
    assert.ok(read.includes(anchor), "the watermark's anchor read by number");
    assert.ok(read.includes(found), 'the block found read by number');
    assert.ok(read.includes(F), "F's own height read again");
    assert.equal(await zeroReservations(copy.pool), '0', 'the hold stands');
    assert.deepEqual({ s: signed() - before.s, h: handOffs() - before.h }, { s: 0, h: 0 }, 'nothing signed or handed off');
    await clearRefused(copy, key);
  } finally {
    stack.proxy.rule('eth_call', null);
    await stopAll();
    await stack.restartCourier({ hooked: true });
  }
});

test("a copy taken at the bet's signed record, a stop recorded after the copy on the database that went on, the bet's withheld transaction then mined and filled, 300 blocks, and the relay's sender rotated to a new key before the restored courier starts on that key: the new key's lane is made shut by the restore's hold, beside the old key's; the signed Cross is reconciled by the hash the copy kept, its receipt more than 256 below F, read by number with F's own height again, confirmed with the hand-offs the copy kept; the lost stop is not on the copy, and its quote takes no bet: the door takes none; nothing is reserved, signed or handed off, and the clear is refused for both lanes", async () => {
  await backToTheOriginal();
  const hooks = stack.courier.hooks as HookControl;
  const oldKey = stack.rig.accounts.sender.address;
  await quote(await fresh(), url());
  const M2 = await fresh();
  const lost = await quote(M2, url());
  await hooks.arm('after-signed-record', 1);
  const b = await bet(await fresh(), url());
  assert.equal(b.status, 202, JSON.stringify(b.body));
  const held = await hooks.reached('after-signed-record');
  const copy = await copyDatabase('deep_restored_signed');
  const kept = (await copy.pool.query<{ state: string; tx_hash: string | null; hand_offs: number }>('SELECT state, tx_hash, hand_offs FROM crosses WHERE bet_hash = $1', [b.hash])).rows[0];
  assert.equal(kept?.state, 'signed');
  const withheld = stack.proxy.withhold();
  const K2 = stack.rig.account(30);
  try {
    await hooks.go(held);
    await until(() => crossState(original, b.hash), (s) => s === 'sent', 30_000, 'B sent, kept from the chain');
    // The stop, recorded on the database that goes on, after the copy.
    const stop = await postStop(url(), stack.rig, M2, stopMessage(M2.address, [lost as Hex]));
    assert.equal(stop.status, 200, JSON.stringify(stop.body));
    await stopAll();
    withheld.stop();
    // B's transaction mined while the old key is still the relay's sender, before the bet's expiry: it fills.
    await withheld.forward();
    const mined = await until(async () => (await stack.rig.rpc('eth_getTransactionReceipt', [kept?.tx_hash])) as { blockNumber: Hex; status: Hex } | null, (r) => r !== null, 30_000, "B's transaction mined");
    assert.equal(mined?.status, '0x1', 'B filled on the chain');
    const receipt = BigInt((mined as { blockNumber: Hex }).blockNumber);
    await quietSpell();
    const hold = await shut(copy);
    await setRelaySender(K2.address);
    const store = testKeystoreFor(K2.address);
    assert.ok(store !== null);
    const before = { s: signed(), h: handOffs() };
    const at = stack.proxy.counted.length;
    const courier = await startHookedCourier({ ...stack.env, DATABASE_URL: copy.url, COURIER_ADDRESS: K2.address, COURIER_KEYSTORE_JSON: store.json, COURIER_KEYSTORE_PASSWORD: store.password });
    extra.push(courier);
    const k2Lane = await until(async () => (await copy.pool.query<{ shut_line: string | null }>('SELECT shut_line::text AS shut_line FROM lanes WHERE sender = $1', [K2.address.toLowerCase()])).rows, (r) => r.length === 1, 30_000, "the new key's lane");
    assert.equal(k2Lane[0]?.shut_line, String(hold), "the new key's lane, made shut by the restore's hold");
    await until(() => crossState(copy.pool, b.hash), (s) => s === 'confirmed', 120_000, 'reconciled by its hash');
    const row = (await copy.pool.query<{ tx_hash: string | null; hand_offs: number; final_block_number: string }>('SELECT tx_hash, hand_offs, final_block_number::text AS final_block_number FROM crosses WHERE bet_hash = $1', [b.hash])).rows[0];
    assert.deepEqual({ tx: row?.tx_hash, handOffs: row?.hand_offs }, { tx: kept?.tx_hash, handOffs: kept?.hand_offs }, 'the hash and the hand-offs the copy kept');
    const F = BigInt(String(row?.final_block_number));
    assert.ok(F - receipt > 256n, `its receipt more than 256 below F: ${receipt} and ${F}`);
    const read = readByNumber(at);
    assert.ok(read.includes(receipt), "its receipt's header read by number");
    assert.ok(read.includes(F), "F's own height read again");
    // The stop lost with the restore: not on the copy, and the door takes no bet against its quote, nor any other.
    assert.equal((await copy.pool.query('SELECT 1 FROM stops WHERE hash = $1', [lost])).rows.length, 0, 'the stop is not on the copy');
    assert.equal((await original.query('SELECT 1 FROM stops WHERE hash = $1', [lost])).rows.length, 1, 'it stands on the database that went on');
    const refused = await bet(await fresh(), courier.url);
    assert.equal(refused.status, 503, JSON.stringify(refused.body));
    assert.equal(refused.body.code, 'NOT_TAKING_BETS');
    const lanes = await lanesOf(copy.pool);
    assert.ok(lanes.length === 2 && lanes.every((l) => l.reservation === null && l.shut_line === String(hold)), `every lane, the new key's among them, shut by the restore's hold and none reserved: ${JSON.stringify(lanes)}`);
    assert.deepEqual({ s: signed() - before.s, h: handOffs() - before.h }, { s: 0, h: 0 }, 'nothing signed or handed off on the restored database');
    await clearRefused(copy, oldKey);
    await clearRefused(copy, K2.address);
  } finally {
    withheld.stop();
    await setRelaySender(oldKey);
    await stopAll();
    await stack.restartCourier({ hooked: true });
  }
});

test("a copy taken at the bet's intent, its transaction never reaching the chain, and the database that went on having written it expired unmined after 300 blocks: on the copy that outcome is lost; the restored courier's recovery, its anchors more than 256 below F, leaves the intent unresolved while the bet's total at F is refused, twice; given, the Cross is expired unmined with the hand-offs the copy kept, no transaction associated; nothing is reserved, signed or handed off, the hold stands, and the clear is refused", async () => {
  await backToTheOriginal();
  const hooks = stack.courier.hooks as HookControl;
  const key = stack.rig.accounts.sender.address;
  await quote(await fresh(), url());
  await hooks.arm('after-intent', 1);
  const b = await bet(await fresh(), url());
  assert.equal(b.status, 202, JSON.stringify(b.body));
  const held = await hooks.reached('after-intent');
  const copy = await copyDatabase('deep_restored_unmined');
  assert.equal(await crossState(copy.pool, b.hash), 'intent');
  const intentBlock = BigInt(String((await copy.pool.query<{ n: string }>('SELECT block_number::text AS n FROM crosses WHERE bet_hash = $1', [b.hash])).rows[0]?.n));
  const withheld = stack.proxy.withhold();
  let refused = 0;
  try {
    await hooks.go(held);
    await until(() => crossState(original, b.hash), (s) => s === 'sent', 30_000, 'B sent, kept from the chain');
    // 300 blocks, past the bet's expiry: the database that goes on writes it expired unmined.
    await quietSpell();
    await until(() => crossState(original, b.hash), (s) => s === 'expired unmined', 120_000, 'B expired unmined on the database that went on');
    await stopAll();
    withheld.stop();
    const hold = await shut(copy);
    const anchor = await watermarkAnchor(copy.pool, key);
    const data = totalOf(b.hash);
    stack.proxy.rule('eth_call', { kind: 'refuseIf', refuse: (p) => JSON.stringify(p).toLowerCase().includes(data) && (refused++, true), code: -32000, message: 'the node could not answer' });
    const before = { s: signed(), h: handOffs(), lanes: await lanesOf(copy.pool) };
    const at = stack.proxy.counted.length;
    const courier = await startHookedCourier({ ...stack.env, DATABASE_URL: copy.url });
    extra.push(courier);
    await until(async () => refused, (n) => n >= 2, 120_000, "the bet's total refused twice");
    await until(() => Promise.resolve(courier.lines.some((l) => /the bet's total filled at the final block|a read at the final block failed twice/.test(l))), (v) => v, 60_000, 'the recovery says what it lacks');
    assert.equal(await crossState(copy.pool, b.hash), 'intent', 'unresolved while the total is missing');
    assert.equal(await outcomeLines(copy.pool, b.hash), 0, 'no outcome line');
    assert.deepEqual(await lanesOf(copy.pool), before.lanes, 'no new reservation: the lanes hold what the copy held');
    stack.proxy.rule('eth_call', null);
    await until(() => crossState(copy.pool, b.hash), (s) => s === 'expired unmined', 120_000, 'expired unmined');
    const ended = (await copy.pool.query<{ hand_offs: number; tx_hash: string | null; final_block_number: string; recorded: Record<string, unknown> }>('SELECT hand_offs, tx_hash, final_block_number::text AS final_block_number, recorded FROM crosses WHERE bet_hash = $1', [b.hash])).rows[0];
    assert.deepEqual({ handOffs: ended?.hand_offs, tx: ended?.tx_hash }, { handOffs: 0, tx: null }, 'the hand-offs the copy kept, no transaction associated');
    const line = (await copy.pool.query<{ facts: Record<string, unknown> }>(`SELECT facts FROM events WHERE kind = 'cross expired unmined' AND bet_hash = $1`, [b.hash])).rows;
    assert.equal(line.length, 1, 'one outcome line');
    assert.equal(line[0]?.facts.restored, 'intent');
    const F = BigInt(String(ended?.final_block_number));
    assert.ok(F - intentBlock > 256n && F - anchor > 256n, `the intent's block and the watermark's anchor more than 256 below F: ${intentBlock}, ${anchor} and ${F}`);
    const read = readByNumber(at);
    assert.ok(read.includes(anchor), "the watermark's anchor read by number");
    assert.ok(read.includes(F), "F's own height read again");
    const lanes = await lanesOf(copy.pool);
    assert.ok(lanes.every((l) => l.reservation === null && l.shut_line === String(hold)), `every lane shut by the restore's hold, none reserved: ${JSON.stringify(lanes)}`);
    assert.deepEqual({ s: signed() - before.s, h: handOffs() - before.h }, { s: 0, h: 0 }, 'nothing signed or handed off');
    await clearRefused(copy, key);
  } finally {
    stack.proxy.rule('eth_call', null);
    withheld.stop();
    await stopAll();
    await stack.restartCourier({ hooked: true });
  }
});
