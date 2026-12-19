import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_LOW_POL, readCourierConfig } from '../courier/config';

// The settings reader: every problem at once, no value echoed.

const GOOD = {
  DATABASE_URL: 'postgres://courier:hunter2-the-password@127.0.0.1:5440/courier',
  POLYGON_RPC_URL: 'https://node.example/v1/provider-key-abc',
  SIGNPOST_ADDRESS: '0x9A676e781A523b5d0C0e43731313A708CB607508',
  BETTING_ENTRY_ID: '1',
  COURIER_ADDRESS: '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65',
  DOOR_ACCOUNTS: 'any',
  PORT: '3000',
};

test('a good environment is read, with the low-wallet mark at its default', () => {
  const read = readCourierConfig(GOOD);
  assert.ok(read.ok, read.ok ? '' : read.problems.join('; '));
  assert.equal(read.config.databaseUrl, GOOD.DATABASE_URL);
  assert.equal(read.config.rpcUrl, GOOD.POLYGON_RPC_URL);
  assert.equal(read.config.signpostAddress, GOOD.SIGNPOST_ADDRESS);
  assert.equal(read.config.bettingEntryId, 1n);
  assert.equal(read.config.courierAddress, GOOD.COURIER_ADDRESS);
  assert.equal(read.config.port, 3000);
  assert.equal(read.config.lowPol, DEFAULT_LOW_POL);
  assert.equal(read.config.databaseCaFile, undefined);
});

test('an empty environment names every missing setting, once each, at once', () => {
  const read = readCourierConfig({});
  assert.ok(!read.ok);
  const named = read.problems.map((p) => p.split(' ')[0]).sort();
  assert.deepEqual(named, ['BETTING_ENTRY_ID', 'COURIER_ADDRESS', 'DATABASE_URL', 'DOOR_ACCOUNTS', 'POLYGON_RPC_URL', 'PORT', 'SIGNPOST_ADDRESS']);
});

test('a wrong value is named by its setting, and the value itself is never echoed', () => {
  const read = readCourierConfig({
    DATABASE_URL: 'mysql://courier:hunter2-the-password@db.example/courier',
    POLYGON_RPC_URL: 'http://node.example/provider-key-abc',
    SIGNPOST_ADDRESS: '0x1234',
    BETTING_ENTRY_ID: 'one',
    COURIER_ADDRESS: '0xabcd',
    COURIER_LOW_POL: 'three',
    PORT: '70000',
  });
  assert.ok(!read.ok);
  const text = read.problems.join('\n');
  for (const setting of ['DATABASE_URL', 'POLYGON_RPC_URL', 'SIGNPOST_ADDRESS', 'BETTING_ENTRY_ID', 'COURIER_ADDRESS', 'COURIER_LOW_POL', 'PORT']) {
    assert.equal(read.problems.filter((p) => p.startsWith(setting)).length, 1, `one problem for ${setting}: ${text}`);
  }
  for (const secret of ['hunter2-the-password', 'provider-key-abc', 'db.example', 'node.example', '0x1234', 'one', '0xabcd', 'three', '70000']) {
    assert.ok(!text.includes(secret), `the value ${secret} was echoed: ${text}`);
  }
});

test('the node: https anywhere, plain http only to this machine', () => {
  assert.ok(readCourierConfig({ ...GOOD, POLYGON_RPC_URL: 'http://127.0.0.1:8545' }).ok);
  assert.ok(readCourierConfig({ ...GOOD, POLYGON_RPC_URL: 'http://localhost:8545' }).ok);
  assert.ok(!readCourierConfig({ ...GOOD, POLYGON_RPC_URL: 'http://10.0.0.5:8545' }).ok);
  assert.ok(!readCourierConfig({ ...GOOD, POLYGON_RPC_URL: 'ws://127.0.0.1:8545' }).ok);
});

test('the low-wallet mark and the authority file are read when set', () => {
  const read = readCourierConfig({ ...GOOD, COURIER_LOW_POL: '2.5', DATABASE_CA_FILE: '/tmp/authority.pem' });
  assert.ok(read.ok);
  assert.equal(read.config.lowPol, 2.5);
  assert.equal(read.config.databaseCaFile, '/tmp/authority.pem');
  assert.ok(!readCourierConfig({ ...GOOD, COURIER_LOW_POL: '-1' }).ok);
  assert.ok(readCourierConfig({ ...GOOD, COURIER_LOW_POL: '0' }).ok);
});

/** The n-th of a run of made-up addresses: the number itself, written as an address. */
const madeUp = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;

test('the accounts the door takes orders from: the word any, or a list of 1 to 64 addresses, kept in lower case whatever case each is written in; spaces around an entry are not part of it', () => {
  const accounts = (value: string) => {
    const read = readCourierConfig({ ...GOOD, DOOR_ACCOUNTS: value });
    assert.ok(read.ok, read.ok ? '' : read.problems.join('; '));
    return read.config.doorAccounts;
  };
  const [a, b] = [GOOD.COURIER_ADDRESS, GOOD.SIGNPOST_ADDRESS];
  const both = new Set([a.toLowerCase(), b.toLowerCase()]);
  assert.equal(accounts('any'), 'any');
  assert.deepEqual(accounts(a), new Set([a.toLowerCase()]));
  assert.deepEqual(accounts(`${a},${b}`), both);
  assert.deepEqual(accounts(` ${a.toLowerCase()} ,  ${b} `), both);
  const most = Array.from({ length: 64 }, (_, i) => madeUp(i + 1));
  assert.deepEqual(accounts(most.join(',')), new Set(most));
});

test('a wrong list of accounts refuses the start, named by its setting in one fixed sentence that echoes no entry', () => {
  const [a, b] = [GOOD.COURIER_ADDRESS, GOOD.SIGNPOST_ADDRESS];
  const notAList = 'DOOR_ACCOUNTS must be any, or a list of addresses separated by commas';
  const anyBeside = 'DOOR_ACCOUNTS holds any beside another entry: it must be any alone, or a list of addresses';
  const twice = 'DOOR_ACCOUNTS lists an address twice';
  const refused: Array<[string, string, string]> = [
    ['a blank', ' ', 'DOOR_ACCOUNTS is not set'],
    ['another word', 'everyone', notAList],
    ['any in capitals', 'ANY', notAList],
    ['a short address', '0x1234', notAList],
    ['a wrong checksum', a.replace('0x15d', '0x15D'), notAList],
    ['a comma at the end', `${a},`, notAList],
    ['an empty entry', `${a},,${b}`, notAList],
    ['any before an address', `any,${a}`, anyBeside],
    ['any after an address', `${a}, any`, anyBeside],
    ['an address twice', `${a},${b},${a}`, twice],
    ['an address twice, in two cases', `${a},${a.toLowerCase()}`, twice],
    ['65 addresses', Array.from({ length: 65 }, (_, i) => madeUp(i + 1)).join(','), 'DOOR_ACCOUNTS lists more than 64 addresses'],
  ];
  for (const [what, value, problem] of refused) {
    const read = readCourierConfig({ ...GOOD, DOOR_ACCOUNTS: value });
    assert.ok(!read.ok, what);
    assert.deepEqual(read.problems, [problem], what);
  }
});

test('the port is a whole number up to 65535, 0 for any free port', () => {
  assert.ok(readCourierConfig({ ...GOOD, PORT: '0' }).ok);
  assert.ok(readCourierConfig({ ...GOOD, PORT: '65535' }).ok);
  assert.ok(!readCourierConfig({ ...GOOD, PORT: '65536' }).ok);
  assert.ok(!readCourierConfig({ ...GOOD, PORT: '-1' }).ok);
  assert.ok(!readCourierConfig({ ...GOOD, PORT: '80a' }).ok);
});

test('the transaction the node check traces: a hash of 64 hex characters, read in lower case; anything else is named by its setting, and never echoed', () => {
  const good = `0x${'Ab'.repeat(32)}`;
  const read = readCourierConfig({ ...GOOD, TRACE_CHECK_TRANSACTION: good });
  assert.ok(read.ok);
  assert.equal(read.ok ? read.config.traceCheckTransaction : null, good.toLowerCase());
  const unset = readCourierConfig(GOOD);
  assert.ok(unset.ok && unset.config.traceCheckTransaction === undefined, 'not set: none named');
  for (const bad of ['0x1234', `0x${'g'.repeat(64)}`, 'ab'.repeat(32), `0x${'a'.repeat(65)}`]) {
    const r = readCourierConfig({ ...GOOD, TRACE_CHECK_TRANSACTION: bad });
    assert.ok(!r.ok, bad);
    if (!r.ok) {
      assert.deepEqual(r.problems, ['TRACE_CHECK_TRANSACTION must be a transaction hash: 0x and 64 hex characters']);
      assert.ok(!r.problems.join(' ').includes(bad), 'the value itself is never echoed');
    }
  }
});

test('the entry number is a whole number', () => {
  assert.ok(readCourierConfig({ ...GOOD, BETTING_ENTRY_ID: '0' }).ok);
  assert.ok(!readCourierConfig({ ...GOOD, BETTING_ENTRY_ID: '-1' }).ok);
  assert.ok(!readCourierConfig({ ...GOOD, BETTING_ENTRY_ID: '1.5' }).ok);
  assert.ok(!readCourierConfig({ ...GOOD, BETTING_ENTRY_ID: '0x1' }).ok);
});
