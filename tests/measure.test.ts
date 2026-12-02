import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { encodeFunctionData, getAddress, keccak256, toHex, type Abi, type Address, type Hex } from 'viem';
import {
  BoundReached,
  capFrom,
  DIAGNOSTIC_CAP_BYTES,
  earlyRefusalCross,
  exitCode,
  KINDS,
  MEASURE_BOUND,
  MEASURE_SETTINGS,
  OPEN_CROSS_STATES,
  printedLines,
  requestCounter,
  RIG_SIZES,
  SAVED_ANCHOR_READS,
  SCHEDULE,
  isWholeCross,
  savedInventory,
  savedTransactionFault,
  type MeasureRecord,
} from '../courier/chain/measure';
import { RELAY_ABI } from '../courier/chain/abi';
import { ANSWER_CAP_BYTES, createJsonRpc } from '../courier/chain/rpc';
import { readSet } from '../courier/chain/set';
import { main } from '../scripts/measure-node';
import { orderOn, sign, type Order } from './support/orders';
import { startProxy, type ChainProxy } from './support/proxy';
import { startRig, type Rig } from './support/rig';
import { testServer } from './support/database';

// `yarn measure:node`, read only: its settings, its bound on attempts, its
// record and its printed lines, on synthetic records and on the rig. The rig
// cannot hold the ladder's depth of 302,400 blocks in a test's time, so its
// runs take a shallower ladder, as they take a sleep of nothing in place of
// the lag loop's ten seconds, and one run takes a rig Cross figure of its own;
// the command itself passes none of these, and the schedule it runs is pinned
// below.

const ROOT = new URL('../', import.meta.url);
const MIB = 1_048_576;

// ──────────────────────────── the command ────────────────────────────

test('the command holds no signer, names no keystore, and reads only its settings', async () => {
  const source = await readFile(new URL('courier/chain/measure.ts', ROOT), 'utf8');
  const script = await readFile(new URL('scripts/measure-node.ts', ROOT), 'utf8');
  for (const [name, text] of [['courier/chain/measure.ts', source], ['scripts/measure-node.ts', script]] as const) {
    assert.doesNotMatch(text, /send\/signer/, `${name} imports the signer`);
    assert.doesNotMatch(text, /COURIER_KEYSTORE/, `${name} names the keystore`);
  }
  // The module reads no setting of its own; the script hands it the environment and nothing else.
  assert.doesNotMatch(source, /process\.env/);
  assert.deepEqual([...MEASURE_SETTINGS], ['POLYGON_RPC_URL', 'SIGNPOST_ADDRESS', 'BETTING_ENTRY_ID', 'COURIER_ADDRESS', 'COURIER_ADDRESS_ROLE', 'TRACE_CHECK_TRANSACTION', 'CROSS_REPLAY_FILE', 'DATABASE_URL', 'DATABASE_CA_FILE']);
  const pkg = JSON.parse(await readFile(new URL('package.json', ROOT), 'utf8')) as { scripts: Record<string, string> };
  assert.equal(pkg.scripts['measure:node'], 'node --import tsx scripts/measure-node.ts');
  assert.match(pkg.scripts['test:main'] ?? '', /(^| )tests\/measure\.test\.ts( |$)/);
});

test('the schedule, the bound and the formula are pinned', () => {
  assert.equal(MEASURE_BOUND, 2_200);
  assert.equal(DIAGNOSTIC_CAP_BYTES, 67_108_864);
  assert.deepEqual(
    { ...SCHEDULE, ladder: SCHEDULE.ladder.map(([l, n]) => [l, n.toString()]) },
    {
      headers: 1_000,
      ladder: [['50 back', '50'], ['1,000 back', '1000'], ['10,000 back', '10000'], ['100,000 back', '100000'], ['302,400 back', '302400']],
      lagPolls: 60,
      lagEveryMs: 10_000,
      countEveryPolls: 3,
      probeTries: 300,
      noncesSearched: 3,
      readBCalls: 2,
      readBQuotes: 100,
      readCAccounts: 201,
    },
  );
  assert.deepEqual({ readB: RIG_SIZES.readB, readC: RIG_SIZES.readC }, { readB: 340_327, readC: 271_847 });
});

test('the cap from M: max(4 MiB, ceil(2 × M / 1 MiB) × 1 MiB)', () => {
  // The worked example: a full block of 2,914,203 bytes gives 6 MiB.
  assert.equal(capFrom(2_914_203), 6_291_456);
  assert.equal(capFrom(1), 4 * MIB, 'the floor');
  assert.equal(capFrom(2 * MIB), 4 * MIB, 'twice 2 MiB is the floor itself');
  assert.equal(capFrom(2 * MIB + 1), 5 * MIB, 'one byte more rounds up to the next whole MiB');
  assert.equal(capFrom(3 * MIB), 6 * MIB);
  assert.equal(capFrom(40 * MIB), 80 * MIB, 'a large number is still the number');
});

/** A node on this machine that answers every request with a result, and counts what arrives. */
async function countingNode(): Promise<{ url: string; arrived: () => number; close(): Promise<void> }> {
  let arrived = 0;
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      arrived += 1;
      const id = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: unknown }).id;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result: '0x1' }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    arrived: () => arrived,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test('every attempt is counted before it is sent: 2,200 reach the node, and the 2,201st is never sent', async () => {
  const node = await countingNode();
  try {
    const counter = requestCounter();
    const rpc = createJsonRpc(node.url, 10_000, { beforeRequest: counter.before });
    for (let i = 0; i < MEASURE_BOUND; i++) await rpc.request(i % 2 === 0 ? 'eth_blockNumber' : 'eth_chainId', []);
    await assert.rejects(rpc.request('eth_blockNumber', []), BoundReached);
    assert.deepEqual({ arrived: node.arrived(), total: counter.total(), reached: counter.reached() }, { arrived: 2_200, total: 2_200, reached: true });
    assert.deepEqual(counter.byMethod(), { eth_blockNumber: 1_100, eth_chainId: 1_100 });
  } finally {
    await node.close();
  }
});

test('a setting missing or invalid is named, never its value, and the node is asked nothing: exit 2', async (t) => {
  const node = await countingNode();
  const marker = 'value-never-printed-5c1e';
  const good: Record<string, string> = {
    POLYGON_RPC_URL: node.url,
    SIGNPOST_ADDRESS: '0x00000000000000000000000000000000000000a1',
    BETTING_ENTRY_ID: '0',
    COURIER_ADDRESS: '0x000000000000000000000000000000000000dEaD',
    COURIER_ADDRESS_ROLE: 'stand-in',
  };
  const runs = pathToFileURL(`${await mkdtemp(join(tmpdir(), 'measure-settings-'))}/`);
  const ran = async (env: Record<string, string>) => {
    const out: string[] = [];
    const code = await main(env, { out: (l) => out.push(l), runs, commit: () => 'fixture commit' });
    return { code, out };
  };
  try {
    for (const name of ['POLYGON_RPC_URL', 'SIGNPOST_ADDRESS', 'BETTING_ENTRY_ID', 'COURIER_ADDRESS', 'COURIER_ADDRESS_ROLE']) {
      await t.test(`${name} not set`, async () => {
        const env = { ...good };
        delete env[name];
        assert.deepEqual(await ran(env), { code: 2, out: [`measure:node: settings: ${name} is not set`] });
      });
    }
    const invalid: Array<[string, string]> = [
      ['POLYGON_RPC_URL', `ftp://${marker}.example.test/`],
      ['POLYGON_RPC_URL', `http://${marker}.example.test/`],
      ['SIGNPOST_ADDRESS', marker],
      ['BETTING_ENTRY_ID', marker],
      ['COURIER_ADDRESS', marker],
      ['COURIER_ADDRESS_ROLE', marker],
      ['TRACE_CHECK_TRANSACTION', marker],
      ['DATABASE_URL', `mysql://${marker}@db.example.test/x`],
      ['CROSS_REPLAY_FILE', join(tmpdir(), `${marker}-absent.json`)],
    ];
    for (const [name, value] of invalid) {
      await t.test(`${name} invalid`, async () => {
        const got = await ran({ ...good, [name]: value });
        assert.deepEqual(got, { code: 2, out: [`measure:node: settings: ${name} is invalid`] });
        assert.ok(!got.out.join('\n').includes(marker), 'no value printed');
      });
    }
    await t.test('the command itself, as a process: exit 2 and the one line', () => {
      const child = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/measure-node.ts'], {
        cwd: ROOT,
        encoding: 'utf8',
        env: { PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '', ...good, COURIER_ADDRESS_ROLE: marker },
      });
      assert.equal(child.status, 2, child.stderr);
      assert.equal(child.stdout, 'measure:node: settings: COURIER_ADDRESS_ROLE is invalid\n');
      assert.ok(!`${child.stdout}${child.stderr}`.includes(marker));
    });
    assert.equal(node.arrived(), 0, 'the node was asked nothing');
    assert.deepEqual(await readdir(runs), [], 'no record is written');
  } finally {
    await node.close();
  }
});

test('the saved anchors are read from these columns and JSON paths of the lanes and the Crosses, each in the schema', async () => {
  assert.deepEqual(
    [...SAVED_ANCHOR_READS],
    [
      'lanes.sender',
      'lanes.verified_nonce_to',
      'lanes.verified_block_number',
      'lanes.verified_block_hash',
      'crosses.bet_hash',
      'crosses.sender',
      'crosses.nonce',
      'crosses.state',
      'crosses.block_number',
      'crosses.block_hash',
      'crosses.tx_hash',
      'crosses.receipt_block_number',
      'crosses.receipt_block_hash',
      'crosses.final_block_number',
      'crosses.final_block_hash',
      'crosses.replaced_by',
      'crosses.replaced_by_ours',
      "crosses.recorded -> 'replacedByBlock' ->> 'number'",
      "crosses.recorded -> 'replacedByBlock' ->> 'hash'",
      "crosses.checked -> 'send' -> 'nonce' -> 'final' ->> 'number'",
      "crosses.checked -> 'send' -> 'nonce' -> 'final' ->> 'hash'",
    ],
  );
  assert.deepEqual([...OPEN_CROSS_STATES], ['signed', 'handing off', 'sent', 'pending', 'unknown']);
  const schema = await readFile(new URL('db/schema.sql', ROOT), 'utf8');
  const crosses = schema.slice(schema.indexOf('CREATE TABLE IF NOT EXISTS crosses ('));
  const lanes = schema.slice(schema.indexOf('CREATE TABLE IF NOT EXISTS lanes ('), schema.indexOf('CREATE TABLE IF NOT EXISTS crosses ('));
  for (const read of SAVED_ANCHOR_READS) {
    const [table, path] = read.split('.') as [string, string];
    const column = path.split(' ')[0] as string;
    const inTable = new RegExp(`(^|\\n)\\s+${column}\\s`).test(table === 'lanes' ? lanes : crosses) || schema.includes(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${column} `);
    assert.ok(inTable, `${table}.${column} is in the schema`);
  }
  // The search's anchor is the path the lane's own reconciliation reads (courier/send/outcome.ts, unusedAtOf).
  const outcome = await readFile(new URL('courier/send/outcome.ts', ROOT), 'utf8');
  assert.match(outcome, /send\?: \{ nonce\?: \{ final\?: \{ number\?: string; hash\?: string \}/);
  // The block that explains a nonce is the path the nonce proof reads (courier/send/checks.ts, explainingBlock), and
  // the Crosses it reads are its key's at or above the lane's watermark (courier/records/crosses.ts, crossesOfKey).
  const checks = await readFile(new URL('courier/send/checks.ts', ROOT), 'utf8');
  assert.match(checks, /replacedByBlock\?: \{ number\?: string; hash\?: string \}/);
  const records = await readFile(new URL('courier/records/crosses.ts', ROOT), 'utf8');
  assert.match(records, /FROM crosses c WHERE c\.sender = \$1 AND c\.nonce >= \$2/);
  for (const state of OPEN_CROSS_STATES) assert.ok(crosses.includes(`'${state}'`), `${state} is a state of the schema`);
});

// ──────────────────────────── the record and its lines, on synthetic records ────────────────────────────

/** A fixture hash, visibly one: the hash of a label that says so. */
const fixtureHash = (label: string): Hex => keccak256(toHex(`fixture: ${label}`));
const fixtureAddress = (label: string): Address => getAddress(`0x${keccak256(toHex(`fixture: ${label}`)).slice(26)}`);

/**
 * One complete synthetic record: every success branch the type allows, its totals reconciled, its head at or above
 * the deployment. Each hash and address is a fixture's, made from a label that says so.
 */
function syntheticRecord(): MeasureRecord {
  const byMethod = { eth_chainId: 1, eth_call: 917, eth_getBlockByNumber: 1_187, eth_getBlockByHash: 8, eth_getTransactionByHash: 18, eth_getTransactionReceipt: 18, eth_getTransactionCount: 30, debug_traceTransaction: 1, eth_estimateGas: 8, eth_getStorageAt: 1, eth_maxPriorityFeePerGas: 1 };
  const total = Object.values(byMethod).reduce((a, b) => a + b, 0);
  const deploy = 79_000_000;
  const head = 79_400_000;
  const block = (n: number) => ({ number: n.toString(), hash: fixtureHash(`block ${n}`) });
  return {
    command: 'measure:node',
    startedAt: '2026-12-03T15:00:02.000Z',
    endedAt: '2026-12-03T15:11:40.000Z',
    build: { commit: 'f'.repeat(40), answerCapBytes: ANSWER_CAP_BYTES },
    chainId: '137',
    set: { entry: '1', relay: fixtureAddress('relay'), deployBlock: deploy.toString() },
    sender: { address: '0x000000000000000000000000000000000000dEaD', role: 'stand-in', countAtLatest: '0' },
    requests: { total, bound: 2200, stoppedAtBound: false, byMethod },
    envelopes: Object.fromEntries(Object.entries(byMethod).map(([m, n]) => [m, { result: m === 'eth_call' || m === 'eth_estimateGas' ? n - 4 : n, error: m === 'eth_call' || m === 'eth_estimateGas' ? 4 : 0, both: 0, neither: 0 }])),
    measurement: { complete: true, scope: ['every row'], excluded: ['executable Cross response (no signed Cross exists yet)'], missing: [], censored: [] },
    largest: {
      byKind: {
        'full block': { bytes: 2_914_203, at: '79399800', source: 'live' },
        receipt: { bytes: 48_211, at: '79399800', source: 'live' },
        transaction: { bytes: 6_102, at: '79399800', source: 'live' },
        trace: { bytes: 120_455, at: '79399800', source: 'live' },
        header: { bytes: 1_402, at: '79400000', source: 'live' },
        'read B': { bytes: 340_329, at: '79400000', source: 'live' },
        'read C': { bytes: 271_849, at: '79400000', source: 'live' },
        check: { bytes: 2_210, at: '79400000', source: 'live' },
        cross: { bytes: RIG_SIZES.cross, at: null, source: 'rig' },
      },
      byMethod: { eth_getBlockByNumber: { bytes: 2_914_203, at: '79399800' } },
      M: { bytes: 2_914_203, kind: 'full block', at: '79399800' },
    },
    cap: { formula: 'max(4 MiB, ceil(2 × M / 1 MiB) × 1 MiB)', bytes: 6_291_456, thisBuild: ANSWER_CAP_BYTES, over: [] },
    heights: [{ label: 'latest', number: head.toString(), byNumber: 'ok', byHash: 'ok', stateAtHash: 'ok', fullBlock: { bytes: 101_220, transactions: 61 }, byHashMatched: { transactions: 2, receipts: 2, mismatched: 0 } }],
    nonce: { standIn: 'no used nonce', searched: [] },
    savedHeights: { read: false, complete: false, required: null, examined: null, omitted: null, snapshot: null },
    interval: { headers: 1_000, meanSeconds: 2.01, least: 1, most: 4 },
    finality: { polls: 60, lagBlocks: { least: 2, most: 5, mean: 3.4 }, headWasFinal: 0, countAtOneHash: { hash: block(head - 3).hash, agreed: 20, differed: 0 } },
    probe: { tries: 300, forThatBlock: 300, forAnother: 0, refused: 0 },
    cross: [{ at: 'latest', anchor: block(head), fixture: 'early-refusal probe', provenance: 'fixture orders', override: 'relay sender set', reached: 'early refusal', call: 'refused by the contract (0x00000000)', estimate: 'refused by the contract (0x00000000)' }],
    trace: { tried: true, ok: true, informational: true },
    readiness: 'qualified',
    unresolved: [],
  };
}

const PATH = 'runs/measure-node-2026-12-03T15-00-02.000Z.json';

test('a complete synthetic record: its totals reconcile, its head is at or above the deployment, and it prints its seven lines; exit 0', () => {
  const r = syntheticRecord();
  assert.equal(r.requests.total, Object.values(r.requests.byMethod).reduce((a, b) => a + b, 0));
  for (const [m, e] of Object.entries(r.envelopes)) assert.equal(e.result + e.error + e.both + e.neither, r.requests.byMethod[m], m);
  assert.ok(BigInt(r.heights[0]?.number ?? 0) >= BigInt(r.set?.deployBlock ?? Infinity), 'the head is at or above the deployment');
  assert.equal(r.cap.bytes, capFrom(r.largest.M?.bytes ?? 0));
  assert.deepEqual(Object.keys(r.largest.byKind).sort(), [...KINDS].sort());
  assert.deepEqual(printedLines(r, PATH), [
    `measure:node: ${r.requests.total} requests to the node, 8 refused, 0 failed (at most 2200); the node's address is not printed`,
    'measure:node: the largest answer: 2914203 bytes, full block at block 79399800',
    "measure:node: the cap from it: 6291456 bytes, twice the largest rounded up to a whole MiB, at least 4 MiB; this build's cap is 4194304: every answer fits",
    'measure:node: a block every 2.01 s over 1,000 (least 1, most 4); the final block 2 to 5 blocks behind the head over 10 minutes',
    'measure:node: 300 tries, each at its own just-read latest hash: 300 answered for that block, 0 for another, 0 refused; a sample, not a proof',
    'measure:node: every required read answered; read only, so this does not show that the node takes a transaction',
    `measure:node: the record: ${PATH}`,
  ]);
  assert.equal(exitCode(r), 0);
});

test('the expected record of a run with the stand-in and no database: sizing complete, readiness unresolved, exit 1', () => {
  const r = { ...syntheticRecord(), readiness: 'unresolved' as const, unresolved: ['saved state not examined (no database)', 'executable Cross path not qualified (no signed Cross exists yet)'] };
  const lines = printedLines(r, PATH);
  assert.equal(lines[1], 'measure:node: the largest answer: 2914203 bytes, full block at block 79399800');
  assert.equal(lines[5], 'measure:node: readiness unresolved: saved state not examined (no database); the record lists every item');
  assert.equal(exitCode(r), 1);
});

test('an incomplete record names no largest answer and computes no cap, with M and the cap null, and the bound reached says so first', () => {
  const base = syntheticRecord();
  const r: MeasureRecord = {
    ...base,
    requests: { ...base.requests, stoppedAtBound: true },
    measurement: { ...base.measurement, complete: false, missing: ['stopped at the bound of 2200 requests'] },
    largest: { ...base.largest, M: null },
    cap: { ...base.cap, bytes: null },
    readiness: 'unresolved',
    unresolved: ['stopped at the bound of 2200 requests'],
  };
  const lines = printedLines(r, PATH);
  assert.deepEqual(lines.slice(0, 3), [
    `measure:node: ${r.requests.total} requests to the node, 8 refused, 0 failed; stopped at the bound of 2200, so the record is incomplete; the node's address is not printed`,
    'measure:node: the largest answer is not established; required measurements are missing or censored; see the record',
    "measure:node: no final cap was computed; this build's cap is 4194304; see the record",
  ]);
  assert.equal(lines[lines.length - 2], 'measure:node: readiness unresolved: stopped at the bound of 2200 requests; the record lists every item');
  assert.equal(exitCode(r), 1);
});

test("answers over this build's cap: the cap's line says how many do not fit", () => {
  const base = syntheticRecord();
  const r: MeasureRecord = { ...base, cap: { ...base.cap, over: [{ kind: 'full block', method: 'eth_getBlockByNumber', at: '79399800', bytes: 9_000_000 }, { kind: 'trace', method: 'debug_traceTransaction', at: '79399800', bytes: 8_400_000 }] } };
  assert.equal(printedLines(r, PATH)[2], "measure:node: the cap from it: 6291456 bytes, twice the largest rounded up to a whole MiB, at least 4 MiB; this build's cap is 4194304: 2 answers do not fit; see the record");
});

test('the lag line prints only for a complete 1,000-header interval and ten-minute sample, and the probe line only for all 300 tries: never a zero or a null in their place', () => {
  const base = syntheticRecord();
  const lag = (r: MeasureRecord) => printedLines(r, PATH).some((l) => l.startsWith('measure:node: a block every'));
  const probe = (r: MeasureRecord) => printedLines(r, PATH).some((l) => l.startsWith('measure:node: 300 tries'));
  assert.ok(lag(base) && probe(base));
  assert.equal(lag({ ...base, interval: null }), false, 'no interval');
  assert.equal(lag({ ...base, interval: { ...(base.interval as NonNullable<MeasureRecord['interval']>), headers: 999 } }), false, 'a partial interval');
  assert.equal(lag({ ...base, finality: null }), false, 'no finality sample');
  assert.equal(lag({ ...base, finality: { ...(base.finality as NonNullable<MeasureRecord['finality']>), polls: 59 } }), false, 'a partial finality sample');
  assert.equal(probe({ ...base, probe: null }), false, 'no probe');
  assert.equal(probe({ ...base, probe: { tries: 299, forThatBlock: 299, forAnother: 0, refused: 0 } }), false, 'a partial probe');
  for (const r of [{ ...base, interval: null, finality: null, probe: null }]) {
    const lines = printedLines(r, PATH);
    assert.equal(lines.length, 5);
    assert.ok(lines.every((l) => !/null|undefined|NaN/.test(l)), lines.join('\n'));
  }
});

// ──────────────────────────── on the rig ────────────────────────────

let rig: Rig;
let proxy: ChainProxy;
/** The test's ladder: the rig's depth, in the place of the command's 302,400. */
const LADDER: ReadonlyArray<readonly [string, bigint]> = [
  ['50 back', 50n],
  ['100 back', 100n],
  ['200 back', 200n],
  ['500 back', 500n],
  ['1,100 back', 1_100n],
];
/** A sender with used nonces after the set's deployment: the nonzero control. */
let used: Address;
let replayFile: string;
let runs: URL;

before(async () => {
  rig = await startRig();
  proxy = await startProxy(rig.url);
  proxy.finalFollows(3n);
  runs = pathToFileURL(`${await mkdtemp(join(tmpdir(), 'measure-runs-'))}/`);
  // A sender whose nonces are used after the deployment: its funding is five transactions of its own.
  const S = rig.account(70);
  await rig.fund(S);
  used = S.address;
  // A Cross that executes, for the replay path: two funded accounts, each order signed, at the block after them.
  // The taking order lives the contract's longest, 30 seconds, from the anchor's time.
  const [X, Y] = [rig.account(71), rig.account(72)];
  await rig.fund(X);
  await rig.fund(Y);
  const T = await rig.time();
  const x: Order = { ...orderOn(rig, X, { expiry: T + 3_600n, oddsTick: 200, riskAmount: 10_000n }), positionType: 0 };
  const y: Order = { ...orderOn(rig, Y, { expiry: T + 30n, oddsTick: 200, riskAmount: 10_000n }), positionType: 1 };
  const data = encodeFunctionData({
    abi: rig.abis.OspexCourierRelay as Abi,
    functionName: 'cross',
    args: [{ order: y, signature: await sign(Y, y, 31337, rig.addresses.matching) }, [{ order: x, signature: await sign(X, x, 31337, rig.addresses.matching) }]],
  } as never);
  const anchor = (await rig.rpc('eth_getBlockByNumber', ['latest', false])) as { number: Hex; hash: Hex };
  replayFile = join(await mkdtemp(join(tmpdir(), 'measure-replay-')), 'replay.json');
  await writeFile(replayFile, JSON.stringify({ provenance: 'the rig: a Cross of two funded fixture accounts, signed by the test', sender: rig.accounts.sender.address, anchor: { number: BigInt(anchor.number).toString(), hash: anchor.hash }, data }));
  // The depth the 1,000 headers and the test's ladder need, two seconds apart.
  await rig.rpc('anvil_mine', [`0x${(1_300).toString(16)}`, '0x2']);
});

after(async () => {
  await proxy?.close();
  await rig?.close();
});

const env = (over: Record<string, string>): Record<string, string> => ({
  POLYGON_RPC_URL: `${proxy.url}/no-print-7f3a`,
  SIGNPOST_ADDRESS: rig.addresses.signpost,
  BETTING_ENTRY_ID: rig.bettingEntryId.toString(),
  COURIER_ADDRESS: '0x000000000000000000000000000000000000dEaD',
  COURIER_ADDRESS_ROLE: 'stand-in',
  ...over,
});

/**
 * One run of the command, in process, at the rig: its exit, its lines, its record as written and the record's text,
 * and whatever else the process wrote to its stdout and stderr while it ran.
 */
async function measured(over: Record<string, string>, rigCross?: number, rigReadC?: number): Promise<{ code: 0 | 1 | 2; out: string[]; record: MeasureRecord; text: string; arrived: number; streams: string }> {
  const before_ = proxy.count();
  const out: string[] = [];
  const seen = new Set(await readdir(runs));
  const streams: string[] = [];
  const writes = [process.stdout.write, process.stderr.write] as const;
  const tee = (stream: NodeJS.WriteStream, write: typeof process.stdout.write) =>
    ((chunk: unknown, ...rest: unknown[]) => {
      streams.push(String(chunk));
      return (write as (...a: unknown[]) => boolean).call(stream, chunk, ...rest);
    }) as typeof process.stdout.write;
  process.stdout.write = tee(process.stdout, writes[0]);
  process.stderr.write = tee(process.stderr, writes[1]);
  let code: 0 | 1 | 2;
  try {
    code = await main(env(over), { out: (l) => out.push(l), runs, commit: () => 'the commit under test', measure: { sleep: async () => undefined, ladder: LADDER, ...(rigCross === undefined ? {} : { rigCross }), ...(rigReadC === undefined ? {} : { rigReadC }) } });
  } finally {
    [process.stdout.write, process.stderr.write] = writes;
  }
  const written = (await readdir(runs)).filter((f) => !seen.has(f));
  assert.equal(written.length, 1, 'one record written');
  const text = await readFile(new URL(written[0] as string, runs), 'utf8');
  assert.equal(out[out.length - 1], `measure:node: the record: runs/${written[0]}`);
  return { code, out, record: JSON.parse(text) as MeasureRecord, text, arrived: proxy.count() - before_, streams: streams.join('') };
}

const TOP_KEYS = ['build', 'cap', 'chainId', 'command', 'cross', 'endedAt', 'envelopes', 'finality', 'heights', 'interval', 'largest', 'measurement', 'nonce', 'probe', 'readiness', 'requests', 'savedHeights', 'sender', 'set', 'startedAt', 'trace', 'unresolved'];

test("the stand-in at the rig, with no database and no replay: sizing complete, the executable Cross and read C's live answer excluded as no signed Cross and no market exist yet, saved state not examined, exit 1; the node's address in no line and not in the record", async () => {
  const { code, out, record, text, arrived, streams } = await measured({});
  assert.equal(code, 1);
  assert.deepEqual(Object.keys(record).sort(), TOP_KEYS, "the record's top-level keys");
  assert.deepEqual(Object.keys(record.largest).sort(), ['M', 'byKind', 'byMethod'], 'the record names M');
  // The marker in the node's address is in no printed line, in nothing else the process wrote, and nowhere in the record.
  for (const where of [out.join('\n'), streams, text]) assert.ok(!where.includes('no-print-7f3a') && !where.includes(proxy.url), 'the address is not printed');
  // Totals reconcile, with the node's own count of what arrived.
  assert.equal(record.requests.total, arrived);
  assert.equal(record.requests.total, Object.values(record.requests.byMethod).reduce((a, b) => a + b, 0));
  assert.ok(record.requests.total <= MEASURE_BOUND && !record.requests.stoppedAtBound);
  assert.deepEqual([record.chainId, record.set?.relay, record.sender], ['31337', getAddress(rig.addresses.relay), { address: '0x000000000000000000000000000000000000dEaD', role: 'stand-in', countAtLatest: '0' }]);
  assert.deepEqual(record.nonce, { standIn: 'no used nonce', searched: [] });
  // Sizing complete with no signed Cross and no market on the set: M is the largest live answer, the cap its
  // formula's, and the rig's Cross and read C below it, each standing for the live answer it lacks.
  assert.deepEqual(record.measurement.missing, []);
  assert.equal(record.measurement.complete, true);
  assert.deepEqual(record.measurement.excluded, ["read C's live answer (no market exists on the set yet)", 'executable Cross response (no signed Cross exists yet)']);
  const M = record.largest.M;
  assert.ok(M !== null && M.kind === 'read B' && M.bytes > 300_000, JSON.stringify(M));
  assert.equal(record.cap.bytes, capFrom(M.bytes));
  assert.ok(RIG_SIZES.cross < M.bytes);
  assert.deepEqual(record.largest.byKind.cross, { bytes: RIG_SIZES.cross, at: null, source: 'rig' });
  assert.ok(RIG_SIZES.readC < M.bytes);
  assert.deepEqual(record.largest.byKind['read C'], { bytes: RIG_SIZES.readC, at: null, source: 'rig' });
  assert.deepEqual(record.unresolved, ['saved state not examined (no database)', 'executable Cross path not qualified (no signed Cross exists yet)']);
  assert.equal(record.readiness, 'unresolved');
  // Every height read four ways; the samples whole.
  assert.deepEqual(record.heights.map((h) => [h.label, h.byNumber, h.byHash, h.stateAtHash]), [['latest', 'ok', 'ok', 'ok'], ['finalized', 'ok', 'ok', 'ok'], ...LADDER.map(([l]) => [l, 'ok', 'ok', 'ok']), ['deploy block', 'ok', 'ok', 'ok']]);
  assert.equal(record.interval?.headers, 1_000);
  assert.deepEqual([record.finality?.polls, record.finality?.lagBlocks.least, record.finality?.countAtOneHash.differed], [60, 3, 0]);
  assert.deepEqual(record.probe, { tries: 300, forThatBlock: 300, forAnother: 0, refused: 0 });
  assert.deepEqual(record.cross.map((c) => [c.at, c.fixture, c.override, c.reached]), [
    ['latest', 'early-refusal probe', 'none', 'early refusal'],
    ['latest', 'early-refusal probe', 'relay sender set', 'early refusal'],
    ['50 back', 'early-refusal probe', 'none', 'early refusal'],
    ['50 back', 'early-refusal probe', 'relay sender set', 'early refusal'],
    ['latest', 'replay', 'none', 'unavailable'],
  ]);
  assert.deepEqual(out.slice(0, 3), [
    `measure:node: ${record.requests.total} requests to the node, ${Object.values(record.envelopes).reduce((n, e) => n + e.error, 0)} refused, 0 failed (at most 2200); the node's address is not printed`,
    `measure:node: the largest answer: ${M.bytes} bytes, read B at block ${M.at}`,
    `measure:node: the cap from it: ${4 * MIB} bytes, twice the largest rounded up to a whole MiB, at least 4 MiB; this build's cap is ${ANSWER_CAP_BYTES}: every answer fits`,
  ]);
  assert.equal(out.length, 7);
  assert.equal(out[5], 'measure:node: readiness unresolved: saved state not examined (no database); the record lists every item');
});

test("the rig's Cross maxima: the largest answer to a Cross's call or estimate, executable or refused early, is the pinned figure", async () => {
  const set = await readSet(createJsonRpc(rig.url), { signpostAddress: rig.addresses.signpost, bettingEntryId: rig.bettingEntryId }, 31337n);
  const replay = JSON.parse(await readFile(replayFile, 'utf8')) as { sender: Address; anchor: { hash: Hex }; data: Hex };
  const latest = (await rig.rpc('eth_getBlockByNumber', ['latest', false])) as { hash: Hex; timestamp: Hex };
  /** One request with the id 1, its answer's size in bytes. */
  const sizeOf = async (method: string, params: unknown[]) => {
    const res = await fetch(rig.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    return Buffer.byteLength(await res.text());
  };
  const executable = { from: replay.sender, to: set.relay, data: replay.data, value: '0x0' };
  const early = { from: '0x000000000000000000000000000000000000dEaD', to: set.relay, data: earlyRefusalCross(set, BigInt(latest.timestamp)), value: '0x0' };
  const sizes = {
    executableCall: await sizeOf('eth_call', [executable, { blockHash: replay.anchor.hash }]),
    executableEstimate: await sizeOf('eth_estimateGas', [executable, { blockHash: replay.anchor.hash }]),
    earlyCall: await sizeOf('eth_call', [early, { blockHash: latest.hash }]),
    earlyEstimate: await sizeOf('eth_estimateGas', [early, { blockHash: latest.hash }]),
  };
  assert.equal(Math.max(...Object.values(sizes)), RIG_SIZES.cross, JSON.stringify(sizes));
});

test("the rig Cross guard: a rig Cross figure not below M leaves the sizing incomplete, with M and the cap null, and says so", async () => {
  const { code, record, out } = await measured({}, 1_000_000);
  assert.equal(code, 1);
  assert.deepEqual(record.largest.byKind.cross, { bytes: 1_000_000, at: null, source: 'rig' });
  assert.deepEqual([record.measurement.complete, record.largest.M, record.cap.bytes], [false, null, null]);
  assert.equal(record.unresolved[0], "the rig's Cross maxima are not below M");
  assert.deepEqual(out.slice(1, 3), [
    'measure:node: the largest answer is not established; required measurements are missing or censored; see the record',
    `measure:node: no final cap was computed; this build's cap is ${ANSWER_CAP_BYTES}; see the record`,
  ]);
  // Its pair: the pinned figure, below M, leaves the same run complete.
  const pinned = await measured({});
  assert.deepEqual([pinned.record.measurement.complete, pinned.record.cap.bytes !== null], [true, true]);
});

test("the rig read C guard: where no market exists on the set, a rig read C figure not below M leaves the sizing incomplete, with M and the cap null, and says so", async () => {
  const { code, record, out } = await measured({}, undefined, 1_000_000);
  assert.equal(code, 1);
  assert.deepEqual(record.largest.byKind['read C'], { bytes: 1_000_000, at: null, source: 'rig' });
  assert.ok(record.measurement.excluded.includes("read C's live answer (no market exists on the set yet)"), JSON.stringify(record.measurement.excluded));
  assert.deepEqual([record.measurement.complete, record.largest.M, record.cap.bytes], [false, null, null]);
  assert.equal(record.unresolved[0], "the rig's read C maxima are not below M");
  assert.equal(out[1], 'measure:node: the largest answer is not established; required measurements are missing or censored; see the record');
  // Its pair, the pinned figure below M, is the stand-in's case above: the same run, complete.
});

test('a sender with used nonces, and a Cross from a replay payload: each nonce found at one final block from the deploy block, and the Cross executes at its anchor', async () => {
  const { code, record } = await measured({ COURIER_ADDRESS: used, COURIER_ADDRESS_ROLE: 'courier', CROSS_REPLAY_FILE: replayFile });
  assert.equal(code, 1);
  assert.ok(BigInt(record.sender.countAtLatest ?? '0') >= 3n, JSON.stringify(record.sender));
  assert.equal(record.nonce.standIn, null);
  assert.equal(record.nonce.searched.length, 3);
  for (const s of record.nonce.searched) {
    assert.equal(s.unusedAt?.label, 'deploy block, a stand-in', JSON.stringify(s));
    assert.ok(s.found !== null && s.found.canonical, JSON.stringify(s));
    assert.ok(BigInt(s.unusedAt?.countAt ?? '99') <= BigInt(s.nonce));
  }
  const replayed = record.cross.find((c) => c.fixture === 'replay');
  assert.deepEqual([replayed?.at, replayed?.reached, replayed?.override, replayed?.call, replayed?.estimate], ['replay anchor', 'executable', 'none', 'answered', 'answered']);
  // The executable Cross is measured, so only read C, whose fixture market is not drawn at the latest block, is excluded.
  assert.deepEqual(record.measurement.excluded, ["read C's live answer (no market exists on the set yet)"]);
  assert.equal(record.measurement.complete, true);
  assert.deepEqual(record.unresolved, ['saved state not examined (no database)']);
});

// ──────────────────────────── the replay: the relay's Cross, whole, at its anchor ────────────────────────────

/** A replay file beside the rig's, the same but for what `change` sets. */
async function replayWith(change: (r: { provenance: string; sender: string; anchor: { number: string; hash: string }; data: Hex }) => void): Promise<string> {
  const r = JSON.parse(await readFile(replayFile, 'utf8')) as { provenance: string; sender: string; anchor: { number: string; hash: string }; data: Hex };
  change(r);
  const file = join(await mkdtemp(join(tmpdir(), 'measure-replay-')), 'replay.json');
  await writeFile(file, JSON.stringify(r));
  return file;
}

test("only the relay's cross, whole, is a replay: a getter that answers, a Cross cut short and a Cross with bytes after it are refused before the node is asked anything; exit 2", async () => {
  const whole = (JSON.parse(await readFile(replayFile, 'utf8')) as { data: Hex }).data;
  assert.equal(isWholeCross(whole), true, "the rig's Cross is whole");
  const getter = encodeFunctionData({ abi: RELAY_ABI, functionName: 's_sender' });
  // The getter answers at the rig: a call that succeeds is not, by that, a Cross.
  assert.equal(((await rig.rpc('eth_call', [{ to: rig.addresses.relay, data: getter }, 'latest'])) as string).length, 66);
  const refused: Array<[string, Hex]> = [
    ['a getter of the relay', getter],
    ['a Cross cut short', whole.slice(0, -64) as Hex],
    ['a Cross with a word after it', `${whole}${'00'.repeat(32)}` as Hex],
  ];
  for (const [what, data] of refused) {
    assert.equal(isWholeCross(data), false, what);
    const file = await replayWith((r) => (r.data = data));
    const out: string[] = [];
    const asked = proxy.count();
    const code = await main(env({ CROSS_REPLAY_FILE: file }), { out: (l) => out.push(l), runs, commit: () => 'the commit under test', measure: { sleep: async () => undefined, ladder: LADDER } });
    assert.deepEqual([code, out], [2, ['measure:node: settings: CROSS_REPLAY_FILE is invalid']], what);
    assert.equal(proxy.count() - asked, 0, `${what}: the node is asked nothing`);
  }
});

test("a replay whose anchor names a hash that is not the chain's block at its number: the Cross is not tried, it is unavailable, and readiness is unresolved", async () => {
  const file = await replayWith((r) => (r.anchor.hash = fixtureHash('not the block at this number')));
  const { code, record } = await measured({ COURIER_ADDRESS: used, COURIER_ADDRESS_ROLE: 'courier', CROSS_REPLAY_FILE: file });
  assert.equal(code, 1);
  const replayed = record.cross.find((c) => c.fixture === 'replay');
  assert.deepEqual([replayed?.at, replayed?.reached, replayed?.call, replayed?.estimate], ['replay anchor', 'unavailable', 'not run', 'not run']);
  assert.ok(record.unresolved.includes("the replay's anchor is not the chain's block at its number"), JSON.stringify(record.unresolved));
  assert.ok(!record.measurement.scope.includes('the executable Cross, from the replay payload at its anchor'));
});

test("a replay whose anchor's hash is answered at another number than the anchor's: the Cross is not tried at the block given, it is unavailable, and readiness is unresolved; answered at its own number, the control, it executes", async () => {
  const anchor = (JSON.parse(await readFile(replayFile, 'utf8')) as { anchor: { number: string } }).anchor;
  const asked = `0x${BigInt(anchor.number).toString(16)}`;
  const over = { COURIER_ADDRESS: used, COURIER_ADDRESS_ROLE: 'courier', CROSS_REPLAY_FILE: replayFile };
  const control = (await measured(over)).record.cross.find((c) => c.fixture === 'replay');
  assert.deepEqual([control?.reached, control?.call], ['executable', 'answered'], 'the control: the anchor answered at its own number');
  proxy.rule('eth_getBlockByNumber', { kind: 'rewriteResult', result: (params, r) => (params[0] === asked && r !== null ? { ...(r as Record<string, unknown>), number: `0x${(BigInt(anchor.number) + 1n).toString(16)}` } : r) });
  let record: MeasureRecord;
  try {
    record = (await measured(over)).record;
  } finally {
    proxy.rule('eth_getBlockByNumber', null);
  }
  const replayed = record.cross.find((c) => c.fixture === 'replay');
  assert.deepEqual([replayed?.at, replayed?.reached, replayed?.call, replayed?.estimate], ['replay anchor', 'unavailable', 'not run', 'not run']);
  assert.ok(record.unresolved.includes("the replay's anchor is not the chain's block at its number"), JSON.stringify(record.unresolved));
  assert.ok(!record.measurement.scope.includes('the executable Cross, from the replay payload at its anchor'));
});

// ──────────────────────────── the saved anchors: which, and whether each holds on the node ────────────────────────────

test("the saved anchors in a snapshot's rows: a lane's watermark alone; a Cross at an outcome by the block that explains its nonce and the transaction in it; an expired unmined Cross by its receipt, read again where its nonce is used; none for a Cross not sent or replaced by the courier's own", () => {
  const lane = { sender: fixtureAddress('lane').toLowerCase(), nonce_to: '5', w_number: '100', w_hash: fixtureHash('block 100') };
  const by = (label: string) => `Cross ${fixtureHash(label)}`;
  const alone = savedInventory([lane], [], 'a snapshot');
  assert.deepEqual(alone, { heights: [{ number: 100n, hash: fixtureHash('block 100'), requiredBy: [`lane ${lane.sender}: its watermark`] }], transactions: [], expired: [], conflicts: [], snapshot: 'a snapshot' });
  assert.deepEqual(savedInventory([{ ...lane, nonce_to: '0', w_number: null, w_hash: null }], [], 's').heights, [], 'a lane with no watermark yet names no block');
  const rows: Array<Record<string, unknown>> = [
    { bet_hash: fixtureHash('confirmed'), state: 'confirmed', tx_hash: fixtureHash('tx 1'), receipt_number: '120', receipt_hash: fixtureHash('block 120') },
    { bet_hash: fixtureHash('replaced by another'), state: 'replaced', replaced_by: fixtureHash('tx 2'), replaced_by_ours: false, replaced_number: '121', replaced_hash: fixtureHash('block 121') },
    // An expired unmined Cross explains no nonce, but reconciliation reads its receipt again where its nonce is used.
    { bet_hash: fixtureHash('expired unmined'), state: 'expired unmined', sender: lane.sender, nonce: '6', tx_hash: fixtureHash('tx 4') },
    // Controls: none of these explains a nonce, and none is read again.
    { bet_hash: fixtureHash('not sent'), state: 'not sent', tx_hash: fixtureHash('tx 3') },
    { bet_hash: fixtureHash('replaced by ours'), state: 'replaced', tx_hash: fixtureHash('tx 5'), replaced_by: fixtureHash('tx 6'), replaced_by_ours: true, replaced_number: '122', replaced_hash: fixtureHash('block 122') },
  ];
  const found = savedInventory([lane], rows, 's');
  assert.deepEqual(found.expired, [{ sender: lane.sender, nonce: 6n, tx: fixtureHash('tx 4'), requiredBy: [`${by('expired unmined')}: its receipt, read again where its nonce is used`] }]);
  assert.deepEqual(found.conflicts, []);
  assert.deepEqual(
    found.heights.map((h) => [h.number, h.requiredBy]),
    [
      [100n, [`lane ${lane.sender}: its watermark`]],
      [120n, [`${by('confirmed')}: its receipt's block, which explains its nonce`]],
      [121n, [`${by('replaced by another')}: the block that explains its nonce`]],
    ],
  );
  assert.deepEqual(
    found.transactions.map((t) => [t.hash, t.block?.number ?? null, t.requiredBy]),
    [
      [fixtureHash('tx 1'), 120n, [`${by('confirmed')}: its transaction`]],
      [fixtureHash('tx 2'), 121n, [`${by('replaced by another')}: the transaction that took its nonce`]],
    ],
  );
});

test('one hash saved at two numbers is a conflict between the records, never one anchor: each number is kept with its own records and the conflict names them all; one number and hash saved twice is one anchor with both records; the same for one transaction saved in two blocks and in one', () => {
  const h = fixtureHash('one hash');
  const [a, b, c] = ['a', 'b', 'c'].map((l) => fixtureAddress(`conflict lane ${l}`).toLowerCase()) as [string, string, string];
  const lane = (sender: string, number: string) => ({ sender, nonce_to: '1', w_number: number, w_hash: h });
  const apart = savedInventory([lane(a, '100'), lane(b, '101')], [], 's');
  assert.deepEqual(apart.heights.map((x) => [x.number, x.hash, x.requiredBy]), [[100n, h, [`lane ${a}: its watermark`]], [101n, h, [`lane ${b}: its watermark`]]], 'each number kept, never merged into the first');
  assert.deepEqual(apart.conflicts, [{ what: `block ${h}`, requiredBy: [`lane ${a}: its watermark`, `lane ${b}: its watermark`], why: 'saved at more than one number: 100, 101' }]);
  const alike = savedInventory([lane(a, '100'), lane(c, '100')], [], 's');
  assert.deepEqual([alike.heights.map((x) => [x.number, x.requiredBy]), alike.conflicts], [[[100n, [`lane ${a}: its watermark`, `lane ${c}: its watermark`]]], []], 'the control: one association saved twice is one anchor');
  // One transaction, which two Crosses at an outcome save in their receipts' blocks: one hash at two numbers, then alike.
  const tx = fixtureHash('one transaction');
  const confirmed = (label: string, number: string) => ({ bet_hash: fixtureHash(label), state: 'confirmed', tx_hash: tx, receipt_number: number, receipt_hash: h });
  const by = (label: string) => `Cross ${fixtureHash(label)}`;
  const twice = savedInventory([], [confirmed('first', '120'), confirmed('second', '121')], 's');
  assert.deepEqual(twice.transactions.map((t) => [t.hash, t.block, t.requiredBy]), [[tx, { number: 120n, hash: h }, [`${by('first')}: its transaction`]], [tx, { number: 121n, hash: h }, [`${by('second')}: its transaction`]]]);
  assert.deepEqual(twice.conflicts, [
    { what: `block ${h}`, requiredBy: [`${by('first')}: its receipt's block, which explains its nonce`, `${by('second')}: its receipt's block, which explains its nonce`], why: 'saved at more than one number: 120, 121' },
    { what: `transaction ${tx}`, requiredBy: [`${by('first')}: its transaction`, `${by('second')}: its transaction`], why: `saved in more than one block: 120 ${h}, 121 ${h}` },
  ]);
  const once = savedInventory([], [confirmed('first', '120'), confirmed('second', '120')], 's');
  assert.deepEqual([once.transactions.map((t) => [t.block, t.requiredBy]), once.conflicts], [[[{ number: 120n, hash: h }, [`${by('first')}: its transaction`, `${by('second')}: its transaction`]]], []], 'the control: one transaction saved alike is one');
});

test("a saved transaction holds only where its transaction, its receipt, the block its record names and the chain's block at that number, answered at that number, agree: an agreeing control, a mismatched block, an orphaned receipt, and the receipt's block answered at another number", async () => {
  const W = rig.account(73);
  await rig.fund(W);
  const hash = await rig.write(W, rig.addresses.coin, rig.abis.TestCoin as Abi, 'approve', [W.address, 1n]);
  const receipt = (await rig.rpc('eth_getTransactionReceipt', [hash])) as { blockNumber: Hex; blockHash: Hex };
  const at = { number: BigInt(receipt.blockNumber), hash: receipt.blockHash.toLowerCase() as Hex };
  const rpc = createJsonRpc(`${proxy.url}/no-print-7f3a`);
  const canonical = async (n: bigint) => {
    const b = (await rig.rpc('eth_getBlockByNumber', [`0x${n.toString(16)}`, false])) as { number: Hex; hash: Hex } | null;
    return b === null ? null : { number: BigInt(b.number), hash: b.hash };
  };
  const fault = (block: { number: bigint; hash: Hex } | null) => savedTransactionFault(rpc, { hash, block, requiredBy: ['a test record'] }, canonical);
  assert.equal(await fault(at), null, 'the agreeing control: the block its record names');
  assert.equal(await fault(null), null, 'the agreeing control: a record that names no block');
  assert.equal(await fault({ number: at.number + 1n, hash: at.hash }), 'its receipt is not in the block its record names', 'a mismatched number');
  assert.equal(await fault({ number: at.number, hash: fixtureHash('another block') }), 'its receipt is not in the block its record names', 'a mismatched hash');
  // The receipt's block hash, answered for its number at another number: not that block.
  const elsewhere = async (n: bigint) => {
    const b = await canonical(n);
    return b === null ? null : { number: b.number + 1n, hash: b.hash };
  };
  assert.equal(await savedTransactionFault(rpc, { hash, block: at, requiredBy: ['a test record'] }, elsewhere), "its receipt's block is not the chain's block at its number", 'the right hash at another number');
  // An orphaned receipt: the node answers the transaction and its receipt in a block at that number that is not the chain's, and the record names it.
  const orphan = fixtureHash('an orphaned block');
  const moved = (_: unknown[], r: unknown) => (r === null ? r : { ...(r as Record<string, unknown>), blockHash: orphan });
  proxy.rule('eth_getTransactionByHash', { kind: 'rewriteResult', result: moved });
  proxy.rule('eth_getTransactionReceipt', { kind: 'rewriteResult', result: moved });
  try {
    assert.equal(await fault({ number: at.number, hash: orphan }), "its receipt's block is not the chain's block at its number", 'an orphaned receipt');
  } finally {
    proxy.rule('eth_getTransactionByHash', null);
    proxy.rule('eth_getTransactionReceipt', null);
  }
});

test("the saved anchors read from a database in one snapshot: a lane's watermark alone is one anchor, and holds at the rig; a Cross at an outcome at or above the watermark adds its two, each named with its record; one below the watermark and one that explains no nonce add none", async () => {
  const server = testServer();
  try {
    const { url } = await server.createWithSchema('measure_saved');
    const db = new pg.Pool({ connectionString: url, max: 1 });
    try {
      const head = (await rig.rpc('eth_getBlockByNumber', ['latest', false])) as { number: Hex; hash: Hex };
      const lane = fixtureAddress('the saved lane').toLowerCase();
      await db.query('INSERT INTO lanes (sender, epoch, verified_nonce_to, verified_block_number, verified_block_hash) VALUES ($1, 1, 5, $2, $3)', [lane, BigInt(head.number).toString(), head.hash.toLowerCase()]);
      const alone = (await measured({ DATABASE_URL: url })).record.savedHeights;
      assert.deepEqual(alone, { read: true, complete: true, required: 1, examined: 1, omitted: 0, snapshot: alone.snapshot, faults: [] }, "the lane's watermark alone");
      // Three Crosses of the lane's key at an outcome: confirmed at nonce 5, the watermark; confirmed at nonce 4, below it; not sent at nonce 6.
      const cross = async (label: string, nonce: number, state: string, extra: Record<string, unknown>) => {
        const bet = fixtureHash(label);
        await db.query(
          `INSERT INTO orders (hash, role, account, game_id, scorer, line_ticks, position_type, odds_tick, risk_amount, nonce, expiry, min_fill, signature, market_key, side, received_block, received_hash, received_time, bet_state)
           VALUES ($1, 'take', $2, 1, $2, 0, 1, 196, 10000, $3, 1794268800, 0, $4, $5, 1, 100, $5, 1794268000, 'sent')`,
          [bet, fixtureAddress(`account of ${label}`).toLowerCase(), nonce, `0x${'cc'.repeat(65)}`, fixtureHash(`market of ${label}`)],
        );
        const row: Record<string, unknown> = { bet_hash: bet, lane, epoch: 1, reservation: nonce, block_number: 100, block_hash: fixtureHash('block 100'), block_time: 1794268000, state, sender: lane, nonce, ...extra };
        const columns = Object.keys(row);
        await db.query(`INSERT INTO crosses (${columns.join(', ')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(row));
        return bet;
      };
      const atMark = await cross('at the watermark', 5, 'confirmed', { tx_hash: fixtureHash('tx at the watermark'), hand_offs: 1, receipt_block_number: 7, receipt_block_hash: fixtureHash('block 7') });
      await cross('below the watermark', 4, 'confirmed', { tx_hash: fixtureHash('tx below the watermark'), hand_offs: 1, receipt_block_number: 6, receipt_block_hash: fixtureHash('block 6') });
      await cross('not sent', 6, 'not sent', { not_sent_reason: 'COURIER_RESTARTED' });
      const saved = (await measured({ DATABASE_URL: url })).record.savedHeights;
      assert.deepEqual([saved.read, saved.required, saved.examined, saved.omitted, saved.complete], [true, 3, 3, 0, false]);
      // The fixture's receipt block is not the chain's block 7, and the node has no transaction of its hash: each named with its record.
      assert.deepEqual(
        saved.faults?.map((f) => [f.what, f.requiredBy, f.why]),
        [
          [`block 7 ${fixtureHash('block 7')}`, [`Cross ${atMark}: its receipt's block, which explains its nonce`], "not the chain's block at its number"],
          [`transaction ${fixtureHash('tx at the watermark')}`, [`Cross ${atMark}: its transaction`], 'no transaction of its hash'],
        ],
      );
    } finally {
      await db.end();
    }
  } finally {
    await server.end();
  }
});

/** A database of the courier's schema for `work`, ended after it. */
async function withDatabase(name: string, work: (db: pg.Pool, url: string) => Promise<void>): Promise<void> {
  const server = testServer();
  try {
    const { url } = await server.createWithSchema(name);
    const db = new pg.Pool({ connectionString: url, max: 1 });
    try {
      await work(db, url);
    } finally {
      await db.end();
    }
  } finally {
    await server.end();
  }
}

/** A Cross of the lane's key at `nonce`, in `state`, saved with its bet: the bet's hash. */
async function savedCross(db: pg.Pool, lane: string, label: string, nonce: bigint, state: string, extra: Record<string, unknown>): Promise<Hex> {
  const bet = fixtureHash(label);
  await db.query(
    `INSERT INTO orders (hash, role, account, game_id, scorer, line_ticks, position_type, odds_tick, risk_amount, nonce, expiry, min_fill, signature, market_key, side, received_block, received_hash, received_time, bet_state)
     VALUES ($1, 'take', $2, 1, $2, 0, 1, 196, 10000, $3, 1794268800, 0, $4, $5, 1, 100, $5, 1794268000, 'sent')`,
    [bet, fixtureAddress(`account of ${label}`).toLowerCase(), nonce.toString(), `0x${'cc'.repeat(65)}`, fixtureHash(`market of ${label}`)],
  );
  const row: Record<string, unknown> = { bet_hash: bet, lane, epoch: 1, reservation: nonce.toString(), block_number: 100, block_hash: fixtureHash('block 100'), block_time: 1794268000, state, sender: lane, nonce: nonce.toString(), ...extra };
  const columns = Object.keys(row);
  await db.query(`INSERT INTO crosses (${columns.join(', ')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(row));
  return bet;
}

/** The rig's block this many below the latest: one that no rung of the test's ladder reads whole. */
async function blockBack(back: bigint): Promise<{ number: bigint; hash: Hex }> {
  const latest = BigInt((await rig.rpc('eth_blockNumber', [])) as Hex);
  const b = (await rig.rpc('eth_getBlockByNumber', [`0x${(latest - back).toString(16)}`, false])) as { number: Hex; hash: Hex };
  return { number: BigInt(b.number), hash: b.hash.toLowerCase() as Hex };
}

test("a saved block answered at another number than the one asked for is not that block: a lane's watermark whose hash is answered at the next number is a fault, and the saved state is not complete; answered at its own number, the control, it holds", async () => {
  await withDatabase('measure_number', async (db, url) => {
    const at = await blockBack(600n);
    const lane = fixtureAddress('the lane answered at another number').toLowerCase();
    await db.query('INSERT INTO lanes (sender, epoch, verified_nonce_to, verified_block_number, verified_block_hash) VALUES ($1, 1, 5, $2, $3)', [lane, at.number.toString(), at.hash]);
    const control = (await measured({ DATABASE_URL: url })).record.savedHeights;
    assert.deepEqual([control.complete, control.faults], [true, []], 'the control: answered at its own number');
    // The block, read whole as the saved check reads it, answered with its own hash at the next number.
    const asked = `0x${at.number.toString(16)}`;
    proxy.rule('eth_getBlockByNumber', { kind: 'rewriteResult', result: (params, r) => (params[0] === asked && params[1] === true && r !== null ? { ...(r as Record<string, unknown>), number: `0x${(at.number + 1n).toString(16)}` } : r) });
    let saved: MeasureRecord['savedHeights'];
    try {
      saved = (await measured({ DATABASE_URL: url })).record.savedHeights;
    } finally {
      proxy.rule('eth_getBlockByNumber', null);
    }
    assert.deepEqual([saved.required, saved.examined, saved.omitted, saved.complete], [1, 1, 0, false]);
    assert.deepEqual(saved.faults, [{ what: `block ${at.number} ${at.hash}`, requiredBy: [`lane ${lane}: its watermark`], why: "not the chain's block at its number" }]);
  });
});

test('two saved records that name one hash at two numbers are a conflict, not one anchor: both numbers are examined, the conflict is a fault beside the read that fails, and each count is of the anchors kept; one number and hash saved twice, the control, is one anchor and holds', async () => {
  await withDatabase('measure_conflict', async (db, url) => {
    const at = await blockBack(600n);
    const [a, b, c] = ['a', 'b', 'c'].map((l) => fixtureAddress(`the saved lane ${l}`).toLowerCase()).sort() as [string, string, string];
    const lane = (sender: string, number: bigint) => db.query('INSERT INTO lanes (sender, epoch, verified_nonce_to, verified_block_number, verified_block_hash) VALUES ($1, 1, 5, $2, $3)', [sender, number.toString(), at.hash]);
    await lane(a, at.number);
    await lane(c, at.number);
    const alike = (await measured({ DATABASE_URL: url })).record.savedHeights;
    assert.deepEqual([alike.required, alike.examined, alike.omitted, alike.complete, alike.faults], [1, 1, 0, true, []], 'the control: one association saved twice');
    await lane(b, at.number + 1n);
    const { record } = await measured({ DATABASE_URL: url });
    const saved = record.savedHeights;
    assert.deepEqual([saved.required, saved.examined, saved.omitted, saved.complete], [2, 2, 0, false]);
    assert.deepEqual(saved.faults, [
      { what: `block ${at.hash}`, requiredBy: [`lane ${a}: its watermark`, `lane ${c}: its watermark`, `lane ${b}: its watermark`], why: `saved at more than one number: ${at.number}, ${at.number + 1n}` },
      { what: `block ${at.number + 1n} ${at.hash}`, requiredBy: [`lane ${b}: its watermark`], why: "not the chain's block at its number" },
    ]);
    assert.ok(record.unresolved.includes('the saved heights: 1 conflicts between saved records'), JSON.stringify(record.unresolved));
    assert.ok(record.unresolved.includes('the saved heights: 1 reads failed or did not match'), JSON.stringify(record.unresolved));
  });
});

test("an expired unmined Cross at or above its lane's watermark, its nonce used at the final block: its receipt is read again, and the saved state is not complete without that read; its receipt in a block that is not the chain's is a fault, and in the chain's block it holds; controls: one below the watermark, one whose nonce is not used and one whose nonce another transaction took are read no further", async () => {
  const W = rig.account(74);
  await rig.fund(W);
  const hash = (await rig.write(W, rig.addresses.coin, rig.abis.TestCoin as Abi, 'approve', [W.address, 1n])).toLowerCase() as Hex;
  const n = BigInt(((await rig.rpc('eth_getTransactionByHash', [hash])) as { nonce: Hex }).nonce);
  // The final block, three below the latest, at or above the approval's: its nonce is used there.
  await rig.mine(4);
  await withDatabase('measure_expired', async (db, url) => {
    const lane = W.address.toLowerCase();
    const mark = await blockBack(0n);
    await db.query('INSERT INTO lanes (sender, epoch, verified_nonce_to, verified_block_number, verified_block_hash) VALUES ($1, 1, $2, $3, $4)', [lane, n.toString(), mark.number.toString(), mark.hash]);
    const expired = (label: string, nonce: bigint, tx: Hex) => savedCross(db, lane, label, nonce, 'expired unmined', { tx_hash: tx, hand_offs: 1 });
    const [below, unused, another] = [fixtureHash('tx below the watermark'), fixtureHash('tx whose nonce is not used'), fixtureHash('tx whose nonce another took')];
    await expired('expired below the watermark', n - 1n, below);
    await expired('expired, its nonce not used', n + 2n, unused);
    const took = await expired('expired, its nonce taken by another', n, another);
    const asked: string[] = [];
    let orphaned = false;
    const orphan = fixtureHash('an orphaned block');
    proxy.rule('eth_getTransactionReceipt', {
      kind: 'rewriteResult',
      result: (params, r) => {
        const of = String(params[0]).toLowerCase();
        asked.push(of);
        return orphaned && of === hash && r !== null ? { ...(r as Record<string, unknown>), blockHash: orphan } : r;
      },
    });
    try {
      // The approval's receipt is read by the measurement's other rows too, where its block is the largest of the
      // span: its reads are counted against the controls' run, which saves no Cross of it.
      const fixtures = [below, unused, another];
      const run = async () => {
        asked.length = 0;
        const saved = (await measured({ DATABASE_URL: url })).record.savedHeights;
        return { saved, read: asked.filter((h) => fixtures.includes(h as Hex)), own: asked.filter((h) => h === hash).length };
      };
      const controls = await run();
      assert.deepEqual([controls.saved.required, controls.saved.examined, controls.saved.omitted, controls.saved.complete, controls.saved.faults], [3, 3, 0, true, []], 'the watermark, and the two at or above it');
      assert.deepEqual(controls.read, [another], 'only the receipt where the nonce is used is read; there is none, and that is no fault');
      // The Cross's own transaction took its nonce: its receipt is read again, and must hold.
      await db.query('DELETE FROM crosses WHERE bet_hash = $1', [took]);
      const own = await expired('expired, its nonce taken by its own transaction', n, hash);
      orphaned = true;
      const faulted = await run();
      assert.deepEqual([faulted.saved.required, faulted.saved.examined, faulted.saved.omitted, faulted.saved.complete], [3, 3, 0, false]);
      assert.deepEqual(faulted.saved.faults, [{ what: `transaction ${hash}`, requiredBy: [`Cross ${own}: its receipt, read again where its nonce is used`], why: "its receipt's block is not the chain's block at its number" }]);
      assert.deepEqual([faulted.read, faulted.own], [[], controls.own + 1], 'its receipt, read once more than the controls read it');
      orphaned = false;
      const held = await run();
      assert.deepEqual([held.saved.complete, held.saved.faults, held.read, held.own], [true, [], [], controls.own + 1], "the control: its receipt in the chain's block holds");
    } finally {
      proxy.rule('eth_getTransactionReceipt', null);
    }
  });
});

test('a failure before the chain id: the chain id, the set and the count stay null, it is named, and the run ends with exit 1 and its real counts', async () => {
  proxy.rule('eth_chainId', { kind: 'refuse', code: -32000, message: 'refused by the test' });
  try {
    const { code, record, out, arrived, text, streams } = await measured({});
    assert.equal(code, 1);
    assert.deepEqual([record.chainId, record.set, record.sender.countAtLatest, record.largest.M, record.cap.bytes], [null, null, null, null, null]);
    // The node's own words are in no line and not in the record: the failure is named by its kind and code.
    for (const where of [out.join('\n'), streams, text]) assert.ok(!where.includes('refused by the test'), 'no raw provider error');
    assert.deepEqual(record.measurement.missing, ['the chain id: refused (-32000)']);
    assert.equal(record.measurement.complete, false);
    // The client tries no request twice: the one refused request is the count.
    assert.deepEqual([record.requests.total, arrived], [1, 1]);
    assert.equal(out[1], 'measure:node: the largest answer is not established; required measurements are missing or censored; see the record');
    assert.equal(out[out.length - 2], 'measure:node: readiness unresolved: the chain id: refused (-32000); the record lists every item');
  } finally {
    proxy.rule('eth_chainId', null);
  }
});

test('a failure before the set: the chain id is read, the set and the count stay null, and the set is named', async () => {
  proxy.rule('eth_call', { kind: 'refuse', code: -32000, message: 'refused by the test' });
  try {
    const { code, record, arrived } = await measured({});
    assert.equal(code, 1);
    assert.deepEqual([record.chainId, record.set, record.sender.countAtLatest], ['31337', null, null]);
    assert.deepEqual(record.measurement.missing, ['the set: refused (-32000)']);
    assert.equal(record.requests.total, arrived);
  } finally {
    proxy.rule('eth_call', null);
  }
});

test("a failure of the sender's count at the latest: the count stays null and is named; the run goes on, and nothing is filled in", async () => {
  proxy.rule('eth_getTransactionCount', { kind: 'refuseIf', refuse: (params) => params[1] === 'latest', code: -32000, message: 'refused by the test' });
  try {
    const { code, record } = await measured({});
    assert.equal(code, 1);
    assert.equal(record.sender.countAtLatest, null);
    assert.deepEqual(record.nonce, { standIn: null, searched: [] });
    assert.ok(record.measurement.missing.includes("the sender's count at the latest: refused (-32000)"), JSON.stringify(record.measurement.missing));
    assert.deepEqual([record.measurement.complete, record.largest.M, record.cap.bytes], [false, null, null]);
    assert.equal(record.probe?.tries, 300, 'the rows after it ran');
  } finally {
    proxy.rule('eth_getTransactionCount', null);
  }
});
