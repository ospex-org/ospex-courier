import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import pg from 'pg';
import type { Abi, Hex } from 'viem';
import type { HDAccount } from 'viem/accounts';
import { closeEach } from './support/close';
import { get } from './support/courier';
import { contractHash, grantAgent, hashesOf, nextOrderNumber, nonceOf, orderOn, post, postOrderAs, sign, wire, type Answer, type Order } from './support/orders';
import { until } from './support/quiet';
import { CHAIN_ID } from './support/rig';
import { startStack, type Stack } from './support/stack';
import { outcomes, postStop, stopMessage } from './support/stops';

const NOT_LISTED = {
  error: "This courier takes orders only from the accounts on its operator's list, and this order's account is not on it. This post added no order or event.",
  code: 'ACCOUNT_NOT_LISTED',
};

let stack: Stack;
let pool: pg.Pool;
let maker: HDAccount;
let taker: HDAccount;
/** Funded and registered as the maker and the taker are: only a list can keep its orders out. */
let outsider: HDAccount;

before(async () => {
  stack = await startStack('door_accounts', { blockTime: 2, sending: true });
  stack.proxy.finalFollows(1n);
  pool = new pg.Pool({ connectionString: stack.databaseUrl, max: 2 });
  ({ maker, taker } = stack.rig.accounts);
  outsider = stack.rig.account(40);
  await stack.rig.fund(outsider);
});

after(() => closeEach(() => pool?.end(), () => stack?.close()));

const url = () => stack.courier.url;
const listOf = (...accounts: HDAccount[]) => accounts.map((a) => a.address).join(',');

/** The stack's courier, started again with this for DOOR_ACCOUNTS. */
async function serve(doorAccounts: string): Promise<void> {
  stack.env.DOOR_ACCOUNTS = doorAccounts;
  await stack.restartCourier();
}

interface Posted {
  order: Order;
  answer: Answer & { signature: Hex };
}

/** A quote of `who`, good for ten minutes, signed by its own key unless another is given. */
async function quote(who: HDAccount, fields: Partial<Order> = {}, signer = who): Promise<Posted> {
  const order: Order = { ...orderOn(stack.rig, who, { expiry: (await stack.rig.time()) + 600n, oddsTick: 204, riskAmount: 500_000n, ...fields }), positionType: 0 };
  return { order, answer: await postOrderAs(url(), stack.rig, signer, 'rest', order) };
}

/** A one-cent bet of `who` against such a quote. */
async function bet(who: HDAccount, fields: Partial<Order> = {}): Promise<Posted> {
  const order: Order = { ...orderOn(stack.rig, who, { expiry: (await stack.rig.time()) + 30n, oddsTick: 196, riskAmount: 10_000n, ...fields }), positionType: 1 };
  return { order, answer: await postOrderAs(url(), stack.rig, who, 'take', order) };
}

/** What the chain holds as filled of an order's stake. */
const filledOf = async (order: Order) => stack.rig.read<bigint>(stack.rig.addresses.matching, stack.rig.abis.OspexMatching as Abi, 's_filledRisk', [await contractHash(stack.rig, order)]);

const recordOf = async (order: Order) => get(url(), `/v1/orders/${await contractHash(stack.rig, order)}`);

/** Waits for the courier's own work to end: the chain asked nothing through the proxy for three seconds. */
async function quiet(): Promise<void> {
  const askedInThreeSeconds = async () => {
    const from = stack.proxy.count();
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    return stack.proxy.count() - from;
  };
  await until(stack, askedInThreeSeconds, (n) => n === 0, 60_000, 'the courier asking the chain nothing');
}

/** All that a refusal before admission must leave as it was, and the one count it raises. */
async function standing(): Promise<{ budgets: unknown[]; written: unknown; asked: number; refusals: number }> {
  const asked = stack.proxy.count();
  const budgets = (await pool.query('SELECT a.*, a.xmin::text AS row_version FROM accounts a ORDER BY a.account')).rows;
  const written = (await pool.query('SELECT (SELECT count(*)::int FROM orders) AS orders, (SELECT count(*)::int FROM events) AS events')).rows[0];
  const { byCode } = (await get(url(), '/v1/status')).body.refusedBeforeAdmission as { byCode: Record<string, number> };
  return { budgets, written, asked, refusals: byCode[NOT_LISTED.code] ?? 0 };
}

test("an account that is not listed gets nothing from the door, for a quote and for a bet: 403 and the sentence the API's page gives, no order, no line, both budgets as they were, the chain asked nothing, each counted by its code; and at a later block the listed maker's quote has nothing filled", async () => {
  await serve(listOf(maker, taker));
  const gameId = await stack.rig.createGame({ startWritten: true });
  const resting = await quote(maker, { gameId });
  assert.equal(resting.answer.status, 201, JSON.stringify(resting.answer.body));
  await quiet();
  const was = await standing();
  const posted = [await quote(outsider, { gameId }), await bet(outsider, { gameId })];
  assert.deepEqual(posted.map(({ answer }) => [answer.status, answer.body]), [[403, NOT_LISTED], [403, NOT_LISTED]]);
  assert.deepEqual(await standing(), { ...was, refusals: was.refusals + posted.length });
  for (const { order } of posted) assert.equal((await recordOf(order)).body.code, 'UNKNOWN_ORDER');
  const T = await stack.rig.time();
  await until(stack, () => stack.rig.time(), (t) => t >= T + 6n, 30_000, 'three later blocks');
  assert.equal(await filledOf(resting.order), 0n);
  assert.ok(readFileSync(new URL('../docs/API.md', import.meta.url), 'utf8').includes(NOT_LISTED.error), "the sentence, word for word, on the API's page");
});

test("a listed account's quote and bet are taken as before: the quote rests, the bet fills against it, and the chain shows the fill", async () => {
  await serve(listOf(maker, taker));
  const gameId = await stack.rig.createGame({ startWritten: true });
  const resting = await quote(maker, { gameId });
  assert.deepEqual([resting.answer.status, resting.answer.body.state], [201, 'resting'], JSON.stringify(resting.answer.body));
  const taken = await bet(taker, { gameId });
  assert.deepEqual([taken.answer.status, taken.answer.body.state], [202, 'queued'], JSON.stringify(taken.answer.body));
  await until(stack, async () => (await recordOf(taken.order)).body.state, (state) => state === 'confirmed', 90_000, "the listed account's bet");
  assert.deepEqual([await filledOf(taken.order), await filledOf(resting.order)], [9_984n, 9_600n]);
});

test('an order under a grant is judged by its account: signed by a listed agent for an account that is not listed it is refused the same, and signed by an agent on no list for a listed account it is taken', async () => {
  await serve(listOf(maker, taker));
  const endsAt = (await stack.rig.time()) + 3_600n;
  const under = async (account: HDAccount, agent: HDAccount) => nonceOf(0n, await grantAgent(stack.rig, account, agent.address, 1_000_000n, endsAt), nextOrderNumber());
  const refused = await quote(outsider, { nonce: await under(outsider, taker) }, taker);
  assert.deepEqual([refused.answer.status, refused.answer.body], [403, NOT_LISTED]);
  const taken = await quote(maker, { nonce: await under(maker, outsider) }, outsider);
  assert.equal(taken.answer.status, 201, JSON.stringify(taken.answer.body));
});

test("once an account is off the list, its order on record is answered from the record, whole and with the chain asked nothing; a new order of it is refused; and its quote taken in earlier still fills", async () => {
  await serve(listOf(outsider, taker));
  const gameId = await stack.rig.createGame({ startWritten: true });
  const earlier = await quote(outsider, { gameId });
  assert.equal(earlier.answer.status, 201, JSON.stringify(earlier.answer.body));
  await serve(listOf(maker, taker));
  await quiet();
  const asked = stack.proxy.count();
  const again = await post(url(), '/v1/orders', { role: 'rest', order: wire(earlier.order), signature: earlier.answer.signature });
  assert.deepEqual([again.status, again.body], [200, earlier.answer.body]);
  assert.equal(stack.proxy.count(), asked, 'a repeat asks the chain nothing');
  const fresh = await quote(outsider, { gameId });
  assert.deepEqual([fresh.answer.status, fresh.answer.body], [403, NOT_LISTED]);
  assert.deepEqual((await recordOf(earlier.order)).body, earlier.answer.body);
  const taken = await bet(taker, { gameId });
  assert.equal(taken.answer.status, 202, JSON.stringify(taken.answer.body));
  await until(stack, async () => (await recordOf(taken.order)).body.state, (state) => state === 'confirmed', 90_000, 'the bet against the earlier quote');
  assert.equal(await filledOf(earlier.order), 9_600n);
});

test("the list does not read case: listed in lower case and posted with its checksum, or the other way round, the account's order is taken", async () => {
  const checksummed = maker.address;
  const lower = checksummed.toLowerCase();
  for (const [listed, account] of [[lower, checksummed], [checksummed, lower]] as const) {
    await serve(listed);
    const order = orderOn(stack.rig, maker, { expiry: (await stack.rig.time()) + 600n });
    const signature = await sign(maker, order, CHAIN_ID, stack.rig.addresses.matching);
    const answer = await post(url(), '/v1/orders', { role: 'rest', order: { ...wire(order), account }, signature });
    assert.equal(answer.status, 201, JSON.stringify(answer.body));
  }
});

test('a page and a stop are served to an account that is not listed: its quote taken in earlier is on the page, and its stop of it is recorded', async () => {
  await serve(listOf(outsider));
  const gameId = await stack.rig.createGame({ startWritten: true });
  const earlier = await quote(outsider, { gameId });
  assert.equal(earlier.answer.status, 201, JSON.stringify(earlier.answer.body));
  const hash = earlier.answer.body.orderHash as Hex;
  await serve(listOf(maker));
  const page = await get(url(), `/v1/book?gameId=${gameId}&scorer=${earlier.order.scorer}&lineTicks=${earlier.order.lineTicks}`);
  assert.deepEqual(hashesOf((page.body.sides as Record<string, { quotes: Array<{ orderHash: string }> }>).A), [hash]);
  const stop = await postStop(url(), stack.rig, outsider, stopMessage(outsider.address, [hash]));
  assert.deepEqual([stop.status, outcomes(stop)], [200, ['stopped']], JSON.stringify(stop.body));
});

test('with any, an account on no list is taken in', async () => {
  await serve('any');
  const { answer } = await quote(outsider);
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
});

/** What the operator's clear of the key's lane prints, run with these settings: the lane is not shut, so it clears nothing. */
function operatorClear(settings: Record<string, string>): Promise<string> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ['--import', 'tsx', 'scripts/operator.ts', 'clear', '--lane', stack.rig.accounts.sender.address, '--found', 'nothing: the lane is not shut'],
      { env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, ...settings }, encoding: 'utf8', timeout: 120_000 },
      (_err, stdout) => resolve(stdout.trim()),
    );
  });
}

test("the operator's command, which takes no order, runs without the setting, and still refuses a wrong one", async () => {
  const { DOOR_ACCOUNTS: _notAsked, ...without } = stack.env;
  assert.match(await operatorClear(without), /^operator: lane 0x[0-9a-fA-F]{40} not cleared: the lane is not shut$/);
  assert.equal(await operatorClear({ ...without, DOOR_ACCOUNTS: '0x1234' }), 'operator: not run: settings: DOOR_ACCOUNTS must be any, or a list of addresses separated by commas');
});
