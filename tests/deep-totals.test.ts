import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { encodeFunctionData, type Abi, type Hex } from 'viem';
import type { HDAccount } from 'viem/accounts';
import { closeEach } from './support/close';
import type { HookControl } from './support/courier';
import { orderOn, postOrder, type Order } from './support/orders';
import { clockFrom, crossOf, finalOf, funded, instant, numbered, oneCent, quote, until } from './support/quiet';
import { startStack, type Stack } from './support/stack';

// After a quiet spell, through the whole courier on the rig: a historical count the search reads refused once, and
// its one permitted retry answered; and the bet's total at F refused, twice, for a confirmed Cross whose receipt is
// more than 256 blocks below F at its look, and for an expired Cross never mined, its recorded heights as deep. Each
// writes nothing final and frees no lane while its read is missing, and ends as it should once the read is answered.
// The set-ups are deep-ends' own (tests/deep-ends.test.ts): a new game and its quote for each bet, the final block held
// at the head while the case sets its Cross up, then 300 empty blocks.

let stack: Stack;
let pool: pg.Pool;
let next = 40;

before(async () => {
  stack = await startStack('deep_totals', {
    hooked: true,
    blockTime: 2,
    sending: true,
    sendsApart: { unsent: 'a Cross kept from the chain by the proxy and never sent on: it ends expired unmined, or another transaction of the key took its nonce' },
  });
  stack.proxy.finalFollows(1n);
  pool = new pg.Pool({ connectionString: stack.databaseUrl, max: 2 });
});

after(() => closeEach(() => pool?.end(), () => stack?.close()));

const hooks = () => stack.courier.hooks as HookControl;
const headNow = async () => BigInt((await stack.rig.rpc('eth_blockNumber', [])) as string);
const key = () => stack.rig.accounts.sender.address.toLowerCase();
const readByNumber = (from: number) => stack.proxy.counted.slice(from).map(numbered).filter((n): n is bigint => n !== null);
const requestsOf = (raw: string) => stack.proxy.counted.filter((c) => c.method === 'eth_sendRawTransaction' && String(c.sent).toLowerCase() === raw.toLowerCase()).length;

async function lane(): Promise<{ held_bet: string | null; shut_line: string | null }> {
  const { rows } = await pool.query<{ held_bet: string | null; shut_line: string | null }>('SELECT held_bet, shut_line::text AS shut_line FROM lanes WHERE sender = $1', [key()]);
  const r = rows[0];
  if (r === undefined) throw new Error('the lane has no row');
  return r;
}

/** The newest line's number: what a case counts its lines from. */
const newestLine = async () => BigInt((await pool.query<{ n: string | null }>('SELECT max(number)::text AS n FROM events')).rows[0]?.n ?? '0');

/** The conditions opened since a line: each by its reason. */
const openedSince = async (line: bigint) => (await pool.query<{ reason: string | null }>(`SELECT reason FROM events WHERE kind = 'condition opened' AND number > $1 ORDER BY number`, [line.toString()])).rows.map((r) => r.reason);

interface Ended {
  state: string;
  hand_offs: number;
  tx_hash: string | null;
  final_block_number: string | null;
  replaced_by: string | null;
  replaced_by_ours: boolean | null;
  recorded: Record<string, unknown> | null;
}

async function ended(bet: string): Promise<Ended> {
  const { rows } = await pool.query<Ended>('SELECT state, hand_offs, tx_hash, final_block_number::text AS final_block_number, replaced_by, replaced_by_ours, recorded FROM crosses WHERE bet_hash = $1', [bet]);
  const r = rows[0];
  if (r === undefined) throw new Error(`no Cross for ${bet}`);
  return r;
}

/** A new game with the maker's quote on it, and a bettor funded: what a bet of the case needs. */
async function market(): Promise<{ game: bigint; M: HDAccount; B: HDAccount }> {
  await instant(stack);
  const game = await stack.rig.createGame();
  const { M, B } = await funded(stack, next);
  next += 2;
  await quote(stack, M, game);
  await clockFrom(stack);
  return { game, M, B };
}

/** The bettor's bet of 10,000 at tick 196 against the maker's quote, good for 30 seconds on the chain's clock. */
async function betOn(B: HDAccount, game: bigint): Promise<string> {
  const T = await stack.rig.time();
  const b: Order = { ...orderOn(stack.rig, B, { expiry: T + 30n, oddsTick: 196, riskAmount: 10_000n, gameId: game }), positionType: 1 };
  const posted = await postOrder(stack.courier.url, stack.rig, B, 'take', b, { 'x-forwarded-for': `198.18.246.${next}` });
  assert.equal(posted.status, 202, JSON.stringify(posted.body));
  return String(posted.body.orderHash).toLowerCase();
}

/** 300 empty blocks, two seconds apart on the chain's clock, and the chain on its clock again. */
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

/** The bet's filled amount, the total the outcome is held to at F, refused each time it is asked until the rule is lifted. */
function refuseTotal(bet: string): { refused: () => number } {
  const data = encodeFunctionData({ abi: stack.rig.abis.OspexMatching as Abi, functionName: 's_filledRisk', args: [bet as Hex] }).slice(2).toLowerCase();
  let n = 0;
  stack.proxy.rule('eth_call', { kind: 'refuseIf', refuse: (p) => JSON.stringify(p).toLowerCase().includes(data) && (n++, true), code: -32000, message: 'the node is busy' });
  return { refused: () => n };
}

/** The legs' taking stake the records hold for a bet: what its total at F must be at least. */
const legsTaker = async (bet: string) => BigInt((await pool.query<{ n: string | null }>('SELECT coalesce(sum(recorded_taker_risk), 0)::text AS n FROM legs WHERE bet_hash = $1', [bet])).rows[0]?.n ?? '0');

interface TwoAtOneNonce {
  first: string;
  second: string;
  nonce: bigint;
  firstRaw: string;
  secondRaw: string;
  firstTx: Hex;
  usedAt: bigint;
  unusedAt: bigint;
}

/**
 * Cross 1 kept from the chain until it ends expired unmined; the final block then held at the head, and Cross 2, the
 * next bet, at the same nonce, kept from the chain too; Cross 1's own bytes let through, mined and reverted, past its
 * expiry; then 300 blocks. The final block is still held at the head it had before Cross 1's bytes were mined.
 */
async function twoAtOneNonce(): Promise<TwoAtOneNonce> {
  const kept = stack.proxy.withhold();
  try {
    const m1 = await market();
    const first = await betOn(m1.B, m1.game);
    const c1 = await until(stack, () => crossOf(pool, first), (c) => c?.state === 'sent', 30_000, 'Cross 1 sent, kept from the chain');
    const e1 = await finalOf(stack, pool, first, 120_000);
    assert.equal(e1.state, 'expired unmined', JSON.stringify(e1));
    await holdFinal();
    const m2 = await market();
    const second = await betOn(m2.B, m2.game);
    const c2 = await until(stack, () => crossOf(pool, second), (c) => c?.state === 'sent', 30_000, 'Cross 2 sent, kept from the chain');
    assert.equal(c2?.nonce, c1?.nonce, 'Cross 2 at the same nonce');
    assert.equal(kept.kept.length, 2, 'both kept from the chain');
    const firstTx = (await stack.rig.rpc('eth_sendRawTransaction', [kept.kept[0]])) as Hex;
    assert.equal(firstTx.toLowerCase(), String(c1?.tx_hash).toLowerCase(), "Cross 1's own bytes");
    const mined = await until(stack, async () => (await stack.rig.rpc('eth_getTransactionReceipt', [firstTx])) as { blockNumber: Hex; status: Hex } | null, (x) => x !== null, 30_000, "Cross 1's bytes mined");
    assert.equal(mined?.status, '0x0', 'reverted: past its expiry');
    await quietSpell();
    const unusedAt = (await pool.query<{ n: string }>(`SELECT checked->'send'->'nonce'->'final'->>'number' AS n FROM crosses WHERE bet_hash = $1`, [second])).rows[0]?.n;
    return { first, second, nonce: BigInt(c1?.nonce as string), firstRaw: kept.kept[0] as string, secondRaw: kept.kept[1] as string, firstTx, usedAt: BigInt((mined as { blockNumber: Hex }).blockNumber), unusedAt: BigInt(String(unusedAt)) };
  } finally {
    kept.stop();
  }
}

test("the search for what took the newer Cross's nonce, its blocks more than 256 below F, with one of the historical counts it reads refused once, as state the node no longer holds: the reader's one permitted retry, the same request at the same block, is answered, and the search goes on; nothing is held, no condition opens and no line says a read failed twice; the Cross is replaced by the courier's own, its total at that block, the search's lower anchor and the block it finds each read by number and F's own height again; Cross 1 is read again and written reverted, no bet is sent again, and the next bet fills once", async () => {
  const t = await twoAtOneNonce();
  const lineBefore = await newestLine();
  const linesBefore = stack.courier.lines.length;
  // Every count the search reads at a block below the newest hundred is a historical count; the first of them alone is
  // refused. The look's own count at F is at F's hash, and is not one of them.
  const head = await headNow();
  const old = new Set<string>();
  for (let n = t.unusedAt; n + 100n < head; n++) {
    const h = (await stack.rig.rpc('eth_getBlockByNumber', [`0x${n.toString(16)}`, false])) as { hash: string };
    old.add(h.hash.toLowerCase());
  }
  let refused = 0;
  stack.proxy.rule('eth_getTransactionCount', {
    kind: 'refuseIf',
    refuse: (p) => {
      const at = (p[1] as { blockHash?: string } | undefined)?.blockHash?.toLowerCase();
      return at !== undefined && old.has(at) && refused === 0 && (refused++, true);
    },
    code: -32000,
    message: 'historical state is not available',
  });
  const from = stack.proxy.counted.length;
  try {
    followFinal();
    await finalOf(stack, pool, t.second);
  } finally {
    stack.proxy.rule('eth_getTransactionCount', null);
  }
  assert.equal(refused, 1, 'one historical count refused');
  // The refused request, and the one after it at the same block: the retry, answered.
  const window = stack.proxy.counted.slice(from);
  const counts = window.filter((c) => c.method === 'eth_getTransactionCount');
  const at = counts.findIndex((c) => c.how === 'refused');
  const blockOf = (c: (typeof counts)[number] | undefined) => String((c?.params?.[1] as { blockHash?: string } | undefined)?.blockHash).toLowerCase();
  assert.ok(at >= 0, 'the refused count is in the window');
  const retry = counts.slice(at + 1).find((c) => blockOf(c) === blockOf(counts[at]));
  assert.ok(retry !== undefined, 'the same request again, at the same block: the retry');
  assert.equal(retry.how, 'passed', 'and it is answered');
  assert.equal(counts.filter((c) => c.how === 'refused').length, 1, 'no other count refused');
  assert.ok(!stack.courier.lines.slice(linesBefore).some((l) => /failed twice/.test(l)), 'no line says a read failed twice');
  assert.deepEqual(await openedSince(lineBefore), [], 'no condition opened');
  const r2 = await ended(t.second);
  assert.deepEqual([r2.state, r2.replaced_by, r2.replaced_by_ours], ['replaced', t.firstTx.toLowerCase(), true], JSON.stringify(r2));
  assert.equal((r2.recorded ?? {}).betFilled, '0', 'its total at that block');
  const F = BigInt(String(r2.final_block_number));
  assert.ok(F - t.usedAt > 256n && F - t.unusedAt > 256n, `the block that used the nonce and the search's lower anchor more than 256 below F: ${t.usedAt}, ${t.unusedAt} and ${F}`);
  const read = readByNumber(from);
  assert.ok(read.includes(t.unusedAt), "the search's lower anchor read by number");
  assert.ok(read.includes(t.usedAt), 'the block it found read by number');
  assert.ok(read.includes(F), "F's own height read again");
  assert.equal((await lane()).shut_line, null, 'nothing holds the key');
  const m = await market();
  const sent = await oneCent(stack, pool, m.B, m.game);
  assert.equal(sent.cross.state, 'confirmed', JSON.stringify(sent.cross));
  assert.deepEqual({ signed: sent.signed, handOffs: sent.handOffs }, { signed: 1, handOffs: 1 });
  assert.equal(BigInt(sent.cross.nonce as string), t.nonce + 1n, 'the next bet at the next nonce');
  const r1 = await ended(t.first);
  assert.equal(r1.state, 'reverted', JSON.stringify(r1));
  assert.deepEqual([requestsOf(t.firstRaw), requestsOf(t.secondRaw)], [1, 1], 'each Cross handed over once, and neither bet sent again');
});

test("a confirmed Cross whose receipt is more than 256 blocks below F at its look: the bet's total at F refused, twice, writes nothing final and frees no lane; given, the Cross is confirmed with its total at F, at least its legs' taking stake, its receipt's header read by number and F's own height again; one signature and one hand-off, and the next bet fills once", async () => {
  const m = await market();
  await holdFinal();
  const before = { handOffs: stack.proxy.count('eth_sendRawTransaction'), signed: hooks().signed.length };
  const bet = await betOn(m.B, m.game);
  const pending = await until(stack, () => crossOf(pool, bet), (c) => c?.state === 'pending', 60_000, 'pending above the held final block');
  const receipt = BigInt(String(pending?.receipt_block_number));
  await quietSpell();
  const from = stack.proxy.counted.length;
  const linesBefore = stack.courier.lines.length;
  const total = refuseTotal(bet);
  try {
    followFinal();
    await until(stack, async () => total.refused(), (n) => n >= 2, 90_000, "the bet's total at the final block refused twice");
    await until(stack, async () => stack.courier.lines.slice(linesBefore).some((l) => /could not be read whole at final block/.test(l)), (v) => v, 30_000, 'the look unavailable');
    const meanwhile = await crossOf(pool, bet);
    assert.equal(meanwhile?.state, 'pending', `nothing final without the total at F: ${JSON.stringify(meanwhile)}`);
    assert.equal((await lane()).held_bet, bet, 'the lane still holds the bet');
  } finally {
    stack.proxy.rule('eth_call', null);
  }
  await finalOf(stack, pool, bet);
  const r = await ended(bet);
  assert.equal(r.state, 'confirmed', JSON.stringify(r));
  const filled = BigInt(String((r.recorded ?? {}).betFilled));
  assert.ok(filled >= (await legsTaker(bet)) && filled > 0n, `its total at F, at least its legs' taking stake: ${filled}`);
  const F = BigInt(String(r.final_block_number));
  assert.ok(F - receipt > 256n, `its receipt more than 256 below F: ${receipt} and ${F}`);
  const read = readByNumber(from);
  assert.ok(read.includes(receipt), "the receipt's header read by number");
  assert.ok(read.includes(F), "F's own height read again");
  assert.deepEqual({ handOffs: stack.proxy.count('eth_sendRawTransaction') - before.handOffs, signed: hooks().signed.length - before.signed, recorded: r.hand_offs }, { handOffs: 1, signed: 1, recorded: 1 }, 'one signature and one hand-off');
  const n = await market();
  const sent = await oneCent(stack, pool, n.B, n.game);
  assert.equal(sent.cross.state, 'confirmed', JSON.stringify(sent.cross));
  assert.deepEqual({ signed: sent.signed, handOffs: sent.handOffs }, { signed: 1, handOffs: 1 });
});

test("an expired Cross never mined, its proof's final block more than 256 below F at its look, past its expiry: the bet's total at F refused, twice, writes nothing final and frees no lane; given, the Cross is expired unmined with its total at F, nothing filled, its transaction never handed to the chain; the next bet takes its nonce and fills once", async () => {
  const m = await market();
  const withheld = stack.proxy.withhold();
  let bet = '';
  let nonce = 0n;
  let proofF = 0n;
  try {
    bet = await betOn(m.B, m.game);
    const sent = await until(stack, () => crossOf(pool, bet), (c) => c?.state === 'sent', 30_000, 'the Cross sent, kept from the chain');
    nonce = BigInt(sent?.nonce as string);
    proofF = BigInt(String(sent?.proofF));
    // The final block held before the expiry: no look concludes until 300 blocks are mined past it.
    await holdFinal();
  } finally {
    withheld.stop();
  }
  await quietSpell();
  const linesBefore = stack.courier.lines.length;
  const total = refuseTotal(bet);
  try {
    followFinal();
    await until(stack, async () => total.refused(), (n) => n >= 2, 90_000, "the bet's total at the final block refused twice");
    await until(stack, async () => stack.courier.lines.slice(linesBefore).some((l) => /could not be read whole at final block/.test(l)), (v) => v, 30_000, 'the look unavailable');
    assert.equal((await crossOf(pool, bet))?.state, 'sent', 'nothing final without the total at F');
    assert.equal((await lane()).held_bet, bet, 'the lane still holds the bet');
  } finally {
    stack.proxy.rule('eth_call', null);
  }
  await finalOf(stack, pool, bet);
  const r = await ended(bet);
  assert.equal(r.state, 'expired unmined', JSON.stringify(r));
  assert.equal((r.recorded ?? {}).betFilled, '0', 'its total at F: nothing filled');
  const F = BigInt(String(r.final_block_number));
  assert.ok(F - proofF > 256n, `its proof's final block more than 256 below F: ${proofF} and ${F}`);
  assert.equal(await stack.rig.rpc('eth_getTransactionReceipt', [r.tx_hash]), null, 'its transaction never mined');
  const n = await market();
  const next = await oneCent(stack, pool, n.B, n.game);
  assert.equal(next.cross.state, 'confirmed', JSON.stringify(next.cross));
  assert.deepEqual({ signed: next.signed, handOffs: next.handOffs }, { signed: 1, handOffs: 1 });
  assert.equal(BigInt(next.cross.nonce as string), nonce, 'the next bet takes the nonce the expired Cross never used');
});
