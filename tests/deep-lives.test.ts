import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import pg from 'pg';
import type { Hex } from 'viem';
import type { HDAccount } from 'viem/accounts';
import { RELAY_SENDER_SLOT } from '../courier/chain/abi';
import { closeEach } from './support/close';
import { startHookedCourier, type CourierProcess, type HookControl } from './support/courier';
import { testKeystoreFor } from './support/keystore';
import { orderOn, postOrder, type Order } from './support/orders';
import { balance, clockFrom, crossOf, filledOnce, finalOf, funded, instant, laneOf, numbered, oneCent, quote, until } from './support/quiet';
import { startStack, type Stack } from './support/stack';

// Lives of the courier around its deep reads, through the whole courier on the rig: the process killed while the nonce
// proof's last check of F is in flight, after its deep reads; killed while a ran Cross's look makes its last check of
// F, after its deep reads; and a rotation while the old key's Cross is open, that Cross's receipt more than 256 blocks
// below F at its look. Counters run across every process's life. The rotation is last: the stack's own key is retired.

let stack: Stack;
let pool: pg.Pool;
let next = 40;
let extra: Array<CourierProcess & { hooks: HookControl }> = [];
const lives = new Set<CourierProcess & { hooks?: HookControl }>();

before(async () => {
  stack = await startStack('deep_lives', { hooked: true, blockTime: 2, sending: true, sendsApart: { unsent: 'a Cross kept from the chain by the proxy, its bytes handed on by the test after a rotation' } });
  stack.proxy.finalFollows(1n);
  pool = new pg.Pool({ connectionString: stack.databaseUrl, max: 2 });
});

after(() => closeEach(...extra.map((c) => () => c.stop()), () => pool?.end(), () => stack?.close()));

const headNow = async () => BigInt((await stack.rig.rpc('eth_blockNumber', [])) as string);
const readByNumber = (from: number) => stack.proxy.counted.slice(from).map(numbered).filter((n): n is bigint => n !== null);
const requestsOf = (raw: string) => stack.proxy.counted.filter((c) => c.method === 'eth_sendRawTransaction' && String(c.sent).toLowerCase() === raw.toLowerCase()).length;

/** Every signature of every process's life in this file. */
function signed(): number {
  lives.add(stack.courier);
  for (const c of extra) lives.add(c);
  return [...lives].reduce((n, c) => n + (c.hooks?.signed.length ?? 0), 0);
}

/** The process killed by the operating system, with no chance to clean up, then the stack's courier started again. */
async function killAndRestart(): Promise<void> {
  lives.add(stack.courier);
  stack.courier.process.kill('SIGKILL');
  await stack.courier.exited;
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
  const posted = await postOrder(stack.courier.url, stack.rig, B, 'take', b, { 'x-forwarded-for': `198.18.249.${next}` });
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

/** A real Cross of one cent, sent and filled once, on a game of its own; then a quiet spell of 300 empty blocks. */
async function earlierThenQuiet(): Promise<void> {
  const { game, M, B } = await market();
  const before = await balance(stack, M.address);
  const sent = await oneCent(stack, pool, B, game);
  filledOnce(sent, (await balance(stack, M.address)) - before);
  await quietSpell();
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

test("the process killed while the nonce proof's last check of F is in flight, after its deep reads of the watermark's anchor and the last receipt, each more than 256 blocks below F: no intent and no signature from that life; started again, the bet is checked again, its deep reads made again and its last check answered, and it fills once across both lives, the watermark raised once, at the accepted proof's final block", async () => {
  await earlierThenQuiet();
  const { game, M, B } = await market();
  const laneBefore = await laneOf(stack, pool);
  const head = await headNow();
  assert.ok(laneBefore.anchor !== null && head - laneBefore.anchor.number > 256n, "the watermark's anchor deep");
  const before = { signed: signed(), handOffs: stack.proxy.count('eth_sendRawTransaction'), maker: await balance(stack, M.address) };
  const held = holdTheLastCheck(head);
  let bet = '';
  try {
    // Good for 30 seconds, the most the courier takes: the kill and the new life's start come inside the bet's life.
    bet = await betOn(B, game);
    assert.ok(await inTime(held.arrived, 60_000), 'the last check of F held in flight within 60 seconds');
    assert.equal(await crossOf(pool, bet).then((c) => c?.state ?? null), null, 'no intent while the last check is in flight');
    assert.equal(signed(), before.signed, 'no signature');
    await killAndRestart();
  } finally {
    held.release();
  }
  const from = stack.proxy.counted.length;
  const c = await finalOf(stack, pool, bet);
  assert.equal(c.state, 'confirmed', JSON.stringify(c));
  assert.deepEqual({ signed: signed() - before.signed, handOffs: stack.proxy.count('eth_sendRawTransaction') - before.handOffs, recorded: c.hand_offs }, { signed: 1, handOffs: 1, recorded: 1 }, 'one signature and one hand-off across both lives');
  assert.equal((await balance(stack, M.address)) - before.maker, -9_600n, "the maker's coin, down 9,600");
  const read = readByNumber(from);
  assert.ok(read.includes(laneBefore.anchor.number), "the second life read the anchor's header by number again");
  const F = BigInt(String(c.proofF));
  assert.ok(F >= (held.at[0] as bigint), 'the accepted proof at a final block at or past the killed one');
  assert.ok(read.includes(F), "the second life's last check of its own F");
  const after = await laneOf(stack, pool);
  assert.equal(String(after.anchor?.number), c.proofF, "the watermark raised once, at the accepted proof's final block");
});

test("the process killed while a ran Cross's look makes its last check of F, after reading its receipt's header more than 256 blocks below F by number: nothing final from that life; started again, the new life's look reads the deep header again and its own last check, and the Cross is confirmed, handed over once and signed once across both lives", async () => {
  const { game, M, B } = await market();
  await holdFinal();
  const before = { signed: signed(), handOffs: stack.proxy.count('eth_sendRawTransaction'), maker: await balance(stack, M.address) };
  const bet = await betOn(B, game);
  const pending = await until(stack, () => crossOf(pool, bet), (c) => c?.state === 'pending', 60_000, 'pending above the held final block');
  const raw = (stack.courier.hooks as HookControl).signed.at(-1) as Hex;
  const receipt = BigInt(String(pending?.receipt_block_number));
  await quietSpell();
  const head = await headNow();
  const held = holdTheLastCheck(head);
  try {
    followFinal();
    assert.ok(await inTime(held.arrived, 60_000), 'the last check of F held in flight within 60 seconds');
    assert.ok(!['confirmed', 'reverted'].includes(String((await crossOf(pool, bet))?.state)), 'nothing final while the last check is in flight');
    await killAndRestart();
  } finally {
    held.release();
  }
  const from = stack.proxy.counted.length;
  const c = await finalOf(stack, pool, bet);
  assert.equal(c.state, 'confirmed', JSON.stringify(c));
  const F = BigInt(String(c.final_block_number));
  assert.ok(F - receipt > 256n, `its receipt more than 256 below F: ${receipt} and ${F}`);
  const read = readByNumber(from);
  assert.ok(read.includes(receipt), "the new life read the receipt's header by number");
  assert.ok(read.includes(F), "and its own last check of F");
  assert.deepEqual({ signed: signed() - before.signed, handOffs: stack.proxy.count('eth_sendRawTransaction') - before.handOffs, recorded: c.hand_offs, ofItsBytes: requestsOf(raw) }, { signed: 1, handOffs: 1, recorded: 1, ofItsBytes: 1 }, 'one signature and one hand-off across both lives');
  assert.equal((await balance(stack, M.address)) - before.maker, -9_600n, "the maker's coin, down 9,600");
});

/** The relay's sender set to the key, as the timelock's call leaves it, and the key funded with POL. */
async function rotateTo(key: HDAccount): Promise<void> {
  await stack.rig.rpc('anvil_setBalance', [key.address, '0x56bc75e2d63100000']);
  await stack.rig.rpc('anvil_setStorageAt', [stack.rig.addresses.relay, `0x${RELAY_SENDER_SLOT.toString(16)}`, `0x${key.address.slice(2).toLowerCase().padStart(64, '0')}`]);
}

function envFor(key: HDAccount): Stack['env'] {
  const store = testKeystoreFor(key.address);
  assert.ok(store !== null);
  return { ...stack.env, COURIER_ADDRESS: key.address, COURIER_KEYSTORE_JSON: store.json, COURIER_KEYSTORE_PASSWORD: store.password };
}

const laneRow = async (key: string) =>
  (await pool.query<{ to: string; n: string | null; h: string | null; reservation: string | null }>('SELECT verified_nonce_to::text AS to, verified_block_number::text AS n, verified_block_hash AS h, reservation::text AS reservation FROM lanes WHERE sender = $1', [key.toLowerCase()])).rows[0];

test("a rotation while the old key's Cross is open, with blocks deep: the final block held while the old Cross is withheld; the new key's lane reserves and signs nothing while it is open; the old Cross let through, mined above the final block and refused by the relay, then 300 blocks; at its look its receipt is more than 256 below F, read by number with F's own height again; it is reverted, and only then the new lane sends the bet that waited, once, its watermark its own proof's and not the old key's", async () => {
  const { game, B } = await market();
  // The quote for the bet that waits, posted while the stack's own courier still runs: the new key's courier reads
  // the same book.
  const w = await market();
  const oldKey = stack.rig.accounts.sender.address;
  const withheld = stack.proxy.withhold();
  let old = '';
  try {
    old = await betOn(B, game);
    await until(stack, () => crossOf(pool, old), (c) => c?.state === 'sent', 30_000, 'the old Cross sent, kept from the chain');
  } finally {
    withheld.stop();
  }
  const oldLane = await laneRow(oldKey);
  lives.add(stack.courier);
  await stack.courier.stop();
  const K2 = stack.rig.account(31);
  await rotateTo(K2);
  await holdFinal();
  const before = { signed: signed(), handOffs: stack.proxy.count('eth_sendRawTransaction') };
  const k2 = await startHookedCourier(envFor(K2));
  extra.push(k2);
  lives.add(k2);
  // The old Cross's bytes let through: mined above the held final block, and the relay refuses the old key now.
  const tx = (await stack.rig.rpc('eth_sendRawTransaction', [withheld.kept[0]])) as Hex;
  const mined = await until(stack, async () => (await stack.rig.rpc('eth_getTransactionReceipt', [tx])) as { blockNumber: Hex; status: Hex } | null, (r) => r !== null, 30_000, "the old Cross's bytes mined");
  assert.equal(mined?.status, '0x0', 'refused by the relay: the old key is no longer its sender');
  await quietSpell();
  // The bet that waits, posted to the new key's courier after the quiet spell, good for 30 seconds on the chain's clock.
  const T = await stack.rig.time();
  const b: Order = { ...orderOn(stack.rig, w.B, { expiry: T + 30n, oddsTick: 196, riskAmount: 10_000n, gameId: w.game }), positionType: 1 };
  const posted = await postOrder(k2.url, stack.rig, w.B, 'take', b, { 'x-forwarded-for': '198.18.249.250' });
  assert.equal(posted.status, 202, JSON.stringify(posted.body));
  const waiting = String(posted.body.orderHash).toLowerCase();
  // One whole look of the new key's courier at the old Cross after the post that woke its lane: the final block asked
  // for twice since.
  const asked = stack.proxy.counted.length;
  await until(stack, async () => stack.proxy.counted.slice(asked).filter((c) => c.method === 'eth_getBlockByNumber' && c.params?.[0] === 'finalized').length, (n) => n >= 2, 90_000, 'one whole look at the old Cross after the post');
  assert.equal((await laneRow(K2.address))?.reservation ?? null, null, 'the new lane reserves nothing while the old Cross is open');
  assert.deepEqual({ s: signed() - before.signed, h: stack.proxy.count('eth_sendRawTransaction') - before.handOffs }, { s: 0, h: 0 });
  const from = stack.proxy.counted.length;
  followFinal();
  const settled = await finalOf(stack, pool, old);
  assert.equal(settled.state, 'reverted', JSON.stringify(settled));
  const F = BigInt(String(settled.final_block_number));
  const at = BigInt((mined as { blockNumber: Hex }).blockNumber);
  assert.ok(F - at > 256n, `the old Cross's receipt more than 256 below F: ${at} and ${F}`);
  const read = readByNumber(from);
  assert.ok(read.includes(at), "its receipt's header read by number");
  assert.ok(read.includes(F), "F's own height read again");
  const row = await finalOf(stack, pool, waiting);
  assert.equal(row.state, 'confirmed', JSON.stringify(row));
  assert.ok(row.outcome_at !== null && settled.outcome_at !== null && row.outcome_at > settled.outcome_at, 'sent and settled only after the old Cross');
  assert.deepEqual({ s: signed() - before.signed, h: stack.proxy.count('eth_sendRawTransaction') - before.handOffs }, { s: 1, h: 1 }, 'one signature and one hand-off, by the new key');
  const k2Lane = await laneRow(K2.address);
  assert.equal(k2Lane?.n, row.proofF, "the new key's watermark anchored at its own proof's final block");
  assert.notEqual(k2Lane?.h, oldLane?.h, "and not at the old key's anchor");
});
