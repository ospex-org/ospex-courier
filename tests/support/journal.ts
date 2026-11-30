import { afterEach } from 'node:test';
import { decodeFunctionResult, type Hex } from 'viem';
import { MULTICALL_ABI, MULTICALL_ADDRESS } from '../../courier/chain/abi';

// What a chain proxy of the tests saw (tests/support/proxy.ts), kept for the print of a failed case alone
// (tests/support/courier.ts): each request's method, the block or the transaction it named, the block reference
// exactly as it carried it, when it arrived and when it was answered, how, and what its answer said in typed form; and
// each change of the proxy's rules, with its time. Never a transaction's signed bytes, a node's own words, or any value
// a key setting holds: a raw transaction is kept by its hash alone.
//
// With them, each change seen of a final block the test held at a height: a case in which one is seen fails at its end,
// saying so, whatever else it did.
//
// And, for the start of a courier (tests/support/courier.ts), while one starts: the multicall's three block probes of
// each eth_call to it, decoded from the answer the proxy passed on, beside the header that the call's block reference
// names, as the journal holds it; and what the rig did to its chain on the same clock (each rig's timeline: its mining
// and time changes, its own transactions, and the chain's new heads as the chain announced them), so that the evidence
// of a start whose node check failed is the start's own, read as it happened.

/** A block's header as an answer gave it: its number, hash, time and parent, in decimal and hex as the chain gave them. */
export interface HeaderSeen {
  number: string;
  hash: string;
  time: string;
  parent: string;
}

/** The multicall's three block probes in one answer: the block's number, time and parent hash, or why they did not decode. */
export type Probe = { number: string; time: string; parent: string } | { undecoded: string };

export interface JournalEntry {
  n: number;
  method: string;
  /** The block the request named (a tag, a number or a hash), or for a transaction's receipt or trace, its hash. */
  named: string | null;
  /** The block reference exactly as the request carried it, as JSON: a tag, a number, or `{blockHash, requireCanonical}` whole. */
  ref: string | null;
  /** For an eth_call: its target, its function's selector, the number of calls of an aggregate3, and whether it carried an override. Never its other bytes. */
  call: string | null;
  /** For a raw transaction: its hash, never its bytes. */
  tx: string | null;
  arrivedAt: number;
  answeredAt: number | null;
  how: string;
  /** What the answer said, typed: a block's number, hash, time and parent, a count, a receipt's block and status, or an error's code. */
  answer: string | null;
  /** A block's header, where the answer was one. */
  header: HeaderSeen | null;
  /** The probes of a multicall's answer while a courier starts; undefined at any other time, and for any other request. */
  probe?: Probe;
  /** The header the probed call's reference names, as the journal holds it, and whether the probes differ from it; undefined where no probe was read. */
  against?: { header: HeaderSeen | null; differs: boolean | null };
}

/** How many couriers are starting now, in this test process: while any is, the proxy decodes each multicall's probes. */
export const starting = { open: 0 };

/** The block reference a request carries, exactly, as JSON; null for a method that carries none. */
export function refOf(method: string, params: unknown[]): string | null {
  const at = (i: number) => (params.length > i ? JSON.stringify(params[i]) : null);
  switch (method) {
    case 'eth_getBlockByNumber':
    case 'eth_getBlockByHash':
      return at(0);
    case 'eth_call':
    case 'eth_estimateGas':
    case 'eth_getTransactionCount':
    case 'eth_getBalance':
    case 'eth_getCode':
      return at(1);
    case 'eth_getStorageAt':
      return at(2);
    default:
      return null;
  }
}

const AGGREGATE3 = '0x82ad56cb';

/** An eth_call's target and function, by its selector, with the number of calls an aggregate3 carries and whether it carried an override; null for any other method. */
export function callOf(method: string, params: unknown[]): string | null {
  if (method !== 'eth_call') return null;
  const c = (params[0] ?? {}) as { to?: unknown; data?: unknown };
  const to = typeof c.to === 'string' ? c.to.toLowerCase() : 'no target';
  const data = typeof c.data === 'string' ? c.data.toLowerCase() : '';
  const selector = data.slice(0, 10);
  let what = selector === '' ? 'no data' : selector;
  if (to === MULTICALL_ADDRESS.toLowerCase() && selector === AGGREGATE3) {
    // The array's length word: after the selector, the offset word, then the length.
    const length = data.length >= 10 + 128 ? Number(BigInt(`0x${data.slice(10 + 64, 10 + 128)}`)) : null;
    what = `the multicall's aggregate3 of ${length ?? 'an unread number of'} calls`;
  }
  return `${to === MULTICALL_ADDRESS.toLowerCase() ? 'the multicall' : to}, ${what}${params.length > 2 ? ', with an override' : ''}`;
}

/** Whether a request is an aggregate3 to the multicall, whose answer starts with the three block probes. */
export function isMulticall(method: string, params: unknown[]): boolean {
  if (method !== 'eth_call') return false;
  const c = (params[0] ?? {}) as { to?: unknown; data?: unknown };
  return typeof c.to === 'string' && c.to.toLowerCase() === MULTICALL_ADDRESS.toLowerCase() && typeof c.data === 'string' && c.data.toLowerCase().startsWith(AGGREGATE3);
}

/** A block's header out of an answer's text, or null where the answer is not one. */
export function headerOf(method: string, text: string | null): HeaderSeen | null {
  if (text === null || (method !== 'eth_getBlockByNumber' && method !== 'eth_getBlockByHash')) return null;
  try {
    const r = (JSON.parse(text) as { result?: { number?: unknown; hash?: unknown; timestamp?: unknown; parentHash?: unknown } | null }).result;
    if (r === null || r === undefined || typeof r.number !== 'string' || typeof r.hash !== 'string') return null;
    return { number: decimal(r.number), hash: r.hash.toLowerCase(), time: decimal(r.timestamp), parent: String(r.parentHash).toLowerCase() };
  } catch {
    return null;
  }
}

/** The three block probes of a multicall's answer, decoded as the courier's own read decodes them, or why they did not decode. */
export function probeOf(text: string | null): Probe {
  if (text === null) return { undecoded: 'no answer' };
  let doc: { result?: unknown; error?: { code?: unknown } };
  try {
    doc = JSON.parse(text) as typeof doc;
  } catch {
    return { undecoded: 'the answer was not JSON' };
  }
  if (doc.error !== undefined) return { undecoded: `error ${String(doc.error?.code)}` };
  if (typeof doc.result !== 'string') return { undecoded: 'no result' };
  try {
    const results = decodeFunctionResult({ abi: MULTICALL_ABI, functionName: 'aggregate3', data: doc.result as Hex }) as ReadonlyArray<{ success: boolean; returnData: Hex }>;
    const [number, time, parent] = results;
    if (number === undefined || time === undefined || parent === undefined) return { undecoded: `${results.length} results, fewer than the three probes` };
    if (!number.success || !time.success || !parent.success) return { undecoded: 'a probe answered failed' };
    return {
      number: (decodeFunctionResult({ abi: MULTICALL_ABI, functionName: 'getBlockNumber', data: number.returnData }) as bigint).toString(),
      time: (decodeFunctionResult({ abi: MULTICALL_ABI, functionName: 'getCurrentBlockTimestamp', data: time.returnData }) as bigint).toString(),
      parent: (decodeFunctionResult({ abi: MULTICALL_ABI, functionName: 'getLastBlockHash', data: parent.returnData }) as Hex).toLowerCase(),
    };
  } catch {
    return { undecoded: 'the envelope or a probe did not decode' };
  }
}

/** The header the journal holds for a hash: the latest answer that gave a block of that hash, or null. */
export function headerFor(journal: Journal, hash: string): HeaderSeen | null {
  const h = hash.toLowerCase();
  for (let i = journal.entries.length - 1; i >= 0; i -= 1) {
    const e = journal.entries[i] as JournalEntry;
    if (e.header !== null && e.header.hash === h) return e.header;
  }
  return null;
}

/** Whether a probe differs from the header in number, time or parent; null where either is missing. */
export function probeDiffers(probe: Probe, header: HeaderSeen | null): boolean | null {
  if (header === null || 'undecoded' in probe) return null;
  return probe.number !== header.number || probe.time !== header.time || probe.parent !== header.parent;
}

// ─────────────────────────── the rig's timeline ───────────────────────────

/** One thing the rig did to its chain: a mining or time change, its own transaction, a snapshot or a revert; when it began and ended. */
export interface RigAction {
  at: number;
  done: number | null;
  what: string;
  /** What came back, typed: a hash, a number, or an error's first words of the rig's own. */
  answer: string | null;
}

/** A new head as the chain announced it to the rig's subscription, with when it arrived. */
export interface HeadAnnounced extends HeaderSeen {
  at: number;
}

export interface RigTimeline {
  label: string;
  actions: RigAction[];
  /** The chain's new heads, as announced while a courier started; each watch adds its own. */
  heads: HeadAnnounced[];
  /** Why the heads were not watched, where they could not be; null while they could be. */
  headsUnwatched: string | null;
  /** Watch the chain's new heads until the returned stop is called. */
  watch(): () => void;
  closed: boolean;
}

const timelines: RigTimeline[] = [];

/** The rig's timeline, kept for this test process's life; `wsUrl` is the rig's own chain's address for a subscription. */
export function openRigTimeline(label: string, wsUrl: string): RigTimeline {
  const timeline: RigTimeline = {
    label,
    actions: [],
    heads: [],
    headsUnwatched: null,
    closed: false,
    watch() {
      return watchHeads(timeline, wsUrl);
    },
  };
  timelines.push(timeline);
  return timeline;
}

/** Every rig's timeline in this test process. */
export function allRigTimelines(): readonly RigTimeline[] {
  return timelines;
}

interface SocketLike {
  onopen: ((e: unknown) => void) | null;
  onmessage: ((e: { data: unknown }) => void) | null;
  onerror: ((e: unknown) => void) | null;
  send(data: string): void;
  close(): void;
}

/** The chain's new heads by its own subscription, through the runtime's WebSocket, into the timeline until stopped. */
function watchHeads(timeline: RigTimeline, wsUrl: string): () => void {
  if (timeline.closed) return () => undefined;
  const Socket = (globalThis as unknown as { WebSocket?: new (url: string) => SocketLike }).WebSocket;
  if (Socket === undefined) {
    timeline.headsUnwatched = 'this runtime has no WebSocket';
    return () => undefined;
  }
  let socket: SocketLike;
  try {
    socket = new Socket(wsUrl);
  } catch (err) {
    timeline.headsUnwatched = `the subscription could not be opened (${err instanceof Error ? err.name : typeof err})`;
    return () => undefined;
  }
  socket.onopen = () => socket.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_subscribe', params: ['newHeads'] }));
  socket.onerror = () => {
    timeline.headsUnwatched = 'the subscription failed';
  };
  socket.onmessage = (e) => {
    try {
      const m = JSON.parse(String(e.data)) as { method?: string; params?: { result?: { number?: string; hash?: string; timestamp?: string; parentHash?: string } } };
      const r = m.params?.result;
      if (m.method !== 'eth_subscription' || r === undefined || typeof r.number !== 'string') return;
      timeline.heads.push({ at: Date.now(), number: decimal(r.number), hash: String(r.hash).toLowerCase(), time: decimal(r.timestamp), parent: String(r.parentHash).toLowerCase() });
    } catch {
      // Not an announcement.
    }
  };
  return () => {
    try {
      socket.close();
    } catch {
      // Closed already.
    }
  };
}

export interface RuleChange {
  at: number;
  what: string;
  /** For a final block held by number: that number, whose hash the print reads from the chain. */
  finalNumber?: bigint;
}

export interface Journal {
  label: string;
  entries: JournalEntry[];
  rules: RuleChange[];
  /** The hash of the chain's block at a number, read from the chain itself, past the proxy; null where it has none. */
  blockHash(number: bigint): Promise<string | null>;
  /** Each change seen of a final block the test held at a height, said whole; the first `heldTaken` of them already said. */
  held: string[];
  heldTaken: number;
  /** The checks of a held final block that have begun and are not done. */
  checking: Set<Promise<void>>;
}

const journals: Journal[] = [];

/** A journal for one proxy, kept for this test process's life. */
export function openJournal(label: string, blockHash: Journal['blockHash']): Journal {
  const journal: Journal = { label, entries: [], rules: [], blockHash, held: [], heldTaken: 0, checking: new Set() };
  journals.push(journal);
  return journal;
}

/** Every proxy's journal in this test process. */
export function allJournals(): readonly Journal[] {
  return journals;
}

/** Resolves once every check of a held final block that has begun in the journal is done, those begun meanwhile too. */
export async function heldChecked(journal: Journal): Promise<void> {
  while (journal.checking.size > 0) await Promise.all([...journal.checking]);
}

/** The changes of a held final block not yet said; taking them says them, so each is said once. */
export function takeHeld(journal: Journal): string[] {
  const changes = journal.held.slice(journal.heldTaken);
  journal.heldTaken = journal.held.length;
  return changes;
}

/** A case's context, as its hooks read it: whether it passed, and where its notes are printed. */
export interface CaseContext {
  passed?: boolean;
  diagnostic?: (message: string) => void;
}

const atEnd: Array<(failed: boolean, t: CaseContext) => Promise<void>> = [];

/** Work for each case's end (the couriers' print, tests/support/courier.ts), told whether the case failed. */
export function atCaseEnd(work: (failed: boolean, t: CaseContext) => Promise<void>): void {
  atEnd.push(work);
}

// The one hook at each case's end: the checks of any held final block finished, the work for the case's end done with
// what decides failure, and the case failed where a held final block changed, saying so. It is the last thing a case
// runs, so the print comes before it.
afterEach(async (context) => {
  const t = context as unknown as CaseContext;
  const changes: string[] = [];
  for (const journal of journals) {
    await heldChecked(journal);
    for (const change of takeHeld(journal)) changes.push(`${journal.label}: ${change}`);
  }
  const failed = t.passed === false || changes.length > 0;
  for (const work of atEnd) {
    try {
      await work(failed, t);
    } catch {
      // The work says its own failure; the case's own result stands.
    }
  }
  if (changes.length > 0) {
    for (const change of changes) t.diagnostic?.(`the final block the rig held changed: ${change}`);
    throw new Error(`the final block the rig held changed: ${changes.join('; ')}`);
  }
});

const decimal = (v: unknown): string => (typeof v === 'string' && /^0x[0-9a-fA-F]+$/.test(v) ? BigInt(v).toString() : String(v));

/** The block a request named, or the transaction it named, by its method; null where it names neither, or where what it carries is a signed transaction. */
export function namedBy(method: string, params: unknown[]): string | null {
  const block = (v: unknown): string | null => {
    if (typeof v === 'string') return /^0x[0-9a-fA-F]{1,16}$/.test(v) ? decimal(v) : v;
    if (typeof v === 'object' && v !== null && typeof (v as { blockHash?: unknown }).blockHash === 'string') return (v as { blockHash: string }).blockHash;
    if (typeof v === 'object' && v !== null && typeof (v as { blockNumber?: unknown }).blockNumber === 'string') return decimal((v as { blockNumber: string }).blockNumber);
    return null;
  };
  switch (method) {
    case 'eth_getBlockByNumber':
    case 'eth_getBlockByHash':
      return block(params[0]);
    case 'eth_getTransactionReceipt':
    case 'eth_getTransactionByHash':
    case 'debug_traceTransaction':
      return typeof params[0] === 'string' ? params[0] : null;
    case 'eth_sendRawTransaction':
    case 'eth_sendTransaction':
      return null;
    default:
      return params.length === 0 ? null : block(params[params.length - 1]);
  }
}

/** What an answer said, typed by its method: never a node's own words, and never more than the fields named here. */
export function answerOf(method: string, text: string | null): string | null {
  if (text === null) return null;
  let doc: { result?: unknown; error?: { code?: unknown } };
  try {
    doc = JSON.parse(text) as typeof doc;
  } catch {
    return 'not JSON';
  }
  if (doc.error !== undefined) return `error ${String(doc.error?.code)}`;
  const r = doc.result;
  if (r === null || r === undefined) return 'null';
  switch (method) {
    case 'eth_getBlockByNumber':
    case 'eth_getBlockByHash': {
      const b = r as { number?: unknown; hash?: unknown; timestamp?: unknown; parentHash?: unknown };
      return `block ${decimal(b.number)} ${String(b.hash)} time ${decimal(b.timestamp)} parent ${String(b.parentHash)}`;
    }
    case 'eth_getTransactionReceipt': {
      const t = r as { blockNumber?: unknown; blockHash?: unknown; status?: unknown };
      return `receipt in block ${decimal(t.blockNumber)} ${String(t.blockHash)} status ${decimal(t.status)}`;
    }
    case 'eth_getTransactionCount':
    case 'eth_blockNumber':
    case 'eth_estimateGas':
    case 'eth_maxPriorityFeePerGas':
    case 'eth_gasPrice':
    case 'eth_chainId':
    case 'eth_getBalance':
      return decimal(r);
    case 'eth_sendRawTransaction':
      return typeof r === 'string' ? `taken as ${r}` : 'answered';
    default:
      return typeof r === 'string' ? `answered, ${Math.max(0, (r.length - 2) / 2)} bytes` : 'answered';
  }
}
