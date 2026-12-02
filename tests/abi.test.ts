import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keccak256, toBytes, type Abi, type AbiEvent, type AbiFunction, type AbiParameter } from 'viem';
import { COIN_ABI, CORE_ABI, CROSS_EVENTS_ABI, GAMES_ABI, MARKETS_ABI, MATCHING_ABI, MODULE_TYPES, MULTICALL_ABI, POSITIONS_ABI, RELAY_ABI, SIGNPOST_ABI } from '../courier/chain/abi';
import { DECODED_ERRORS } from '../courier/check/decode';
import { artifact } from './support/rig';

// The courier's written-out interface against the contracts' build at the
// pinned commit: every function the courier calls is in the artifact's ABI
// with the same inputs and outputs, and every error the bet's check decodes is
// in it by its name and its arguments, so a pin that moves the interface turns
// this red and not a live call.

function typeOf(p: AbiParameter): string {
  const components = 'components' in p && p.components ? `(${p.components.map(typeOf).join(',')})` : '';
  return components === '' ? p.type : p.type.replace(/^tuple/, components);
}

/** A read (view or pure) or a write (nonpayable or payable): what a caller depends on; the finer word is the compiler's. */
const kind = (f: AbiFunction) => (f.stateMutability === 'view' || f.stateMutability === 'pure' ? 'read' : 'write');

/** The functions, by their signature, to their outputs and kind; and the errors, by their signature (`error` and the name and argument types). */
function signatures(abi: Abi): Map<string, string> {
  const out = new Map<string, string>();
  for (const entry of abi) {
    if (entry.type === 'function') {
      const f = entry as AbiFunction;
      out.set(`${f.name}(${f.inputs.map(typeOf).join(',')})`, `${f.outputs.map(typeOf).join(',')}|${kind(f)}`);
    } else if (entry.type === 'error') {
      const e = entry as { name: string; inputs: readonly AbiParameter[] };
      out.set(`error ${e.name}(${e.inputs.map(typeOf).join(',')})`, 'error');
    }
  }
  return out;
}

function assertSubset(ours: Abi, theirs: Abi, what: string): void {
  const have = signatures(theirs);
  for (const [sig, outputs] of signatures(ours)) {
    assert.ok(have.has(sig), `${what}: ${sig} is not in the build`);
    assert.equal(have.get(sig), outputs, `${what}: ${sig} answers otherwise in the build`);
  }
}

test('the signpost, as built', () => {
  assertSubset(SIGNPOST_ABI, artifact('OspexSignpost.sol', 'OspexSignpost').abi, 'the signpost');
});

test('the core, as built, and its six module types', () => {
  const built = artifact('OspexBetting.sol', 'OspexBetting').abi;
  assertSubset(CORE_ABI, built, 'the core');
  for (const name of ['MARKET_MODULE', 'POSITION_MODULE', 'MATCHING_MODULE', 'MONEYLINE_SCORER_MODULE', 'SPREAD_SCORER_MODULE', 'TOTAL_SCORER_MODULE']) {
    assert.ok(built.some((e) => e.type === 'function' && (e as AbiFunction).name === name), `the core has no ${name}`);
  }
  assert.deepEqual(Object.values(MODULE_TYPES), ['MARKET_MODULE', 'POSITION_MODULE', 'MATCHING_MODULE', 'MONEYLINE_SCORER_MODULE', 'SPREAD_SCORER_MODULE', 'TOTAL_SCORER_MODULE'].map((n) => keccak256(toBytes(n))));
});

test('the matching contract, as built', () => {
  assertSubset(MATCHING_ABI, artifact('OspexMatching.sol', 'OspexMatching').abi, 'the matching contract');
});

test('the relay, as built', () => {
  assertSubset(RELAY_ABI, artifact('OspexCourierRelay.sol', 'OspexCourierRelay').abi, 'the relay');
});

test('the games set, as built', () => {
  assertSubset(GAMES_ABI, artifact('OspexGames.sol', 'OspexGames').abi, 'the games set');
});

test('the coin, as a six-decimal ERC-20 is built', () => {
  assertSubset(COIN_ABI, artifact('CoinFixtures.sol', 'TestCoin').abi, 'the coin');
});

test('the multicall contract, as forge-std declares it', () => {
  assertSubset(MULTICALL_ABI, artifact('IMulticall3.sol', 'IMulticall3').abi, 'the multicall contract');
});

test('the positions contract, as built: its reads of a position, of what is held and of a fill\'s preview, and its refusals of a Cross', () => {
  assertSubset(POSITIONS_ABI, artifact('OspexPositions.sol', 'OspexPositions').abi, 'the positions contract');
});

test('the markets contract, as built: a market\'s id, its count and its record, and the close gate\'s four refusals', () => {
  assertSubset(MARKETS_ABI, artifact('OspexMarkets.sol', 'OspexMarkets').abi, 'the markets contract');
});

test('every error the bet\'s check decodes is in the courier\'s interface, and so in the build, by its name and its arguments', () => {
  const sources: Record<keyof typeof DECODED_ERRORS, { abi: Abi; built: Abi }> = {
    matching: { abi: MATCHING_ABI, built: artifact('OspexMatching.sol', 'OspexMatching').abi },
    positions: { abi: POSITIONS_ABI, built: artifact('OspexPositions.sol', 'OspexPositions').abi },
    markets: { abi: MARKETS_ABI, built: artifact('OspexMarkets.sol', 'OspexMarkets').abi },
    relay: { abi: RELAY_ABI, built: artifact('OspexCourierRelay.sol', 'OspexCourierRelay').abi },
  };
  let named = 0;
  for (const [where, names] of Object.entries(DECODED_ERRORS) as Array<[keyof typeof DECODED_ERRORS, readonly string[]]>) {
    const ours = [...signatures(sources[where].abi).keys()].filter((k) => k.startsWith('error '));
    const built = new Set([...signatures(sources[where].built).keys()].filter((k) => k.startsWith('error ')));
    for (const name of names) {
      const sig = ours.find((k) => k.startsWith(`error ${name}(`));
      assert.ok(sig !== undefined, `the decoder names ${name}, which the courier's ${where} interface does not hold`);
      assert.ok(built.has(sig), `${where}: ${sig} is not in the build`);
      named++;
    }
  }
  assert.equal(named, 29, 'the decoder names twenty-nine errors: the matching contract\'s twenty-one, the positions contract\'s three, the close gate\'s four and the relay\'s one');
});

// The events of a Cross's receipt, as the courier decodes them, against the module that emits each one. An indexed
// flag decides whether a value is read from a topic or from the data, so a flag that differs reads a wrong value
// without any error; each event is its own test, so a red names it. The courier's list is written with parseAbi,
// which leaves out `indexed` on a value that is not indexed and `anonymous` on the event; the build writes both as
// false, so ours are read as false where they are absent.

const EMITTERS: Record<string, { file: string; name: string }> = {
  OrderMatched: { file: 'OspexMatching.sol', name: 'OspexMatching' },
  OrderSkipped: { file: 'OspexMatching.sol', name: 'OspexMatching' },
  Crossed: { file: 'OspexMatching.sol', name: 'OspexMatching' },
  PositionFilled: { file: 'OspexPositions.sol', name: 'OspexPositions' },
  HeldChanged: { file: 'OspexPositions.sol', name: 'OspexPositions' },
  PayBackRefused: { file: 'OspexPositions.sol', name: 'OspexPositions' },
  MarketCreated: { file: 'OspexMarkets.sol', name: 'OspexMarkets' },
};

const inputsOf = (event: AbiEvent) => event.inputs.map(({ name, type, indexed }) => ({ name, type, indexed: indexed ?? false }));

function eventNamed(abi: Abi, name: string): AbiEvent | undefined {
  return abi.find((e): e is AbiEvent => e.type === 'event' && e.name === name);
}

test('the courier reads seven events, and each one has its emitter in this file', () => {
  const ours = CROSS_EVENTS_ABI.map((e) => e.name).sort();
  assert.deepEqual(ours, Object.keys(EMITTERS).sort());
});

for (const [name, emitter] of Object.entries(EMITTERS)) {
  test(`the event ${name}, as the courier reads it, is the build's: its name, its inputs and their indexed flags`, () => {
    const ours = eventNamed(CROSS_EVENTS_ABI as Abi, name);
    const theirs = eventNamed(artifact(emitter.file, emitter.name).abi, name);
    assert.ok(ours !== undefined, `the courier's interface has no event ${name}`);
    assert.ok(theirs !== undefined, `${emitter.name}'s build has no event ${name}`);
    assert.deepEqual(inputsOf(ours), inputsOf(theirs), name);
    assert.equal(ours.anonymous ?? false, false, `${name}: the courier's is not anonymous`);
    assert.equal(theirs.anonymous, false, `${name}: the build's is not anonymous`);
  });
}
