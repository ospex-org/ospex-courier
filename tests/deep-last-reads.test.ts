import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { encodeFunctionData, type Abi, type Hex } from 'viem';
import type { HDAccount } from 'viem/accounts';
import { closeEach } from './support/close';
import type { HookControl } from './support/courier';
import { orderOn, postOrder, type Order } from './support/orders';
import { clockFrom, crossOf, finalOf, funded, instant, laneOf, numbered, oneCent, quote, until } from './support/quiet';
import { startStack, type Stack } from './support/stack';

// The last read of F in each other decision that reads a block more than 256 below F, through the whole courier on the
// rig, with F held by the rig at one height: the settler's look at a Cross another transaction of the key replaced; the
// operator's clear of the hold that look opens, which takes the lane as the case before leaves it; and the read again of
// an expired unmined Cross at the next bet's check, where the chain mined it later and it reverted, and where the chain
// had mined and filled it while the node said it had not. In each, F's own height, read again after every other read of
// the decision, answers another block, once: nothing of that decision is written, and the rig's held final block says
// the change once; the next look, check or clear, F answered honestly, writes it. The last case stops the process.

let stack: Stack;
let pool: pg.Pool;
let next = 40;

before(async () => {
  stack = await startStack('deep_last_reads', { hooked: true, blockTime: 2, sending: true });
  stack.proxy.finalFollows(1n);
  pool = new pg.Pool({ connectionString: stack.databaseUrl, max: 2 });
});

after(() => closeEach(() => pool?.end(), () => stack?.close()));

const hooks = () => stack.courier.hooks as HookControl;
const headNow = async () => BigInt((await stack.rig.rpc('eth_blockNumber', [])) as string);
const readByNumber = (from: number) => stack.proxy.counted.slice(from).map(numbered).filter((n): n is bigint => n !== null);
const totalOf = (h: string) => encodeFunctionData({ abi: stack.rig.abis.OspexMatching as Abi, functionName: 's_filledRisk', args: [h as Hex] }).slice(2).toLowerCase();
const calledWith = (from: number, data: string) => stack.proxy.counted.slice(from).some((c) => c.method === 'eth_call' && JSON.stringify(c.params ?? []).toLowerCase().includes(data));
const lines = (re: RegExp) => stack.courier.lines.filter((l) => re.test(l)).length;
const SET_ASIDE = /is set aside before anything it found is written \(the final block's own height, read again, holds another block\)/;
const READ_AGAIN = /the nonce of an expired unmined Cross is used at the final block; its receipt is read again/;
const STOPPED_LINE = /takes no more bets until it restarts|sends nothing more until it restarts/;
const CHANGED_HASH = `0x${'cd'.repeat(32)}`;
const shutLine = async () => (await pool.query<{ s: string | null }>('SELECT shut_line::text AS s FROM lanes WHERE sender = $1', [stack.rig.accounts.sender.address.toLowerCase()])).rows[0]?.s ?? null;
const openCross = async () => (await pool.query<{ c: string | null }>('SELECT open_cross AS c FROM lanes WHERE sender = $1', [stack.rig.accounts.sender.address.toLowerCase()])).rows[0]?.c ?? null;
const holdsOpened = async () => Number((await pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM events WHERE kind = 'condition opened' AND reason = 'cross-unreconciled'`)).rows[0]?.n);
const linesOf = async (kind: string, reason: string | null, bet: string | null) =>
  Number((await pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM events WHERE kind = $1 AND ($2::text IS NULL OR reason = $2) AND ($3::text IS NULL OR bet_hash = $3)`, [kind, reason, bet])).rows[0]?.n);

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
  const posted = await postOrder(stack.courier.url, stack.rig, B, 'take', b, { 'x-forwarded-for': `198.18.253.${next}` });
  assert.equal(posted.status, 202, JSON.stringify(posted.body));
  return String(posted.body.orderHash).toLowerCase();
}

function operator(args: string[]): Promise<{ out: string; status: number | null }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ['--import', 'tsx', 'scripts/operator.ts', ...args],
      { env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, ...stack.env, DATABASE_URL: stack.databaseUrl }, encoding: 'utf8', timeout: 120_000 },
      (err, stdout, stderr) => resolve({ out: `${stdout}${stderr}`.trim(), status: err === null ? 0 : typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : null }),
    );
  });
}

/** 300 empty blocks, two seconds apart on the chain's clock, and the chain on its clock again. */
async function quietSpell(): Promise<void> {
  await stack.rig.rpc('evm_setIntervalMining', [0]);
  await stack.rig.rpc('anvil_mine', ['0x12c', '0x2']);
  await clockFrom(stack);
}

/**
 * F's own height, read by number once `last` says the decision's last other read of the chain has been made, answered
 * under another hash, once. Where `holdNext`, at that moment, inside the answer itself, the next read of the final
 * block is held as it arrives: the decision that made this read has ended before the next look or check asks for it.
 */
function changeTheLastRead(F: bigint, last: () => boolean, holdNext: boolean) {
  const changed: bigint[] = [];
  let held: { arrived: Promise<void>; release(): void } | null = null;
  stack.proxy.rule('eth_getBlockByNumber', {
    kind: 'rewriteResult',
    result: (p, result) => {
      const n = typeof p[0] === 'string' && /^0x[0-9a-fA-F]+$/.test(p[0]) ? BigInt(p[0]) : null;
      if (n !== F || result === null || changed.length > 0 || !last()) return result;
      changed.push(n);
      if (holdNext) held = stack.proxy.hold('eth_getBlockByNumber', (q) => q[0] === 'finalized');
      return { ...(result as Record<string, unknown>), hash: CHANGED_HASH };
    },
  });
  return {
    changed,
    /** Whether the next read of the final block arrived, and was held, within `ms`. */
    async nextAsked(ms: number): Promise<boolean> {
      const h = held as { arrived: Promise<void> } | null;
      if (h === null) return false;
      let bound: ReturnType<typeof setTimeout> | undefined;
      const arrived = await Promise.race([h.arrived.then(() => true), new Promise<boolean>((r) => (bound = setTimeout(() => r(false), ms)))]);
      clearTimeout(bound);
      return arrived;
    },
    release(): void {
      const h = held as { release(): void } | null;
      if (h !== null) h.release();
      stack.proxy.rule('eth_getBlockByNumber', null);
    },
  };
}

/** The rig's held final block, its change said once: the change this case made at F's own height. */
async function saidOnce(F: bigint): Promise<void> {
  await stack.proxy.heldFinalChecked();
  const said = stack.proxy.heldFinalChanged();
  assert.equal(said.length, 1, `the held final block's change said once: ${said.join('; ')}`);
  assert.ok(said[0]?.includes(`held at ${F}`) && said[0].includes(CHANGED_HASH), String(said[0]));
}

test("the settler's look at a Cross that another transaction of the key replaced, that transaction's block more than 256 below F: after the search and the bet's total at F, the look's last read of F's own height answers another block; the look is set aside: nothing final, the lane neither freed nor shut and no hold opened, and the rig's held final block says the change once; at the next look, F answered honestly, the Cross is replaced, not the courier's own, and the lane shuts by the key's own hold", async () => {
  const key = stack.rig.accounts.sender;
  const m = await market();
  const withheld = stack.proxy.withhold();
  let bet = '';
  let ownTx = '';
  try {
    bet = await betOn(m.B, m.game);
    const sent = await until(stack, () => crossOf(pool, bet), (c) => c?.state === 'sent', 30_000, 'the Cross sent, kept from the chain');
    // F held at the head; the key's own transaction at that nonce, at a higher fee, outside the courier: it mines.
    stack.proxy.finalFollows(null);
    stack.proxy.setFinal(await headNow());
    ownTx = (await stack.rig.rpc('eth_sendTransaction', [{ from: key.address, to: key.address, value: '0x0', nonce: `0x${BigInt(sent?.nonce as string).toString(16)}`, maxFeePerGas: '0x174876e800', maxPriorityFeePerGas: '0x174876e800' }])) as string;
    await until(stack, async () => stack.rig.rpc('eth_getTransactionReceipt', [ownTx]), (r) => r !== null, 30_000, "the key's own transaction mined");
  } finally {
    withheld.stop();
  }
  const own = BigInt(((await stack.rig.rpc('eth_getTransactionReceipt', [ownTx])) as { blockNumber: string }).blockNumber);
  await quietSpell();
  const F = (await headNow()) - 1n;
  const total = totalOf(bet);
  let from = stack.proxy.counted.length;
  const rule = changeTheLastRead(F, () => calledWith(from, total), true);
  const before = { aside: lines(SET_ASIDE), holds: await holdsOpened(), open: await openCross() };
  assert.equal(before.open, bet, "the lane's open Cross");
  try {
    from = stack.proxy.counted.length;
    stack.proxy.setFinal(F);
    // The look at its end: its last read of F answered another block and it was set aside, or it wrote what it found.
    await until(stack, async () => (rule.changed.length > 0 && lines(SET_ASIDE) > before.aside) || (await crossOf(pool, bet))?.state !== 'sent', (v) => v, 120_000, "the look's last read of F, and the look's end");
    assert.deepEqual(rule.changed, [F], "F's own height read again after the look's last other read, and answered another block, once");
    await saidOnce(F);
    assert.equal((await crossOf(pool, bet))?.state, 'sent', 'nothing final from the look whose last read of F changed');
    assert.equal(await openCross(), bet, 'the lane not freed');
    assert.equal(await shutLine(), null, 'the lane not shut');
    assert.equal(await holdsOpened(), before.holds, 'no hold opened');
    assert.ok(lines(SET_ASIDE) > before.aside, stack.courier.lines.slice(-6).join(' | '));
    const read = readByNumber(from);
    assert.ok(read.includes(own), 'the block the search found read by number');
    rule.release();
    const end = await finalOf(stack, pool, bet);
    assert.equal(end.state, 'replaced', JSON.stringify(end));
    const row = (await pool.query<{ replaced_by: string; replaced_by_ours: boolean }>('SELECT replaced_by, replaced_by_ours FROM crosses WHERE bet_hash = $1', [bet])).rows[0];
    assert.deepEqual(row, { replaced_by: ownTx.toLowerCase(), replaced_by_ours: false });
    assert.equal(end.final_block_number, String(F), 'at F');
    assert.ok(F - own > 256n, `the block the search found more than 256 below F: ${own} and ${F}`);
    await until(stack, shutLine, (v) => v !== null, 30_000, 'the lane shut by its own hold');
    assert.equal(await holdsOpened(), before.holds + 1, 'one hold opened, by the look that wrote');
  } finally {
    rule.release();
    stack.proxy.setFinal(null);
    stack.proxy.finalFollows(1n);
  }
});

test("the operator's clear of the key's own hold, taking the lane as the case before leaves it, the found transaction's block more than 256 below F: after the clear's reads, its last read of F's own height answers another block; not cleared, run it again: the lane still shut by its line, the watermark as it was and no line of the clear, and the rig's held final block says the change once; run again, F answered honestly, the lane is cleared, the watermark anchored at F; and the next bet fills once", async () => {
  const key = stack.rig.accounts.sender.address;
  const shut = await shutLine();
  assert.ok(shut !== null, "the lane as the case before leaves it: shut by the key's own hold");
  // The clear runs alone, with the courier stopped, 300 blocks on.
  await stack.courier.stop();
  await quietSpell();
  const F = (await headNow()) - 1n;
  let from = stack.proxy.counted.length;
  const rule = changeTheLastRead(F, () => stack.proxy.counted.slice(from).some((c) => c.method === 'eth_getTransactionCount'), false);
  const watermark = await laneOf(stack, pool);
  const cleared = () => linesOf('incident', 'LANE_CLEARED', null);
  const clearedBefore = await cleared();
  const args = ['clear', '--lane', key, '--found', "the key's own transaction at the Cross's nonce, sent outside the courier by the test"];
  try {
    stack.proxy.finalFollows(null);
    stack.proxy.setFinal(F);
    from = stack.proxy.counted.length;
    const first = await operator(args);
    assert.deepEqual(rule.changed, [F], "F's own height read again after the clear's last other read, and answered another block, once");
    await saidOnce(F);
    assert.equal(first.status, 1, first.out);
    assert.match(first.out, /not cleared: the final block's own height, read again, holds another block: run it again/);
    assert.equal(await shutLine(), shut, 'the lane still shut by its line');
    assert.deepEqual(await laneOf(stack, pool), watermark, 'the watermark as it was');
    assert.equal(await cleared(), clearedBefore, 'no line of the clear');
    const read = readByNumber(from);
    assert.ok(watermark.anchor !== null && F - watermark.anchor.number > 256n, 'the watermark anchored more than 256 below F');
    assert.ok(read.some((n) => F - n > 256n), 'a block more than 256 below F read by number');
    const second = await operator(args);
    assert.equal(second.status, 0, second.out);
    assert.equal(await shutLine(), null, 'the lane cleared');
    assert.equal(await cleared(), clearedBefore + 1, 'one line of the clear');
    const now = await laneOf(stack, pool);
    assert.equal(now.anchor?.number, F, "the watermark anchored at the clear's F");
  } finally {
    rule.release();
    stack.proxy.setFinal(null);
    stack.proxy.finalFollows(1n);
  }
  await stack.restartCourier({ hooked: true });
  const m = await market();
  const sent = await oneCent(stack, pool, m.B, m.game);
  assert.equal(sent.cross.state, 'confirmed', JSON.stringify(sent.cross));
  assert.deepEqual({ signed: sent.signed, handOffs: sent.handOffs }, { signed: 1, handOffs: 1 });
});

test("an expired unmined Cross the chain mined later, reverted, its receipt more than 256 below F when the next bet's check finds its nonce used: the read again's last read of F's own height, after its trace and the bet's total at F, answers another block; it is not written reverted and nothing is signed from that check, and the rig's held final block says the change once; at the next check, F answered honestly, it is written reverted, as expired unmined before, and the next bet fills once", async () => {
  const kept = stack.proxy.withhold();
  let first = '';
  try {
    const m = await market();
    first = await betOn(m.B, m.game);
    await until(stack, () => crossOf(pool, first), (c) => c?.state === 'sent', 30_000, 'the Cross sent, kept from the chain');
    const e = await finalOf(stack, pool, first, 120_000);
    assert.equal(e.state, 'expired unmined', JSON.stringify(e));
  } finally {
    kept.stop();
  }
  // F held at the head; the kept bytes let through, mined and reverted; then 300 blocks.
  stack.proxy.finalFollows(null);
  stack.proxy.setFinal(await headNow());
  const tx = (await stack.rig.rpc('eth_sendRawTransaction', [kept.kept[0]])) as string;
  const mined = (await until(stack, async () => (await stack.rig.rpc('eth_getTransactionReceipt', [tx])) as { blockNumber: string; status: string } | null, (r) => r !== null, 30_000, 'the late bytes mined')) as { blockNumber: string; status: string };
  assert.equal(mined.status, '0x0', 'reverted: past its expiry');
  await quietSpell();
  const m2 = await market();
  const F = (await headNow()) - 1n;
  const total = totalOf(first);
  let from = stack.proxy.counted.length;
  const rule = changeTheLastRead(F, () => calledWith(from, total), true);
  const signedBefore = hooks().signed.length;
  const readAgainBefore = lines(READ_AGAIN);
  let second = '';
  try {
    from = stack.proxy.counted.length;
    stack.proxy.setFinal(F);
    second = await betOn(m2.B, m2.game);
    // The read again at its end: its last read of F answered another block, or it wrote what it found.
    await until(stack, async () => rule.changed.length > 0 || (await crossOf(pool, first))?.state !== 'expired unmined', (v) => v, 60_000, "the read again's last read of F, or its write");
    const asked = await rule.nextAsked(60_000);
    assert.deepEqual(rule.changed, [F], "F's own height read again after the read again's last other read, and answered another block, once");
    await saidOnce(F);
    assert.equal((await crossOf(pool, first))?.state, 'expired unmined', 'not written reverted from the read again whose last read of F changed');
    assert.equal(await linesOf('cross reverted', null, first), 0, 'no line of a revert');
    assert.equal((await crossOf(pool, second))?.state ?? null, null, 'no Cross for the next bet from that check');
    assert.equal(hooks().signed.length, signedBefore, 'nothing signed');
    assert.ok(asked, 'the next check asked for its final block within 60 seconds');
    assert.ok(lines(READ_AGAIN) > readAgainBefore, stack.courier.lines.slice(-6).join(' | '));
    rule.release();
    await until(stack, () => crossOf(pool, first), (c) => c?.state === 'reverted', 60_000, 'written reverted at the next check');
    const again = (await pool.query<{ recorded: Record<string, unknown>; final_block_number: string }>('SELECT recorded, final_block_number::text AS final_block_number FROM crosses WHERE bet_hash = $1', [first])).rows[0];
    assert.equal(again?.recorded.wasExpiredUnmined, true, 'written reverted, as expired unmined before');
    assert.equal(again?.final_block_number, String(F), 'at F');
    const receiptAt = BigInt(mined.blockNumber);
    assert.ok(F - receiptAt > 256n, `its receipt more than 256 below F: ${receiptAt} and ${F}`);
    assert.ok(readByNumber(from).includes(receiptAt), "its receipt's header read by number");
  } finally {
    rule.release();
    stack.proxy.setFinal(null);
    stack.proxy.finalFollows(1n);
  }
  const c = await finalOf(stack, pool, second);
  assert.equal(c.state, 'confirmed', JSON.stringify(c));
  assert.equal(c.hand_offs, 1, 'one hand-off');
  assert.equal(hooks().signed.length - signedBefore, 1, 'one signature');
});

test("a Cross the chain mined and filled inside its life while the node withheld its receipt and answered the key's count below its nonce, so that its look wrote it expired unmined: the next bet's check finds its nonce used and reads its receipt again, successful, more than 256 below F; the read again's last read of F's own height answers another block: no incident and no stop, nothing signed, and the rig's held final block says the change once; at the next check, F answered honestly, the contradiction is written and this process stops sending, with nothing signed for the next bet", async () => {
  const m = await market();
  const key = stack.rig.accounts.sender.address.toLowerCase();
  const n = BigInt((await stack.rig.rpc('eth_getTransactionCount', [key, 'latest'])) as string);
  // Until the Cross is written expired unmined, the node withholds the key's receipts and answers the key's count at n at most.
  stack.proxy.rule('eth_getTransactionReceipt', { kind: 'rewriteResult', result: (_p, r) => (r !== null && String((r as { from?: unknown }).from).toLowerCase() === key ? null : r) });
  stack.proxy.rule('eth_getTransactionCount', { kind: 'rewriteResult', result: (p, r) => (String(p[0]).toLowerCase() === key && typeof r === 'string' && BigInt(r) > n ? `0x${n.toString(16)}` : r) });
  let first = '';
  try {
    first = await betOn(m.B, m.game);
    const e = await finalOf(stack, pool, first, 120_000);
    assert.equal(e.state, 'expired unmined', JSON.stringify(e));
  } finally {
    stack.proxy.rule('eth_getTransactionReceipt', null);
    stack.proxy.rule('eth_getTransactionCount', null);
  }
  const tx = String((await crossOf(pool, first))?.tx_hash);
  const mined = (await stack.rig.rpc('eth_getTransactionReceipt', [tx])) as { blockNumber: string; status: string } | null;
  assert.equal(mined?.status, '0x1', 'mined and filled on the chain');
  const receiptAt = BigInt(String(mined?.blockNumber));
  await quietSpell();
  const m2 = await market();
  const F = (await headNow()) - 1n;
  let from = stack.proxy.counted.length;
  const rule = changeTheLastRead(F, () => stack.proxy.counted.slice(from).some((c) => numbered(c) === receiptAt), true);
  const contradictions = () => linesOf('incident', 'CHAIN_CONTRADICTS_RECORDS', first);
  const before = { incidents: await contradictions(), stops: lines(STOPPED_LINE), signed: hooks().signed.length };
  try {
    stack.proxy.finalFollows(null);
    from = stack.proxy.counted.length;
    stack.proxy.setFinal(F);
    const second = await betOn(m2.B, m2.game);
    // The read again at its end: its last read of F answered another block, or it wrote the contradiction and stopped.
    await until(stack, async () => rule.changed.length > 0 || lines(STOPPED_LINE) > before.stops || (await contradictions()) > before.incidents, (v) => v, 60_000, "the read again's last read of F, or its incident");
    const asked = await rule.nextAsked(60_000);
    assert.deepEqual(rule.changed, [F], "F's own height read again after the read again's last other read, and answered another block, once");
    await saidOnce(F);
    assert.equal(await contradictions(), before.incidents, 'no incident from the read again whose last read of F changed');
    assert.equal(lines(STOPPED_LINE), before.stops, 'no stop');
    assert.equal((await crossOf(pool, first))?.state, 'expired unmined', 'the record as it was');
    assert.equal((await crossOf(pool, second))?.state ?? null, null, 'no Cross for the next bet');
    assert.equal(hooks().signed.length, before.signed, 'nothing signed');
    assert.ok(asked, 'the next check asked for its final block within 60 seconds');
    rule.release();
    await until(stack, async () => lines(STOPPED_LINE), (v) => v > before.stops, 60_000, 'this process stops sending');
    assert.equal(await contradictions(), before.incidents + 1, 'the contradiction written once');
    const incident = (await pool.query<{ facts: Record<string, unknown> }>(`SELECT facts FROM events WHERE kind = 'incident' AND reason = 'CHAIN_CONTRADICTS_RECORDS' AND bet_hash = $1 ORDER BY number DESC LIMIT 1`, [first])).rows[0]?.facts;
    assert.equal(incident?.why, 'a Cross closed expired unmined has a successful receipt on the final chain');
    assert.equal(String(incident?.txHash).toLowerCase(), tx.toLowerCase());
    assert.equal((incident?.final as { number?: string } | undefined)?.number, String(F), 'at F');
    assert.ok(F - receiptAt > 256n, `its receipt more than 256 below F: ${receiptAt} and ${F}`);
    assert.equal(hooks().signed.length, before.signed, 'nothing signed for the next bet');
  } finally {
    rule.release();
    stack.proxy.setFinal(null);
    stack.proxy.finalFollows(1n);
  }
});
