import { readFile } from 'node:fs/promises';
import { decodeFunctionData, encodeFunctionData, getAddress, isAddress, keccak256, toHex, type Address, type Hex } from 'viem';
import { isAcceptableRpcUrl } from '../config';
import { marketKey } from '../orders/order';
import type { Conditions } from '../records/conditions';
import { databaseAuthority, openPool } from '../records/store';
import { decisionAt } from '../send/chain';
import { searchNonce } from '../send/outcome';
import { RELAY_ABI, RELAY_SENDER_SLOT } from './abi';
import { checkNode } from './node';
import { readPositions, readQuotes } from './reads';
import {
  ANSWER_CAP_BYTES,
  byHash,
  callAt,
  chainId as readChainId,
  createJsonRpc,
  describeNodeFailure,
  ExecutionReverted,
  headerByTag,
  multicallAt,
  NodeFailure,
  receiptOf,
  StateMismatch,
  traceOf,
  transactionCountAt,
  transactionOf,
  type BlockRef,
  type Header,
  type JsonRpc,
  type StateOverride,
} from './rpc';
import { readSet, SetRefused, type BettingSet } from './set';
import { createChainReader, type ChainReader } from './snapshot';

// `yarn measure:node`: what the courier's node answers, measured. It reads the
// chain only: no key, no signature, no transaction. Every answer is read
// through the courier's own capped reader, at a larger bound of its own, so an
// answer larger than this build's cap is still measured; one larger than that
// bound is censored, and recorded as a lower bound only. Every attempt is
// counted before it is sent, and the 2,201st is never sent. The record holds
// heights, hashes, sizes and counts: no URL, no setting's value but the public
// addresses and the entry, no node's error text and no answer's text. It reads
// in twelve rows, in the order measureNode's comments number them.

export type Kind = 'full block' | 'receipt' | 'transaction' | 'trace' | 'header' | 'read B' | 'read C' | 'check' | 'cross';
export type Seen = 'ok' | `failed: ${string}` | 'mismatched';

export interface MeasureRecord {
  command: 'measure:node';
  startedAt: string;
  endedAt: string;
  build: { commit: string; answerCapBytes: number };
  chainId: string | null;
  set: { entry: string; relay: Address; deployBlock: string } | null;
  sender: { address: Address; role: 'stand-in' | 'courier'; countAtLatest: string | null };
  requests: { total: number; bound: 2200; stoppedAtBound: boolean; byMethod: Record<string, number> };
  envelopes: Record<string, { result: number; error: number; both: number; neither: number }>;
  measurement: { complete: boolean; scope: string[]; excluded: string[]; missing: string[]; censored: { method: string; at: string | null; moreThanBytes: number }[] };
  largest: {
    byKind: Record<Kind, { bytes: number; at: string | null; source: 'live' | 'rig' } | null>;
    byMethod: Record<string, { bytes: number; at: string | null }>;
    M: { bytes: number; kind: Kind; at: string | null } | null;
  };
  cap: { formula: 'max(4 MiB, ceil(2 × M / 1 MiB) × 1 MiB)'; bytes: number | null; thisBuild: number; over: { kind: Kind; method: string; at: string | null; bytes: number }[] };
  heights: {
    label: string;
    number: string;
    byNumber: Seen;
    byHash: Seen;
    stateAtHash: Seen;
    fullBlock: { bytes: number; transactions: number } | null;
    byHashMatched: { transactions: number; receipts: number; mismatched: number };
  }[];
  nonce: {
    standIn: 'no used nonce' | null;
    searched: {
      nonce: string;
      F: { number: string; hash: Hex };
      countAtF: string;
      unusedAt: { number: string; hash: Hex; label: 'saved anchor' | 'deploy block, a stand-in'; countAt: string } | null;
      found: { number: string; hash: Hex; tx: Hex; canonical: boolean } | null;
      verdict: string;
    }[];
  };
  savedHeights: {
    read: boolean;
    complete: boolean;
    required: number | null;
    examined: number | null;
    omitted: number | null;
    snapshot: string | null;
    /** Where the database was read: each anchor that did not hold, with the saved records that need it. */
    faults?: Array<{ what: string; requiredBy: string[]; why: string }>;
  };
  interval: { headers: number; meanSeconds: number; least: number; most: number } | null;
  finality: { polls: number; lagBlocks: { least: number; most: number; mean: number }; headWasFinal: number; countAtOneHash: { hash: Hex; agreed: number; differed: number } } | null;
  probe: { tries: number; forThatBlock: number; forAnother: number; refused: number } | null;
  cross: {
    at: 'latest' | '50 back' | 'replay anchor';
    anchor: { number: string; hash: Hex };
    fixture: 'replay' | 'early-refusal probe';
    provenance: string;
    override: 'none' | 'relay sender set';
    reached: 'executable' | 'early refusal' | 'unavailable';
    call: string;
    estimate: string;
  }[];
  trace: { tried: boolean; ok: boolean | null; informational: true };
  readiness: 'qualified' | 'unresolved';
  unresolved: string[];
}

export const KINDS: readonly Kind[] = ['full block', 'receipt', 'transaction', 'trace', 'header', 'read B', 'read C', 'check', 'cross'];

/** The most attempts one run sends: the 2,201st is never sent. */
export const MEASURE_BOUND = 2_200;

/** The diagnostic's own bound on one answer, decoded: 64 MiB. An answer past it is censored, never measured. */
export const DIAGNOSTIC_CAP_BYTES = 67_108_864;

const MIB = 1_048_576;

/** What the run reads, and when: fixed, so every run reads the same inventory. */
export const SCHEDULE = {
  /** Headers by number from the latest back, after the latest by its tag. */
  headers: 1_000,
  /** The ladder's heights below the latest; with the latest, the finalized and the set's deploy block, eight. */
  ladder: [
    ['50 back', 50n],
    ['1,000 back', 1_000n],
    ['10,000 back', 10_000n],
    ['100,000 back', 100_000n],
    ['302,400 back', 302_400n],
  ] as ReadonlyArray<readonly [string, bigint]>,
  /** The lag to the final block: a poll every 10 s for 10 minutes; the sender's count at one hash every third poll. */
  lagPolls: 60,
  lagEveryMs: 10_000,
  countEveryPolls: 3,
  /** The probe: a fresh latest header, then the state at its hash, this many times. */
  probeTries: 300,
  /** The newest used nonces of the sender searched for, at most. */
  noncesSearched: 3,
  /** Read B: two calls of 100 quotes; read C: one call over 201 accounts (BOUNDS.quotesExamined, and the bettor). */
  readBCalls: 2,
  readBQuotes: 100,
  readCAccounts: 201,
} as const;

/**
 * The rig's figures, beside the live ones and never in their place: the largest read B and read C the pre-check's
 * test builds at the bounds, and the largest answer to a Cross's call or estimate on the rig (tests/measure.test.ts),
 * at the Foundry version the workflows pin, since another version words a refusal at another length.
 * The rig's Cross figure must be below M, and so must its read C figure where no market exists on the set, so that
 * read C's live answer is partial; if one is not, the sizing is not complete.
 */
export const RIG_SIZES = { readB: 340_327, readC: 271_847, cross: 249 } as const;

/** The cap from the largest answer measured: twice it, rounded up to a whole MiB, and never under 4 MiB. */
export function capFrom(M: number): number {
  return Math.max(4 * MIB, Math.ceil((2 * M) / MIB) * MIB);
}

// ──────────────────────────── the settings ────────────────────────────

/** A Cross payload a reader may name for the executable path: public, already authorized, with its state anchor. */
export interface Replay {
  provenance: string;
  sender: Address;
  anchor: { number: bigint; hash: Hex };
  data: Hex;
}

export interface MeasureSettings {
  rpcUrl: string;
  signpost: Address;
  entry: bigint;
  sender: Address;
  role: 'stand-in' | 'courier';
  traceTransaction: Hex | null;
  replayFile: string | null;
  database: { url: string; caFile: string | undefined } | null;
}

/** Every setting the command reads, and no other. */
export const MEASURE_SETTINGS = [
  'POLYGON_RPC_URL',
  'SIGNPOST_ADDRESS',
  'BETTING_ENTRY_ID',
  'COURIER_ADDRESS',
  'COURIER_ADDRESS_ROLE',
  'TRACE_CHECK_TRANSACTION',
  'CROSS_REPLAY_FILE',
  'DATABASE_URL',
  'DATABASE_CA_FILE',
] as const;

const HASH = /^0x[0-9a-fA-F]{64}$/;
const QUANTITY = /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/;
const DATA = /^0x(?:[0-9a-fA-F]{2})*$/;

/**
 * The settings, each checked before any request: a missing or invalid one is named by its name, never its value. The
 * database's two are read only where DATABASE_URL is set.
 */
export function readMeasureSettings(env: Record<string, string | undefined>): { settings: MeasureSettings } | { refused: string[] } {
  const refused: string[] = [];
  const value = (name: (typeof MEASURE_SETTINGS)[number]) => (env[name] ?? '').trim();
  const notSet = (name: string) => refused.push(`measure:node: settings: ${name} is not set`);
  const invalid = (name: string) => refused.push(`measure:node: settings: ${name} is invalid`);
  const rpcUrl = value('POLYGON_RPC_URL');
  if (rpcUrl === '') notSet('POLYGON_RPC_URL');
  else if (!isAcceptableRpcUrl(rpcUrl)) invalid('POLYGON_RPC_URL');
  const signpost = value('SIGNPOST_ADDRESS');
  if (signpost === '') notSet('SIGNPOST_ADDRESS');
  else if (!isAddress(signpost)) invalid('SIGNPOST_ADDRESS');
  const entry = value('BETTING_ENTRY_ID');
  if (entry === '') notSet('BETTING_ENTRY_ID');
  else if (!/^[0-9]{1,18}$/.test(entry)) invalid('BETTING_ENTRY_ID');
  const sender = value('COURIER_ADDRESS');
  if (sender === '') notSet('COURIER_ADDRESS');
  else if (!isAddress(sender)) invalid('COURIER_ADDRESS');
  const role = value('COURIER_ADDRESS_ROLE');
  if (role === '') notSet('COURIER_ADDRESS_ROLE');
  else if (role !== 'stand-in' && role !== 'courier') invalid('COURIER_ADDRESS_ROLE');
  const trace = value('TRACE_CHECK_TRANSACTION');
  if (trace !== '' && !HASH.test(trace)) invalid('TRACE_CHECK_TRANSACTION');
  const replayFile = value('CROSS_REPLAY_FILE');
  const databaseUrl = value('DATABASE_URL');
  if (databaseUrl !== '') {
    let url: URL | null = null;
    try {
      url = new URL(databaseUrl);
    } catch {
      url = null;
    }
    if (url === null || (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:')) invalid('DATABASE_URL');
  }
  if (refused.length > 0) return { refused };
  const caFile = value('DATABASE_CA_FILE');
  return {
    settings: {
      rpcUrl,
      signpost: getAddress(signpost),
      entry: BigInt(entry),
      sender: getAddress(sender),
      role: role as 'stand-in' | 'courier',
      traceTransaction: trace === '' ? null : (trace.toLowerCase() as Hex),
      replayFile: replayFile === '' ? null : replayFile,
      database: databaseUrl === '' ? null : { url: databaseUrl, caFile: caFile === '' ? undefined : caFile },
    },
  };
}

/**
 * Whether call data is the relay's `cross` and nothing else: its selector the function's, and its arguments whole, so
 * that they decode and encode again to the same bytes. Another of the relay's functions, or a Cross whose arguments
 * are cut, padded or malformed, is not.
 */
export function isWholeCross(data: Hex): boolean {
  try {
    const decoded = decodeFunctionData({ abi: RELAY_ABI, data });
    return decoded.functionName === 'cross' && encodeFunctionData({ abi: RELAY_ABI, functionName: 'cross', args: decoded.args }).toLowerCase() === data.toLowerCase();
  } catch {
    return false;
  }
}

/**
 * The file CROSS_REPLAY_FILE names: `{ "provenance", "sender", "anchor": { "number", "hash" }, "data" }`, the
 * Cross's call data whole. Null where it cannot be read or is not that shape, or where its data is not the relay's
 * `cross` whole; nothing of its text is printed, and the node is asked nothing.
 */
export async function loadReplay(path: string): Promise<Replay | null> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
  const r = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : null;
  const anchor = r !== null && typeof r.anchor === 'object' && r.anchor !== null ? (r.anchor as Record<string, unknown>) : null;
  if (r === null || anchor === null) return null;
  if (typeof r.provenance !== 'string' || r.provenance.trim() === '' || typeof r.sender !== 'string' || !isAddress(r.sender)) return null;
  if (typeof anchor.number !== 'string' || !/^[0-9]{1,20}$/.test(anchor.number) || typeof anchor.hash !== 'string' || !HASH.test(anchor.hash)) return null;
  if (typeof r.data !== 'string' || !DATA.test(r.data) || r.data.length < 10 || !isWholeCross(r.data as Hex)) return null;
  return { provenance: r.provenance.trim(), sender: getAddress(r.sender), anchor: { number: BigInt(anchor.number), hash: anchor.hash.toLowerCase() as Hex }, data: r.data.toLowerCase() as Hex };
}

// ──────────────────────────── the count of attempts ────────────────────────────

export class BoundReached extends Error {
  constructor() {
    super(`the bound of ${MEASURE_BOUND} requests is reached`);
    this.name = 'BoundReached';
  }
}

/** Every attempt, counted at one boundary before it is sent: the 2,201st throws, and is never sent. */
export function requestCounter(): { before: (method: string) => void; total(): number; byMethod(): Record<string, number>; reached(): boolean } {
  let total = 0;
  let reached = false;
  const byMethod: Record<string, number> = {};
  return {
    before(method) {
      if (total >= MEASURE_BOUND) {
        reached = true;
        throw new BoundReached();
      }
      total += 1;
      byMethod[method] = (byMethod[method] ?? 0) + 1;
    },
    total: () => total,
    byMethod: () => ({ ...byMethod }),
    reached: () => reached,
  };
}

// ──────────────────────────── the saved heights ────────────────────────────

/**
 * Every column and JSON path the saved anchors are read from: what reconciliation of a pending Cross and of the key's
 * used nonces still reads. Each lane's watermark, a final block named by number and hash. Every Cross not yet at an
 * outcome: its block H (its amounts are in use until its outcome), its transaction by hash, the receipt's block, the
 * final block its last look read, the transaction that took its nonce, and the final block at which its pre-check
 * found the nonce unused (the search's anchor). And every Cross of a lane's key at or above the lane's watermark,
 * whatever its state: the block that explains its nonce (courier/send/checks.ts, explainingBlock), and the
 * transaction in it.
 */
export const SAVED_ANCHOR_READS = [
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
] as const;

/** The states whose Cross is not yet at an outcome: every anchor of theirs is read. */
export const OPEN_CROSS_STATES = ['signed', 'handing off', 'sent', 'pending', 'unknown'] as const;

const SAVED_LANES_SQL = `SELECT sender, verified_nonce_to::text AS nonce_to, verified_block_number::text AS w_number, verified_block_hash AS w_hash
  FROM lanes ORDER BY lanes.sender`;

const SAVED_CROSSES_SQL = `SELECT c.bet_hash, c.state, c.sender, c.nonce::text AS nonce, c.block_number::text AS h_number, c.block_hash AS h_hash, c.tx_hash,
  c.receipt_block_number::text AS receipt_number, c.receipt_block_hash AS receipt_hash,
  c.final_block_number::text AS final_number, c.final_block_hash AS final_hash, c.replaced_by, c.replaced_by_ours,
  c.recorded -> 'replacedByBlock' ->> 'number' AS replaced_number, c.recorded -> 'replacedByBlock' ->> 'hash' AS replaced_hash,
  c.checked -> 'send' -> 'nonce' -> 'final' ->> 'number' AS anchor_number,
  c.checked -> 'send' -> 'nonce' -> 'final' ->> 'hash' AS anchor_hash
  FROM crosses c LEFT JOIN lanes l ON l.sender = c.sender
  WHERE c.state = ANY($1::text[]) OR c.nonce >= l.verified_nonce_to
  ORDER BY c.bet_hash`;

/** A saved block reconciliation reads, and each saved record that needs it. */
export interface SavedAnchor {
  number: bigint;
  hash: Hex;
  requiredBy: string[];
}

/** A saved transaction reconciliation reads by hash, the block its record names for it where one does, and each saved record that needs it. */
export interface SavedTransaction {
  hash: Hex;
  block: { number: bigint; hash: Hex } | null;
  requiredBy: string[];
}

/** An expired unmined Cross at or above its lane's watermark, which reconciliation reads again where its nonce is used at the final block. */
export interface SavedExpired {
  sender: Address;
  nonce: bigint;
  tx: Hex;
  requiredBy: string[];
}

/** A saved anchor that did not hold, or two saved records that disagree, with the saved records that need it. */
export interface SavedFault {
  what: string;
  requiredBy: string[];
  why: string;
}

export interface SavedAnchors {
  heights: SavedAnchor[];
  transactions: SavedTransaction[];
  expired: SavedExpired[];
  /** One hash saved at more than one number, or one transaction saved in more than one block: never one anchor. */
  conflicts: SavedFault[];
  snapshot: string;
}

/**
 * The anchors in the rows one snapshot read, each with the saved records that need it: each lane's watermark; every
 * anchor and transaction of a Cross not yet at an outcome; for a Cross at or above its lane's watermark that is at one,
 * the block that explains its nonce and the transaction in it; and an expired unmined Cross at or above it, whose
 * receipt reconciliation reads again where its nonce is used. A Cross not sent, or replaced by another of the
 * courier's own, needs none; nor does one below the watermark. Only one number and hash, or one transaction and its
 * whole block, saved alike, is one anchor; records that disagree are a conflict.
 */
export function savedInventory(lanes: ReadonlyArray<Record<string, unknown>>, crosses: ReadonlyArray<Record<string, unknown>>, snapshot: string): SavedAnchors {
  const heights = new Map<string, SavedAnchor>();
  const transactions = new Map<string, SavedTransaction>();
  const expired: SavedExpired[] = [];
  const named = (n: unknown, h: unknown): { number: bigint; hash: Hex } | null =>
    typeof n === 'string' && /^[0-9]+$/.test(n) && typeof h === 'string' && HASH.test(h) ? { number: BigInt(n), hash: h.toLowerCase() as Hex } : null;
  const height = (b: { number: bigint; hash: Hex } | null, by: string) => {
    if (b === null) return;
    const key = `${b.number} ${b.hash}`;
    const seen = heights.get(key) ?? { ...b, requiredBy: [] };
    seen.requiredBy.push(by);
    heights.set(key, seen);
  };
  const transaction = (t: unknown, block: { number: bigint; hash: Hex } | null, by: string) => {
    if (typeof t !== 'string' || !HASH.test(t)) return;
    const key = `${t.toLowerCase()} ${block === null ? 'no block' : `${block.number} ${block.hash}`}`;
    const seen = transactions.get(key) ?? { hash: t.toLowerCase() as Hex, block, requiredBy: [] };
    seen.requiredBy.push(by);
    transactions.set(key, seen);
  };
  for (const l of lanes) height(named(l.w_number, l.w_hash), `lane ${String(l.sender)}: its watermark`);
  for (const c of crosses) {
    const by = `Cross ${String(c.bet_hash)}`;
    const receipt = named(c.receipt_number, c.receipt_hash);
    const replacedAt = named(c.replaced_number, c.replaced_hash);
    if ((OPEN_CROSS_STATES as readonly unknown[]).includes(c.state)) {
      height(named(c.h_number, c.h_hash), `${by}: its block`);
      height(receipt, `${by}: its receipt's block`);
      height(named(c.final_number, c.final_hash), `${by}: the final block its last look read`);
      height(named(c.anchor_number, c.anchor_hash), `${by}: the search's anchor`);
      transaction(c.tx_hash, receipt, `${by}: its transaction`);
      transaction(c.replaced_by, replacedAt, `${by}: the transaction that took its nonce`);
    } else if ((c.state === 'confirmed' || c.state === 'reverted') && receipt !== null) {
      height(receipt, `${by}: its receipt's block, which explains its nonce`);
      transaction(c.tx_hash, receipt, `${by}: its transaction`);
    } else if (c.state === 'replaced' && c.replaced_by_ours === false && replacedAt !== null) {
      height(replacedAt, `${by}: the block that explains its nonce`);
      transaction(c.replaced_by, replacedAt, `${by}: the transaction that took its nonce`);
    } else if (c.state === 'expired unmined' && typeof c.tx_hash === 'string' && HASH.test(c.tx_hash) && typeof c.nonce === 'string' && /^[0-9]+$/.test(c.nonce) && typeof c.sender === 'string' && isAddress(c.sender)) {
      expired.push({ sender: c.sender as Address, nonce: BigInt(c.nonce), tx: c.tx_hash.toLowerCase() as Hex, requiredBy: [`${by}: its receipt, read again where its nonce is used`] });
    }
  }
  const conflicts: SavedFault[] = [];
  const atHash = new Map<string, SavedAnchor[]>();
  for (const h of heights.values()) atHash.set(h.hash, [...(atHash.get(h.hash) ?? []), h]);
  for (const [hash, at] of atHash) {
    if (at.length > 1) conflicts.push({ what: `block ${hash}`, requiredBy: at.flatMap((h) => h.requiredBy), why: `saved at more than one number: ${at.map((h) => h.number).join(', ')}` });
  }
  const inBlocks = new Map<string, SavedTransaction[]>();
  for (const t of transactions.values()) if (t.block !== null) inBlocks.set(t.hash, [...(inBlocks.get(t.hash) ?? []), t]);
  for (const [hash, at] of inBlocks) {
    if (at.length > 1) conflicts.push({ what: `transaction ${hash}`, requiredBy: at.flatMap((t) => t.requiredBy), why: `saved in more than one block: ${at.map((t) => `${t.block?.number} ${t.block?.hash}`).join(', ')}` });
  }
  return { heights: [...heights.values()], transactions: [...transactions.values()], expired, conflicts, snapshot };
}

/** The anchors, in one read-only snapshot of the database: every lane and every Cross that bears on them, never a newest few. */
export async function readSavedAnchors(database: { url: string; caFile: string | undefined }): Promise<SavedAnchors> {
  const authority = databaseAuthority(new URL(database.url), database.caFile);
  const pool = openPool(database.url, authority?.pem ?? null, 1);
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const snapshot = (await client.query<{ s: string }>('SELECT pg_current_snapshot()::text AS s')).rows[0]?.s ?? '';
    const lanes = (await client.query<Record<string, unknown>>(SAVED_LANES_SQL)).rows;
    const crosses = (await client.query<Record<string, unknown>>(SAVED_CROSSES_SQL, [[...OPEN_CROSS_STATES]])).rows;
    await client.query('COMMIT');
    return savedInventory(lanes, crosses, snapshot);
  } finally {
    client.release();
    await pool.end();
  }
}

/**
 * Why a saved transaction does not hold together on the node, or null where it does: the transaction by its hash and
 * its receipt, each of that hash and naming one block; the block its record names, where one does; and the chain's
 * block at that number, which `canonical` reads, being that block, answered at that number.
 */
export async function savedTransactionFault(rpc: JsonRpc, t: SavedTransaction, canonical: (number: bigint) => Promise<{ number: bigint; hash: Hex } | null>): Promise<string | null> {
  const tx = await transactionOf(rpc, t.hash);
  if (tx === null) return 'no transaction of its hash';
  if (tx.hash.toLowerCase() !== t.hash.toLowerCase()) return 'the transaction answered has another hash';
  if (tx.block === null) return 'its transaction is in no block';
  const receipt = await receiptOf(rpc, t.hash);
  if (receipt === null) return 'no receipt of its hash';
  if (receipt.transactionHash.toLowerCase() !== t.hash.toLowerCase()) return 'the receipt answered is of another transaction';
  if (receipt.blockNumber !== tx.block.number || receipt.blockHash.toLowerCase() !== tx.block.hash.toLowerCase()) return 'its transaction and its receipt name different blocks';
  if (t.block !== null && (t.block.number !== receipt.blockNumber || t.block.hash.toLowerCase() !== receipt.blockHash.toLowerCase())) return 'its receipt is not in the block its record names';
  const atNumber = await canonical(receipt.blockNumber);
  if (atNumber === null || atNumber.number !== receipt.blockNumber || atNumber.hash.toLowerCase() !== receipt.blockHash.toLowerCase()) return "its receipt's block is not the chain's block at its number";
  return null;
}

/**
 * Why an expired unmined Cross does not hold together on the node as reconciliation reads it again, or null where it
 * does: where its nonce is below its sender's count at the final block F, its receipt by its hash, and where that
 * receipt is at or below F, the chain's block at the receipt's number being the receipt's block. No receipt, or one
 * above F, is no fault: reconciliation reads nothing more for it at F.
 */
async function expiredReadFault(rpc: JsonRpc, e: SavedExpired, countAtF: bigint, F: Header, canonical: (number: bigint) => Promise<{ number: bigint; hash: Hex } | null>): Promise<string | null> {
  if (e.nonce >= countAtF) return null;
  const receipt = await receiptOf(rpc, e.tx);
  if (receipt === null || receipt.blockNumber > F.number) return null;
  if (receipt.transactionHash.toLowerCase() !== e.tx) return 'the receipt answered is of another transaction';
  const atNumber = await canonical(receipt.blockNumber);
  if (atNumber === null || atNumber.number !== receipt.blockNumber || atNumber.hash.toLowerCase() !== receipt.blockHash.toLowerCase()) return "its receipt's block is not the chain's block at its number";
  return null;
}

// ──────────────────────────── the run ────────────────────────────

export interface MeasureOptions {
  /** The commit this build is, as the script reads it. */
  commit: string;
  replay: Replay | null;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** The tests' shallower ladder, for a rig that cannot hold 302,400 blocks; the command passes none, and runs SCHEDULE's. */
  ladder?: ReadonlyArray<readonly [string, bigint]>;
  /** The tests' own rig Cross figure, to show the guard refuse one not below M; the command passes none, and uses RIG_SIZES's. */
  rigCross?: number;
  /** The tests' own rig read C figure, to show the guard refuse one not below M; the command passes none, and uses RIG_SIZES's. */
  rigReadC?: number;
}

/** A block as the node answered it, beside its header: its size where the node gives one, and its transactions. */
interface RawBlock {
  header: Header;
  size: number | null;
  transactions: Array<{ hash: Hex; inputBytes: number; gas: bigint }>;
}

function parseBlock(raw: unknown, method: string, full: boolean): RawBlock {
  const b = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : null;
  const bad = (what: string) => new NodeFailure('malformed', method, null, what);
  if (b === null) throw bad('the block is not an object');
  const q = (v: unknown) => typeof v === 'string' && QUANTITY.test(v);
  const h = (v: unknown) => typeof v === 'string' && HASH.test(v);
  if (!q(b.number) || !h(b.hash) || !h(b.parentHash) || !q(b.timestamp)) throw bad('the block lacks a field the header needs');
  if (!Array.isArray(b.transactions)) throw bad('the block lacks its transactions');
  const transactions = (b.transactions as unknown[]).map((t) => {
    if (!full) {
      if (!h(t)) throw bad('a transaction hash does not decode');
      return { hash: (t as string).toLowerCase() as Hex, inputBytes: 0, gas: 0n };
    }
    const x = typeof t === 'object' && t !== null ? (t as Record<string, unknown>) : null;
    if (x === null || !h(x.hash) || typeof x.input !== 'string' || !DATA.test(x.input) || !q(x.gas)) throw bad('a transaction of the block does not decode');
    return { hash: (x.hash as string).toLowerCase() as Hex, inputBytes: (x.input.length - 2) / 2, gas: BigInt(x.gas as string) };
  });
  return {
    header: { number: BigInt(b.number as string), hash: (b.hash as string).toLowerCase() as Hex, parentHash: (b.parentHash as string).toLowerCase() as Hex, timestamp: BigInt(b.timestamp as string) },
    size: q(b.size) ? Number(BigInt(b.size as string)) : null,
    transactions,
  };
}

/** Nothing opened or cleared: the run's chain reader keeps no records. */
const NO_CONDITIONS: Conditions = {
  applyFailure: async () => ({ opened: false }),
  applySuccess: async () => ({ cleared: false }),
  raise: async () => ({ opened: false, line: 0 }),
  open_: async () => [],
};

/** A failure by its class and code, never the node's text. */
function failed(err: unknown): string {
  if (err instanceof SetRefused) return 'the set was refused';
  if (err instanceof StateMismatch) return 'state-mismatch';
  const d = describeNodeFailure(err);
  return `${d.kind}${d.code === null ? '' : ` (${d.code})`}`;
}

/** A fixture address from a fixed seed: an address no key is known for, never ours. */
const fixtureAddress = (label: string): Address => getAddress(`0x${keccak256(toHex(`measure:node fixture ${label}`)).slice(26)}`);
const fixtureHash = (label: string): Hex => keccak256(toHex(`measure:node fixture ${label}`));

/** The slot word of the relay's sender: twelve zero bytes and the address. */
const slotWord = (address: Address): Hex => `0x${'0'.repeat(24)}${address.slice(2).toLowerCase()}`;

/** The Cross's call data for the early-refusal probe: a fixture order taking one fixture quote, both signed with zeros. */
export function earlyRefusalCross(set: BettingSet, at: bigint): Hex {
  const order = (who: string, positionType: number) => ({
    account: fixtureAddress(who),
    gameId: 1n,
    scorer: set.spread,
    lineTicks: -5,
    positionType,
    oddsTick: 200,
    riskAmount: 1_000_000n,
    nonce: 1n,
    expiry: at + 3_600n,
    minFill: 1n,
  });
  const zero = `0x${'00'.repeat(65)}` as Hex;
  return encodeFunctionData({ abi: RELAY_ABI, functionName: 'cross', args: [{ order: order('bettor', 1), signature: zero }, [{ order: order('maker', 0), signature: zero }]] } as never);
}

export async function measureNode(settings: MeasureSettings, options: MeasureOptions): Promise<MeasureRecord> {
  const now = options.now ?? (() => new Date());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const counter = requestCounter();
  const envelopes: MeasureRecord['envelopes'] = {};
  const observations: Array<{ kind: Kind; method: string; bytes: number; at: string | null }> = [];
  const censored: MeasureRecord['measurement']['censored'] = [];
  const missing: string[] = [];
  const qualification: string[] = [];
  const scope: string[] = [];
  /** Whether read C's market read answered: null before row 11, false where no market exists on the set. */
  let readCLive: boolean | null = null;

  // Where each answer is from: the block a request names, by number or by a hash already read, or the head.
  const numberOfHash = new Map<string, string>();
  const blockOfTx = new Map<string, string>();
  let head: string | null = null;
  let forced: { kind: Kind; at: string | null } | null = null;
  const atOf = (ref: unknown): string | null => {
    if (typeof ref === 'string' && QUANTITY.test(ref) && ref.length <= 18) return BigInt(ref).toString();
    if (typeof ref === 'string' && HASH.test(ref)) return numberOfHash.get(ref.toLowerCase()) ?? head;
    if (typeof ref === 'object' && ref !== null && typeof (ref as { blockHash?: unknown }).blockHash === 'string') return numberOfHash.get(((ref as { blockHash: string }).blockHash).toLowerCase()) ?? head;
    return head;
  };
  const labelOf = (method: string, params: unknown[]): { kind: Kind; at: string | null } => {
    if (forced !== null) return forced;
    switch (method) {
      case 'eth_getBlockByNumber':
      case 'eth_getBlockByHash':
        return { kind: params[1] === true ? 'full block' : 'header', at: atOf(params[0]) };
      case 'eth_getTransactionByHash':
        return { kind: 'transaction', at: blockOfTx.get(String(params[0]).toLowerCase()) ?? head };
      case 'eth_getTransactionReceipt':
        return { kind: 'receipt', at: blockOfTx.get(String(params[0]).toLowerCase()) ?? head };
      case 'debug_traceTransaction':
        return { kind: 'trace', at: blockOfTx.get(String(params[0]).toLowerCase()) ?? head };
      default:
        return { kind: 'check', at: atOf(params.find((p) => typeof p === 'object' && p !== null && 'blockHash' in p) ?? null) };
    }
  };
  const rpc: JsonRpc = {
    // One client per request, so each answer is counted under the label of the request that asked for it.
    async request<T>(method: string, params: unknown[]): Promise<T> {
      const label = labelOf(method, params);
      const one = createJsonRpc(settings.rpcUrl, undefined, {
        answerCapBytes: DIAGNOSTIC_CAP_BYTES,
        beforeRequest: counter.before,
        onAnswer: ({ bytes, envelope }) => {
          const counts = (envelopes[method] ??= { result: 0, error: 0, both: 0, neither: 0 });
          counts[envelope] += 1;
          observations.push({ kind: method === 'debug_traceTransaction' ? 'trace' : label.kind, method, bytes, at: label.at });
        },
        onOversized: () => {
          censored.push({ method, at: label.at, moreThanBytes: DIAGNOSTIC_CAP_BYTES });
        },
      });
      return one.request<T>(method, params);
    },
    handOff: async () => {
      throw new Error('measure:node never hands a transaction off');
    },
  };
  /** The answers made inside `work` are of `kind`, at `at`. */
  async function as<T>(kind: Kind, at: string | null, work: () => Promise<T>): Promise<T> {
    const before = forced;
    forced = { kind, at };
    try {
      return await work();
    } finally {
      forced = before;
    }
  }
  /** After a step whose requests may have swallowed the bound's refusal (the start check judges its own failures), the run stops there. */
  const halted = () => {
    if (counter.reached()) throw new BoundReached();
  };
  const remember = (h: Header) => numberOfHash.set(h.hash.toLowerCase(), h.number.toString());
  async function block(ref: bigint | 'latest' | 'finalized', full: boolean): Promise<RawBlock | null> {
    const param = typeof ref === 'bigint' ? `0x${ref.toString(16)}` : ref;
    const raw = await rpc.request<unknown>('eth_getBlockByNumber', [param, full]);
    if (raw === null) return null;
    const b = parseBlock(raw, 'eth_getBlockByNumber', full);
    remember(b.header);
    // A tag names no number before the answer: the answer's own number is where it was from.
    if (typeof ref === 'string') {
      const last = observations[observations.length - 1];
      if (last !== undefined && last.method === 'eth_getBlockByNumber') last.at = b.header.number.toString();
    }
    for (const t of b.transactions) blockOfTx.set(t.hash, b.header.number.toString());
    return b;
  }

  const record: MeasureRecord = {
    command: 'measure:node',
    startedAt: now().toISOString(),
    endedAt: '',
    build: { commit: options.commit, answerCapBytes: ANSWER_CAP_BYTES },
    chainId: null,
    set: null,
    sender: { address: settings.sender, role: settings.role, countAtLatest: null },
    requests: { total: 0, bound: 2200, stoppedAtBound: false, byMethod: {} },
    envelopes,
    measurement: { complete: false, scope, excluded: [], missing, censored },
    largest: { byKind: Object.fromEntries(KINDS.map((k) => [k, null])) as MeasureRecord['largest']['byKind'], byMethod: {}, M: null },
    cap: { formula: 'max(4 MiB, ceil(2 × M / 1 MiB) × 1 MiB)', bytes: null, thisBuild: ANSWER_CAP_BYTES, over: [] },
    heights: [],
    nonce: { standIn: null, searched: [] },
    savedHeights: { read: false, complete: false, required: null, examined: null, omitted: null, snapshot: null },
    interval: null,
    finality: null,
    probe: null,
    cross: [],
    trace: { tried: false, ok: null, informational: true },
    readiness: 'unresolved',
    unresolved: [],
  };
  const traced: boolean[] = [];

  try {
    // Row 1: the chain id and the set.
    let id: bigint;
    try {
      id = await as('check', null, () => readChainId(rpc));
      record.chainId = id.toString();
    } catch (err) {
      if (err instanceof BoundReached) throw err;
      missing.push(`the chain id: ${failed(err)}`);
      return finish();
    }
    let set: BettingSet;
    try {
      set = await as('check', null, () => readSet(rpc, { signpostAddress: settings.signpost, bettingEntryId: settings.entry }, id));
      record.set = { entry: set.entryId.toString(), relay: set.relay, deployBlock: set.deployBlock.toString() };
      head = set.readAt.number.toString();
      remember(set.readAt);
      scope.push('the chain id and the set');
    } catch (err) {
      if (err instanceof BoundReached) throw err;
      missing.push(`the set: ${failed(err)}`);
      return finish();
    }

    // Row 2: the start's check, whole. Its trace, where one is named, is informational.
    const check = await as('check', head, () => checkNode(rpc, { relay: set.relay, sender: settings.sender, ...(settings.traceTransaction === null ? {} : { traceTransaction: settings.traceTransaction }) }));
    halted();
    scope.push("the start's check");
    if (!check.usable) qualification.push("the start's check: the node fails a request the pre-check needs");
    if (check.trace.tried) traced.push(check.trace.ok);

    // Row 3: the latest by its tag, then 1,000 headers by number below it.
    const headers: RawBlock[] = [];
    try {
      const latest = await block('latest', false);
      if (latest === null) throw new NodeFailure('malformed', 'eth_getBlockByNumber', null, 'no block for latest');
      head = latest.header.number.toString();
      headers.push(latest);
      for (let i = 1n; i <= BigInt(SCHEDULE.headers); i++) {
        const n = latest.header.number - i;
        if (n < 0n) throw new NodeFailure('malformed', 'eth_getBlockByNumber', null, 'below the first block');
        const b = await block(n, false);
        if (b === null) throw new NodeFailure('malformed', 'eth_getBlockByNumber', null, `no block at ${n}`);
        headers.push(b);
      }
      scope.push('1,000 headers below the latest');
    } catch (err) {
      if (err instanceof BoundReached) throw err;
      missing.push(`the 1,000 headers: ${failed(err)}`);
    }
    if (headers.length === SCHEDULE.headers + 1) {
      const gaps = headers.slice(0, -1).map((b, i) => Number(b.header.timestamp - (headers[i + 1] as RawBlock).header.timestamp));
      const span = Number((headers[0] as RawBlock).header.timestamp - (headers[headers.length - 1] as RawBlock).header.timestamp);
      record.interval = { headers: SCHEDULE.headers, meanSeconds: Math.round((span / SCHEDULE.headers) * 100) / 100, least: Math.min(...gaps), most: Math.max(...gaps) };
    }
    const sized = headers.filter((b) => b.size !== null);
    if (headers.length > 0 && sized.length < headers.length) missing.push("the largest block: a header holds no size");
    const largestBlock = sized.length === headers.length && sized.length > 0 ? sized.reduce((a, b) => ((b.size as number) > (a.size as number) ? b : a)) : null;
    const latestHeader = headers[0]?.header ?? set.readAt;

    // Row 4: the ladder, each height read four ways; row 5: from each of its blocks, two transactions and their receipts by hash.
    let finalized: Header | null = null;
    try {
      const f = await block('finalized', false);
      finalized = f?.header ?? null;
      if (finalized === null) missing.push('the ladder at the finalized block: no block for the tag');
    } catch (err) {
      if (err instanceof BoundReached) throw err;
      missing.push(`the ladder at the finalized block: ${failed(err)}`);
    }
    const ladder: Array<[string, bigint | null]> = [
      ['latest', latestHeader.number],
      ['finalized', finalized?.number ?? null],
      ...(options.ladder ?? SCHEDULE.ladder).map(([l, back]): [string, bigint] => [l, latestHeader.number - back]),
      ['deploy block', set.deployBlock],
    ];
    let deployHeader: Header | null = null;
    for (const [l, n] of ladder) {
      if (n === null) continue;
      const height: MeasureRecord['heights'][number] = { label: l, number: n.toString(), byNumber: 'failed: not read', byHash: 'failed: not read', stateAtHash: 'failed: not read', fullBlock: null, byHashMatched: { transactions: 0, receipts: 0, mismatched: 0 } };
      record.heights.push(height);
      if (n < 0n) {
        height.byNumber = 'failed: below the first block';
        missing.push(`the ladder at ${l}: below the first block`);
        continue;
      }
      let header: Header | null = null;
      try {
        const b = await block(n, false);
        if (b === null) height.byNumber = 'failed: no block';
        else {
          header = b.header;
          height.byNumber = 'ok';
        }
      } catch (err) {
        if (err instanceof BoundReached) throw err;
        height.byNumber = `failed: ${failed(err)}`;
      }
      if (header !== null) {
        if (l === 'deploy block') deployHeader = header;
        try {
          const raw = await rpc.request<unknown>('eth_getBlockByHash', [header.hash, false]);
          const b = raw === null ? null : parseBlock(raw, 'eth_getBlockByHash', false);
          height.byHash = b === null ? 'failed: no block' : b.header.number === header.number && b.header.hash === header.hash ? 'ok' : 'mismatched';
        } catch (err) {
          if (err instanceof BoundReached) throw err;
          height.byHash = `failed: ${failed(err)}`;
        }
        try {
          await multicallAt(rpc, header, []);
          height.stateAtHash = 'ok';
        } catch (err) {
          if (err instanceof BoundReached) throw err;
          height.stateAtHash = err instanceof StateMismatch ? 'mismatched' : `failed: ${failed(err)}`;
        }
        try {
          const seenBefore = observations.length;
          const full = await block(n, true);
          if (full === null) throw new NodeFailure('malformed', 'eth_getBlockByNumber', null, 'no block');
          const answered = observations.slice(seenBefore).find((o) => o.method === 'eth_getBlockByNumber');
          height.fullBlock = { bytes: answered?.bytes ?? 0, transactions: full.transactions.length };
          if (full.header.hash !== header.hash) height.byHashMatched.mismatched += 1;
          // Row 5: its first transaction and its longest-input one, by hash, with their receipts.
          const picked = new Set<Hex>();
          const first = full.transactions[0];
          if (first !== undefined) picked.add(first.hash);
          const longest = full.transactions.reduce<RawBlock['transactions'][number] | undefined>((a, t) => (a === undefined || t.inputBytes > a.inputBytes ? t : a), undefined);
          if (longest !== undefined) picked.add(longest.hash);
          for (const hash of picked) {
            const tx = await transactionOf(rpc, hash);
            if (tx === null) missing.push(`the ladder at ${l}: a transaction by hash answered none`);
            else if (tx.block !== null && tx.block.number === header.number && tx.block.hash === header.hash) height.byHashMatched.transactions += 1;
            else height.byHashMatched.mismatched += 1;
            const receipt = await receiptOf(rpc, hash);
            if (receipt === null) missing.push(`the ladder at ${l}: a receipt by hash answered none`);
            else if (receipt.blockNumber === header.number && receipt.blockHash === header.hash) height.byHashMatched.receipts += 1;
            else height.byHashMatched.mismatched += 1;
          }
        } catch (err) {
          if (err instanceof BoundReached) throw err;
          missing.push(`the ladder at ${l}: its full block or a transaction of it: ${failed(err)}`);
        }
      }
      for (const [what, seen] of [['by number', height.byNumber], ['by hash', height.byHash], ['state at its hash', height.stateAtHash]] as const) {
        if (seen.startsWith('failed')) missing.push(`the ladder at ${l}, ${what}: ${seen}`);
        else if (seen === 'mismatched') qualification.push(`the ladder at ${l}: ${what} did not match its numbered block`);
      }
      if (height.byHashMatched.mismatched > 0) qualification.push(`the ladder at ${l}: a read by hash did not match its numbered block`);
    }
    scope.push('the ladder of heights, each read four ways, with two transactions and their receipts by hash from each block');

    // Row 6: the largest block of the 1,000, in full; its largest-gas transaction and receipt by hash, and its trace.
    if (largestBlock !== null) {
      try {
        const full = await block(largestBlock.header.number, true);
        if (full === null) throw new NodeFailure('malformed', 'eth_getBlockByNumber', null, 'no block');
        const heaviest = full.transactions.reduce<RawBlock['transactions'][number] | undefined>((a, t) => (a === undefined || t.gas > a.gas ? t : a), undefined);
        if (heaviest !== undefined) {
          const tx = await transactionOf(rpc, heaviest.hash);
          const receipt = await receiptOf(rpc, heaviest.hash);
          if (tx === null || receipt === null) missing.push('the largest block: its largest-gas transaction or receipt by hash answered none');
          else if (receipt.blockHash !== full.header.hash || tx.block?.hash !== full.header.hash) qualification.push('the largest block: a read by hash did not match its numbered block');
          try {
            await traceOf(rpc, heaviest.hash);
            traced.push(true);
          } catch (err) {
            if (err instanceof BoundReached) throw err;
            traced.push(false);
          }
        }
        scope.push('the largest of the 1,000 blocks by its size, in full, with its largest-gas transaction, receipt and trace');
      } catch (err) {
        if (err instanceof BoundReached) throw err;
        missing.push(`the largest block: ${failed(err)}`);
      }
    }
    record.trace = { tried: traced.length > 0, ok: traced.length === 0 ? null : traced.every((t) => t), informational: true };

    // Row 7: the sender's count at the latest, and its newest used nonces searched for at one final block.
    let count: bigint | null = null;
    try {
      count = await transactionCountAt(rpc, settings.sender, 'latest');
      record.sender.countAtLatest = count.toString();
    } catch (err) {
      if (err instanceof BoundReached) throw err;
      missing.push(`the sender's count at the latest: ${failed(err)}`);
    }
    if (count === 0n && settings.role === 'stand-in') record.nonce.standIn = 'no used nonce';
    if (count !== null && count > 0n) await searchUsedNonces(set, deployHeader);

    // Row 8: the saved heights, only with a database.
    if (settings.database === null) {
      qualification.push('saved state not examined (no database)');
    } else {
      await examineSaved(settings.database);
    }

    // Row 9: the lag to the final block, every 10 s for 10 minutes; the sender's count at one hash every 30 s.
    await lag();

    // Row 10: the probe, each try at a fresh latest header.
    let forThatBlock = 0;
    let forAnother = 0;
    let refused = 0;
    let tries = 0;
    for (; tries < SCHEDULE.probeTries; tries++) {
      try {
        const latest = await headerByTag(rpc, 'latest');
        remember(latest);
        head = latest.number.toString();
        try {
          await multicallAt(rpc, latest, []);
          forThatBlock += 1;
        } catch (err) {
          if (err instanceof BoundReached) throw err;
          if (err instanceof StateMismatch) forAnother += 1;
          else refused += 1;
        }
      } catch (err) {
        if (err instanceof BoundReached) throw err;
        refused += 1;
      }
    }
    record.probe = { tries, forThatBlock, forAnother, refused };
    scope.push('the probe: 300 tries, each at its own just-read latest hash');
    if (refused > 0) qualification.push(`the probe: ${refused} of ${tries} tries refused`);

    // Row 11: the fixture maxima, read B and read C at their bounds, with fixture accounts at the latest hash.
    await fixtureMaxima(set);

    // Row 12: the Cross.
    await crossRow(set);
  } catch (err) {
    if (!(err instanceof BoundReached)) throw err;
    missing.push(`stopped at the bound of ${MEASURE_BOUND} requests`);
  }
  return finish();

  async function searchUsedNonces(set: BettingSet, deploy: Header | null): Promise<void> {
    try {
      const F = await headerByTag(rpc, 'finalized');
      remember(F);
      const countAtF = await transactionCountAt(rpc, settings.sender, byHash(F.hash));
      let countAtDeploy: bigint | null = null;
      if (deploy !== null) countAtDeploy = await transactionCountAt(rpc, settings.sender, byHash(deploy.hash));
      const chain = createChainReader({ rpc, conditions: NO_CONDITIONS, run: 0 });
      for (let k = 1n; k <= BigInt(SCHEDULE.noncesSearched) && countAtF - k >= 0n; k++) {
        const nonce = countAtF - k;
        // The deploy block stands in for a saved anchor only where the sender's count there shows the nonce unused.
        const unusedAt = deploy !== null && countAtDeploy !== null && countAtDeploy <= nonce ? { number: deploy.number.toString(), hash: deploy.hash, label: 'deploy block, a stand-in' as const, countAt: countAtDeploy.toString() } : null;
        const entry: MeasureRecord['nonce']['searched'][number] = { nonce: nonce.toString(), F: { number: F.number.toString(), hash: F.hash }, countAtF: countAtF.toString(), unusedAt, found: null, verdict: '' };
        record.nonce.searched.push(entry);
        if (unusedAt === null) {
          entry.verdict = 'no height where the nonce was unused: the count at the deploy block is above it';
          qualification.push(`the sender's nonce ${nonce}: no height where it was unused`);
          continue;
        }
        const result = await searchNonce({ chain, rpc, set, key: settings.sender }, decisionAt(F), nonce, { number: BigInt(unusedAt.number), hash: unusedAt.hash });
        if ('missing' in result) {
          entry.verdict = `not found: ${result.missing}`;
          qualification.push(`the sender's nonce ${nonce}: not found`);
          continue;
        }
        blockOfTx.set(result.found.hash, result.found.block.number.toString());
        const tx = await transactionOf(rpc, result.found.hash);
        const receipt = await receiptOf(rpc, result.found.hash);
        const canonical = tx !== null && receipt !== null && tx.block?.hash === result.found.block.hash && receipt.blockHash === result.found.block.hash;
        entry.found = { number: result.found.block.number.toString(), hash: result.found.block.hash, tx: result.found.hash, canonical };
        entry.verdict = canonical ? 'found, its transaction and receipt by hash in the numbered block' : 'found, but a read by hash did not match its numbered block';
        if (!canonical) qualification.push(`the sender's nonce ${nonce}: a read by hash did not match its numbered block`);
      }
      scope.push("the sender's newest used nonces, searched at one final block");
    } catch (err) {
      if (err instanceof BoundReached) throw err;
      missing.push(`the sender's nonces: ${failed(err)}`);
    }
  }

  async function examineSaved(database: { url: string; caFile: string | undefined }): Promise<void> {
    let anchors: SavedAnchors;
    try {
      anchors = await readSavedAnchors(database);
    } catch {
      record.savedHeights = { read: false, complete: false, required: null, examined: null, omitted: null, snapshot: null };
      qualification.push('saved state not examined (the database could not be read)');
      return;
    }
    const required = anchors.heights.length + anchors.transactions.length + anchors.expired.length;
    // Room for the rows after this one: the lag (140), the probe (600), the fixtures (3) and the Cross (8).
    const room = () => MEASURE_BOUND - counter.total() - 751;
    let examined = 0;
    // Each anchor that did not hold, with the saved records that need it; and first, each conflict between the records.
    const faults: SavedFault[] = [...anchors.conflicts];
    for (const h of anchors.heights) {
      if (room() < 2) break;
      const what = `block ${h.number} ${h.hash}`;
      try {
        const full = await block(h.number, true);
        // A block answered at another number than the one asked for is not that block.
        if (full === null || full.header.number !== h.number || full.header.hash.toLowerCase() !== h.hash) faults.push({ what, requiredBy: h.requiredBy, why: "not the chain's block at its number" });
        // The state at that saved hash, read through the header the numbered block gave.
        else await multicallAt(rpc, full.header, []).catch((err: unknown) => {
          if (err instanceof BoundReached) throw err;
          faults.push({ what, requiredBy: h.requiredBy, why: `its state: ${failed(err)}` });
        });
      } catch (err) {
        if (err instanceof BoundReached) throw err;
        faults.push({ what, requiredBy: h.requiredBy, why: failed(err) });
      }
      examined += 1;
    }
    // Each transaction with its receipt and the chain's block at the receipt's number, kept with the number it was answered at: three requests.
    const canonical = async (n: bigint) => {
      const b = await block(n, false);
      return b === null ? null : { number: b.header.number, hash: b.header.hash };
    };
    for (const t of anchors.transactions) {
      if (room() < 3) break;
      const what = `transaction ${t.hash}`;
      try {
        const why = await savedTransactionFault(rpc, t, canonical);
        if (why !== null) faults.push({ what, requiredBy: t.requiredBy, why });
      } catch (err) {
        if (err instanceof BoundReached) throw err;
        faults.push({ what, requiredBy: t.requiredBy, why: failed(err) });
      }
      examined += 1;
    }
    // Each expired unmined Cross, as reconciliation reads it again: the final block once, its sender's count there once,
    // then its receipt and the chain's block at the receipt's number where its nonce is used: at most four requests.
    let F: Header | null = null;
    const counts = new Map<string, bigint>();
    for (const e of anchors.expired) {
      if (room() < 4) break;
      const what = `transaction ${e.tx}`;
      try {
        F ??= await headerByTag(rpc, 'finalized');
        let count = counts.get(e.sender.toLowerCase());
        if (count === undefined) counts.set(e.sender.toLowerCase(), (count = await transactionCountAt(rpc, e.sender, byHash(F.hash))));
        const why = await expiredReadFault(rpc, e, count, F, canonical);
        if (why !== null) faults.push({ what, requiredBy: e.requiredBy, why });
      } catch (err) {
        if (err instanceof BoundReached) throw err;
        faults.push({ what, requiredBy: e.requiredBy, why: F === null ? `the final block: ${failed(err)}` : failed(err) });
      }
      examined += 1;
    }
    const omitted = required - examined;
    record.savedHeights = { read: true, complete: omitted === 0 && faults.length === 0, required, examined, omitted, snapshot: anchors.snapshot, faults };
    if (omitted > 0) missing.push(`the saved heights: ${omitted} of ${required} anchors not examined within the bound`);
    if (anchors.conflicts.length > 0) missing.push(`the saved heights: ${anchors.conflicts.length} conflicts between saved records`);
    if (faults.length > anchors.conflicts.length) missing.push(`the saved heights: ${faults.length - anchors.conflicts.length} reads failed or did not match`);
    scope.push("the saved anchors that reconciliation reads: each lane's watermark, every open Cross, and every Cross at or above its lane's watermark, in one read-only snapshot");
  }

  async function lag(): Promise<void> {
    const lags: number[] = [];
    let headWasFinal = 0;
    let polls = 0;
    let oneHash: Hex | null = null;
    let reference: bigint | null = null;
    let agreed = 0;
    let differed = 0;
    let failures = 0;
    for (let i = 0; i < SCHEDULE.lagPolls; i++) {
      if (i > 0) await sleep(SCHEDULE.lagEveryMs);
      try {
        const final = await headerByTag(rpc, 'finalized');
        const latest = await headerByTag(rpc, 'latest');
        remember(final);
        remember(latest);
        head = latest.number.toString();
        lags.push(Number(latest.number - final.number));
        if (latest.hash === final.hash) headWasFinal += 1;
        polls += 1;
        if (oneHash === null) oneHash = final.hash;
        if (i % SCHEDULE.countEveryPolls === 0) {
          const c = await transactionCountAt(rpc, settings.sender, byHash(oneHash));
          if (reference === null) reference = c;
          if (c === reference) agreed += 1;
          else differed += 1;
        }
      } catch (err) {
        if (err instanceof BoundReached) throw err;
        failures += 1;
      }
    }
    if (polls > 0 && oneHash !== null) {
      record.finality = {
        polls,
        lagBlocks: { least: Math.min(...lags), most: Math.max(...lags), mean: Math.round((lags.reduce((a, b) => a + b, 0) / lags.length) * 100) / 100 },
        headWasFinal,
        countAtOneHash: { hash: oneHash, agreed, differed },
      };
    }
    if (failures > 0) missing.push(`the lag to the final block: ${failures} of ${SCHEDULE.lagPolls} polls failed`);
    else scope.push('the lag to the final block over 10 minutes');
    if (differed > 0) qualification.push("the sender's count at one hash read differently");
  }

  async function fixtureMaxima(set: BettingSet): Promise<void> {
    try {
      const latest = await headerByTag(rpc, 'latest');
      remember(latest);
      head = latest.number.toString();
      const at = latest.number.toString();
      const chain = createChainReader({ rpc, conditions: NO_CONDITIONS, run: 0 });
      const line = { gameId: 1n, scorer: set.spread, lineTicks: -5 };
      const key = marketKey(line.gameId, line.scorer, line.lineTicks);
      // Fixture quotes: each a fixture account's, under a grant numbered 1 (the grant's reads are asked), never ours.
      const quotes = Array.from({ length: SCHEDULE.readBCalls * SCHEDULE.readBQuotes }, (_, i) => ({ hash: fixtureHash(`quote ${i}`), account: fixtureAddress(`account ${i}`), nonce: (1n << 96n) | BigInt(i + 1) }));
      for (let c = 0; c < SCHEDULE.readBCalls; c++) {
        await as('read B', at, () => readQuotes(chain, set, latest, key, quotes.slice(c * SCHEDULE.readBQuotes, (c + 1) * SCHEDULE.readBQuotes), line));
      }
      // Read C as readPositions makes it, over 200 fixture accounts and the bettor's. Where no market is drawn the
      // market's own read is refused by the contract, so it is let fail here: the 603 position reads answer in full.
      const accounts = [...quotes.map((q) => q.account), fixtureAddress('bettor')].slice(0, SCHEDULE.readCAccounts);
      let drawn = true;
      const tolerant: ChainReader = {
        ...chain,
        read: async <T,>(header: Header, calls: Parameters<ChainReader['read']>[1], _decode: (results: Awaited<ReturnType<typeof multicallAt>>) => T): Promise<T> =>
          chain.read(header, calls.map((call, i) => (i === 0 ? { ...call, allowFailure: true } : call)), (results) => {
            drawn = results[0]?.success === true;
            return null as T;
          }),
      };
      await as('read C', at, () => readPositions(tolerant, set, latest, 1n, accounts));
      readCLive = drawn;
      if (!drawn) record.measurement.excluded.push("read C's live answer (no market exists on the set yet)");
      scope.push(`read B and read C at their bounds, with fixture accounts at the latest hash${drawn ? '' : '; no market is drawn, so the market\'s own read in read C answered refused'}`);
      scope.push(`the rig's figures beside them, never in their place: read B ${RIG_SIZES.readB} bytes, read C ${RIG_SIZES.readC} bytes`);
    } catch (err) {
      if (err instanceof BoundReached) throw err;
      missing.push(`read B and read C: ${failed(err)}`);
    }
  }

  async function crossRow(set: BettingSet): Promise<void> {
    /** One call and one estimate of the Cross at `ref`, from `from`, with an override where the relay's sender is set: each answer by what it was. */
    async function tried(data: Hex, from: Address, ref: Header, override: StateOverride | undefined): Promise<{ call: string; estimate: string; ran: boolean; refused: boolean }> {
      let ran = true;
      let refusedAt = false;
      const said = (err: unknown) => {
        if (err instanceof BoundReached) throw err;
        if (err instanceof ExecutionReverted) {
          refusedAt = true;
          return `refused by the contract (${err.data.slice(0, 10)})`;
        }
        ran = false;
        return `failed: ${failed(err)}`;
      };
      const callObject = { from, to: set.relay, data, value: '0x0' };
      const blockRef: BlockRef = byHash(ref.hash);
      const call = await as('cross', ref.number.toString(), () => callAt(rpc, { from, to: set.relay, data, value: 0n }, blockRef, override)).then(
        () => 'answered',
        said,
      );
      const estimate = await as('cross', ref.number.toString(), () => rpc.request<unknown>('eth_estimateGas', override === undefined ? [callObject, blockRef] : [callObject, blockRef, override])).then(
        () => 'answered',
        said,
      );
      return { call, estimate, ran: ran && !refusedAt, refused: refusedAt };
    }
    const override: StateOverride = { [set.relay]: { stateDiff: { [`0x${RELAY_SENDER_SLOT.toString(16).padStart(64, '0')}`]: slotWord(settings.sender) } } };
    const overridden = set.sender.toLowerCase() !== settings.sender.toLowerCase();
    try {
      const latest = await headerByTag(rpc, 'latest');
      remember(latest);
      const back = await block(latest.number - 50n, false);
      if (back === null) throw new NodeFailure('malformed', 'eth_getBlockByNumber', null, 'no block 50 back');
      for (const [at, header] of [['latest', latest], ['50 back', back.header]] as const) {
        const data = earlyRefusalCross(set, header.timestamp);
        for (const o of overridden ? [undefined, override] : [undefined]) {
          const t = await tried(data, settings.sender, header, o);
          record.cross.push({ at, anchor: { number: header.number.toString(), hash: header.hash }, fixture: 'early-refusal probe', provenance: 'fixture orders from fixed seeds, signed with zeros', override: o === undefined ? 'none' : 'relay sender set', reached: t.refused ? 'early refusal' : t.ran ? 'executable' : 'unavailable', call: t.call, estimate: t.estimate });
          if (!t.refused && !t.ran) missing.push(`the Cross's early-refusal probe at ${at}: ${t.call === 'answered' ? t.estimate : t.call}`);
        }
      }
      if (options.replay !== null) {
        const r = options.replay;
        const o = set.sender.toLowerCase() !== r.sender.toLowerCase() ? { [set.relay]: { stateDiff: { [`0x${RELAY_SENDER_SLOT.toString(16).padStart(64, '0')}`]: slotWord(r.sender) } } } : undefined;
        // The anchor names its block by number and hash: the Cross is tried only where the chain's block at that number is that hash, answered at that number.
        const named = await block(r.anchor.number, false);
        if (named === null || named.header.number !== r.anchor.number || named.header.hash.toLowerCase() !== r.anchor.hash.toLowerCase()) {
          record.cross.push({ at: 'replay anchor', anchor: { number: r.anchor.number.toString(), hash: r.anchor.hash }, fixture: 'replay', provenance: r.provenance, override: o === undefined ? 'none' : 'relay sender set', reached: 'unavailable', call: 'not run', estimate: 'not run' });
          qualification.push("the replay's anchor is not the chain's block at its number");
        } else {
          const t = await tried(r.data, r.sender, named.header, o);
          record.cross.push({ at: 'replay anchor', anchor: { number: r.anchor.number.toString(), hash: r.anchor.hash }, fixture: 'replay', provenance: r.provenance, override: o === undefined ? 'none' : 'relay sender set', reached: t.ran ? 'executable' : t.refused ? 'early refusal' : 'unavailable', call: t.call, estimate: t.estimate });
          if (!t.ran) qualification.push('the replay Cross did not reach its executable path');
          else scope.push('the executable Cross, from the replay payload at its anchor');
        }
      } else {
        record.cross.push({ at: 'latest', anchor: { number: latest.number.toString(), hash: latest.hash }, fixture: 'replay', provenance: 'none: no replay payload is named', override: 'none', reached: 'unavailable', call: 'not run', estimate: 'not run' });
      }
      scope.push("the Cross's early-refusal probe at the latest and 50 back");
    } catch (err) {
      if (err instanceof BoundReached) throw err;
      missing.push(`the Cross: ${failed(err)}`);
    }
    if (!record.cross.some((c) => c.reached === 'executable' && c.fixture === 'replay')) {
      record.measurement.excluded.push('executable Cross response (no signed Cross exists yet)');
      qualification.push('executable Cross path not qualified (no signed Cross exists yet)');
    }
  }

  function finish(): MeasureRecord {
    record.endedAt = now().toISOString();
    record.requests = { total: counter.total(), bound: 2200, stoppedAtBound: counter.reached(), byMethod: counter.byMethod() };
    const byMethod: MeasureRecord['largest']['byMethod'] = {};
    for (const o of observations) if ((byMethod[o.method]?.bytes ?? -1) < o.bytes) byMethod[o.method] = { bytes: o.bytes, at: o.at };
    const byKind = Object.fromEntries(KINDS.map((k) => [k, null])) as MeasureRecord['largest']['byKind'];
    for (const o of observations) {
      if (o.kind === 'cross') continue;
      const was = byKind[o.kind];
      if (was === null || was.bytes < o.bytes) byKind[o.kind] = { bytes: o.bytes, at: o.at, source: 'live' };
    }
    const rigCross = options.rigCross ?? RIG_SIZES.cross;
    byKind.cross = { bytes: rigCross, at: null, source: 'rig' };
    // Read C where no market exists on the set: its live answer is partial, and the rig's figure stands for it.
    const rigReadC = options.rigReadC ?? RIG_SIZES.readC;
    if (readCLive === false) byKind['read C'] = { bytes: rigReadC, at: null, source: 'rig' };
    record.largest.byKind = byKind;
    record.largest.byMethod = byMethod;
    record.cap.over = observations.filter((o) => o.bytes > ANSWER_CAP_BYTES).map((o) => ({ kind: o.kind, method: o.method, at: o.at, bytes: o.bytes }));
    for (const c of censored) missing.push(`an answer to ${c.method} passed ${DIAGNOSTIC_CAP_BYTES} bytes: censored`);
    let complete = missing.length === 0 && censored.length === 0 && !counter.reached() && observations.length > 0;
    let M: MeasureRecord['largest']['M'] = null;
    if (complete) {
      const top = observations.reduce((a, b) => (b.bytes > a.bytes ? b : a));
      M = { bytes: top.bytes, kind: top.kind, at: top.at };
      const notBelow = [
        ...(readCLive === false && rigReadC >= M.bytes ? ["the rig's read C maxima are not below M"] : []),
        ...(rigCross >= M.bytes ? ["the rig's Cross maxima are not below M"] : []),
      ];
      if (notBelow.length > 0) {
        missing.push(...notBelow);
        complete = false;
        M = null;
      }
    }
    record.measurement.complete = complete;
    record.largest.M = M;
    record.cap.bytes = M === null ? null : capFrom(M.bytes);
    if (record.cap.over.length > 0) qualification.push(`${record.cap.over.length} answers over this build's cap of ${ANSWER_CAP_BYTES} bytes`);
    record.unresolved = [...missing, ...qualification];
    record.readiness = record.unresolved.length === 0 ? 'qualified' : 'unresolved';
    return record;
  }
}

// ──────────────────────────── what it prints, and its exit ────────────────────────────

/** The record's file name: its start time, colons as dashes. */
export function recordName(record: MeasureRecord): string {
  return `measure-node-${record.startedAt.replace(/:/g, '-')}.json`;
}

/**
 * The lines the command prints, seven at most: the requests; the largest answer; the cap; the lag, only for a complete
 * 1,000-header interval and ten-minute sample; the probe, only for all 300 tries; the readiness; the record. Each
 * number is from its record field. Refused answers are the JSON-RPC errors the node gave; failed ones, every attempt
 * that brought back no answer with a result or an error.
 */
export function printedLines(record: MeasureRecord, recordPath: string): string[] {
  const lines: string[] = [];
  const all = Object.values(record.envelopes);
  const refused = all.reduce((n, e) => n + e.error, 0);
  const answered = all.reduce((n, e) => n + e.result + e.error + e.both, 0);
  const failed = record.requests.total - answered;
  lines.push(
    record.requests.stoppedAtBound
      ? `measure:node: ${record.requests.total} requests to the node, ${refused} refused, ${failed} failed; stopped at the bound of ${record.requests.bound}, so the record is incomplete; the node's address is not printed`
      : `measure:node: ${record.requests.total} requests to the node, ${refused} refused, ${failed} failed (at most ${record.requests.bound}); the node's address is not printed`,
  );
  const M = record.largest.M;
  lines.push(M !== null && M.at !== null ? `measure:node: the largest answer: ${M.bytes} bytes, ${M.kind} at block ${M.at}` : 'measure:node: the largest answer is not established; required measurements are missing or censored; see the record');
  if (M !== null && M.at !== null && record.cap.bytes !== null) {
    const fit = record.cap.over.length === 0 ? 'every answer fits' : `${record.cap.over.length} answers do not fit; see the record`;
    lines.push(`measure:node: the cap from it: ${record.cap.bytes} bytes, twice the largest rounded up to a whole MiB, at least 4 MiB; this build's cap is ${record.cap.thisBuild}: ${fit}`);
  } else {
    lines.push(`measure:node: no final cap was computed; this build's cap is ${record.cap.thisBuild}; see the record`);
  }
  if (record.interval !== null && record.interval.headers === SCHEDULE.headers && record.finality !== null && record.finality.polls === SCHEDULE.lagPolls) {
    lines.push(`measure:node: a block every ${record.interval.meanSeconds} s over 1,000 (least ${record.interval.least}, most ${record.interval.most}); the final block ${record.finality.lagBlocks.least} to ${record.finality.lagBlocks.most} blocks behind the head over 10 minutes`);
  }
  if (record.probe !== null && record.probe.tries === SCHEDULE.probeTries) {
    lines.push(`measure:node: 300 tries, each at its own just-read latest hash: ${record.probe.forThatBlock} answered for that block, ${record.probe.forAnother} for another, ${record.probe.refused} refused; a sample, not a proof`);
  }
  lines.push(
    record.readiness === 'qualified'
      ? 'measure:node: every required read answered; read only, so this does not show that the node takes a transaction'
      : `measure:node: readiness unresolved: ${record.unresolved[0] ?? 'see the record'}; the record lists every item`,
  );
  lines.push(`measure:node: the record: ${recordPath}`);
  return lines;
}

/** 0: the sizing complete and every required read qualified; 1: anything else. A refused setting is the script's 2. */
export function exitCode(record: MeasureRecord): 0 | 1 {
  return record.measurement.complete && record.readiness === 'qualified' ? 0 : 1;
}
