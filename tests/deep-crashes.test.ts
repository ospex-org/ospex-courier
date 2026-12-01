import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { keccak256, type Hex } from 'viem';
import type { HDAccount } from 'viem/accounts';
import type { HoldPoint } from '../courier/check/hooks';
import { closeEach } from './support/close';
import type { CourierProcess, HookControl } from './support/courier';
import { orderOn, postOrder, type Order } from './support/orders';
import { clockFrom, crossOf, finalOf, funded, instant, laneOf, numbered, oneCent, quote, until } from './support/quiet';
import { startStack, type Stack } from './support/stack';

// The courier's lives around a bet whose proof reads deep, through the whole courier on the rig: the lane's watermark
// anchored more than 256 blocks below F when the bet is checked. The process killed after the bet's intent, after its
// signature, after its signed record and after its gate, each by the operating system with no chance to clean up; the
// gate's commit acknowledged to nobody, the row standing; and a ran Cross's outcome, its receipt more than 256 below F,
// its commit acknowledged to nobody, the row standing, and its statement lost with its connection, the row not written.
// Then 300 more blocks, and a new life. What the killed life committed survives as it was committed: the Cross's
// transaction by its hash and its one hand-off on record, and the watermark its proof raised; what it did not commit
// carries nothing: the new life closes or settles each Cross from the records and the chain, reads the deep headers
// again, and hands nothing on again. A gate committed with no send made stays a hand-off on record with none at the
// proxy: no send is made for it. Counters run across every process's life.

let stack: Stack;
let pool: pg.Pool;
let next = 40;
const lives = new Set<CourierProcess & { hooks?: HookControl }>();

before(async () => {
  stack = await startStack('deep_crashes', {
    hooked: true,
    blockTime: 2,
    sending: true,
    sendsApart: { unsent: 'a process killed between the gate and the request, or a gate committed and acknowledged to nobody, leaves a hand-off in the records that never reached the node' },
  });
  stack.proxy.finalFollows(1n);
  pool = new pg.Pool({ connectionString: stack.databaseUrl, max: 2 });
});

after(() => closeEach(() => pool?.end(), () => stack?.close()));

const headNow = async () => BigInt((await stack.rig.rpc('eth_blockNumber', [])) as string);
const readByNumber = (from: number) => stack.proxy.counted.slice(from).map(numbered).filter((n): n is bigint => n !== null);
const hooks = () => stack.courier.hooks as HookControl;
const keyCount = async () => BigInt((await stack.rig.rpc('eth_getTransactionCount', [stack.rig.accounts.sender.address, 'latest'])) as string);
/** The requests at the proxy, across every life, that carried a transaction's own bytes, by its hash. */
const requestsOf = (txHash: string | null | undefined): number =>
  txHash === null || txHash === undefined ? 0 : stack.proxy.counted.filter((r) => r.sent !== undefined && keccak256(r.sent as Hex).toLowerCase() === txHash.toLowerCase()).length;
const outcomeLines = async (bet: string) => (await pool.query(`SELECT 1 FROM events WHERE kind IN ('cross confirmed', 'cross reverted') AND bet_hash = $1`, [bet])).rows.length;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** A wait with a bound of its own: the case fails saying what never came, not at the file's time-out. */
async function within(p: Promise<void>, ms: number, what: string): Promise<void> {
  let bound: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([p, new Promise<never>((_, reject) => (bound = setTimeout(() => reject(new Error(`${what}: not within ${ms} ms; the courier's last lines: ${stack.courier.lines.slice(-6).join(' | ')}`)), ms)))]);
  } finally {
    clearTimeout(bound);
  }
}

/** Every signature of every process's life in this file. */
function signed(): number {
  lives.add(stack.courier);
  return [...lives].reduce((n, c) => n + (c.hooks?.signed.length ?? 0), 0);
}

/** The process killed by the operating system, with no chance to clean up. */
async function kill(): Promise<void> {
  lives.add(stack.courier);
  stack.courier.process.kill('SIGKILL');
  await stack.courier.exited;
}

async function restart(): Promise<void> {
  await stack.restartCourier({ hooked: true });
  lives.add(stack.courier);
}

async function market(): Promise<{ game: bigint; M: HDAccount; B: HDAccount }> {
  await instant(stack);
  const game = await stack.rig.createGame();
  const { M, B } = await funded(stack, next);
  next += 2;
  await quote(stack, M, game);
  await clockFrom(stack);
  return { game, M, B };
}

async function betOn(B: HDAccount, game: bigint, life = 30n): Promise<string> {
  const T = await stack.rig.time();
  const b: Order = { ...orderOn(stack.rig, B, { expiry: T + life, oddsTick: 196, riskAmount: 10_000n, gameId: game }), positionType: 1 };
  const posted = await postOrder(stack.courier.url, stack.rig, B, 'take', b, { 'x-forwarded-for': `198.18.245.${next}` });
  assert.equal(posted.status, 202, JSON.stringify(posted.body));
  return String(posted.body.orderHash).toLowerCase();
}

async function quietSpell(): Promise<void> {
  await stack.rig.rpc('evm_setIntervalMining', [0]);
  await stack.rig.rpc('anvil_mine', ['0x12c', '0x2']);
  await clockFrom(stack);
}

async function holdFinal(): Promise<void> {
  stack.proxy.finalFollows(null);
  stack.proxy.setFinal(await headNow());
}

function followFinal(): void {
  stack.proxy.setFinal(null);
  stack.proxy.finalFollows(1n);
}

/** The lane's watermark anchored, and 300 empty blocks after it: the anchor more than 256 below the head. Returns the anchor. */
async function deepAnchor(): Promise<{ number: bigint; hash: Hex }> {
  if ((await laneOf(stack, pool)).anchor === null) {
    const m = await market();
    const first = await oneCent(stack, pool, m.B, m.game);
    assert.equal(first.cross.state, 'confirmed', JSON.stringify(first.cross));
  }
  await quietSpell();
  const lane = await laneOf(stack, pool);
  assert.ok(lane.anchor !== null && (await headNow()) - lane.anchor.number > 256n, `the watermark's anchor more than 256 below the head: ${JSON.stringify(lane, (_, x) => (typeof x === 'bigint' ? x.toString() : x))}`);
  return lane.anchor;
}

/**
 * The next bet, after a life that ended: its proof reads the watermark's anchor by number again, more than 256 below its
 * F, and its own F; it fills once, at the nonce the key had not used. (Its proof raises nothing: the count at its F is the
 * watermark's own, which the killed life's committed proof set.)
 */
async function nextFillsDeep(nonce: bigint): Promise<void> {
  await until(stack, async () => (await pool.query<{ held_bet: string | null }>('SELECT held_bet FROM lanes')).rows.every((r) => r.held_bet === null), (v) => v, 90_000, 'the lane free');
  const lane = await laneOf(stack, pool);
  const m = await market();
  const from = stack.proxy.counted.length;
  const sent = await oneCent(stack, pool, m.B, m.game);
  assert.equal(sent.cross.state, 'confirmed', JSON.stringify(sent.cross));
  assert.deepEqual({ signed: sent.signed, handOffs: sent.handOffs, recorded: sent.cross.hand_offs }, { signed: 1, handOffs: 1, recorded: 1 }, 'the next bet: one signature, one hand-off');
  assert.equal(BigInt(sent.cross.nonce as string), nonce, 'at the nonce the key had not used');
  const F = BigInt(sent.cross.proofF as string);
  assert.ok(lane.anchor !== null && F - lane.anchor.number > 256n, "the watermark's anchor more than 256 below the next bet's F");
  const read = readByNumber(from);
  assert.ok(read.includes(lane.anchor.number), "the new life's proof read the watermark's anchor by number");
  assert.ok(read.includes(F), 'and its own F');
}

interface Row {
  state: string;
  not_sent_reason: string | null;
  hand_offs: number;
  tx_hash: string | null;
  nonce: string | null;
  final_block_number: string | null;
  outcome_at: Date | null;
  recorded: Record<string, unknown> | null;
  proofF: string | null;
}

async function row(bet: string): Promise<Row | null> {
  const { rows } = await pool.query<Row>(
    `SELECT state, not_sent_reason, hand_offs, tx_hash, nonce::text AS nonce, final_block_number::text AS final_block_number, outcome_at, recorded,
            checked->'send'->'nonce'->'final'->>'number' AS "proofF"
     FROM crosses WHERE bet_hash = $1`,
    [bet],
  );
  return rows[0] ?? null;
}

/** The points of a bet's send at which the process is killed, what the killed life leaves on record, and how the new life ends the Cross. */
const KILLS: Array<{ point: HoldPoint; left: string; ends: string; reason?: string; signedAtMost: number; recorded: number }> = [
  { point: 'after-intent', left: 'intent', ends: 'not sent', reason: 'COURIER_RESTARTED', signedAtMost: 0, recorded: 0 },
  { point: 'after-signature', left: 'intent', ends: 'not sent', reason: 'COURIER_RESTARTED', signedAtMost: 1, recorded: 0 },
  { point: 'after-signed-record', left: 'signed', ends: 'not sent', reason: 'COURIER_RESTARTED', signedAtMost: 1, recorded: 0 },
  { point: 'after-gate', left: 'handing off', ends: 'expired unmined', signedAtMost: 1, recorded: 1 },
];

for (const k of KILLS) {
  test(`the process killed ${k.point}, the bet's proof having read the watermark's anchor more than 256 blocks below its F: the row left ${k.left}; then 300 blocks and a new life, which closes the Cross ${k.ends}${k.reason === undefined ? '' : ` ${k.reason}`} from the records and the chain, with ${k.recorded} hand-off on record and none at the proxy, at most ${k.signedAtMost} signature across both lives, no transaction of the key mined, and the watermark where the killed life's committed proof raised it; the next bet's proof reads the deep anchor again and fills once`, async () => {
    const anchor = await deepAnchor();
    const m = await market();
    const before = { signed: signed(), handOffs: stack.proxy.count('eth_sendRawTransaction'), count: await keyCount() };
    const from = stack.proxy.counted.length;
    await hooks().arm(k.point, 1);
    const bet = await betOn(m.B, m.game);
    await hooks().reached(k.point);
    assert.ok(readByNumber(from).includes(anchor.number), "the killed life's proof read the watermark's anchor by number");
    const left = await row(bet);
    assert.equal(left?.state, k.left, `the row the killed life left: ${JSON.stringify(left)}`);
    const proofF = BigInt(String(left?.proofF));
    assert.ok(proofF - anchor.number > 256n, `the anchor more than 256 below the killed proof's F: ${anchor.number} and ${proofF}`);
    await kill();
    await quietSpell();
    await restart();
    const ended = (await until(stack, () => row(bet), (r) => r !== null && r.state === k.ends, 120_000, `the Cross of ${bet}`)) as Row;
    if (k.reason !== undefined) assert.equal(ended.not_sent_reason, k.reason);
    assert.equal(ended.hand_offs, k.recorded, 'the hand-offs on record, as the killed life committed them');
    if (left?.tx_hash !== null) assert.equal(ended.tx_hash, left?.tx_hash, "the transaction's identity, as the killed life committed it");
    assert.equal(requestsOf(ended.tx_hash), 0, 'no request at the proxy carried its bytes');
    assert.equal(stack.proxy.count('eth_sendRawTransaction') - before.handOffs, 0, 'nothing handed off for it');
    assert.ok(signed() - before.signed <= k.signedAtMost, `signatures: ${signed() - before.signed}`);
    assert.equal(await keyCount(), before.count, 'no transaction of the key mined');
    assert.equal(String((await laneOf(stack, pool)).anchor?.number), String(proofF), "the watermark where the killed life's committed proof raised it");
    await nextFillsDeep(before.count);
  });
}

test("the gate's commit acknowledged to nobody, the row standing, the bet's proof having read the deep anchor: the life that wrote it hands nothing on; killed, then 300 blocks and a new life: the Cross is expired unmined, its one hand-off on record and none at the proxy, one signature, no transaction of the key mined; no send is made for the committed gate; the next bet reads the deep anchor again and fills once", async () => {
  const anchor = await deepAnchor();
  const m = await market();
  const before = { signed: signed(), handOffs: stack.proxy.count('eth_sendRawTransaction'), count: await keyCount() };
  const from = stack.proxy.counted.length;
  const cut = stack.dbRelay.dropCommitAfter("SET state = 'handing off'");
  const bet = await betOn(m.B, m.game);
  await within(cut, 60_000, "the gate's commit");
  assert.ok(readByNumber(from).includes(anchor.number), "the proof read the watermark's anchor by number");
  // The commit stands, and the life that made it never heard so: it reads the gate back, and hands nothing on.
  await until(stack, async () => stack.courier.lines.some((l) => /the gate's commit was not acknowledged and reads back as handing off; nothing is handed over/.test(l)), (v) => v, 60_000, 'the life that wrote the gate reads it back');
  const standing = await row(bet);
  assert.deepEqual([standing?.state, standing?.hand_offs], ['handing off', 1], `the gate committed: ${JSON.stringify(standing)}`);
  assert.equal(requestsOf(standing?.tx_hash), 0, 'nothing handed on by the life that wrote it');
  await kill();
  await quietSpell();
  await restart();
  const ended = (await until(stack, () => row(bet), (r) => r !== null && r.state === 'expired unmined', 120_000, `the Cross of ${bet}`)) as Row;
  assert.deepEqual({ handOffs: ended.hand_offs, txHash: ended.tx_hash, ofItsBytes: requestsOf(ended.tx_hash) }, { handOffs: 1, txHash: standing?.tx_hash, ofItsBytes: 0 }, 'one hand-off on record, the transaction the row holds, and none at the proxy');
  assert.deepEqual({ signed: signed() - before.signed, handOffs: stack.proxy.count('eth_sendRawTransaction') - before.handOffs }, { signed: 1, handOffs: 0 }, 'one signature, and no send');
  assert.equal(await keyCount(), before.count, 'no transaction of the key mined');
  await nextFillsDeep(before.count);
});

for (const committed of [true, false]) {
  test(`a ran Cross's outcome, its receipt more than 256 blocks below F at its look, ${committed ? 'committed and its acknowledgement lost, the row standing confirmed' : 'its statement lost with its connection, the row not written'}: the life that wrote it killed, then a new life: the Cross is confirmed once, with one outcome line${committed ? ', the outcome as the killed life committed it' : ', the new life having read the deep receipt header by number and F again'}; one signature and one hand-off across both lives, by its own bytes, and the next bet fills once`, async () => {
    const m = await market();
    await holdFinal();
    const before = { signed: signed(), handOffs: stack.proxy.count('eth_sendRawTransaction') };
    const bet = await betOn(m.B, m.game);
    const pending = await until(stack, () => crossOf(pool, bet), (c) => c?.state === 'pending', 60_000, 'pending above the held final block');
    const receipt = BigInt(String(pending?.receipt_block_number));
    await quietSpell();
    const marker = 'final_block_number = $3, final_block_hash = $4';
    const cut = committed ? stack.dbRelay.dropCommitAfter(marker) : stack.dbRelay.dropAnswerAfter(marker);
    followFinal();
    await within(cut, 120_000, "the outcome's statement");
    // The life that wrote it reaches its database no more, and is killed.
    stack.dbRelay.hold();
    try {
      await kill();
    } finally {
      stack.dbRelay.release();
    }
    const left = await row(bet);
    if (committed) {
      assert.equal(left?.state, 'confirmed', `the outcome committed: ${JSON.stringify(left)}`);
      assert.equal(await outcomeLines(bet), 1, 'its one outcome line, committed with it');
    } else {
      assert.equal(left?.state, 'pending', `the outcome not written: ${JSON.stringify(left)}`);
      assert.equal(await outcomeLines(bet), 0, 'no outcome line');
    }
    const from = stack.proxy.counted.length;
    await restart();
    const c = await finalOf(stack, pool, bet);
    assert.equal(c.state, 'confirmed', JSON.stringify(c));
    const ended = (await row(bet)) as Row;
    // Where the killed life committed the outcome, it is held to the record again below, once the new life has taken
    // the next bet: the lane reserves a bet only after every open Cross is settled from the chain.
    if (!committed) {
      const F = BigInt(String(ended.final_block_number));
      assert.ok(F - receipt > 256n, `its receipt more than 256 below F: ${receipt} and ${F}`);
      const read = readByNumber(from);
      assert.ok(read.includes(receipt), "the new life read the receipt's header by number");
      assert.ok(read.includes(F), 'and its own last check of F');
    }
    assert.equal(await outcomeLines(bet), 1, 'one outcome line');
    assert.deepEqual({ signed: signed() - before.signed, handOffs: stack.proxy.count('eth_sendRawTransaction') - before.handOffs, recorded: ended.hand_offs, ofItsBytes: requestsOf(ended.tx_hash) }, { signed: 1, handOffs: 1, recorded: 1, ofItsBytes: 1 }, 'one signature and one hand-off across both lives');
    const n = await market();
    const sent = await oneCent(stack, pool, n.B, n.game);
    assert.equal(sent.cross.state, 'confirmed', JSON.stringify(sent.cross));
    assert.deepEqual({ signed: sent.signed, handOffs: sent.handOffs }, { signed: 1, handOffs: 1 });
    if (committed) {
      const still = (await row(bet)) as Row;
      assert.deepEqual({ outcomeAt: still.outcome_at?.toISOString(), recorded: still.recorded, F: still.final_block_number }, { outcomeAt: left?.outcome_at?.toISOString(), recorded: left?.recorded, F: left?.final_block_number }, 'the outcome as the killed life committed it, written once');
    }
  });
}
