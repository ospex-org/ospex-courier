import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import pg from 'pg';
import type { Hex } from 'viem';
import type { HDAccount } from 'viem/accounts';
import { createJsonRpc, headerByNumber } from '../courier/chain/rpc';
import { closeEach } from './support/close';
import type { HookControl } from './support/courier';
import { orderOn, postOrder, type Order } from './support/orders';
import { clockFrom, crossOf, finalOf, funded, instant, laneOf, numbered, oneCent, quote, until } from './support/quiet';
import { startStack, type Stack } from './support/stack';
import { walkedTo } from './support/walk';

// The crossed history through the whole courier on the rig, with genuine headers of two branches of the rig's own
// chain (evm_snapshot and evm_revert): the courier's Cross confirmed on branch B, that branch taken back, and the same
// transaction mined at the same height on branch A in another block. With an honest provider, B's block is not shown on
// F's chain and the lane holds. With a provider that answers that one height from B's genuine header, while F and every
// other answer come from A, the method accepts the block: the trust it gives the provider's claim of one coherent
// finalized history, recorded as that and not as a detection. The earlier build's walk, through the same provider,
// refuses B's block, as the control. Neither design is asserted to detect a provider false in every answer.

let stack: Stack;
let pool: pg.Pool;
let next = 40;

before(async () => {
  stack = await startStack('deep_crossed', { hooked: true, blockTime: 2, sending: true });
  stack.proxy.finalFollows(1n);
  pool = new pg.Pool({ connectionString: stack.databaseUrl, max: 2 });
});

after(() => closeEach(() => pool?.end(), () => stack?.close()));

const hooks = () => stack.courier.hooks as HookControl;
const hex = (n: bigint) => `0x${n.toString(16)}`;
const headNow = async () => BigInt((await stack.rig.rpc('eth_blockNumber', [])) as string);
const readByNumber = (from: number) => stack.proxy.counted.slice(from).map(numbered).filter((n): n is bigint => n !== null);

async function market(): Promise<{ game: bigint; B: HDAccount }> {
  await instant(stack);
  const game = await stack.rig.createGame();
  const { M, B } = await funded(stack, next);
  next += 2;
  await quote(stack, M, game);
  await clockFrom(stack);
  return { game, B };
}

async function betOn(B: HDAccount, game: bigint): Promise<string> {
  const T = await stack.rig.time();
  const b: Order = { ...orderOn(stack.rig, B, { expiry: T + 30n, oddsTick: 196, riskAmount: 10_000n, gameId: game }), positionType: 1 };
  const posted = await postOrder(stack.courier.url, stack.rig, B, 'take', b, { 'x-forwarded-for': `198.18.251.${next}` });
  assert.equal(posted.status, 202, JSON.stringify(posted.body));
  return String(posted.body.orderHash).toLowerCase();
}

test("the crossed history through the whole courier, recorded as the trust the method accepts and not as a detection: the courier's Cross confirmed on branch B, its receipt's block recorded; B taken back, and the same transaction mined at the same height on branch A in another block; 300 blocks on A. An honest provider: the next bet's proof cannot show B's block on F's chain, and the lane holds, nothing signed. A provider that answers that one height from B's genuine header, F and every other answer from A: the proof accepts B's block and the next bet fills; the earlier build's walk, through the same provider, refuses it", async () => {
  const { game, B } = await market();
  stack.proxy.finalFollows(null);
  stack.proxy.setFinal(await headNow());
  await hooks().arm('after-gate', 1);
  await hooks().arm('after-hand-off', 1);
  const bet = await betOn(B, game);
  const gate = await hooks().reached('after-gate');
  await stack.rig.rpc('evm_setIntervalMining', [0]);
  await hooks().go(gate);
  const handed = await hooks().reached('after-hand-off');
  const raw = hooks().signed.at(-1) as Hex;
  // Branch B: the Cross mined in a block after the snapshot.
  const taken = (await stack.rig.rpc('evm_snapshot', [])) as Hex;
  await stack.rig.rpc('anvil_mine', ['0x1']);
  await hooks().go(handed);
  const pending = await until(stack, () => crossOf(pool, bet), (c) => c?.state === 'pending', 60_000, 'pending on branch B');
  const X = BigInt(String(pending?.receipt_block_number));
  const fromB = (await stack.rig.rpc('eth_getBlockByNumber', [hex(X), false])) as Record<string, unknown> & { hash: Hex; timestamp: Hex };
  // Confirmed on B: the final block let past it there.
  await stack.rig.rpc('anvil_mine', ['0x3']);
  stack.proxy.setFinal(null);
  stack.proxy.finalFollows(1n);
  const onB = await finalOf(stack, pool, bet);
  assert.deepEqual([onB.state, onB.receipt_block_number, String(onB.receipt_block_hash).toLowerCase()], ['confirmed', X.toString(), fromB.hash.toLowerCase()], JSON.stringify(onB));
  // B taken back; the same transaction mined again at the same height on A, in a block of another time; 300 blocks on A.
  stack.proxy.finalFollows(null);
  stack.proxy.setFinal(X - 2n);
  assert.equal(await stack.rig.rpc('evm_revert', [taken]), true);
  try {
    await stack.rig.rpc('eth_sendRawTransaction', [raw]);
  } catch {
    // Still in the pool after the revert: mined from there.
  }
  await stack.rig.setNextBlockTime(BigInt(fromB.timestamp) + 1n);
  await stack.rig.rpc('anvil_mine', ['0x1']);
  const onA = (await stack.rig.rpc('eth_getTransactionReceipt', [onB.tx_hash])) as { blockNumber: Hex; blockHash: Hex };
  assert.equal(BigInt(onA.blockNumber), X, 'mined again at the same height on A');
  assert.notEqual(onA.blockHash.toLowerCase(), fromB.hash.toLowerCase(), 'in another block');
  await stack.rig.rpc('evm_setIntervalMining', [0]);
  await stack.rig.rpc('anvil_mine', ['0x12c', '0x2']);
  await clockFrom(stack);
  stack.proxy.setFinal(null);
  stack.proxy.finalFollows(1n);
  // The honest provider: B's block, recorded, is not on F's chain on A; the lane holds and reads again, signing nothing.
  const honest = await market();
  const before = { signed: hooks().signed.length, handOffs: stack.proxy.count('eth_sendRawTransaction'), lines: stack.courier.lines.length };
  const held = await betOn(honest.B, honest.game);
  await until(stack, async () => stack.courier.lines.slice(before.lines).some((l) => /a receipt the records hold is not shown on the final block's chain/.test(l)), (v) => v, 60_000, "the honest provider's answer: B's block not on F's chain");
  assert.equal(await crossOf(pool, held).then((c) => c?.state ?? null), null, 'no intent');
  assert.deepEqual({ signed: hooks().signed.length - before.signed, handOffs: stack.proxy.count('eth_sendRawTransaction') - before.handOffs }, { signed: 0, handOffs: 0 });
  await until(stack, async () => (await pool.query<{ bet_state: string }>('SELECT bet_state FROM orders WHERE hash = $1', [held])).rows[0]?.bet_state, (s) => s === 'lapsed' || s === 'refused', 120_000, 'the held bet at its end');
  // The false provider: that one height answered from B's genuine header; F and every other answer from A.
  let served = 0;
  const untouched: string[] = [];
  stack.proxy.rule('eth_getBlockByNumber', { kind: 'rewriteResult', result: (p, r) => (p[0] === hex(X) ? (served++, fromB) : (untouched.push(String(p[0])), r)) });
  try {
    const from = stack.proxy.counted.length;
    const m = await market();
    const sent = await oneCent(stack, pool, m.B, m.game);
    assert.equal(sent.cross.state, 'confirmed', JSON.stringify(sent.cross));
    assert.deepEqual({ signed: sent.signed, handOffs: sent.handOffs }, { signed: 1, handOffs: 1 });
    assert.ok(served > 0 && readByNumber(from).includes(X), "the fault reached the production path: B's header served at its height to the proof");
    const F = BigInt(String(sent.cross.proofF));
    assert.ok(F - X > 256n, `B's block more than 256 below F: ${X} and ${F}`);
    assert.ok(readByNumber(from).includes(F) && untouched.includes(hex(F)), "F's own height, read again, answered by the node on A, untouched");
    const lane = await laneOf(stack, pool);
    assert.equal(String(lane.anchor?.number), sent.cross.proofF, 'the watermark raised at F on A, past a nonce explained by B\'s block: the trust the method accepts');
    // The control: the earlier build's walk, from A's F by its parents through the same provider, refuses B's block.
    const rpc = createJsonRpc(stack.proxy.url);
    const Fh = await headerByNumber(rpc, F);
    assert.ok(Fh !== null);
    assert.equal(await walkedTo(rpc, Fh, { number: X, hash: fromB.hash }), false, "the earlier build's walk refuses B's block");
    assert.equal(await walkedTo(rpc, Fh, { number: X, hash: onA.blockHash }), true, "and accepts A's own block at that height");
  } finally {
    stack.proxy.rule('eth_getBlockByNumber', null);
  }
});
