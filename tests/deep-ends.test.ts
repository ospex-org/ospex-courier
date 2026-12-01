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

// The ends of a Cross whose deciding block is more than 256 below F at its look, through the whole courier on the
// rig: a failed receipt through the settler's own look; the newer Cross at a nonce the courier's own older Cross took
// when its bytes were mined late, with two Crosses at that nonce for the next bet's proof; the search for what took
// that nonce, without its lower anchor, and with the historical counts it reads answered as state the node no longer
// holds; and a transaction of the key the records do not hold, first in the pool alone, then mined above the final
// block. The bet's total at F is refused meanwhile where the case says so: no end is written without it. The last
// case shuts the lane, and stays last.

let stack: Stack;
let pool: pg.Pool;
let next = 40;

before(async () => {
  stack = await startStack('deep_ends', {
    hooked: true,
    blockTime: 2,
    sending: true,
    sendsApart: { unsent: "a Cross kept from the chain by the proxy and never sent on: another transaction of the key took its nonce" },
  });
  stack.proxy.finalFollows(1n);
  pool = new pg.Pool({ connectionString: stack.databaseUrl, max: 2 });
});

after(() => closeEach(() => pool?.end(), () => stack?.close()));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * One whole look of the settler's after this point: the final block asked for twice since, so that the look which
 * began after it has ended, whatever it wrote, before the case asserts what it did not do.
 */
async function aWholeLook(what: string): Promise<void> {
  const from = stack.proxy.counted.length;
  await until(stack, async () => stack.proxy.counted.slice(from).filter((c) => c.method === 'eth_getBlockByNumber' && c.params?.[0] === 'finalized').length, (n) => n >= 2, 90_000, `${what}: one whole look`);
}
const hooks = () => stack.courier.hooks as HookControl;
const headNow = async () => BigInt((await stack.rig.rpc('eth_blockNumber', [])) as string);
const key = () => stack.rig.accounts.sender.address.toLowerCase();

/** The heights the requests since `from` named by number. */
const readByNumber = (from: number) => stack.proxy.counted.slice(from).map(numbered).filter((n): n is bigint => n !== null);

/** The requests that carried these raw bytes to the node, at the proxy: what the courier handed over of one transaction. */
const requestsOf = (raw: string) => stack.proxy.counted.filter((c) => c.method === 'eth_sendRawTransaction' && String(c.sent).toLowerCase() === raw.toLowerCase()).length;

async function lane(): Promise<{ held_bet: string | null; shut_line: string | null }> {
  const { rows } = await pool.query<{ held_bet: string | null; shut_line: string | null }>('SELECT held_bet, shut_line::text AS shut_line FROM lanes WHERE sender = $1', [key()]);
  const r = rows[0];
  if (r === undefined) throw new Error('the lane has no row');
  return r;
}

async function openConditions(): Promise<string[]> {
  const { rows } = await pool.query<{ key: string }>('SELECT key FROM conditions WHERE cleared_at IS NULL ORDER BY id');
  return rows.map((r) => r.key);
}

interface Ended {
  state: string;
  hand_offs: number;
  tx_hash: string | null;
  nonce: string | null;
  final_block_number: string | null;
  receipt_block_number: string | null;
  replaced_by: string | null;
  replaced_by_ours: boolean | null;
  revert_reason: string | null;
  revert_evidence: string | null;
  gas_used: string | null;
  effective_gas_price: string | null;
  recorded: Record<string, unknown> | null;
}

async function ended(bet: string): Promise<Ended> {
  const { rows } = await pool.query<Ended>(
    `SELECT state, hand_offs, tx_hash, nonce::text AS nonce, final_block_number::text AS final_block_number, receipt_block_number::text AS receipt_block_number,
            replaced_by, replaced_by_ours, revert_reason, revert_evidence, gas_used::text AS gas_used, effective_gas_price::text AS effective_gas_price, recorded
     FROM crosses WHERE bet_hash = $1`,
    [bet],
  );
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

/** The bettor's bet of 10,000 at tick 196 against the maker's quote, good for `life` seconds on the chain's clock. */
async function betOn(B: HDAccount, game: bigint, life = 30n): Promise<string> {
  const T = await stack.rig.time();
  const b: Order = { ...orderOn(stack.rig, B, { expiry: T + life, oddsTick: 196, riskAmount: 10_000n, gameId: game }), positionType: 1 };
  const posted = await postOrder(stack.courier.url, stack.rig, B, 'take', b, { 'x-forwarded-for': `198.18.248.${next}` });
  assert.equal(posted.status, 202, JSON.stringify(posted.body));
  return String(posted.body.orderHash).toLowerCase();
}

/** 300 empty blocks, two seconds apart on the chain's clock, and the chain on its clock again. */
async function quietSpell(): Promise<void> {
  await stack.rig.rpc('evm_setIntervalMining', [0]);
  await stack.rig.rpc('anvil_mine', ['0x12c', '0x2']);
  await clockFrom(stack);
}

/** The final block held at the head as it is now. */
async function holdFinal(): Promise<void> {
  stack.proxy.finalFollows(null);
  stack.proxy.setFinal(await headNow());
}

/** The final block one behind the head again, as the chain's does. */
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

/** A transaction of `who`, signed here and sent to the chain's pool at this tip, not waited for. */
async function sendFrom(who: HDAccount, to: Hex, data: Hex, tip: bigint): Promise<Hex> {
  const nonce = Number(BigInt((await stack.rig.rpc('eth_getTransactionCount', [who.address, 'pending'])) as string));
  const block = (await stack.rig.rpc('eth_getBlockByNumber', ['latest', false])) as { baseFeePerGas: Hex };
  const raw = await who.signTransaction({ type: 'eip1559', chainId: 31337, to, data, value: 0n, nonce, gas: 200_000n, maxFeePerGas: BigInt(block.baseFeePerGas) * 3n + tip, maxPriorityFeePerGas: tip });
  return (await stack.rig.rpc('eth_sendRawTransaction', [raw])) as Hex;
}

const pol = async (who: string) => BigInt((await stack.rig.rpc('eth_getBalance', [who, 'latest'])) as string);

test("a deep failed receipt through the settler's own look: B's allowance to the positions contract set to zero at a higher tip, in the Cross's block and before it, with the final block held below; then 300 blocks; the bet's total at F refused writes nothing final and frees no lane; given, the Cross is reverted, TakerPullRefused, from its trace and pinned on B, charged the gas its receipt used, its receipt's header more than 256 below F read by number and F's own height read again; one hand-off, and the next bet fills once", async () => {
  const { game, B } = await market();
  await holdFinal();
  const before = { handOffs: stack.proxy.count('eth_sendRawTransaction'), signed: hooks().signed.length, pol: await pol(key()) };
  await hooks().arm('after-gate', 1);
  await hooks().arm('after-hand-off', 1);
  const bet = await betOn(B, game);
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
  const receipt = (await stack.rig.rpc('eth_getTransactionReceipt', [pending?.tx_hash])) as { blockNumber: Hex; status: Hex; gasUsed: Hex; effectiveGasPrice: Hex };
  assert.equal(receipt.status, '0x0', 'the Cross reverted on the chain');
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
  assert.deepEqual([r.state, r.revert_reason, r.revert_evidence], ['reverted', 'TakerPullRefused', 'trace'], JSON.stringify(r));
  const line = (await pool.query<{ facts: Record<string, unknown> }>(`SELECT facts FROM events WHERE bet_hash = $1 AND kind = 'cross reverted' ORDER BY number LIMIT 1`, [bet])).rows[0]?.facts;
  assert.deepEqual(line?.pinnedOn, [{ account: B.address, role: 'bettor', act: 'its approval to the positions contract was too low' }]);
  assert.deepEqual([r.gas_used, r.effective_gas_price], [BigInt(receipt.gasUsed).toString(), BigInt(receipt.effectiveGasPrice).toString()], 'the gas its receipt used, at the price paid');
  assert.equal(before.pol - (await pol(key())), BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice), "the key's POL, down by that gas");
  assert.equal(typeof (r.recorded ?? {}).betFilled, 'string', "the bet's total at F, read and recorded");
  const F = BigInt(String(r.final_block_number));
  const at = BigInt(receipt.blockNumber);
  assert.ok(F - at > 256n, `its receipt more than 256 below F: ${at} and ${F}`);
  const read = readByNumber(from);
  assert.ok(read.includes(at), "the receipt's header read by number");
  assert.ok(read.includes(F), "F's own height read again");
  assert.deepEqual({ handOffs: stack.proxy.count('eth_sendRawTransaction') - before.handOffs, signed: hooks().signed.length - before.signed, recorded: r.hand_offs }, { handOffs: 1, signed: 1, recorded: 1 }, 'one signature and one hand-off');
  const m = await market();
  const sent = await oneCent(stack, pool, m.B, m.game);
  assert.equal(sent.cross.state, 'confirmed', JSON.stringify(sent.cross));
  assert.deepEqual({ signed: sent.signed, handOffs: sent.handOffs }, { signed: 1, handOffs: 1 });
});

interface TwoAtOneNonce {
  first: string;
  second: string;
  nonce: bigint;
  firstRaw: string;
  secondRaw: string;
  firstTx: Hex;
  /** The block Cross 1's late bytes were mined in: the one that used the nonce. */
  usedAt: bigint;
  /** Cross 2's recorded height at which the nonce was unused: the final block its proof read. */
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
    return {
      first,
      second,
      nonce: BigInt(c1?.nonce as string),
      firstRaw: kept.kept[0] as string,
      secondRaw: kept.kept[1] as string,
      firstTx,
      usedAt: BigInt((mined as { blockNumber: Hex }).blockNumber),
      unusedAt: BigInt(String(unusedAt)),
    };
  } finally {
    kept.stop();
  }
}

/** After a case of two Crosses at one nonce: Cross 2 replaced by Cross 1's own transaction, the next bet's proof past the nonce, Cross 1 read again and reverted, each handed once. */
async function replacedByOurs(t: TwoAtOneNonce, from: number): Promise<void> {
  await finalOf(stack, pool, t.second);
  const r2 = await ended(t.second);
  assert.deepEqual([r2.state, r2.replaced_by, r2.replaced_by_ours], ['replaced', t.firstTx.toLowerCase(), true], JSON.stringify(r2));
  assert.equal((r2.recorded ?? {}).betFilled, '0', 'its total at that block');
  const F = BigInt(String(r2.final_block_number));
  assert.ok(F - t.usedAt > 256n && F - t.unusedAt > 256n, `the block that used the nonce and the search's lower anchor more than 256 below F: ${t.usedAt}, ${t.unusedAt} and ${F}`);
  const read = readByNumber(from);
  assert.ok(read.includes(t.unusedAt), "the search's lower anchor read by number");
  assert.ok(read.includes(t.usedAt), 'the block it found read by number');
  assert.ok(read.includes(F), "F's own height read again");
  // The next bet: its proof meets two Crosses at the nonce, Cross 1 closed expired unmined and read again first by its
  // hash, Cross 2 replaced; the nonce is explained once, by Cross 1's receipt, and the next nonce is the bet's.
  const m = await market();
  const sent = await oneCent(stack, pool, m.B, m.game);
  assert.equal(sent.cross.state, 'confirmed', JSON.stringify(sent.cross));
  assert.deepEqual({ signed: sent.signed, handOffs: sent.handOffs }, { signed: 1, handOffs: 1 });
  assert.equal(BigInt(sent.cross.nonce as string), t.nonce + 1n, 'the next bet at the next nonce');
  const r1 = await ended(t.first);
  assert.equal(r1.state, 'reverted', JSON.stringify(r1));
  assert.equal((r1.recorded ?? {}).wasExpiredUnmined, true, 'written reverted, as expired unmined before');
  assert.deepEqual([requestsOf(t.firstRaw), requestsOf(t.secondRaw)], [1, 1], 'each Cross handed over once, and neither bet sent again');
  assert.equal((await lane()).shut_line, null, "the courier's own transaction leaves no hold of the key");
  assert.ok(!(await openConditions()).includes('cross-unreconciled'));
}

test("the newer Cross at a nonce the courier's own older Cross took, its late bytes mined more than 256 blocks below F at the look: the bet's total at F refused writes nothing final and frees no lane; given, the newer is replaced by the courier's own transaction, with its total at that block, the search's lower anchor and the block it finds each read by number and F's own height read again; the next bet's proof explains the nonce of the two Crosses once, Cross 1 is read again and written reverted, no bet is sent again, and the next bet fills once", async () => {
  const t = await twoAtOneNonce();
  const from = stack.proxy.counted.length;
  const linesBefore = stack.courier.lines.length;
  const total = refuseTotal(t.second);
  try {
    followFinal();
    await until(stack, async () => total.refused(), (n) => n >= 2, 90_000, "the bet's total at the final block refused twice");
    await until(stack, async () => stack.courier.lines.slice(linesBefore).some((l) => /could not be read whole at final block/.test(l)), (v) => v, 30_000, 'the look unavailable');
    assert.equal((await crossOf(pool, t.second))?.state, 'sent', 'nothing final without the total at F');
    assert.equal((await lane()).held_bet, t.second, 'the lane still holds the bet');
  } finally {
    stack.proxy.rule('eth_call', null);
  }
  await replacedByOurs(t, from);
});

test("the search for what took the newer Cross's nonce, its blocks more than 256 below F: first without its lower anchor in the Cross's record, then with the historical counts it reads answered as state the node no longer holds, on both of the reader's attempts, before a restart and after it; a missing read is not proof: the Cross stays sent, nothing final is written, nothing is signed or handed off, the lane holds the bet and is shut by the key's ordinary hold, one line for it all through; the anchor put back and the counts answered, the Cross is replaced by the courier's own, and that read opens the hold", async () => {
  const t = await twoAtOneNonce();
  const before = { handOffs: stack.proxy.count('eth_sendRawTransaction'), signed: hooks().signed.length };
  let hold: string | null = null;
  const still = async (what: string) => {
    assert.equal((await crossOf(pool, t.second))?.state, 'sent', `${what}: the Cross stays sent`);
    const l = await lane();
    assert.equal(l.held_bet, t.second, `${what}: the lane holds the bet`);
    assert.ok(l.shut_line !== null, `${what}: the lane shut by the key's hold`);
    hold ??= l.shut_line;
    assert.equal(l.shut_line, hold, `${what}: by the one line`);
    const opened = (await pool.query<{ reason: string; facts: Record<string, unknown> }>('SELECT reason, facts FROM events WHERE number = $1', [l.shut_line])).rows[0];
    assert.deepEqual([opened?.reason, opened?.facts.found, String(opened?.facts.betHash).toLowerCase()], ['cross-unreconciled', 'the node could not answer', t.second], `${what}: the ordinary hold of a search the node could not answer`);
    assert.equal(stack.proxy.count('eth_sendRawTransaction'), before.handOffs, `${what}: nothing handed off`);
  };
  // The lower anchor gone from the record: the search has no recorded height at which the nonce was unused.
  const checked = (await pool.query<{ checked: Record<string, unknown> }>('SELECT checked FROM crosses WHERE bet_hash = $1', [t.second])).rows[0]?.checked;
  await pool.query(`UPDATE crosses SET checked = checked #- '{send,nonce,final}' WHERE bet_hash = $1`, [t.second]);
  const from = stack.proxy.counted.length;
  let linesBefore = stack.courier.lines.length;
  try {
    followFinal();
    await until(stack, async () => stack.courier.lines.slice(linesBefore).some((l) => /no recorded height at which the nonce was unused/.test(l)), (v) => v, 60_000, 'the search without its lower anchor');
    await aWholeLook('without its lower anchor');
    await still('without its lower anchor');
    assert.equal(hooks().signed.length, before.signed, 'nothing signed');
  } finally {
    await pool.query('UPDATE crosses SET checked = $2 WHERE bet_hash = $1', [t.second, checked]);
  }
  // The anchor back; every count the search reads at a block below the newest hundred answered as state the node no
  // longer holds. The look's own count at F is at F's hash, and answered.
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
      return at !== undefined && old.has(at) && (refused++, true);
    },
    code: -32000,
    message: 'historical state is not available',
  });
  try {
    linesBefore = stack.courier.lines.length;
    await until(stack, async () => stack.courier.lines.slice(linesBefore).some((l) => /a read of the search failed twice \(eth_getTransactionCount\)/.test(l)), (v) => v, 60_000, 'the search with its counts unavailable');
    assert.ok(refused >= 2, `the count refused on both attempts: ${refused}`);
    await still('its counts unavailable');
    // A restart turns no missing read into proof.
    await stack.restartCourier({ hooked: true });
    const afterRestart = refused;
    await until(stack, async () => stack.courier.lines.some((l) => /a read of the search failed twice \(eth_getTransactionCount\)/.test(l)), (v) => v, 60_000, 'the search after the restart, its counts unavailable');
    assert.ok(refused >= afterRestart + 2, `refused again after the restart: ${refused - afterRestart}`);
    await still('after the restart');
    assert.equal(hooks().signed.length, 0, 'nothing signed by the new process');
  } finally {
    stack.proxy.rule('eth_getTransactionCount', null);
  }
  await replacedByOurs(t, from);
});

test("a transaction of the key the records do not hold, at the nonce of the courier's withheld Cross: in the pool alone, it ends nothing; mined above the held final block, it ends nothing; then 300 blocks, and at the look the block it was mined in is more than 256 below F, read by number with F's own height again: replaced, not the courier's own, with the bet's total at that block, and the lane shut by its own hold, which stays", async () => {
  const m = await market();
  const withheld = stack.proxy.withhold();
  let bet = '';
  let outside: Hex = '0x';
  try {
    bet = await betOn(m.B, m.game);
    const sent = await until(stack, () => crossOf(pool, bet), (c) => c?.state === 'sent', 30_000, 'the Cross sent, kept from the chain');
    await holdFinal();
    // The clock stopped: the key's own transaction at that nonce, outside the courier, waits in the pool.
    await stack.rig.rpc('evm_setIntervalMining', [0]);
    outside = (await stack.rig.rpc('eth_sendTransaction', [{ from: stack.rig.accounts.sender.address, to: stack.rig.accounts.sender.address, value: '0x0', nonce: `0x${BigInt(sent?.nonce as string).toString(16)}`, maxFeePerGas: '0x174876e800', maxPriorityFeePerGas: '0x174876e800' }])) as Hex;
    await aWholeLook("the key's own transaction in the pool");
    assert.equal(await stack.rig.rpc('eth_getTransactionReceipt', [outside]), null, 'in the pool, not mined');
    assert.equal((await crossOf(pool, bet))?.state, 'sent', 'a transaction in the pool at its nonce ends nothing');
    // Mined above the held final block: the key's count at the head moves, and that alone ends nothing.
    await stack.rig.rpc('anvil_mine', ['0x1']);
    assert.notEqual(await stack.rig.rpc('eth_getTransactionReceipt', [outside]), null, 'mined');
    await aWholeLook('mined above the held final block');
    assert.equal((await crossOf(pool, bet))?.state, 'sent', 'mined above the final block, it ends nothing');
    assert.equal((await lane()).shut_line, null, 'and shuts nothing');
  } finally {
    withheld.stop();
  }
  const own = (await stack.rig.rpc('eth_getTransactionReceipt', [outside])) as { blockNumber: Hex };
  await quietSpell();
  const from = stack.proxy.counted.length;
  followFinal();
  await finalOf(stack, pool, bet);
  const end = await ended(bet);
  assert.deepEqual([end.state, end.replaced_by, end.replaced_by_ours], ['replaced', outside.toLowerCase(), false], JSON.stringify(end));
  assert.equal(typeof (end.recorded ?? {}).betFilled, 'string', 'its total at that block');
  const F = BigInt(String(end.final_block_number));
  const at = BigInt(own.blockNumber);
  assert.ok(F - at > 256n, `the block it was mined in more than 256 below F: ${at} and ${F}`);
  const read = readByNumber(from);
  assert.ok(read.includes(at), 'the block it was mined in read by number');
  assert.ok(read.includes(F), "F's own height read again");
  const line = await until(stack, async () => (await lane()).shut_line, (v) => v !== null, 30_000, 'the lane shut');
  assert.ok((await openConditions()).includes('cross-unreconciled'), "the key's hold, apart from the Cross");
  await sleep(6_000);
  assert.equal((await lane()).shut_line, line, 'and it stays');
});
