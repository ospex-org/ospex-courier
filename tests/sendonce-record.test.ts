import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { keccak256, type Hex } from 'viem';
import type { HDAccount } from 'viem/accounts';
import pg from 'pg';
import { get as getFrom, type HookControl } from './support/courier';
import { orderOn, postOrder as postOrderFrom, type Order } from './support/orders';
import { closeEach } from './support/close';
import { startStack, type Stack } from './support/stack';
import { outcomes, postStop as postStopFrom, stopMessage } from './support/stops';

// Send once: a Cross's record before its hand-off. A held sender whose signed
// row no longer carries what it signed is fenced at the gate, and the record
// holds the transaction's hash before the node is handed it. A file of its own,
// beside the kills and the lost acknowledgements (tests/sendonce.test.ts), so
// that neither file runs near the test's time-out. Signatures are counted at the
// signer in test memory across every process's life; hand-offs at the proxy,
// which outlives the courier. Each case ends with its bet's record final and the
// next bet sent and filled.

let stack: Stack;
let pool: pg.Pool;
const url = () => stack.courier.url;

let from: Record<string, string> = {};
let nextAddress = 0;
beforeEach(() => {
  const n = nextAddress++;
  from = { 'x-forwarded-for': `198.18.${1 + Math.floor(n / 250)}.${1 + (n % 250)}` };
});
const postOrder = (...a: Parameters<typeof postOrderFrom>) => postOrderFrom(a[0], a[1], a[2], a[3], a[4], a[5] ?? from);
const postStop = (...a: Parameters<typeof postStopFrom>) => postStopFrom(a[0], a[1], a[2], a[3], a[4], a[5] ?? from);

/** Signatures of processes that have ended: their counts, kept when each was killed or stopped. */
let pastSigned = 0;
const signed = () => pastSigned + (stack.courier.hooks?.signed.length ?? 0);
const handOffs = () => stack.proxy.count('eth_sendRawTransaction');
const hooks = () => stack.courier.hooks as HookControl;
/** One bet's requests: those at the proxy, across every life, that carried its transaction's own bytes. None for a Cross with no transaction. */
const requestsOf = (txHash: string | null | undefined): number =>
  txHash === null || txHash === undefined ? 0 : stack.proxy.counted.filter((r) => r.sent !== undefined && keccak256(r.sent as Hex).toLowerCase() === txHash.toLowerCase()).length;

before(async () => {
  stack = await startStack('sendonce_record', { hooked: true, blockTime: 2, sending: true });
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

async function crossRow(bet: string): Promise<{ state: string; hand_offs: number; tx_hash: string | null; nonce: string | null; not_sent_reason: string | null } | null> {
  const { rows } = await pool.query('SELECT state, hand_offs, tx_hash, nonce::text AS nonce, not_sent_reason FROM crosses WHERE bet_hash = $1', [bet.toLowerCase()]);
  return (rows[0] as never) ?? null;
}

async function until<T>(read: () => Promise<T>, done: (v: T) => boolean, ms: number, what: string): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (done(v)) return v;
    if (Date.now() > end) throw new Error(`${what}: still ${JSON.stringify(v)} after ${ms} ms; the courier's last lines: ${stack.courier.lines.slice(-10).join(' | ')}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

const FINAL = ['confirmed', 'reverted', 'not sent', 'expired unmined', 'replaced'];
const final = (bet: string, ms = 90_000) => until(() => crossRow(bet), (r) => r !== null && FINAL.includes(r.state), ms, `the Cross of ${bet}`);

/** Where the door refused a post: what the node check found, from the status address, and the courier's last lines. */
async function whyRefused(): Promise<string> {
  const status = await getFrom(url(), '/v1/status').catch(() => null);
  const node = (status?.body as { node?: Record<string, unknown> } | undefined)?.node ?? null;
  const notOk = (v: unknown) => typeof v === 'object' && v !== null && (v as { ok?: unknown }).ok === false;
  const failing =
    node === null
      ? null
      : {
          ...Object.fromEntries(Object.entries(node).filter(([, v]) => notOk(v))),
          verdicts: ((node.verdicts as Array<Record<string, unknown>> | undefined) ?? []).filter((v) => Object.values(v).some(notOk)),
        };
  return `the node check's failing parts: ${JSON.stringify(failing)}; the courier's last lines: ${stack.courier.lines.slice(-6).join(' | ')}`;
}

/** A quote of 9,600 that one bet fills whole, and a bet of 10,000 against it, to expire in `life` seconds. */
async function quoteAndBet(life = 30n): Promise<{ M: HDAccount; B: HDAccount; quote: Order; betHash: string; quoteHash: string }> {
  const M = await fresh();
  const B = await fresh();
  const T = await stack.rig.time();
  const quote: Order = { ...orderOn(stack.rig, M, { expiry: T + 600n, oddsTick: 204, riskAmount: 9_600n }), positionType: 0 };
  const posted = await postOrder(url(), stack.rig, M, 'rest', quote);
  if (posted.status !== 201) assert.fail(`${JSON.stringify(posted.body)}; ${await whyRefused()}`);
  const bet: Order = { ...orderOn(stack.rig, B, { expiry: T + life, oddsTick: 196, riskAmount: 10_000n }), positionType: 1 };
  const taken = await postOrder(url(), stack.rig, B, 'take', bet);
  if (taken.status !== 202) assert.fail(`${JSON.stringify(taken.body)}; ${await whyRefused()}`);
  return { M, B, quote, betHash: taken.body.orderHash as string, quoteHash: posted.body.orderHash as string };
}

async function keyCount(): Promise<bigint> {
  return BigInt((await stack.rig.rpc('eth_getTransactionCount', [stack.rig.accounts.sender.address, 'latest'])) as string);
}

/** The process killed by the operating system, with no chance to clean up, then a new one started through the tests' start file. */
async function killAndRestart(): Promise<void> {
  pastSigned += stack.courier.hooks?.signed.length ?? 0;
  stack.courier.process.kill('SIGKILL');
  await stack.courier.exited;
  await stack.restartCourier({ hooked: true });
}

/** After every case: no transaction of the key the records do not hold. Every nonce the key used is a Cross the chain ran. */
async function noForeignTransactions(): Promise<void> {
  const ran = await pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM crosses WHERE state IN ('confirmed', 'reverted')`);
  assert.equal(await keyCount(), BigInt((ran.rows[0] as { n: string }).n), "the key's transactions on the chain are the Crosses the records hold as run");
}

/** The next bet, sent once and filled. */
async function nextFills(): Promise<void> {
  await until(async () => (await pool.query<{ held_bet: string | null }>('SELECT held_bet FROM lanes')).rows.every((r) => r.held_bet === null), (v) => v, 90_000, 'the lane free');
  const before = { s: signed(), h: handOffs() };
  const c = await quoteAndBet();
  const row = await final(c.betHash);
  assert.equal(row?.state, 'confirmed', JSON.stringify(row));
  assert.deepEqual({ s: signed() - before.s, h: handOffs() - before.h }, { s: 1, h: 1 }, 'the next bet: one signature, one hand-off');
}

for (const wrong of [
  { name: 'transaction hash', set: `tx_hash = '0x${'ab'.repeat(32)}'`, held: 'signed', stopBet: false },
  { name: 'state', set: `state = 'intent'`, held: 'intent', stopBet: false },
  // The bet stopped as well: the gate's own read of the row fences it before the stop is looked at, so the
  // fenced process writes nothing to the row, not even the stop's close.
  { name: 'state, with the bet stopped,', set: `state = 'intent'`, held: 'intent', stopBet: true },
]) {
  test(`a held sender whose signed row carries a wrong ${wrong.name} is fenced: no hand-off`, async () => {
    const before = { s: signed(), h: handOffs() };
    await hooks().arm('after-signed-record', 1);
    const c = await quoteAndBet();
    const held = await hooks().reached('after-signed-record');
    const written = await crossRow(c.betHash);
    assert.equal(written?.state, 'signed', JSON.stringify(written));
    // The row alone is changed: the lane and its reservation are still this process's, the seal is valid, and nothing
    // is stopped, except where the case stops the bet.
    await pool.query(`UPDATE crosses SET ${wrong.set} WHERE bet_hash = $1`, [c.betHash.toLowerCase()]);
    if (wrong.stopBet) assert.deepEqual(outcomes(await postStop(url(), stack.rig, c.B, stopMessage(c.B.address, [c.betHash as `0x${string}`]))), ['stopped']);
    const from = stack.courier.lines.length;
    await hooks().go(held);
    await until(async () => stack.courier.lines.slice(from).some((l) => l.includes('this process no longer holds its lane or its reservation')), (v) => v, 30_000, 'the gate fenced');
    const fenced = await crossRow(c.betHash);
    assert.deepEqual(
      { handOffs: handOffs() - before.h, requests: requestsOf(written?.tx_hash), state: fenced?.state, rowHandOffs: fenced?.hand_offs },
      { handOffs: 0, requests: 0, state: wrong.held, rowHandOffs: 0 },
      'no hand-off, and the row as the test left it',
    );
    // The next life closes it not sent, and nothing reaches the node across both.
    await killAndRestart();
    const row = await final(c.betHash);
    assert.deepEqual([row?.state, row?.hand_offs, handOffs() - before.h], ['not sent', 0, 0]);
    await noForeignTransactions();
    await nextFills();
  });
}

test("the Cross's record holds the transaction's hash before the node is handed it", async () => {
  const before = { s: signed(), h: handOffs() };
  await hooks().arm('after-gate', 1);
  const c = await quoteAndBet();
  const held = await hooks().reached('after-gate');
  // Through the gate, before the request: the record holds the hash of the bytes the signer signed, and the node has
  // been handed nothing yet.
  const raw = hooks().signed.at(-1) as Hex;
  const atGate = await crossRow(c.betHash);
  assert.deepEqual(
    { state: atGate?.state, txHash: atGate?.tx_hash?.toLowerCase(), rowHandOffs: atGate?.hand_offs, handOffs: handOffs() - before.h },
    { state: 'handing off', txHash: keccak256(raw).toLowerCase(), rowHandOffs: 1, handOffs: 0 },
  );
  await hooks().go(held);
  const row = await final(c.betHash);
  assert.equal(row?.state, 'confirmed', JSON.stringify(row));
  assert.deepEqual({ s: signed() - before.s, h: handOffs() - before.h, requests: requestsOf(row?.tx_hash) }, { s: 1, h: 1, requests: 1 });
  await noForeignTransactions();
  await nextFills();
});
