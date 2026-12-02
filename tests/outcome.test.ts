import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { decodeEventLog, encodeFunctionData, parseAbi, type Abi, type Hex } from 'viem';
import type { HDAccount } from 'viem/accounts';
import pg from 'pg';
import type { HookControl } from './support/courier';
import { orderOn, postOrder as postOrderFrom, type Order } from './support/orders';
import { closeEach } from './support/close';
import { startStack, type Stack } from './support/stack';

// A Cross's outcome, from the chain's own evidence at a final block on F's
// chain and from nothing else, and the reason a mined Cross reverted, from one
// trace and from nothing else. Where a case needs two transactions in one
// block in a known order, the chain's clock is stopped while the courier is
// held after its hand-off, the test's own transaction is sent at a higher tip,
// one block is mined, and the clock starts again.

let stack: Stack;
let pool: pg.Pool;
const url = () => stack.courier.url;
const hooks = () => stack.courier.hooks as HookControl;
const handOffs = () => stack.proxy.count('eth_sendRawTransaction');

let from: Record<string, string> = {};
let nextAddress = 0;
beforeEach(() => {
  const n = nextAddress++;
  from = { 'x-forwarded-for': `198.18.${1 + Math.floor(n / 250)}.${1 + (n % 250)}` };
});
const postOrder = (...a: Parameters<typeof postOrderFrom>) => postOrderFrom(a[0], a[1], a[2], a[3], a[4], a[5] ?? from);

before(async () => {
  stack = await startStack('outcome', { hooked: true, blockTime: 2, sending: true });
  stack.proxy.finalFollows(1n);
  pool = new pg.Pool({ connectionString: stack.databaseUrl, max: 2 });
});

after(() => closeEach(() => pool?.end(), () => stack?.close()));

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
    if (Date.now() > end) throw new Error(`${what}: still ${JSON.stringify(v)} after ${ms} ms; the courier's last lines: ${stack.courier.lines.slice(-6).join(' | ')}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

interface Row {
  state: string;
  hand_offs: number;
  tx_hash: string | null;
  receipt_block_hash: string | null;
  revert_reason: string | null;
  revert_evidence: string | null;
  recorded: Record<string, unknown> | null;
}
const row = async (bet: string): Promise<Row | null> =>
  ((await pool.query('SELECT state, hand_offs, tx_hash, receipt_block_hash, revert_reason, revert_evidence, recorded FROM crosses WHERE bet_hash = $1', [bet.toLowerCase()])).rows[0] as Row | undefined) ?? null;
const FINAL = ['confirmed', 'reverted', 'not sent', 'expired unmined', 'replaced'];
const final = (bet: string, ms = 90_000) => until(() => row(bet), (r) => r !== null && FINAL.includes(r.state), ms, `the Cross of ${bet}`);
async function lineOf(bet: string, kind: string): Promise<Record<string, unknown> | null> {
  const { rows } = await pool.query<{ facts: Record<string, unknown> }>('SELECT facts FROM events WHERE bet_hash = $1 AND kind = $2 ORDER BY number LIMIT 1', [bet.toLowerCase(), kind]);
  return rows[0]?.facts ?? null;
}

async function quoteAndBet(life = 30n): Promise<{ M: HDAccount; B: HDAccount; bet: string; quote: string }> {
  const M = await fresh();
  const B = await fresh();
  const T = await stack.rig.time();
  const q: Order = { ...orderOn(stack.rig, M, { expiry: T + 3_000n, oddsTick: 204, riskAmount: 9_600n }), positionType: 0 };
  const posted = await postOrder(url(), stack.rig, M, 'rest', q);
  assert.equal(posted.status, 201, JSON.stringify(posted.body));
  const b: Order = { ...orderOn(stack.rig, B, { expiry: T + life, oddsTick: 196, riskAmount: 10_000n }), positionType: 1 };
  const taken = await postOrder(url(), stack.rig, B, 'take', b);
  assert.equal(taken.status, 202, JSON.stringify(taken.body));
  return { M, B, bet: taken.body.orderHash as string, quote: posted.body.orderHash as string };
}

/** A transaction of `who`, signed here and sent to the chain's pool at this tip, not waited for. */
async function sendFrom(who: HDAccount, to: Hex, data: Hex, tip: bigint): Promise<Hex> {
  const nonce = Number(BigInt((await stack.rig.rpc('eth_getTransactionCount', [who.address, 'pending'])) as string));
  const block = (await stack.rig.rpc('eth_getBlockByNumber', ['latest', false])) as { baseFeePerGas: Hex };
  const raw = await who.signTransaction({ type: 'eip1559', chainId: 31337, to, data, value: 0n, nonce, gas: 200_000n, maxFeePerGas: BigInt(block.baseFeePerGas) * 3n + tip, maxPriorityFeePerGas: tip });
  return (await stack.rig.rpc('eth_sendRawTransaction', [raw])) as Hex;
}

const approveData = (amount: bigint) => encodeFunctionData({ abi: stack.rig.abis.TestCoin as Abi, functionName: 'approve', args: [stack.rig.addresses.positions, amount] });

/**
 * The courier's Cross and the test's transactions in one block, in the order of their tips: the clock stopped before
 * the hand-off, the courier held after it, `between` run with the Cross in the pool, one block mined, the clock started.
 */
async function inOneBlock(between: () => Promise<void>, life = 30n): Promise<{ bet: string; B: HDAccount; M: HDAccount }> {
  await hooks().arm('after-gate', 1);
  await hooks().arm('after-hand-off', 1);
  const c = await quoteAndBet(life);
  const gate = await hooks().reached('after-gate');
  await stack.rig.rpc('evm_setIntervalMining', [0]);
  await hooks().go(gate);
  const handed = await hooks().reached('after-hand-off');
  try {
    await between();
    await stack.rig.rpc('anvil_mine', ['0x1']);
  } finally {
    await stack.rig.rpc('evm_setIntervalMining', [2]);
    await hooks().go(handed);
  }
  return { bet: c.bet, B: c.B, M: c.M };
}

test('never mined, and no timer: the hand-off answered taken by the proxy and kept from the chain, F held behind the bet\'s expiry for 60 seconds of real time; the record stays sent and the lane holds no other Cross; once F passes the expiry it is expired unmined at the next look', async () => {
  const withheld = stack.proxy.withhold();
  const c = await quoteAndBet();
  await until(() => row(c.bet), (r) => r?.state === 'sent', 30_000, 'sent');
  stack.proxy.finalFollows(null);
  stack.proxy.setFinal(BigInt((await stack.rig.rpc('eth_blockNumber', [])) as string));
  const behind = await quoteAndBet();
  await new Promise((r) => setTimeout(r, 60_000));
  assert.equal((await row(c.bet))?.state, 'sent', 'still sent after 60 seconds of real time');
  assert.equal(await row(behind.bet), null, 'the lane holds no other Cross');
  stack.proxy.setFinal(null);
  stack.proxy.finalFollows(1n);
  withheld.stop();
  const r = await final(c.bet, 60_000);
  assert.equal(r?.state, 'expired unmined', JSON.stringify(r));
  // The bet that waited behind it ran out of time before its turn came: it lapses, and no Cross is made for it.
  const lapsed = await until(async () => (await pool.query<{ bet_state: string }>('SELECT bet_state FROM orders WHERE hash = $1', [behind.bet.toLowerCase()])).rows[0]?.bet_state, (s) => s === 'lapsed', 60_000, 'the bet behind it');
  assert.equal(lapsed, 'lapsed');
});

test('a receipt in F itself: taken on F\'s own hash, with no call of the chain\'s own hash of a height at the proxy', async () => {
  let blockhashCalls = 0;
  // F held at the head as it stands, at or past the watermark's anchor, so the Cross is sent and its receipt lands above F.
  stack.proxy.finalFollows(null);
  stack.proxy.setFinal(BigInt((await stack.rig.rpc('eth_blockNumber', [])) as string));
  const c = await quoteAndBet();
  const mined = await until(async () => (await stack.rig.rpc('eth_getTransactionReceipt', [(await row(c.bet))?.tx_hash ?? '0x' + '0'.repeat(64)])) as { blockNumber: Hex } | null, (r) => r !== null, 30_000, 'mined');
  stack.proxy.rule('eth_call', { kind: 'rewrite', params: (p) => (JSON.stringify(p).toLowerCase().includes('ee82ac5e') ? (blockhashCalls++, p) : p) });
  stack.proxy.setFinal(BigInt((mined as { blockNumber: Hex }).blockNumber));
  const r = await final(c.bet, 60_000);
  stack.proxy.rule('eth_call', null);
  stack.proxy.setFinal(null);
  stack.proxy.finalFollows(1n);
  assert.equal(r?.state, 'confirmed', JSON.stringify(r));
  assert.equal(blockhashCalls, 0, 'no blockhash call for a receipt in F itself');
});

test("a revert with a trace: B's own allowance to the positions contract set to zero, at a higher tip, in the Cross's block and before it; reverted, TakerPullRefused, evidence trace, pinned on B; one hand-off; the lane freed and the next bet sent", async () => {
  const before = handOffs();
  let B: HDAccount | null = null;
  const c = await inOneBlock(async () => {
    const rows = await pool.query<{ account: string }>(`SELECT o.account FROM orders o JOIN lanes l ON l.held_bet = o.hash`);
    const who = stack.rig.account(nextAccount - 1);
    assert.equal(who.address.toLowerCase(), rows.rows[0]?.account.toLowerCase(), "the held bet is the last fresh account's");
    B = who;
    await sendFrom(who, stack.rig.addresses.coin, approveData(0n), 50_000_000_000n);
  });
  const r = await final(c.bet);
  assert.deepEqual([r?.state, r?.revert_reason, r?.revert_evidence], ['reverted', 'TakerPullRefused', 'trace'], JSON.stringify(r));
  const line = await lineOf(c.bet, 'cross reverted');
  assert.deepEqual(line?.pinnedOn, [{ account: (B as unknown as HDAccount).address, role: 'bettor', act: 'its approval to the positions contract was too low' }]);
  assert.equal(handOffs() - before, 1, 'one hand-off');
  const next = await quoteAndBet();
  assert.equal((await final(next.bet))?.state, 'confirmed');
});

test("a revert with no trace, and a replay that would mislead: the node refuses the trace, and B's allowance is given back later in the same block; reverted with the reason unavailable, pinned on nobody's account, and no call that runs the transaction again", async () => {
  stack.proxy.rule('debug_traceTransaction', { kind: 'refuse', code: -32601, message: 'the method is not available' });
  const replays: unknown[] = [];
  try {
    const c = await inOneBlock(async () => {
      const who = stack.rig.account(nextAccount - 1);
      await sendFrom(who, stack.rig.addresses.coin, approveData(0n), 50_000_000_000n);
      await sendFrom(who, stack.rig.addresses.coin, approveData(10n ** 18n), 1_000_000n);
      stack.proxy.rule('eth_call', { kind: 'rewrite', params: (p) => (JSON.stringify(p).toLowerCase().includes('84075346') ? (replays.push(p), p) : p) });
    });
    const r = await final(c.bet);
    assert.deepEqual([r?.state, r?.revert_reason, r?.revert_evidence], ['reverted', 'unavailable', 'unavailable'], JSON.stringify(r));
    const line = await lineOf(c.bet, 'cross reverted');
    assert.equal(line?.pinnedOn, 'unknown');
    assert.equal(replays.length, 0, 'no call ran the transaction again');
  } finally {
    stack.proxy.rule('debug_traceTransaction', null);
    stack.proxy.rule('eth_call', null);
  }
});

test("a Cross mined after the bet's expiry: the next block's time set past it; reverted, with the expiry and the block's time, pinned on nobody", async () => {
  let expiry = 0n;
  const c = await inOneBlock(async () => {
    const e = await pool.query<{ expiry: string }>('SELECT o.expiry::text AS expiry FROM orders o JOIN lanes l ON l.held_bet = o.hash');
    expiry = BigInt((e.rows[0] as { expiry: string }).expiry);
    await stack.rig.rpc('evm_setNextBlockTimestamp', [`0x${(expiry + 1n).toString(16)}`]);
  });
  const r = await final(c.bet);
  assert.equal(r?.state, 'reverted', JSON.stringify(r));
  const line = await lineOf(c.bet, 'cross reverted');
  assert.deepEqual(line?.pinnedOn, []);
  assert.equal((line?.expired as { expiry: string } | undefined)?.expiry, expiry.toString());
});

test('a trace for another transaction: the node answers the trace of another call; the reason is unavailable, pinned on nobody\'s account', async () => {
  stack.proxy.rule('debug_traceTransaction', { kind: 'rewriteResult', result: (_p, result) => ({ ...(result as Record<string, unknown>), input: '0x84075346' + '00'.repeat(32) }) });
  try {
    const c = await inOneBlock(async () => {
      const who = stack.rig.account(nextAccount - 1);
      await sendFrom(who, stack.rig.addresses.coin, approveData(0n), 50_000_000_000n);
    });
    const r = await final(c.bet);
    assert.deepEqual([r?.state, r?.revert_evidence], ['reverted', 'unavailable'], JSON.stringify(r));
    assert.equal((await lineOf(c.bet, 'cross reverted'))?.pinnedOn, 'unknown');
  } finally {
    stack.proxy.rule('debug_traceTransaction', null);
  }
});

const EVENTS = parseAbi([
  'event OrderMatched(bytes32 indexed orderHash, address indexed maker, address indexed taker, uint256 gameId, uint256 marketId, address scorer, int32 lineTicks, uint8 makerPositionType, uint16 oddsTick, uint256 makerRisk, uint256 takerRisk, uint256 orderRiskAmount, uint256 nonce, uint256 expiry, uint256 orderMinFill)',
  'event HeldChanged(uint256 indexed marketId, address indexed account, uint256 pulled, uint256 paidBack, uint256 held)',
]);

test('the bet end to end, held against an oracle of the test\'s own by log index: the record\'s legs are the receipt\'s OrderMatched, its pulls the positions contract\'s HeldChanged and not the hub\'s copy, and each balance moves by exactly that', async () => {
  const c = await quoteAndBet();
  const bBefore = await stack.rig.read<bigint>(stack.rig.addresses.coin, stack.rig.abis.TestCoin as Abi, 'balanceOf', [c.B.address]);
  const r = await final(c.bet);
  assert.equal(r?.state, 'confirmed');
  const receipt = (await stack.rig.rpc('eth_getTransactionReceipt', [r?.tx_hash])) as { logs: Array<{ address: string; topics: Hex[]; data: Hex; logIndex: Hex }> };
  const matched: Array<{ orderHash: string; makerRisk: bigint; takerRisk: bigint }> = [];
  const pulls = new Map<string, bigint>();
  for (const log of [...receipt.logs].sort((a, b) => Number(BigInt(a.logIndex) - BigInt(b.logIndex)))) {
    const at = log.address.toLowerCase();
    try {
      const e = decodeEventLog({ abi: EVENTS, data: log.data, topics: log.topics as [Hex, ...Hex[]] });
      if (e.eventName === 'OrderMatched' && at === stack.rig.addresses.matching.toLowerCase()) matched.push({ orderHash: (e.args.orderHash as string).toLowerCase(), makerRisk: e.args.makerRisk as bigint, takerRisk: e.args.takerRisk as bigint });
      if (e.eventName === 'HeldChanged' && at === stack.rig.addresses.positions.toLowerCase()) pulls.set((e.args.account as string).toLowerCase(), (pulls.get((e.args.account as string).toLowerCase()) ?? 0n) + (e.args.pulled as bigint));
    } catch {
      // Another event.
    }
  }
  const legs = await pool.query<{ order_hash: string; recorded_maker_risk: string; recorded_taker_risk: string }>('SELECT order_hash, recorded_maker_risk::text AS recorded_maker_risk, recorded_taker_risk::text AS recorded_taker_risk FROM legs WHERE bet_hash = $1 ORDER BY position', [c.bet.toLowerCase()]);
  assert.deepEqual(legs.rows.map((l) => ({ orderHash: l.order_hash, makerRisk: BigInt(l.recorded_maker_risk), takerRisk: BigInt(l.recorded_taker_risk) })), matched);
  const recordedPulls = (r?.recorded as { pulls: Record<string, string> }).pulls;
  assert.deepEqual(Object.fromEntries(Object.entries(recordedPulls).map(([a, v]) => [a.toLowerCase(), BigInt(v)])), Object.fromEntries(pulls));
  const bAfter = await stack.rig.read<bigint>(stack.rig.addresses.coin, stack.rig.abis.TestCoin as Abi, 'balanceOf', [c.B.address]);
  assert.equal(bBefore - bAfter, pulls.get(c.B.address.toLowerCase()), "the bettor's balance moved by exactly its pull");
});

test("the pause's first carry: one cross reverted line for each failed Cross, in a form a count can read; a count over this file's lines gives the bettor for the revert traced to its own allowance, unknown for the one with no trace and the one with another's trace, and nobody for the one past its expiry, and never counts an account merely affected", async () => {
  const { rows } = await pool.query<{ pinned: unknown; affected: unknown }>(`SELECT facts->'pinnedOn' AS pinned, facts->'affected' AS affected FROM events WHERE kind = 'cross reverted' ORDER BY number`);
  const shape = rows.map((r) => (Array.isArray(r.pinned) ? (r.pinned.length === 0 ? 'nobody' : 'account') : r.pinned));
  assert.deepEqual(shape, ['account', 'unknown', 'nobody', 'unknown']);
  const counted = rows.flatMap((r) => (Array.isArray(r.pinned) ? (r.pinned as Array<{ account: string }>).map((p) => p.account.toLowerCase()) : []));
  assert.equal(counted.length, 1, 'one account counted: the bettor whose own act the trace shows');
});

// A read of the chain that fails twice is a transient: the Cross stays open, it is looked at again at the gap, and the
// process goes on taking bets. Only a contradiction stops sending (the receipts file's own case). Each case below fails
// one read twice, lifts the failure, and posts the next bet: a process that stopped answers it 503.
const STOPPED_LINE = /takes no more bets until it restarts|sends nothing more until it restarts/;
const stops = () => stack.courier.lines.filter((l) => STOPPED_LINE.test(l)).length;
/** The final block a Cross was settled at, held to the chain's own block at that height. */
async function finalOnChain(bet: string): Promise<boolean> {
  const f = (await pool.query<{ n: string; h: string }>('SELECT final_block_number::text AS n, final_block_hash AS h FROM crosses WHERE bet_hash = $1', [bet.toLowerCase()])).rows[0];
  if (f === undefined) return false;
  const block = (await stack.rig.rpc('eth_getBlockByNumber', [`0x${BigInt(f.n).toString(16)}`, false])) as { hash: string } | null;
  return block !== null && block.hash.toLowerCase() === f.h.toLowerCase();
}

// After the pause's count above, which reads every reverted line this file's earlier cases wrote.
test("a revert with a trace: B's whole USDC balance sent away, at a higher tip, in the Cross's block and before it; reverted, TakerPullRefused, evidence trace, pinned on B for its balance; one hand-off; the lane freed and the next bet sent", async () => {
  const before = handOffs();
  let B: HDAccount | null = null;
  const c = await inOneBlock(async () => {
    const rows = await pool.query<{ account: string }>(`SELECT o.account FROM orders o JOIN lanes l ON l.held_bet = o.hash`);
    const who = stack.rig.account(nextAccount - 1);
    assert.equal(who.address.toLowerCase(), rows.rows[0]?.account.toLowerCase(), "the held bet is the last fresh account's");
    B = who;
    const balance = await stack.rig.read<bigint>(stack.rig.addresses.coin, stack.rig.abis.TestCoin as Abi, 'balanceOf', [who.address]);
    const away = encodeFunctionData({ abi: stack.rig.abis.TestCoin as Abi, functionName: 'transfer', args: [stack.rig.accounts.stranger.address, balance] });
    await sendFrom(who, stack.rig.addresses.coin, away, 50_000_000_000n);
  });
  const r = await final(c.bet);
  assert.deepEqual([r?.state, r?.revert_reason, r?.revert_evidence], ['reverted', 'TakerPullRefused', 'trace'], JSON.stringify(r));
  const line = await lineOf(c.bet, 'cross reverted');
  assert.deepEqual(line?.pinnedOn, [{ account: (B as unknown as HDAccount).address, role: 'bettor', act: 'its USDC balance was too low' }]);
  assert.equal(handOffs() - before, 1, 'one hand-off');
  const next = await quoteAndBet();
  assert.equal((await final(next.bet))?.state, 'confirmed');
});

test("the final block's read fails twice while a Cross is settled: the Cross stays open and is looked at again, the process goes on taking bets, and the Cross is confirmed at a final block of the chain once the node answers", async () => {
  const before = stops();
  await hooks().arm('after-hand-off', 1);
  const c = await quoteAndBet();
  const handed = await hooks().reached('after-hand-off');
  let refused = 0;
  stack.proxy.rule('eth_getBlockByNumber', { kind: 'refuseIf', refuse: (p) => p[0] === 'finalized' && (refused++, true), code: -32000, message: 'the node is busy' });
  try {
    await hooks().go(handed);
    await until(async () => refused, (n) => n >= 2, 30_000, 'the final block refused twice');
    await until(async () => stops() > before || stack.courier.lines.some((l) => /looked at again/.test(l)), (v) => v, 30_000, "the lane's answer to the failed read");
  } finally {
    stack.proxy.rule('eth_getBlockByNumber', null);
  }
  const next = await quoteAndBet();
  assert.equal(stops(), before, 'the process did not stop');
  const r = await final(c.bet);
  assert.equal(r?.state, 'confirmed', JSON.stringify(r));
  assert.ok(await finalOnChain(c.bet), "the outcome's final block is the chain's own block at its height");
  assert.equal((await final(next.bet))?.state, 'confirmed');
});

test("the bet's filled amount at the final block, a ran Cross's second read, fails twice: the Cross stays open and is read again, the second reads are made, and the process goes on taking bets", async () => {
  const before = stops();
  await hooks().arm('after-hand-off', 1);
  const c = await quoteAndBet();
  const handed = await hooks().reached('after-hand-off');
  const filledOfBet = encodeFunctionData({ abi: stack.rig.abis.OspexMatching as Abi, functionName: 's_filledRisk', args: [c.bet as Hex] }).slice(2).toLowerCase();
  let refused = 0;
  stack.proxy.rule('eth_call', { kind: 'refuseIf', refuse: (p) => JSON.stringify(p).toLowerCase().includes(filledOfBet) && (refused++, true), code: -32000, message: 'the node is busy' });
  try {
    await hooks().go(handed);
    await until(async () => refused, (n) => n >= 2, 60_000, "the bet's filled amount refused twice");
    await until(async () => stops() > before || stack.courier.lines.some((l) => /looked at again|failed twice/.test(l)), (v) => v, 30_000, "the lane's answer to the failed read");
  } finally {
    stack.proxy.rule('eth_call', null);
  }
  const next = await quoteAndBet();
  assert.equal(stops(), before, 'the process did not stop');
  const r = await final(c.bet);
  assert.equal(r?.state, 'confirmed', JSON.stringify(r));
  assert.equal(typeof (r?.recorded as { betFilled?: unknown } | null)?.betFilled, 'string', "the bet's filled amount at the final block is read and recorded");
  assert.equal((await final(next.bet))?.state, 'confirmed');
});

/** A height a request names by number, as a hex quantity; null for a tag or anything else. */
const numberedAt = (p: unknown[]): bigint | null => (typeof p[0] === 'string' && /^0x[0-9a-fA-F]+$/.test(p[0]) ? BigInt(p[0]) : null);

test("the headers read by number after a quiet spell of 300 blocks: one deep header the node does not return by its number is read again, the bet is sent, and the process goes on taking bets", async () => {
  const first = await quoteAndBet();
  assert.equal((await final(first.bet))?.state, 'confirmed');
  // A quiet spell longer than the chain's own hash of a height reaches back: the next bet's send checks read the watermark's anchor by its number.
  await stack.rig.rpc('anvil_mine', ['0x12c']);
  const head = BigInt((await stack.rig.rpc('eth_blockNumber', [])) as string);
  const before = stops();
  let nulled = 0;
  stack.proxy.rule('eth_getBlockByNumber', {
    kind: 'rewriteResult',
    result: (p, result) => {
      const at = numberedAt(p);
      if (nulled === 0 && result !== null && at !== null && at + 260n < head) {
        nulled++;
        return null;
      }
      return result;
    },
  });
  let bet = '';
  try {
    bet = (await quoteAndBet()).bet;
    await until(async () => nulled, (n) => n === 1, 60_000, 'one deep header not returned');
    await until(async () => stops() > before || (await row(bet)) !== null, (v) => v, 60_000, "the lane's answer to the header not returned");
  } finally {
    stack.proxy.rule('eth_getBlockByNumber', null);
  }
  const next = await quoteAndBet();
  assert.equal(stops(), before, 'the process did not stop');
  assert.equal((await final(bet))?.state, 'confirmed');
  assert.equal((await final(next.bet))?.state, 'confirmed');
});

/**
 * A Cross whose receipt lies further below F than the chain's own hash of a height reaches, when it is first looked
 * at as final: F held at the head while the Cross is sent and mined, then 300 blocks, then F one behind the head again.
 * That look holds the receipt's block to the header at its height, read by number, and reads F's own height again.
 */
async function deepReceipt(): Promise<{ bet: string; head: bigint; receiptBlock: bigint }> {
  stack.proxy.finalFollows(null);
  stack.proxy.setFinal(BigInt((await stack.rig.rpc('eth_blockNumber', [])) as string));
  const c = await quoteAndBet();
  const mined = await until(
    async () => {
      const r = await row(c.bet);
      return r?.tx_hash === null || r?.tx_hash === undefined ? null : ((await stack.rig.rpc('eth_getTransactionReceipt', [r.tx_hash])) as { blockNumber: Hex } | null);
    },
    (r) => r !== null,
    60_000,
    'mined',
  );
  await until(() => row(c.bet), (r) => r?.state === 'pending', 30_000, 'pending above the held final block');
  await stack.rig.rpc('anvil_mine', ['0x12c']);
  const head = BigInt((await stack.rig.rpc('eth_blockNumber', [])) as string);
  return { bet: c.bet, head, receiptBlock: BigInt((mined as { blockNumber: Hex }).blockNumber) };
}

/** The receipt's own height, where a request names it by number: the deep read the look makes for it. */
const atReceipt = (d: { receiptBlock: bigint }, p: unknown[]): boolean => numberedAt(p) === d.receiptBlock;
const unavailableLooks = () => stack.courier.lines.filter((l) => /could not be read whole/.test(l)).length;

test("the receipt's header, more than 256 blocks below the final block, missing on both of the reader's attempts at its number: the look is unavailable and writes nothing final; at a later look the node returns it, and the Cross is confirmed; the process goes on, with one hand-off", async () => {
  const before = { stops: stops(), handOffs: handOffs(), unavailable: unavailableLooks() };
  const d = await deepReceipt();
  let missing = 0;
  stack.proxy.rule('eth_getBlockByNumber', {
    kind: 'rewriteResult',
    result: (p, result) => {
      if (missing < 2 && result !== null && atReceipt(d, p)) {
        missing++;
        return null;
      }
      return result;
    },
  });
  try {
    stack.proxy.setFinal(null);
    stack.proxy.finalFollows(1n);
    await until(async () => missing, (n) => n >= 2, 60_000, "the receipt's header missing on both attempts");
    await until(async () => stops() > before.stops || unavailableLooks() > before.unavailable, (v) => v, 30_000, "the look's answer to the missing header");
    assert.equal(stops(), before.stops, 'the process did not stop');
    assert.ok(!FINAL.includes(String((await row(d.bet))?.state)), "nothing final is written while the receipt's header is missing");
  } finally {
    stack.proxy.rule('eth_getBlockByNumber', null);
    stack.proxy.setFinal(null);
    stack.proxy.finalFollows(1n);
  }
  const r = await final(d.bet);
  assert.equal(r?.state, 'confirmed', JSON.stringify(r));
  assert.equal(stops(), before.stops, 'the process did not stop');
  assert.equal(handOffs() - before.handOffs, 1, 'one hand-off');
});

test("the receipt's header read by its number returned at the wrong height: a contradiction, never read again as if it were missing; nothing final is written, and the process stops sending; started again with the node answering as asked, the Cross is confirmed", async () => {
  const before = stops();
  const d = await deepReceipt();
  let served = 0;
  stack.proxy.rule('eth_getBlockByNumber', {
    kind: 'rewriteResult',
    result: (p, result) => {
      if (served > 0 || result === null || !atReceipt(d, p)) return result;
      served++;
      return { ...(result as Record<string, unknown>), number: `0x${(d.receiptBlock - 1n).toString(16)}` };
    },
  });
  try {
    stack.proxy.setFinal(null);
    stack.proxy.finalFollows(1n);
    await until(async () => served, (n) => n === 1, 60_000, 'the header at the wrong height served');
    await until(async () => stops() > before || FINAL.includes(String((await row(d.bet))?.state)), (v) => v, 60_000, "the lane's answer to the wrong height");
    assert.ok(!FINAL.includes(String((await row(d.bet))?.state)), 'no outcome from a look that met a header at the wrong height');
    assert.equal(stops(), before + 1, 'the process stops sending');
  } finally {
    stack.proxy.rule('eth_getBlockByNumber', null);
    stack.proxy.setFinal(null);
    stack.proxy.finalFollows(1n);
    await stack.restartCourier({ hooked: true });
  }
  assert.equal((await final(d.bet))?.state, 'confirmed');
});

// The earlier build walked F's parents, and a parent answered under another hash than the one asked for stopped the
// process. Read by number, a header at the requested height under another hash says only that the receipt's block is
// not the block at that height on F's chain: an orphan's, set aside and read again, and the process does not stop.
test("the receipt's header read by its number returned under another hash: the receipt is an orphan's, set aside, not a contradiction, and the process does not stop; nothing final is written from that look; at a later look, the node answering as asked, the Cross is confirmed, with one hand-off", async () => {
  const before = { stops: stops(), handOffs: handOffs() };
  const d = await deepReceipt();
  let served = 0;
  // The next look's final block, held as it arrives by a hold armed inside the answer that serves the other hash: the
  // look that met it has ended before that read is made.
  let next: { arrived: Promise<void>; release(): void } | null = null;
  stack.proxy.rule('eth_getBlockByNumber', {
    kind: 'rewriteResult',
    result: (p, result) => {
      if (served > 0 || result === null || !atReceipt(d, p)) return result;
      served++;
      next = stack.proxy.hold('eth_getBlockByNumber', (q) => q[0] === 'finalized');
      return { ...(result as Record<string, unknown>), hash: `0x${'ab'.repeat(32)}` };
    },
  });
  try {
    stack.proxy.setFinal(null);
    stack.proxy.finalFollows(1n);
    await until(async () => served, (n) => n === 1, 60_000, 'the header under another hash served');
    // Waited for 60 seconds at most. A look that wrote the Cross final asks for no next one, and is caught by the line
    // after the wait.
    const held = next as { arrived: Promise<void> } | null;
    let bound: ReturnType<typeof setTimeout> | undefined;
    const arrived = held === null ? false : await Promise.race([held.arrived.then(() => true), new Promise<boolean>((r) => (bound = setTimeout(() => r(false), 60_000)))]);
    clearTimeout(bound);
    const r = await row(d.bet);
    assert.ok(!FINAL.includes(String(r?.state)), `nothing final from the look that met the other hash: ${JSON.stringify(r)}`);
    assert.ok(arrived, 'the next look asked for its final block within 60 seconds');
    assert.equal(stops(), before.stops, 'the process does not stop');
    const orphaned = await pool.query<{ facts: Record<string, unknown> }>(`SELECT facts FROM events WHERE bet_hash = $1 AND reason = 'RECEIPT_ORPHANED' ORDER BY number`, [d.bet.toLowerCase()]);
    assert.equal(orphaned.rows.length, 1, "the receipt set aside as an orphan's, once");
    assert.equal(String((orphaned.rows[0]?.facts.orphan as { number?: string } | undefined)?.number), d.receiptBlock.toString(), "the orphan's line names the receipt's block");
  } finally {
    (next as { release(): void } | null)?.release();
    stack.proxy.rule('eth_getBlockByNumber', null);
    stack.proxy.setFinal(null);
    stack.proxy.finalFollows(1n);
  }
  assert.equal((await final(d.bet))?.state, 'confirmed');
  assert.equal(stops(), before.stops, 'the process did not stop');
  assert.equal(handOffs() - before.handOffs, 1, 'one hand-off');
});
