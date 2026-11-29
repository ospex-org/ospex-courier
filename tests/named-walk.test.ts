import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import pg from 'pg';
import type { Hex } from 'viem';
import type { NamedError } from '../courier/chain/rpc';
import { NEXT, SENTENCE } from '../courier/orders/wire';
import { closeEach } from './support/close';
import { get as getFrom } from './support/courier';
import { carries, namedWitnesses, nodeText, type Bet } from './support/named';
import { startStack, type Stack } from './support/stack';
import { outcomes, postStop, resultsOf, stopMessage } from './support/stops';

// The final block's reads while a Cross the node answered with a named error is held, each failing and then recovered
// (tests/support/named.ts): the final block's own read refused twice; and the header at the Cross's own height, read
// by number when its block lies further below the final block than the chain's own hash of a height reaches, missing
// once, missing on both of the reader's attempts, at the wrong height, and under another hash. None writes anything
// final while it lasts; a header at the wrong height is a contradiction and stops the process sending; one under
// another hash makes the receipt an orphan's, and does not; the Cross ends confirmed.

let stack: Stack;
let pool: pg.Pool;
let w: ReturnType<typeof namedWitnesses>;

before(async () => {
  stack = await startStack('named_walk', { hooked: true, blockTime: 2, sending: true });
  stack.proxy.finalFollows(1n);
  pool = new pg.Pool({ connectionString: stack.databaseUrl, max: 2 });
  w = namedWitnesses(stack, pool, { firstAccount: 40, firstLine: 3_000 });
  await w.prepare();
});

after(() => closeEach(() => pool?.end(), () => stack?.close()));

const FINAL = ['confirmed', 'reverted', 'not sent', 'expired unmined', 'replaced'];
const STOPPED_LINE = /takes no more bets until it restarts|sends nothing more until it restarts/;
const stops = () => stack.courier.lines.filter((l) => STOPPED_LINE.test(l)).length;
const unavailableLooks = () => stack.courier.lines.filter((l) => /could not be read whole/.test(l)).length;

/**
 * A Cross the node answered with a named error after the chain took it, held unknown with its receipt not given while
 * the final block is held at the head; then 300 blocks, so that its block lies further below the final block than the
 * chain's own hash of a height reaches. The receipt is given again here; the final block is let go by the case.
 */
async function deepNamed(words: NamedError): Promise<{ bet: Bet; head: bigint; receiptBlock: bigint }> {
  const market = w.market();
  await w.quoteIn(market);
  const B = w.people().bettor;
  const made = await w.betOf(B, market);
  await w.holdFinal();
  stack.proxy.rule('eth_getTransactionReceipt', { kind: 'answer', result: () => null });
  const passed = stack.proxy.passThenError('eth_sendRawTransaction', { code: -32000, message: nodeText(words) }, carries(made.signature));
  let bet: Bet;
  let c: Awaited<ReturnType<typeof w.heldUnknown>>;
  try {
    bet = await w.post(B, made);
    c = await w.heldUnknown(bet, words);
    const mined = await w.until(() => stack.rig.rpc('eth_getTransactionReceipt', [c.tx_hash]) as Promise<{ blockNumber: Hex } | null>, (r) => r !== null, 30_000, 'mined');
    await stack.rig.rpc('anvil_mine', ['0x12c']);
    const head = BigInt((await stack.rig.rpc('eth_blockNumber', [])) as string);
    assert.equal((await w.cross(bet.hash))?.state, 'unknown', 'still unknown, its receipt not given');
    return { bet, head, receiptBlock: BigInt((mined as { blockNumber: Hex }).blockNumber) };
  } finally {
    passed.stop();
    stack.proxy.rule('eth_getTransactionReceipt', null);
  }
}

/** The Cross's own height, where a request names it by number: the deep read the look makes for its receipt. */
const atReceipt = (d: { receiptBlock: bigint }, p: unknown[]): boolean => typeof p[0] === 'string' && /^0x[0-9a-fA-F]+$/.test(p[0]) && BigInt(p[0]) === d.receiptBlock;

test("the final block's own read refused twice while the Cross the node answered with a named error is held: it stays open and is looked at again, the process does not stop, and it ends confirmed at a final block of the chain", async () => {
  const before = stops();
  const market = w.market();
  await w.quoteIn(market);
  const B = w.people().bettor;
  const made = await w.betOf(B, market);
  await w.holdFinal();
  stack.proxy.rule('eth_getTransactionReceipt', { kind: 'answer', result: () => null });
  const passed = stack.proxy.passThenError('eth_sendRawTransaction', { code: -32000, message: nodeText('oversized data') }, carries(made.signature));
  let bet!: Bet;
  let refused = 0;
  try {
    bet = await w.post(B, made);
    await w.heldUnknown(bet, 'oversized data');
    passed.stop();
    stack.proxy.rule('eth_getTransactionReceipt', null);
    w.followFinal();
    stack.proxy.rule('eth_getBlockByNumber', { kind: 'refuseIf', refuse: (p) => p[0] === 'finalized' && (refused++, true), code: -32000, message: 'the node is busy' });
    await w.until(async () => refused, (n) => n >= 2, 30_000, 'the final block refused twice');
    assert.ok(!FINAL.includes(String((await w.cross(bet.hash))?.state)), 'nothing final while the final block cannot be read');
  } finally {
    passed.stop();
    stack.proxy.rule('eth_getTransactionReceipt', null);
    stack.proxy.rule('eth_getBlockByNumber', null);
    w.followFinal();
  }
  const end = await w.final(bet.hash);
  assert.equal(end.state, 'confirmed', JSON.stringify(end));
  assert.equal(stops(), before, 'the process did not stop');
});

test("the Cross's own header, more than 256 blocks below the final block, missing once at its number, the Cross the node answered with a named error held: read again within the reader's attempt, the look is whole, and the Cross is confirmed; the process does not stop", async () => {
  const before = { stops: stops(), unavailable: unavailableLooks() };
  const d = await deepNamed('address already reserved');
  let missing = 0;
  stack.proxy.rule('eth_getBlockByNumber', {
    kind: 'rewriteResult',
    result: (p, result) => {
      if (missing === 0 && result !== null && atReceipt(d, p)) {
        missing++;
        return null;
      }
      return result;
    },
  });
  try {
    w.followFinal();
    await w.until(async () => missing, (n) => n === 1, 60_000, 'the header missing once');
    const end = await w.final(d.bet.hash);
    assert.equal(end.state, 'confirmed', JSON.stringify(end));
  } finally {
    stack.proxy.rule('eth_getBlockByNumber', null);
    w.followFinal();
  }
  assert.equal(stops(), before.stops, 'the process did not stop');
});

test("the Cross's own header, more than 256 blocks below the final block, missing on both of the reader's attempts at its number, the Cross the node answered with a named error held: the look is unavailable and writes nothing final; at a later look the node returns it, and the Cross is confirmed; the process does not stop", async () => {
  const before = { stops: stops(), unavailable: unavailableLooks() };
  const d = await deepNamed('account limit exceeded');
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
    w.followFinal();
    await w.until(async () => missing, (n) => n >= 2, 60_000, 'the header missing on both attempts');
    await w.until(async () => stops() > before.stops || unavailableLooks() > before.unavailable, (v) => v, 30_000, "the look's answer to the missing header");
    assert.equal(stops(), before.stops, 'the process did not stop');
    assert.ok(!FINAL.includes(String((await w.cross(d.bet.hash))?.state)), "nothing final is written while the Cross's header is missing");
  } finally {
    stack.proxy.rule('eth_getBlockByNumber', null);
    w.followFinal();
  }
  const end = await w.final(d.bet.hash);
  assert.equal(end.state, 'confirmed', JSON.stringify(end));
  assert.equal(stops(), before.stops, 'the process did not stop');
});

test("the Cross's own header read by its number returned at the wrong height, the Cross the node answered with a named error held: a contradiction, never read again as if it were missing; nothing final is written, and the process stops sending; started again with the node answering as asked, the Cross is confirmed", async () => {
  const before = stops();
  const d = await deepNamed('exceeds block gas limit');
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
    w.followFinal();
    await w.until(async () => served, (n) => n === 1, 60_000, 'the header at the wrong height served');
    await w.until(async () => stops() > before || FINAL.includes(String((await w.cross(d.bet.hash))?.state)), (v) => v, 60_000, "the lane's answer to the wrong height");
    assert.ok(!FINAL.includes(String((await w.cross(d.bet.hash))?.state)), 'no outcome from a look that met a header at the wrong height');
    assert.equal(stops(), before + 1, 'the process stops sending');
  } finally {
    stack.proxy.rule('eth_getBlockByNumber', null);
    w.followFinal();
    await stack.restartCourier({ hooked: true });
  }
  const end = await w.final(d.bet.hash);
  assert.equal(end.state, 'confirmed', JSON.stringify(end));
  assert.equal(w.requestsOf(end.tx_hash as string), 1, 'handed once, across both lives');
});

// The earlier build walked F's parents, and a parent answered under another hash than the one asked for stopped the
// process. Read by number, a header at the requested height under another hash says only that the Cross's block is not
// the block at that height on F's chain: the receipt is an orphan's, and the process does not stop.
test("the Cross's own header read by its number returned under another hash, the Cross the node answered with a named error held: the receipt is an orphan's, not a contradiction, and the process does not stop; nothing final is written from that look; at a later look, the node answering as asked, the Cross is confirmed, handed once", async () => {
  const before = stops();
  const d = await deepNamed('intrinsic gas too low');
  let served = 0;
  stack.proxy.rule('eth_getBlockByNumber', {
    kind: 'rewriteResult',
    result: (p, result) => {
      if (served > 0 || result === null || !atReceipt(d, p)) return result;
      served++;
      return { ...(result as Record<string, unknown>), hash: `0x${'ab'.repeat(32)}` };
    },
  });
  let next: { arrived: Promise<void>; release(): void } | null = null;
  try {
    w.followFinal();
    await w.until(async () => served, (n) => n === 1, 60_000, 'the header under another hash served');
    // The next look's final block held as it arrives, waited for 60 seconds at most, as the case's other waits are: the
    // look that met the other hash has ended by then. A look that wrote the Cross final asks for no next one, and is
    // caught by the line after the wait, in its own words.
    next = stack.proxy.hold('eth_getBlockByNumber', (p) => p[0] === 'finalized');
    let bound: ReturnType<typeof setTimeout> | undefined;
    const arrived = await Promise.race([next.arrived.then(() => true), new Promise<boolean>((r) => (bound = setTimeout(() => r(false), 60_000)))]);
    clearTimeout(bound);
    assert.ok(!FINAL.includes(String((await w.cross(d.bet.hash))?.state)), 'nothing final from the look that met the other hash');
    assert.ok(arrived, 'the next look asked for its final block within 60 seconds');
    assert.equal(stops(), before, 'the process does not stop');
  } finally {
    next?.release();
    stack.proxy.rule('eth_getBlockByNumber', null);
    w.followFinal();
  }
  const end = await w.final(d.bet.hash);
  assert.equal(end.state, 'confirmed', JSON.stringify(end));
  assert.equal(stops(), before, 'the process did not stop');
  assert.equal(w.requestsOf(end.tx_hash as string), 1, 'handed once');
});

let nextAddress = 0;
const from = () => {
  const n = nextAddress++;
  return { 'x-forwarded-for': `198.20.${1 + Math.floor(n / 250)}.${1 + (n % 250)}` };
};

test("the uncertain phase after a quiet spell, as the bettor, the status and the maker read it: the Cross the node answered with a named error after the chain took it, its block more than 256 below the final block and the chain's clock past the bet's expiry, its own header there missing on both of the reader's attempts at its number, look after look: the bettor's record stays unknown, its sentence whole and its next step not to sign another bet yet, and never to sign again; the status's open Cross reads unknown, with its transaction and nonce; the maker's stop of the quote names the same possible hand-off, uncertain, and the same again; the header given, the Cross is confirmed from its receipt, its record says what filled and what did not, and a stop names no hand-off", async () => {
  const words: NamedError = 'transaction gas limit too high';
  const market = w.market();
  const quoteHash = (await w.quoteIn(market)) as Hex;
  const M = w.people().maker;
  const B = w.people().bettor;
  const made = await w.betOf(B, market);
  const stop = () => postStop(stack.courier.url, stack.rig, M, stopMessage(M.address, [quoteHash]), undefined, from());
  const handOffOf = (answer: Awaited<ReturnType<typeof stop>>) => (resultsOf(answer)[0] as unknown as { handOff?: Record<string, unknown> }).handOff;
  await w.holdFinal();
  stack.proxy.rule('eth_getTransactionReceipt', { kind: 'answer', result: () => null });
  const passed = stack.proxy.passThenError('eth_sendRawTransaction', { code: -32000, message: nodeText(words) }, carries(made.signature));
  let bet!: Bet;
  let txHash = '';
  let nonce = '';
  let receiptBlock = 0n;
  try {
    bet = await w.post(B, made);
    const c = await w.heldUnknown(bet, words);
    txHash = c.tx_hash as string;
    nonce = c.nonce as string;
    const mined = (await w.until(() => stack.rig.rpc('eth_getTransactionReceipt', [txHash]) as Promise<{ blockNumber: Hex } | null>, (r) => r !== null, 30_000, 'mined')) as { blockNumber: Hex };
    receiptBlock = BigInt(mined.blockNumber);
    await stack.rig.rpc('anvil_mine', ['0x12c', '0x2']);
  } finally {
    passed.stop();
    stack.proxy.rule('eth_getTransactionReceipt', null);
  }
  assert.ok((await stack.rig.time()) > bet.expiry, "the chain's clock past the bet's expiry");
  let missing = 0;
  stack.proxy.rule('eth_getBlockByNumber', {
    kind: 'rewriteResult',
    result: (p, result) => {
      if (result !== null && atReceipt({ receiptBlock }, p)) {
        missing++;
        return null;
      }
      return result;
    },
  });
  try {
    const before = unavailableLooks();
    w.followFinal();
    await w.until(async () => unavailableLooks(), (n) => n >= before + 2, 90_000, 'two looks unavailable, the header missing');
    assert.ok(missing >= 4, `the header missing on both attempts of each look: ${missing}`);
    assert.equal((await w.cross(bet.hash))?.state, 'unknown', 'still unknown');
    // The bettor: the unknown sentence whole, whose next step is not to sign another bet yet.
    const record = await w.record(bet.hash);
    assert.equal(record.state, 'unknown');
    assert.equal((record.cross as { message: string }).message, SENTENCE.UNKNOWN(txHash, bet.expiry.toString()), 'the unknown sentence, whole');
    const text = JSON.stringify(record);
    assert.ok(text.includes(JSON.stringify(NEXT.N1(bet.expiry.toString())).slice(1, -1)), 'its next step: not to sign another bet yet');
    assert.ok(!text.includes(JSON.stringify(NEXT.N4).slice(1, -1)) && !/sign a new bet/.test(text), 'never told to sign again: not by the clock, the missing header or the named error');
    // The status: the lane's open Cross, unknown, with its transaction and nonce.
    const status = await getFrom(stack.courier.url, '/v1/status', from());
    assert.equal(status.status, 200, JSON.stringify(status.body));
    const lane = (status.body.sender as { lanes: Array<{ sender: string; openCross: Record<string, unknown> | null }> }).lanes.find((l) => l.sender === stack.rig.accounts.sender.address.toLowerCase());
    assert.deepEqual([lane?.openCross?.state, lane?.openCross?.txHash, lane?.openCross?.nonce], ['unknown', txHash, nonce], JSON.stringify(lane));
    // The maker: the same possible hand-off, uncertain, the first stop and the next.
    const first = await stop();
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.deepEqual(outcomes(first), ['stopped']);
    assert.deepEqual(handOffOf(first), { txHash, state: 'uncertain', bet: bet.hash }, 'uncertain, with no block');
    const again = await stop();
    assert.deepEqual(outcomes(again), ['already stopped']);
    assert.deepEqual(handOffOf(again), handOffOf(first), 'the same hand-off');
  } finally {
    stack.proxy.rule('eth_getBlockByNumber', null);
    w.followFinal();
  }
  const end = await w.final(bet.hash);
  assert.equal(end.state, 'confirmed', JSON.stringify(end));
  assert.equal(((end.recorded ?? {}).totals as { taker?: string } | undefined)?.taker, '9984', 'what it filled, from its receipt');
  const record = await w.record(bet.hash);
  const message = String((record.cross as { message: string }).message);
  assert.ok(message.startsWith(`Transaction ${txHash} is in final block ${receiptBlock}.`), message);
  assert.ok(message.includes('of it did not fill in this transaction'), `what did not fill, said: ${message}`);
  const fifth = await stop();
  assert.equal('handOff' in (resultsOf(fifth)[0] as object), false, 'no hand-off once the Cross is final: the property is absent');
  assert.equal(w.requestsOf(txHash), 1, 'handed once');
});
