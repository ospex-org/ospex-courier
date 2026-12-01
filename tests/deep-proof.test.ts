import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import pg from 'pg';
import type { Hex } from 'viem';
import type { HDAccount } from 'viem/accounts';
import { closeEach } from './support/close';
import type { HookControl } from './support/courier';
import { orderOn, postOrder, type Order } from './support/orders';
import { balance, clockFrom, crossOf, filledOnce, finalOf, funded, instant, laneOf, numbered, oneCent, quote, until } from './support/quiet';
import { startStack, type Stack } from './support/stack';

// The nonce proof's counts and its watermark at a proved-compatible F, each with its evidence more than 256 blocks
// below F, through the whole courier on the rig: a receipt the records hold, on F's chain, at a nonce at or above the
// key's count there; the watermark moved by another writer while the proof's last check is in flight, so that the
// proof's raise loses its compare-and-swap; and a count that rose only on a branch the chain took back, its receipt
// still served by the node after the branch is gone.

let stack: Stack;
let pool: pg.Pool;
let next = 40;

before(async () => {
  stack = await startStack('deep_proof', { hooked: true, blockTime: 2, sending: true });
  stack.proxy.finalFollows(1n);
  pool = new pg.Pool({ connectionString: stack.databaseUrl, max: 2 });
});

after(() => closeEach(() => pool?.end(), () => stack?.close()));

const hooks = () => stack.courier.hooks as HookControl;
const key = () => stack.rig.accounts.sender.address.toLowerCase();
const headNow = async () => BigInt((await stack.rig.rpc('eth_blockNumber', [])) as string);
const countNow = async () => BigInt((await stack.rig.rpc('eth_getTransactionCount', [stack.rig.accounts.sender.address, 'latest'])) as string);
const readByNumber = (from: number) => stack.proxy.counted.slice(from).map(numbered).filter((n): n is bigint => n !== null);
const STOPPED_LINE = /takes no more bets until it restarts|sends nothing more until it restarts/;
const stops = () => stack.courier.lines.filter((l) => STOPPED_LINE.test(l)).length;
const FINAL = ['confirmed', 'reverted', 'not sent', 'expired unmined', 'replaced'];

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
  const posted = await postOrder(stack.courier.url, stack.rig, B, 'take', b, { 'x-forwarded-for': `198.18.250.${next}` });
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

/** A real Cross of one cent, sent and filled once, on a game of its own; then a quiet spell of 300 empty blocks. Its bet. */
async function earlierThenQuiet(): Promise<{ bet: string; receipt: bigint }> {
  const { game, M, B } = await market();
  const before = await balance(stack, M.address);
  const sent = await oneCent(stack, pool, B, game);
  filledOnce(sent, (await balance(stack, M.address)) - before);
  await quietSpell();
  return { bet: sent.bet, receipt: BigInt(String(sent.cross.receipt_block_number)) };
}

/** The bet at its end: lapsed or refused at its turn, with no Cross, or its Cross final. */
async function betDone(bet: string, ms = 120_000): Promise<{ bet: string | null; cross: string | null }> {
  return until(
    stack,
    async () => ({ bet: (await pool.query<{ bet_state: string | null }>('SELECT bet_state FROM orders WHERE hash = $1', [bet])).rows[0]?.bet_state ?? null, cross: (await crossOf(pool, bet))?.state ?? null }),
    (v) => v.bet === 'lapsed' || v.bet === 'refused' || (v.cross !== null && FINAL.includes(v.cross)),
    ms,
    `the end of ${bet}`,
  );
}

/** Whether `p` resolved within `ms`. */
async function inTime(p: Promise<void>, ms: number): Promise<boolean> {
  let bound: ReturnType<typeof setTimeout> | undefined;
  const arrived = await Promise.race([p.then(() => true), new Promise<boolean>((r) => (bound = setTimeout(() => r(false), ms)))]);
  clearTimeout(bound);
  return arrived;
}

/**
 * The last check of F held as it arrives: once a header more than 260 blocks below the head has been read by number,
 * the next header read by number within ten blocks of the head is held, once, until released. The height held is kept.
 */
function holdTheLastCheck(head: bigint): { arrived: Promise<void>; release(): void; at: bigint[] } {
  const at: bigint[] = [];
  let deepSeen = false;
  const held = stack.proxy.hold('eth_getBlockByNumber', (p) => {
    const n = typeof p[0] === 'string' && /^0x[0-9a-fA-F]+$/.test(p[0]) ? BigInt(p[0]) : null;
    if (n === null || at.length > 0) return false;
    if (n + 260n < head) deepSeen = true;
    else if (deepSeen && n + 10n > head) {
      at.push(n);
      return true;
    }
    return false;
  });
  return { arrived: held.arrived, release: () => held.release(), at };
}

test("a receipt the records hold, on F's chain, at a nonce at or above the key's count there, the receipt more than 256 blocks below F: shown on F's chain by its header read by number and F's own height read again, it is a contradiction; nothing is signed, this process stops sending, and an incident holds the reads; the row put right and the courier started again, the next bet fills once", async () => {
  const earlier = await earlierThenQuiet();
  const count = await countNow();
  const nonce = (await pool.query<{ nonce: string }>('SELECT nonce::text AS nonce FROM crosses WHERE bet_hash = $1', [earlier.bet])).rows[0]?.nonce as string;
  assert.equal(BigInt(nonce) + 1n, count, 'the earlier Cross took the last nonce the key used');
  const before = { stops: stops(), signed: hooks().signed.length };
  // A row the chain does not bear out: the earlier Cross's nonce recorded as the key's count at F.
  await pool.query('UPDATE crosses SET nonce = $2 WHERE bet_hash = $1', [earlier.bet, count.toString()]);
  let bet = '';
  const from = stack.proxy.counted.length;
  try {
    const { game, B } = await market();
    bet = await betOn(B, game);
    await until(stack, async () => stops(), (n) => n > before.stops, 60_000, 'the process stops sending');
    const incident = (await pool.query<{ facts: Record<string, unknown> }>(`SELECT facts FROM events WHERE kind = 'incident' AND reason = 'CHAIN_CONTRADICTS_RECORDS' ORDER BY number DESC LIMIT 1`)).rows[0]?.facts;
    assert.match(String(incident?.why), /a receipt the records hold, on the final block's chain, is at a nonce at or above the key's count there/);
    assert.equal(String(incident?.nonce), count.toString());
    const F = BigInt(String((incident?.final as { number?: string } | undefined)?.number));
    assert.equal(String((incident?.block as { number?: string } | undefined)?.number), earlier.receipt.toString(), 'the receipt the incident names');
    assert.ok(F - earlier.receipt > 256n, `the receipt more than 256 below F: ${earlier.receipt} and ${F}`);
    const read = readByNumber(from);
    assert.ok(read.includes(earlier.receipt), "the receipt's header read by number");
    assert.ok(read.includes(F), "F's own height read again");
    assert.equal(hooks().signed.length, before.signed, 'nothing signed');
    assert.equal(await crossOf(pool, bet).then((c) => c?.state ?? null), null, 'no intent');
  } finally {
    await pool.query('UPDATE crosses SET nonce = $2 WHERE bet_hash = $1', [earlier.bet, nonce]);
    await stack.restartCourier({ hooked: true });
  }
  await betDone(bet);
  const { game, B } = await market();
  const sent = await oneCent(stack, pool, B, game);
  assert.equal(sent.cross.state, 'confirmed', JSON.stringify(sent.cross));
  assert.deepEqual({ signed: sent.signed, handOffs: sent.handOffs }, { signed: 1, handOffs: 1 });
});

test("the watermark moved by another writer while the nonce proof's last check of F is in flight, after its deep reads of the anchor and the last receipt: the proof's raise loses its compare-and-swap, so no intent is written and nothing is signed from it, and the moved watermark is not overwritten; at the lane's next turn the bet is proved against the moved watermark and fills once inside its life", async () => {
  await earlierThenQuiet();
  const { game, M, B } = await market();
  const laneBefore = await laneOf(stack, pool);
  const head = await headNow();
  assert.ok(laneBefore.anchor !== null && head - laneBefore.anchor.number > 256n, "the watermark's anchor deep");
  const before = { signed: hooks().signed.length, handOffs: stack.proxy.count('eth_sendRawTransaction'), maker: await balance(stack, M.address), lines: stack.courier.lines.length };
  const held = holdTheLastCheck(head);
  let bet = '';
  let moved: { to: bigint; number: bigint; hash: Hex } | null = null;
  try {
    bet = await betOn(B, game);
    assert.ok(await inTime(held.arrived, 60_000), 'the last check of F held in flight within 60 seconds');
    // Another writer's raise, as a proof of its own leaves it: the key's count, anchored at a block of the chain two
    // below the head, every nonce below that count explained by the records' receipts.
    const count = await countNow();
    const at = (await stack.rig.rpc('eth_getBlockByNumber', [`0x${(head - 2n).toString(16)}`, false])) as { number: Hex; hash: Hex };
    moved = { to: count, number: BigInt(at.number), hash: at.hash.toLowerCase() as Hex };
    await pool.query('UPDATE lanes SET verified_nonce_to = $2, verified_block_number = $3, verified_block_hash = $4 WHERE sender = $1', [key(), moved.to.toString(), moved.number.toString(), moved.hash]);
  } finally {
    held.release();
  }
  await until(stack, async () => stack.courier.lines.slice(before.lines).some((l) => /the outcome of a bet was not written/.test(l)), (v) => v, 60_000, "the proof's write lost");
  assert.equal(await crossOf(pool, bet).then((c) => c?.state ?? null), null, 'no intent from the proof that lost');
  assert.equal(hooks().signed.length, before.signed, 'nothing signed from it');
  const right = await laneOf(stack, pool);
  assert.deepEqual([right.to, right.anchor?.number, right.anchor?.hash], [moved?.to, moved?.number, moved?.hash], 'the moved watermark stands');
  // The process yields the lane as it does when it has lost it: it reserves nothing more until it starts again, the bet
  // held. Started again, the bet goes back to waiting at the take, and is checked again.
  const signedFirst = hooks().signed.length - before.signed;
  await stack.restartCourier({ hooked: true });
  const c = await finalOf(stack, pool, bet);
  assert.equal(c.state, 'confirmed', JSON.stringify(c));
  assert.deepEqual({ signed: signedFirst + hooks().signed.length, handOffs: stack.proxy.count('eth_sendRawTransaction') - before.handOffs, recorded: c.hand_offs }, { signed: 1, handOffs: 1, recorded: 1 }, 'one signature and one hand-off across both lives');
  assert.equal((await balance(stack, M.address)) - before.maker, -9_600n, "the maker's coin, down 9,600");
  assert.ok(BigInt(String(c.proofF)) >= (moved?.number as bigint), 'proved at a final block at or past the moved anchor');
  const after = await laneOf(stack, pool);
  assert.deepEqual([after.anchor?.number, after.anchor?.hash], [moved?.number, moved?.hash], 'the count there not past it: the moved watermark kept, and the stale proof wrote nothing over it');
});

test("a count that rose only on a branch the chain took back: the Cross mined in a block above the held final block, that block taken back and the Cross's bytes dropped, the node still serving the Cross's receipt from the taken-back block; then 300 blocks on the branch that wins: at the look the receipt's block is more than 256 below F and its height there holds another block, so the receipt is an orphan's; the key's count at F is not past the nonce, so nothing is replaced or confirmed and the process does not stop; the receipt no longer served, the Cross ends expired unmined, and the next bet takes the same nonce and fills once", async () => {
  const { game, B } = await market();
  await holdFinal();
  const before = { stops: stops() };
  await hooks().arm('after-gate', 1);
  await hooks().arm('after-hand-off', 1);
  const bet = await betOn(B, game);
  const gate = await hooks().reached('after-gate');
  await stack.rig.rpc('evm_setIntervalMining', [0]);
  await hooks().go(gate);
  const handed = await hooks().reached('after-hand-off');
  const taken = (await stack.rig.rpc('evm_snapshot', [])) as Hex;
  await stack.rig.rpc('anvil_mine', ['0x1']);
  await hooks().go(handed);
  const c = await until(stack, () => crossOf(pool, bet), (x) => x?.state === 'pending', 60_000, 'pending on the first branch');
  const txHash = String(c?.tx_hash) as Hex;
  const nonce = BigInt(String(c?.nonce));
  const kept = (await stack.rig.rpc('eth_getTransactionReceipt', [txHash])) as { blockNumber: Hex; blockHash: Hex };
  assert.equal(await countNow(), nonce + 1n, "the key's count on the first branch, past the nonce");
  // The node goes on serving the receipt of the block taken back; the block taken back, and the Cross's bytes dropped.
  stack.proxy.rule('eth_getTransactionReceipt', { kind: 'rewriteResult', result: (p, r) => (String(p[0]).toLowerCase() === txHash.toLowerCase() ? kept : r) });
  let from = 0;
  try {
    assert.equal(await stack.rig.rpc('evm_revert', [taken]), true);
    await stack.rig.rpc('anvil_dropTransaction', [txHash]);
    assert.equal(await stack.rig.rpc('eth_getTransactionByHash', [txHash]), null, 'the Cross is nowhere on the branch that wins');
    await quietSpell();
    assert.equal(await countNow(), nonce, "the key's count on the branch that wins, not past the nonce");
    const there = (await stack.rig.rpc('eth_getBlockByNumber', [kept.blockNumber, false])) as { hash: Hex };
    assert.notEqual(there.hash.toLowerCase(), kept.blockHash.toLowerCase(), 'another block at its height');
    from = stack.proxy.counted.length;
    followFinal();
    // The look's answer: the receipt an orphan's, its line written, and the Cross back to sent.
    const orphaned = await until(
      stack,
      async () => (await pool.query<{ facts: Record<string, unknown> }>(`SELECT facts FROM events WHERE bet_hash = $1 AND reason = 'RECEIPT_ORPHANED' ORDER BY number DESC LIMIT 1`, [bet])).rows[0]?.facts ?? null,
      (f) => f !== null,
      60_000,
      "the look's answer to the orphan's receipt",
    );
    const at = BigInt(String((orphaned?.final as { number?: string } | undefined)?.number));
    assert.equal(String((orphaned?.orphan as { number?: string } | undefined)?.number), BigInt(kept.blockNumber).toString(), 'the receipt of the block taken back');
    assert.ok(at - BigInt(kept.blockNumber) > 256n, `its height more than 256 below that look's F: ${BigInt(kept.blockNumber)} and ${at}`);
    const meanwhile = await crossOf(pool, bet);
    assert.equal(meanwhile?.state, 'sent', `back to sent: nothing final from the orphan's receipt or the first branch's count: ${JSON.stringify(meanwhile)}`);
    assert.equal(stops(), before.stops, 'the process does not stop');
    const read = readByNumber(from);
    assert.ok(read.includes(BigInt(kept.blockNumber)), "the receipt's height read by number");
  } finally {
    stack.proxy.rule('eth_getTransactionReceipt', null);
  }
  const end = await finalOf(stack, pool, bet);
  assert.equal(end.state, 'expired unmined', JSON.stringify(end));
  const F = BigInt(String(end.final_block_number));
  assert.ok(F - BigInt(kept.blockNumber) > 256n, 'the taken-back height more than 256 below F');
  assert.equal(stops(), before.stops, 'the process did not stop');
  const m = await market();
  const sent = await oneCent(stack, pool, m.B, m.game);
  assert.equal(sent.cross.state, 'confirmed', JSON.stringify(sent.cross));
  assert.equal(BigInt(String(sent.cross.nonce)), nonce, 'the next bet at the same nonce: it was never used on the chain that won');
  assert.deepEqual({ signed: sent.signed, handOffs: sent.handOffs }, { signed: 1, handOffs: 1 });
});
