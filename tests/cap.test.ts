import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { getAddress, keccak256, toHex, type Abi, type Address } from 'viem';
import { readPositions, readQuotes } from '../courier/chain/reads';
import { ANSWER_CAP_BYTES, answerMark, createJsonRpc, NodeFailure, type AnswerMark } from '../courier/chain/rpc';
import { readSet } from '../courier/chain/set';
import { createChainReader } from '../courier/chain/snapshot';
import { marketKey } from '../courier/orders/order';
import type { Conditions } from '../courier/records/conditions';
import { closeEach } from './support/close';
import { get } from './support/courier';
import { namedWitnesses, type Bet, type Market } from './support/named';
import { nonceOf } from './support/orders';
import { startProxy, type ChainProxy, type OversizeAsk } from './support/proxy';
import { startStack, type Stack } from './support/stack';

// The cap on a node's answer, and the mark the web process keeps on its answers.
//
// The cap's own cases run on a proxy of their own, which answers every request
// itself at the size a case asks: the body counted after decoding, plain or
// gzip, with its true length or chunked with none. The mark's cases run there
// too, at a test cap of 1,000 bytes. The cases that need the courier run on a
// stack: the status, a read answered over the cap twice, the largest real
// answers (read B and read C at their bounds) and the hand-off, last, the one
// Cross of this file.

let own: ChainProxy;
let stack: Stack;
let pool: pg.Pool;
let w: ReturnType<typeof namedWitnesses>;
/** The market the hand-off's Cross drew: where read C is made, after it. */
let drawn: Market | null = null;

before(async () => {
  // No chain behind it: every request a case makes here is answered by the proxy's own rule.
  own = await startProxy('http://127.0.0.1:1');
  stack = await startStack('cap', { hooked: true, blockTime: 2, sending: true });
  stack.proxy.finalFollows(1n);
  pool = new pg.Pool({ connectionString: stack.databaseUrl, max: 2 });
  w = namedWitnesses(stack, pool, { firstAccount: 40, firstLine: 3_000 });
  await w.prepare();
});

after(() => closeEach(() => own?.close(), () => pool?.end(), () => stack?.close()));

const SHAPES: ReadonlyArray<{ shape: string; encoding: OversizeAsk['encoding']; length: OversizeAsk['length'] }> = [
  { shape: 'plain with its length', encoding: 'identity', length: 'true' },
  { shape: 'chunked with none', encoding: 'identity', length: 'absent' },
  { shape: 'gzip with its length', encoding: 'gzip', length: 'true' },
  { shape: 'gzip chunked', encoding: 'gzip', length: 'absent' },
];

/** One request of `method` through a client of the courier's, answered by the rule `ask`: what it returned, or the failure. */
async function asked(method: string, ask: OversizeAsk, options: Parameters<typeof createJsonRpc>[2] = {}): Promise<{ value: unknown; failure: NodeFailure | null; sent: Awaited<ReturnType<ChainProxy['oversize']>>['sent'] }> {
  const rule = own.oversize({ method, times: 1, ...ask });
  try {
    const rpc = createJsonRpc(own.url, 10_000, options);
    const value = await rpc.request<unknown>(method, []).then(
      (v) => v,
      (e: unknown) => e,
    );
    return value instanceof NodeFailure ? { value: null, failure: value, sent: rule.sent } : { value, failure: null, sent: rule.sent };
  } finally {
    rule.stop();
  }
}

// ──────────────────────────── the cap ────────────────────────────

test('the cap is 4,194,304 bytes, from the node\'s measurement: twice its largest answer, rounded up to a whole MiB, at least 4 MiB', () => {
  // The measured number, by the formula max(4 MiB, ceil(2 × M / 1 MiB) × 1 MiB). M, the node's largest answer, is
  // 1,495,418 bytes: a full block, at block 98319552. Twice M rounds up to 3 MiB, so the floor of 4 MiB governs.
  assert.equal(ANSWER_CAP_BYTES, 4_194_304);
});

test('one byte over the cap is refused as oversized: plain with its length, chunked with none, gzip with its length, gzip chunked', async (t) => {
  for (const { shape, encoding, length } of SHAPES) {
    await t.test(shape, async () => {
      const { failure, sent } = await asked('test_over', { bytes: ANSWER_CAP_BYTES + 1, encoding, length });
      assert.equal(failure?.kind, 'oversized', shape);
      // The detail whole: the cap in bytes, and nothing of the answer.
      assert.equal(failure?.message, `test_over: oversized: the answer passed the cap of ${ANSWER_CAP_BYTES} bytes`);
      if (encoding === 'gzip') assert.ok((sent[0]?.onWire ?? Infinity) < ANSWER_CAP_BYTES, `${shape}: the bytes on the wire are under the cap, ${sent[0]?.onWire}`);
    });
  }
});

test('an answer of exactly the cap is read', async (t) => {
  for (const { shape, encoding, length } of SHAPES) {
    await t.test(shape, async () => {
      const { value, failure, sent } = await asked('test_exact', { bytes: ANSWER_CAP_BYTES, encoding, length });
      assert.equal(failure, null, `${shape}: ${failure?.message}`);
      assert.equal(sent[0]?.decoded, ANSWER_CAP_BYTES);
      // The answer's own bytes less its envelope, `{"jsonrpc":"2.0","id":1,"result":"` and `"}`: the whole result was read.
      assert.equal((value as string).length, ANSWER_CAP_BYTES - '{"jsonrpc":"2.0","id":1,"result":""}'.length);
    });
  }
});

test('an over-cap answer whose result key is misspelled is still oversized, never malformed', async () => {
  const { failure } = await asked('test_misspelled', { bytes: ANSWER_CAP_BYTES + 1, encoding: 'identity', length: 'true', key: 'reslt' });
  assert.equal(failure?.kind, 'oversized');
});

/** The answer under the cap, as a node writes it: the decoder reads its result by name, wherever it stands. */
const UNDER_CAP_ANSWER = '{"jsonrpc":"2.0","id":1,"result":"0x2a"}';

test('an answer under the cap is decoded by its members: its result is read', async () => {
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(UNDER_CAP_ANSWER);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const rpc = createJsonRpc(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    const got = await rpc.request<string>('test_fixture', []).then(
      (v) => v,
      (e: unknown) => e,
    );
    assert.equal(got, '0x2a', `the result read: ${got instanceof Error ? got.message : String(got)}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// The proxy sees the connection closed before the whole body is sent. The body is sixteen times the cap, far more
// than a loopback connection's buffers take: at twice the cap, they could take every byte the reader left unread,
// and the body went out whole before the reader closed.
test('an oversized answer cancels its stream', async () => {
  const { failure, sent } = await asked('test_cancelled', { bytes: 16 * ANSWER_CAP_BYTES, encoding: 'identity', length: 'true' });
  assert.equal(failure?.kind, 'oversized');
  assert.equal(await sent[0]?.whole, false, 'the connection closed before the whole body was sent');
});

// ──────────────────────────── the mark ────────────────────────────

const TEST_CAP = 1_000;

/** A client at the test cap, feeding `mark`. */
function marked(mark: ReturnType<typeof answerMark>): Parameters<typeof createJsonRpc>[2] {
  return { answerCapBytes: TEST_CAP, onRead: mark.onRead, onOversized: mark.onOversized };
}

const halfCapLine = (bytes: number, method: string, cap: number) => `courier: the node's largest answer is now ${bytes} bytes (${method}), over half the cap of ${cap} bytes; nothing is refused`;

test('a larger answer raises the mark and a smaller one does not', async () => {
  const mark = answerMark(TEST_CAP, () => undefined);
  // The mark after each answer, kept to be judged once all three are read.
  const steps: Array<[number, string | null]> = [];
  for (const [method, bytes, encoding] of [['test_three', 300, 'identity'], ['test_two', 200, 'gzip'], ['test_five', 500, 'gzip']] as const) {
    await asked(method, { bytes, encoding, length: 'true' }, marked(mark));
    steps.push([mark.read().largestBytes, mark.read().largestMethod]);
  }
  assert.equal(mark.read().largestBytes, 500, 'the mark rises to the largest answer');
  assert.deepEqual(steps, [[300, 'test_three'], [300, 'test_three'], [500, 'test_five']], 'a smaller answer leaves it; the largest names its method');
});

test('an oversized answer counts once and does not raise the mark', async () => {
  const mark = answerMark(TEST_CAP, () => undefined);
  const { failure } = await asked('test_over', { bytes: TEST_CAP + 1, encoding: 'identity', length: 'absent' }, marked(mark));
  assert.equal(failure?.kind, 'oversized');
  assert.deepEqual(mark.read(), { capBytes: TEST_CAP, largestBytes: 0, largestMethod: null, oversized: 1 });
});

test('the half-cap line prints once for each new largest over half the cap, and never under it', async () => {
  const lines: string[] = [];
  const mark = answerMark(TEST_CAP, (l) => lines.push(l));
  for (const [method, bytes] of [['test_four', 400], ['test_six', 600], ['test_six', 600], ['test_seven', 700]] as const) {
    await asked(method, { bytes, encoding: 'identity', length: 'true' }, marked(mark));
  }
  assert.deepEqual(lines, [halfCapLine(600, 'test_six', TEST_CAP), halfCapLine(700, 'test_seven', TEST_CAP)]);
});

test('a fully read answer under the cap that is not valid JSON raises the mark and is still refused as malformed', async () => {
  const mark = answerMark(TEST_CAP, () => undefined);
  const { failure } = await asked('test_text', { bytes: 300, encoding: 'identity', length: 'true', body: 'not json' }, marked(mark));
  assert.equal(failure?.kind, 'malformed');
  assert.deepEqual([mark.read().largestBytes, mark.read().largestMethod], [300, 'test_text']);
});

test('a valid error answer raises the mark', async () => {
  const mark = answerMark(TEST_CAP, () => undefined);
  own.rule('test_refused', { kind: 'refuse', code: -32000, message: 'the node refuses this one' });
  let failure: unknown;
  try {
    failure = await createJsonRpc(own.url, 10_000, marked(mark)).request('test_refused', []).then(
      () => null,
      (e: unknown) => e,
    );
  } finally {
    own.rule('test_refused', null);
  }
  assert.equal((failure as NodeFailure | null)?.kind, 'refused');
  const answered = own.counted.filter((c) => c.method === 'test_refused').at(-1);
  assert.ok(answered !== undefined && answered.answerBytes > 0);
  assert.deepEqual([mark.read().largestBytes, mark.read().largestMethod], [answered.answerBytes, 'test_refused']);
});

test('an answer over the cap only adds to the oversized count', async () => {
  const mark = answerMark(TEST_CAP, () => undefined);
  await asked('test_four', { bytes: 400, encoding: 'identity', length: 'true' }, marked(mark));
  const before_ = mark.read();
  await asked('test_over', { bytes: TEST_CAP + 1, encoding: 'gzip', length: 'true' }, marked(mark));
  assert.deepEqual(mark.read(), { ...before_, oversized: before_.oversized + 1 });
});

// ──────────────────────────── through the running stack ────────────────────────────

const answersNow = async (): Promise<AnswerMark> => {
  const got = await get(stack.courier.url, '/v1/status');
  assert.equal(got.status, 200, JSON.stringify(got.body));
  return (got.body.node as { answers: AnswerMark }).answers;
};

const latestByTag = (p: unknown[]) => p[0] === 'latest';

test('the status shows the cap, the largest answer and the oversized count', async () => {
  const atStart = await answersNow();
  // The start's own check read the node: the mark has its largest already, and nothing was refused.
  assert.deepEqual(Object.keys(atStart).sort(), ['capBytes', 'largestBytes', 'largestMethod', 'oversized']);
  assert.equal(atStart.capBytes, ANSWER_CAP_BYTES);
  assert.equal(atStart.oversized, 0);
  // One read, its first attempt answered over the cap and its second as the node answers: the read goes on.
  const before_ = stack.proxy.counted.length;
  const rule = stack.proxy.oversize({ method: 'eth_getBlockByNumber', when: latestByTag, times: 1, bytes: ANSWER_CAP_BYTES + 1, encoding: 'gzip', length: 'true' });
  let book: Awaited<ReturnType<typeof get>>;
  try {
    book = await get(stack.courier.url, `/v1/book?gameId=${stack.rig.gameId}`);
  } finally {
    rule.stop();
  }
  assert.equal(book.status, 200, JSON.stringify(book.body));
  assert.equal(rule.sent.length, 1, 'one answer over the cap');
  const seen = stack.proxy.counted.slice(0, before_).filter((c) => c.how !== 'sized' && c.answerBytes > 0);
  const answers = await answersNow();
  assert.equal(answers.capBytes, ANSWER_CAP_BYTES);
  assert.equal(answers.oversized, 1);
  // The largest is at least every answer the proxy passed before the read, and is one the proxy passed, for its method.
  assert.ok(answers.largestBytes >= Math.max(...seen.map((c) => c.answerBytes)), JSON.stringify(answers));
  assert.ok(stack.proxy.counted.some((c) => c.how !== 'sized' && c.method === answers.largestMethod && c.answerBytes === answers.largestBytes), JSON.stringify(answers));
});

test('a read answered over the cap twice opens chain-unreachable with the kind oversized', async () => {
  const rule = stack.proxy.oversize({ method: 'eth_getBlockByNumber', when: latestByTag, times: 2, bytes: ANSWER_CAP_BYTES + 1, encoding: 'identity', length: 'absent' });
  let book: Awaited<ReturnType<typeof get>>;
  try {
    book = await get(stack.courier.url, `/v1/book?gameId=${stack.rig.gameId}`);
  } finally {
    rule.stop();
  }
  assert.equal(book.status, 503, JSON.stringify(book.body));
  const { rows } = await pool.query<{ facts: Record<string, unknown> }>(`SELECT facts FROM conditions WHERE key = 'chain-unreachable' AND cleared_at IS NULL`);
  const oversized = { kind: 'oversized', code: null, method: 'eth_getBlockByNumber' };
  assert.deepEqual(rows.map((r) => r.facts), [{ ...oversized, first: oversized }]);
  assert.ok(stack.courier.lines.includes('condition opened: chain-unreachable (oversized)'), stack.courier.lines.slice(-6).join(' | '));
  const status = await get(stack.courier.url, '/v1/status');
  assert.ok(JSON.stringify(status.body.conditions).includes('"oversized"'), JSON.stringify(status.body.conditions));
  // The next read, answered as the node answers, clears it.
  assert.equal((await get(stack.courier.url, `/v1/book?gameId=${stack.rig.gameId}`)).status, 200);
  assert.deepEqual(await w.openConditions(), []);
});

test("the hand-off's answer over the cap is unknown, kept with oversized, and the transaction is handed off once", async () => {
  const before_ = await answersNow();
  const market = w.market();
  drawn = market;
  await w.quoteIn(market);
  const B = w.people().bettor;
  const made = await w.betOf(B, market);
  // The node has the transaction first; then its answer, a MiB over the cap decoded, comes compressed, its true length
  // under the cap.
  const rule = stack.proxy.oversize({ method: 'eth_sendRawTransaction', forward: true, times: 1, bytes: ANSWER_CAP_BYTES + 1_048_576, encoding: 'gzip', length: 'true' });
  let bet: Bet;
  let row: Awaited<ReturnType<typeof w.answered>>;
  try {
    bet = await w.post(B, made);
    row = await w.answered(bet.hash);
  } finally {
    rule.stop();
  }
  assert.deepEqual(row.node_answer, { kind: 'unknown', oversized: true });
  assert.equal(row.hand_offs, 1);
  const handed = (await w.lines(bet.hash)).filter((l) => l.kind === 'cross unknown' || l.kind === 'cross sent' || l.kind === 'cross not sent');
  assert.deepEqual(handed.map((l) => [l.kind, l.reason, l.facts.answer, l.facts.handOffs]), [['cross unknown', 'ANSWER_UNKNOWN', { kind: 'unknown', oversized: true }, 1]]);
  // Reconciled from the chain, by its hash: the Cross ends confirmed, and it was handed off once.
  const end = await w.final(bet.hash);
  assert.equal(end.state, 'confirmed', JSON.stringify(end));
  assert.equal(stack.proxy.count('eth_sendRawTransaction'), 1, 'handed off once');
  assert.equal(w.requestsOf(end.tx_hash as string), 1, 'one request of its bytes');
  const after_ = await answersNow();
  assert.equal(after_.oversized, before_.oversized + 1, 'the status counts the answer refused');
});

/** An address made from a label: a fixture account no key is known for, which guards nothing. */
const fixtureAccount = (n: number): Address => getAddress(`0x${keccak256(toHex(`the cap's fixture account ${n}`)).slice(26)}`);

test('the largest real answers pass under the cap: read B and read C at their bounds', async (t) => {
  const rpc = createJsonRpc(stack.proxy.url);
  // Nothing here opens or clears a condition: the reads are the case's own, beside the courier's.
  const conditions = { applyFailure: async () => ({ opened: false }), applySuccess: async () => ({ cleared: false }) } as unknown as Conditions;
  const chain = createChainReader({ rpc, conditions, run: 0 });
  const set = await readSet(rpc, { signpostAddress: stack.rig.addresses.signpost as Address, bettingEntryId: stack.rig.bettingEntryId }, 31337n);
  const header = await chain.latestHeader();
  // Read B examines 200 quotes, in two calls of 100, each quote's account its own and each under its own grant; read C
  // reads those 200 accounts and the bettor's. As the bet's check reads them at the bound.
  const accounts = Array.from({ length: 201 }, (_, i) => fixtureAccount(i));
  const quotes = accounts.slice(0, 200).map((account, i) => ({ hash: keccak256(toHex(`the cap's fixture quote ${i}`)), account, nonce: nonceOf(0n, 1, BigInt(i + 1)) }));
  // The line of the market the hand-off's Cross drew: read C is made only where the market is drawn.
  assert.ok(drawn !== null, 'the hand-off drew its market first');
  const line = { gameId: stack.rig.gameId, scorer: drawn.scorer as Address, lineTicks: drawn.lineTicks };
  const marketId = await stack.rig.read<bigint>(stack.rig.addresses.markets, stack.rig.abis.OspexMarkets as Abi, 'getMarketId', [line.gameId, line.scorer, line.lineTicks]);
  assert.ok(marketId > 0n, 'the market is drawn');
  const from = stack.proxy.counted.length;
  await readQuotes(chain, set, header, marketKey(line.gameId, line.scorer, line.lineTicks), quotes.slice(0, 100), line);
  await readQuotes(chain, set, header, marketKey(line.gameId, line.scorer, line.lineTicks), quotes.slice(100), line);
  await readPositions(chain, set, header, marketId, accounts);
  const calls = stack.proxy.counted.slice(from).filter((c) => c.method === 'eth_call');
  assert.equal(calls.length, 3, 'read B twice and read C once, each one call');
  for (const c of calls) assert.ok(c.answerBytes > 0 && c.answerBytes < ANSWER_CAP_BYTES, `${c.answerBytes} bytes, under ${ANSWER_CAP_BYTES}`);
  t.diagnostic(`read B: ${calls[0]?.answerBytes} and ${calls[1]?.answerBytes} bytes; read C: ${calls[2]?.answerBytes} bytes; the cap: ${ANSWER_CAP_BYTES} bytes`);
});
