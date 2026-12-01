import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { encodeFunctionData, type Abi, type Hex } from 'viem';
import type { HDAccount } from 'viem/accounts';
import { closeEach } from './support/close';
import type { HookControl } from './support/courier';
import { crossFromTheTest, orderOn, postOrder, sign, type Order } from './support/orders';
import { clockFrom, crossOf, finalOf, funded, instant, numbered, quote, until } from './support/quiet';
import { startStack, type Stack } from './support/stack';

// Two reads of a ran Cross's look, through the whole courier on the rig. A Cross that reverted, its receipt more than
// 256 blocks below F, whose trace the node will not give: the trace's absence is no veto at depth, as it is none in the
// window, and the Cross is written reverted with its reason unavailable. And the bet's total at F, where the same bet is
// filled again above F: the total is read in one call at F's own hash, and the Cross is confirmed with the total at F,
// not the chain's latest.

let stack: Stack;
let pool: pg.Pool;
let next = 40;

before(async () => {
  stack = await startStack('deep_trace_totals', { hooked: true, blockTime: 2, sending: true });
  stack.proxy.finalFollows(1n);
  pool = new pg.Pool({ connectionString: stack.databaseUrl, max: 2 });
});

after(() => closeEach(() => pool?.end(), () => stack?.close()));

const hooks = () => stack.courier.hooks as HookControl;
const headNow = async () => BigInt((await stack.rig.rpc('eth_blockNumber', [])) as string);
const readByNumber = (from: number) => stack.proxy.counted.slice(from).map(numbered).filter((n): n is bigint => n !== null);
const totalOf = (h: string) => encodeFunctionData({ abi: stack.rig.abis.OspexMatching as Abi, functionName: 's_filledRisk', args: [h as Hex] }).slice(2).toLowerCase();
const FINAL = ['confirmed', 'reverted', 'not sent', 'expired unmined', 'replaced'];
const SET_ASIDE = /is set aside before anything it found is written/;
const asideLines = () => stack.courier.lines.filter((l) => SET_ASIDE.test(l)).length;

async function market(): Promise<{ game: bigint; B: HDAccount }> {
  await instant(stack);
  const game = await stack.rig.createGame();
  const { M, B } = await funded(stack, next);
  next += 2;
  await quote(stack, M, game);
  await clockFrom(stack);
  return { game, B };
}

/** A transaction of `who`, signed here and sent to the chain's pool at this tip, not waited for. */
async function sendFrom(who: HDAccount, to: Hex, data: Hex, tip: bigint): Promise<Hex> {
  const nonce = Number(BigInt((await stack.rig.rpc('eth_getTransactionCount', [who.address, 'pending'])) as string));
  const block = (await stack.rig.rpc('eth_getBlockByNumber', ['latest', false])) as { baseFeePerGas: Hex };
  const raw = await who.signTransaction({ type: 'eip1559', chainId: 31337, to, data, value: 0n, nonce, gas: 200_000n, maxFeePerGas: BigInt(block.baseFeePerGas) * 3n + tip, maxPriorityFeePerGas: tip });
  return (await stack.rig.rpc('eth_sendRawTransaction', [raw])) as Hex;
}

test("a Cross that reverted, its receipt more than 256 blocks below F at its look, the node refusing to trace it: written reverted, its reason and its evidence unavailable, the gas it used and its price as the receipt has them, its receipt's header read by number and F's own height read again; the trace's absence is no veto at depth", async () => {
  const { game, B } = await market();
  // F held at the head while the Cross is signed, sent and mined above it.
  stack.proxy.finalFollows(null);
  stack.proxy.setFinal(await headNow());
  await hooks().arm('after-gate', 1);
  await hooks().arm('after-hand-off', 1);
  const T = await stack.rig.time();
  const b: Order = { ...orderOn(stack.rig, B, { expiry: T + 30n, oddsTick: 196, riskAmount: 10_000n, gameId: game }), positionType: 1 };
  const posted = await postOrder(stack.courier.url, stack.rig, B, 'take', b, { 'x-forwarded-for': '198.18.254.1' });
  assert.equal(posted.status, 202, JSON.stringify(posted.body));
  const bet = String(posted.body.orderHash).toLowerCase();
  // B's allowance to the positions contract set to zero at a higher tip, in the Cross's block and before it: it reverts.
  const gate = await hooks().reached('after-gate');
  await stack.rig.rpc('evm_setIntervalMining', [0]);
  await hooks().go(gate);
  const handed = await hooks().reached('after-hand-off');
  try {
    await sendFrom(B, stack.rig.addresses.coin, encodeFunctionData({ abi: stack.rig.abis.TestCoin as Abi, functionName: 'approve', args: [stack.rig.addresses.positions, 0n] }), 50_000_000_000n);
    await stack.rig.rpc('anvil_mine', ['0x1']);
  } finally {
    await stack.rig.rpc('evm_setIntervalMining', [2]);
    await hooks().go(handed);
  }
  const pending = await until(stack, () => crossOf(pool, bet), (c) => c?.state === 'pending', 60_000, 'pending above the held final block');
  const receipt = BigInt(String(pending?.receipt_block_number));
  const onChain = (await stack.rig.rpc('eth_getTransactionReceipt', [pending?.tx_hash])) as { status: string; gasUsed: Hex; effectiveGasPrice: Hex };
  assert.equal(onChain.status, '0x0', 'reverted on the chain');
  await stack.rig.rpc('anvil_mine', ['0x12c']);
  let traced = 0;
  stack.proxy.rule('debug_traceTransaction', { kind: 'refuseIf', refuse: () => (traced++, true), code: -32000, message: 'the node does not trace' });
  const F = (await headNow()) - 1n;
  const from = stack.proxy.counted.length;
  const aside = asideLines();
  try {
    stack.proxy.setFinal(F);
    // The look at its end: written final, or set aside.
    const end = await until(stack, async () => ({ state: (await crossOf(pool, bet))?.state ?? null, aside: asideLines() - aside }), (v) => FINAL.includes(String(v.state)) || v.aside > 0, 120_000, 'the look at its end');
    assert.equal(end.state, 'reverted', `written reverted at the look, not set aside: ${JSON.stringify(end)}; ${stack.courier.lines.slice(-4).join(' | ')}`);
    const row = (await pool.query<{ revert_reason: string | null; revert_evidence: string | null; gas_used: string | null; effective_gas_price: string | null; final_block_number: string; hand_offs: number }>(
      'SELECT revert_reason, revert_evidence, gas_used::text AS gas_used, effective_gas_price::text AS effective_gas_price, final_block_number::text AS final_block_number, hand_offs FROM crosses WHERE bet_hash = $1',
      [bet],
    )).rows[0];
    assert.deepEqual([row?.revert_reason, row?.revert_evidence], ['unavailable', 'unavailable'], 'its reason and its evidence unavailable');
    assert.deepEqual([row?.gas_used, row?.effective_gas_price], [BigInt(onChain.gasUsed).toString(), BigInt(onChain.effectiveGasPrice).toString()], 'the gas it used and its price, as the receipt has them');
    assert.equal(row?.final_block_number, String(F), 'at F');
    assert.equal(row?.hand_offs, 1, 'one hand-off');
    assert.ok(traced >= 1, 'the trace asked for, and refused');
    assert.ok(F - receipt > 256n, `its receipt more than 256 below F: ${receipt} and ${F}`);
    const read = readByNumber(from);
    assert.ok(read.includes(receipt), "its receipt's header read by number");
    assert.ok(read.includes(F), "F's own height read again");
  } finally {
    stack.proxy.rule('debug_traceTransaction', null);
    stack.proxy.setFinal(null);
    stack.proxy.finalFollows(1n);
  }
});

test("the bet's total at F, where the same bet is filled again above F: the courier's Cross fills half the bet, F is held at that Cross's block, and the test's own Cross through the other relay fills the rest in a block above F; the look reads the bet's total in one call at F's own hash, and the Cross is confirmed with the total at F, not the chain's latest", async () => {
  await instant(stack);
  const game = await stack.rig.createGame();
  const { M, B } = await funded(stack, next);
  const M2 = stack.rig.account(next + 2);
  await stack.rig.fund(M2);
  next += 3;
  const T = await stack.rig.time();
  // The courier's quote is half the bet's: 4,800 at tick 204, against 5,000 of the bettor's 10,000.
  const q: Order = { ...orderOn(stack.rig, M, { expiry: T + 3_000n, oddsTick: 204, riskAmount: 4_800n, minFill: 0n, gameId: game }), positionType: 0 };
  const quoted = await postOrder(stack.courier.url, stack.rig, M, 'rest', q, { 'x-forwarded-for': '198.18.254.2' });
  assert.equal(quoted.status, 201, JSON.stringify(quoted.body));
  await clockFrom(stack);
  // F held at the head while the Cross is signed, sent and mined above it.
  stack.proxy.finalFollows(null);
  stack.proxy.setFinal(await headNow());
  const T2 = await stack.rig.time();
  const b: Order = { ...orderOn(stack.rig, B, { expiry: T2 + 30n, oddsTick: 196, riskAmount: 10_000n, gameId: game }), positionType: 1 };
  const posted = await postOrder(stack.courier.url, stack.rig, B, 'take', b, { 'x-forwarded-for': '198.18.254.3' });
  assert.equal(posted.status, 202, JSON.stringify(posted.body));
  const bet = String(posted.body.orderHash).toLowerCase();
  try {
    const pending = await until(stack, () => crossOf(pool, bet), (c) => c?.state === 'pending', 60_000, 'pending above the held final block');
    const F = BigInt(String(pending?.receipt_block_number));
    const FHash = String(((await stack.rig.rpc('eth_getBlockByNumber', [`0x${F.toString(16)}`, false])) as { hash: string }).hash).toLowerCase();
    const filled = () => stack.rig.read<bigint>(stack.rig.addresses.matching, stack.rig.abis.OspexMatching as Abi, 's_filledRisk', [bet as Hex]);
    const atF = await filled();
    assert.ok(atF > 0n && atF < 10_000n, `the courier's Cross filled part of the bet: ${atF}`);
    // The rest of the bet, filled by the test's own Cross through the other relay, above F.
    const part: Order = { ...orderOn(stack.rig, M2, { expiry: T + 3_000n, oddsTick: 204, riskAmount: 4_800n, minFill: 0n, gameId: game }), positionType: 0 };
    const other = await crossFromTheTest(stack.rig, { order: b, signature: posted.signature }, [{ order: part, signature: await sign(M2, part, 31337, stack.rig.addresses.matching) }]);
    assert.equal(other.filled, true, JSON.stringify(other));
    const latest = await filled();
    assert.ok(latest > atF, `the bet's total at the latest block above its total at F: ${latest} and ${atF}`);
    const otherAt = BigInt(((await stack.rig.rpc('eth_getTransactionReceipt', [other.filled ? other.hash : '0x'])) as { blockNumber: Hex }).blockNumber);
    assert.ok(otherAt > F, `the second Cross mined above F: ${otherAt} and ${F}`);
    const from = stack.proxy.counted.length;
    stack.proxy.setFinal(F);
    const c = await finalOf(stack, pool, bet);
    assert.equal(c.state, 'confirmed', JSON.stringify(c));
    assert.equal(c.final_block_number, String(F), 'at F');
    const recorded = (await pool.query<{ recorded: { betFilled?: string } | null }>('SELECT recorded FROM crosses WHERE bet_hash = $1', [bet])).rows[0]?.recorded ?? {};
    assert.equal(recorded.betFilled, atF.toString(), "the bet's total at F, not at the latest block");
    const calls = stack.proxy.counted.slice(from).filter((x) => x.method === 'eth_call' && JSON.stringify(x.params ?? []).toLowerCase().includes(totalOf(bet)));
    assert.ok(calls.length > 0, "the bet's total read");
    for (const x of calls) assert.equal(String((x.params?.[1] as { blockHash?: unknown } | undefined)?.blockHash).toLowerCase(), FHash, `the total read at F's own hash: ${JSON.stringify(x.params?.[1])}`);
  } finally {
    stack.proxy.setFinal(null);
    stack.proxy.finalFollows(1n);
  }
});
