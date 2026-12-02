import { createServer, request as httpRequest, type Server } from 'node:http';
import { once } from 'node:events';
import { gzipSync } from 'node:zlib';
import { keccak256, type Hex } from 'viem';
import { answerOf, callOf, headerFor, headerOf, heldChecked, isMulticall, namedBy, openJournal, probeDiffers, probeOf, refOf, starting, takeHeld, type JournalEntry } from './journal';

// A small proxy between the courier and the chain, which the tests control.
// It counts requests and their bytes, by method, as they ARRIVE, so a request
// the node rejects or one still being answered is in the count; it can refuse
// one, drop one with no answer, answer one itself, hold one, pass one on and
// hold the chain's answer, keep a raw transaction from the chain while it
// answers it taken, or pass it on. It answers the `finalized` tag itself, so
// the test decides which block is final. Everything the courier asks of the
// chain goes through it, and nothing else does: the tests speak to the chain on
// the rig's own address. It outlives a courier's restart, so its counts are
// across the lives of the process. Each request's own arrival and answer are
// timed, so a hand-off is tied to its transaction by its bytes and its time.

export interface Counted {
  method: string;
  requestBytes: number;
  /** The answer's bytes once answered; 0 while the request is still being answered. */
  answerBytes: number;
  /** How the proxy dealt with it: `arrived` until it has been answered. */
  how: 'arrived' | 'passed' | 'refused' | 'answered' | 'held' | 'dropped' | 'withheld' | 'passedThenRefused' | 'stalledBody' | 'sized';
  /** A raw transaction's own bytes, as the request carried them, so that one transaction's requests are counted by its bytes. */
  sent?: string;
  /** Any other request's params, as it carried them: the block a count or a block's read names, among them. */
  params?: unknown[];
  /** When the request arrived at the proxy, and when the proxy answered it, in ms since the epoch: what one request's own time was. */
  arrivedAt: number;
  answeredAt?: number;
}

/** The courier's sends, which this build must never make: counted at the proxy as they arrive. */
export interface Sends {
  eth_sendRawTransaction: number;
  eth_sendTransaction: number;
}

interface JsonRpcRequest {
  jsonrpc: string;
  id: unknown;
  method: string;
  params?: unknown[];
}

export type Rule =
  | { kind: 'refuse'; code: number; message: string }
  /** Refuse the nth request of the method to arrive since the rule was set (1 the first), where `refuse(nth)` says so; pass the others on. */
  | { kind: 'refuseWhen'; refuse: (nth: number) => boolean; code: number; message: string }
  /** Refuse the requests of the method whose params `refuse` picks, with this error and no data; pass the others on. */
  | { kind: 'refuseIf'; refuse: (params: unknown[]) => boolean; code: number; message: string }
  | { kind: 'answer'; result: (params: unknown[]) => unknown }
  | { kind: 'rewrite'; params: (params: unknown[]) => unknown[] }
  /** Pass the request on, and answer with the node's result changed: the chain made to say something else. */
  | { kind: 'rewriteResult'; result: (params: unknown[], result: unknown) => unknown }
  /**
   * Hold every request of the method until released, or only the ones `when` picks by their params, the others
   * passing as if no rule stood; `arrived` is told of the first one held. Released, a held request is answered
   * under the rule then in force.
   */
  | { kind: 'hold'; released: Promise<void>; arrived: () => void; when?: (params: unknown[]) => boolean }
  /**
   * Pass the request on, and send the chain's answer's status, its headers and the first half of its body, then hold
   * the rest until released, where `when` picks the request by its params (every request of the method without it):
   * an answer whose body stops partway. Released, the connection is closed, the rest never sent. `arrived` is told of
   * the first one stalled.
   */
  | { kind: 'stallBody'; released: Promise<void>; arrived: () => void; when?: (params: unknown[]) => boolean }
  /** Answer nothing: the connection is closed with no answer, as a node that dropped the request. */
  | { kind: 'drop' }
  /** The next request only: its connection closed before the request reaches the node, with no answer; the rule goes as it arrives. */
  | { kind: 'dropOnce' }
  /**
   * Pass the request on at once, and hold the chain's answer until released: the node has the request, and the
   * courier does not hear what it said. Released with `drop`, the connection is closed with no answer.
   */
  | { kind: 'passHold'; passed: () => void; released: Promise<{ drop: boolean }> }
  /**
   * A raw transaction answered taken by the proxy itself, with its hash, and kept from the chain: the courier is told
   * the node took it while the chain never sees it, until the test hands it on.
   */
  | { kind: 'withhold'; kept: (raw: string) => void }
  /**
   * Pass the request on to the chain, and answer it with this error in place of the chain's answer, where `when` picks
   * it by its params (every request of the method without it): the node has the request, and the client hears a named
   * error. `forwarded` is told the chain's own answer to each, in the order they came.
   */
  | { kind: 'passThenError'; code: number; message: string; when?: (params: unknown[]) => boolean; forwarded: (answer: string) => void }
  /** An answer of an exact size, decoded, written as `oversize` says (see ChainProxy.oversize). */
  | ({ kind: 'oversize'; sent: SizedAnswer[]; left: number } & OversizeAsk);

/** What `oversize` answers with: its size decoded, its encoding, its length, and what the answer is. */
export interface OversizeAsk {
  /** The answer's size after decoding, exactly. */
  bytes: number;
  /** `gzip`: sent compressed, with content-encoding gzip, so the bytes on the wire are fewer than `bytes`. */
  encoding: 'identity' | 'gzip';
  /** `true`: the true length of the bytes sent (for gzip, the encoded length). `absent`: chunked, with none. */
  length: 'true' | 'absent';
  /** The request is passed on to the chain first, so a hand-off lands; then its answer is replaced. */
  forward?: boolean;
  /** The answer's member: `result` unless the test names another, as a misspelled one. */
  key?: string;
  /** `not json`: the answer is `bytes` bytes of text that is not JSON at all. */
  body?: 'json' | 'not json';
  /** Only the requests `when` picks by their params; the others pass as if no rule stood. */
  when?: (params: unknown[]) => boolean;
  /** How many requests are answered so, then the rule is lifted. Every request without it. */
  times?: number;
}

/** One answer `oversize` wrote: its size decoded and on the wire, and whether the whole of it went out before the connection closed. */
export interface SizedAnswer {
  decoded: number;
  onWire: number;
  /** True once every byte was handed to the connection and it finished; false where the client closed it first. */
  whole: Promise<boolean>;
}

export interface ChainProxy {
  url: string;
  counted: Counted[];
  /** Requests of the method that have arrived (every method when none is named), answered or not. */
  count(method?: string): number;
  /** The two sends, as they have arrived. */
  sends(): Sends;
  /** Apply a rule to every request of the method until the rule is lifted. */
  rule(method: string, rule: Rule | null): void;
  /** Lift every rule. */
  clear(): void;
  /** The block the proxy answers for the `finalized` tag: by number, read from the node on each request. Null: pass the tag on. */
  setFinal(number: bigint | null): void;
  /**
   * The `finalized` tag answered as the block this many below the latest, read from the node on each request: a chain
   * whose final block follows its head, as Polygon's does. Null: lift it. `setFinal` with a number wins over it.
   */
  finalFollows(lag: bigint | null): void;
  /**
   * Hold every request of the method until `release` is called; `arrived` resolves when the first such request has
   * arrived. `release(then)` lets the held requests go on under `then` (a rule left in force for the method), or under
   * no rule: passed on to the node. With `when`, only the requests it picks by their params are held, and `arrived`
   * is the arrival of the first of those: every other request of the method passes on as if no rule stood. A held
   * request is let go by `release` and by nothing else: lifting the rules (`clear`) holds no later request and
   * lets none go that is held already.
   */
  hold(method: string, when?: (params: unknown[]) => boolean): { arrived: Promise<void>; release(then?: Rule | null): void };
  /**
   * The requests of the method that `when` picks (every one without it) are answered with the chain's answer's status,
   * headers and the first half of its body, and the rest held until `release`, which closes their connections and lifts
   * the rule; `arrived` resolves when the first such answer has begun.
   */
  stallBody(method: string, when?: (params: unknown[]) => boolean): { arrived: Promise<void>; release(): void };
  /**
   * The changes seen of a final block the test held at a height and not yet said, each said whole: a hash, in an answer
   * the proxy gave for a block at that height, other than the one the block had when it was held; or another hash at
   * that height when the hold was let go or moved. Taking them says them; those not taken fail the case at its end.
   */
  heldFinalChanged(): string[];
  /** Resolves once every check of a held final block that has begun is done: the held block's own hash read among them. */
  heldFinalChecked(): Promise<void>;
  /** Every request of the method, from now until the rule is lifted, is dropped: its connection closed with no answer. */
  drop(method: string): void;
  /**
   * The next request of the method is refused its connection: closed before the request reaches the node, with no
   * answer. The rule is lifted as that request arrives, so a later one passes as usual.
   */
  dropNext(method: string): void;
  /**
   * The next request of the method is passed on to the chain at once and its answer held: `passed` resolves once the
   * chain has the request; `release()` answers with what the chain said, `release({ drop: true })` closes the
   * connection with no answer. The rule is lifted as the first such request arrives, so a later one passes as usual.
   */
  passAndHold(method: string): { passed: Promise<void>; release(how?: { drop?: boolean }): void };
  /**
   * Every raw transaction from now on is answered taken, with its own hash, by the proxy itself, and kept from the
   * chain. `kept` holds them in the order they came; `forward` hands them to the chain, in that order, and returns
   * the chain's answers; `stop` lifts the rule, so later ones pass as usual.
   */
  withhold(): { kept: string[]; arrived: Promise<void>; forward(): Promise<unknown[]>; stop(): void };
  /**
   * The requests of the method that `when` picks by their params (every one without it) are passed on to the chain,
   * and each is answered with this error in place of the chain's answer: the node has the request, and the client
   * hears a named error. `forwarded` holds the chain's own answers, in the order they came; `stop` lifts the rule.
   */
  passThenError(method: string, error: { code: number; message: string }, when?: (params: unknown[]) => boolean): { forwarded: unknown[]; stop(): void };
  /**
   * The requests of the method are answered with a JSON-RPC answer whose size after decoding is exactly `bytes`: its
   * `result` a string padded to fit (or the member `key` names), or text that is not JSON. `gzip` sends it compressed;
   * `length: 'true'` declares the true length of the bytes sent, `absent` sends it chunked. With `forward`, the chain
   * has the request first. `sent` holds each answer as it was written, in order; `stop` lifts the rule.
   */
  oversize(ask: OversizeAsk & { method: string }): { sent: SizedAnswer[]; stop(): void };
  close(): Promise<void>;
}

export async function startProxy(upstreamUrl: string): Promise<ChainProxy> {
  const rules = new Map<string, Rule>();
  const counted: Counted[] = [];
  let finalNumber: bigint | null = null;
  let finalLag: bigint | null = null;
  // What this proxy saw, for the print of a failed case alone (tests/support/journal.ts): no request's answer, wait or
  // count changes for it.
  const journal = openJournal('the chain proxy', async (number) => {
    try {
      const block = (JSON.parse(await upstream(JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'eth_getBlockByNumber', params: [`0x${number.toString(16)}`, false] }))) as { result?: { hash?: string } | null }).result;
      return block?.hash ?? null;
    } catch {
      return null;
    }
  });
  let journalled = 0;
  const changed = (what: string, finalAt?: bigint) => journal.rules.push({ at: Date.now(), what, ...(finalAt === undefined ? {} : { finalNumber: finalAt }) });

  // The final block the test holds at a height, by its hash too: the hash the block had when it was held, read from the
  // chain past the proxy, against every block the proxy answers at that height, whatever the request named, and against
  // the block at that height when the hold is let go or moved. A change is kept in the journal, said whole: the rig
  // fails its case on it where it holds or lets go of the block (tests/support/named.ts, tests/support/lives.ts), and
  // every case fails at its end on one not yet said (tests/support/journal.ts).
  let pin: { number: bigint; kept: Promise<string | null> } | null = null;
  const later = (work: () => Promise<void>) => {
    const p: Promise<void> = work()
      .catch(() => undefined)
      .finally(() => journal.checking.delete(p));
    journal.checking.add(p);
  };
  /** A block answered at the held height, or none answered for it, held to the hash the block had when it was held. */
  function checkHeld(method: string, params: unknown[], text: string | null): void {
    const held = pin;
    if (held === null || text === null || method !== 'eth_getBlockByNumber') return;
    const named = String(params[0]);
    const forHeld = named === 'finalized' || (/^0x[0-9a-fA-F]+$/.test(named) && BigInt(named) === held.number);
    let answered: { number: bigint; hash: string } | 'none' | null = null;
    try {
      const parsed = JSON.parse(text) as { result?: { number?: string; hash?: string } | null };
      if (parsed.result === null) answered = forHeld ? 'none' : null;
      else if (typeof parsed.result?.number === 'string' && typeof parsed.result.hash === 'string') answered = { number: BigInt(parsed.result.number), hash: parsed.result.hash.toLowerCase() };
    } catch {
      answered = null;
    }
    if (answered === null || (answered !== 'none' && answered.number !== held.number)) return;
    const seen = answered === 'none' ? 'no block' : answered.hash;
    later(async () => {
      const kept = await held.kept;
      if (kept !== null && kept !== seen) journal.held.push(`${new Date().toISOString()}: the final block held at ${held.number}, whose hash was ${kept} when it was held, was answered with ${seen}, to a request for ${named}`);
    });
  }

  /** The chain's block at a number, read past the proxy: its hash, `no block` where the chain has none there, or null where it could not be read. */
  async function chainBlock(number: bigint): Promise<string | null> {
    try {
      const parsed = JSON.parse(await upstream(JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'eth_getBlockByNumber', params: [`0x${number.toString(16)}`, false] }))) as { result?: { hash?: string } | null };
      if (parsed.result === null) return 'no block';
      return typeof parsed.result?.hash === 'string' ? parsed.result.hash.toLowerCase() : null;
    } catch {
      return null;
    }
  }

  async function upstream(body: string): Promise<string> {
    const target = new URL(upstreamUrl);
    return new Promise<string>((resolve, reject) => {
      const req = httpRequest(
        { hostname: target.hostname, port: target.port, path: target.pathname, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      req.end(body);
    });
  }

  /** How many requests of each method had arrived when its current rule was set: the nth under the rule counts from there. */
  const arrivedAtRule = new Map<string, number>();

  /**
   * A request passed on to the node. The finalized tag is answered here, under any rule as without one: by the block
   * the test named, or by the head less the lag, each read from the node by number. Every other request goes as it is.
   */
  async function passOn(req: JsonRpcRequest, params: unknown[], raw: string | null): Promise<{ text: string; standIn: boolean }> {
    if (req.method === 'eth_getBlockByNumber' && params[0] === 'finalized' && finalNumber !== null) {
      const text = await upstream(JSON.stringify({ jsonrpc: '2.0', id: req.id, method: 'eth_getBlockByNumber', params: [`0x${finalNumber.toString(16)}`, params[1] ?? false] }));
      return { text, standIn: true };
    }
    if (req.method === 'eth_getBlockByNumber' && params[0] === 'finalized' && finalLag !== null) {
      const head = JSON.parse(await upstream(JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'eth_blockNumber', params: [] }))) as { result: string };
      const latest = BigInt(head.result);
      const at = latest > finalLag ? latest - finalLag : 0n;
      const text = await upstream(JSON.stringify({ jsonrpc: '2.0', id: req.id, method: 'eth_getBlockByNumber', params: [`0x${at.toString(16)}`, params[1] ?? false] }));
      return { text, standIn: true };
    }
    return { text: await upstream(raw ?? JSON.stringify({ ...req, params })), standIn: false };
  }

  async function answerOne(req: JsonRpcRequest, raw: string): Promise<{ text: string | null; how: Counted['how']; stall?: Promise<void>; sized?: Extract<Rule, { kind: 'oversize' }> }> {
    const params = req.params ?? [];
    const rule = rules.get(req.method);
    if (rule?.kind === 'oversize' && (rule.when === undefined || rule.when(params))) {
      rule.left -= 1;
      if (rule.left <= 0) {
        rules.delete(req.method);
        changed(`${req.method}: the rule oversize spent`);
      }
      if (rule.forward === true) await upstream(raw);
      if (rule.body === 'not json') return { text: 'x'.repeat(rule.bytes), how: 'sized', sized: rule };
      const head = `{"jsonrpc":"2.0","id":${JSON.stringify(req.id)},"${rule.key ?? 'result'}":"`;
      const pad = rule.bytes - Buffer.byteLength(head) - 2;
      if (pad < 0) throw new Error(`oversize: ${rule.bytes} bytes cannot hold the answer's own ${Buffer.byteLength(head) + 2}`);
      return { text: `${head}${'0'.repeat(pad)}"}`, how: 'sized', sized: rule };
    }
    if (rule?.kind === 'drop') return { text: null, how: 'dropped' };
    if (rule?.kind === 'dropOnce') {
      // One request only, never passed on: the rule goes as it arrives, so the next of the method passes as usual.
      rules.delete(req.method);
      changed(`${req.method}: the drop of one request spent`);
      return { text: null, how: 'dropped' };
    }
    if (rule?.kind === 'passHold') {
      // One request only: the rule goes as this one arrives, so the next of the method passes as usual. `passed` once
      // the chain has answered it: the chain has the request; its answer waits here.
      rules.delete(req.method);
      changed(`${req.method}: the hold of one answer spent`);
      const text = await upstream(raw);
      rule.passed();
      const { drop } = await rule.released;
      return drop ? { text: null, how: 'dropped' } : { text, how: 'held' };
    }
    if (rule?.kind === 'withhold') {
      const rawTx = typeof params[0] === 'string' ? params[0] : '';
      rule.kept(rawTx);
      return { text: JSON.stringify({ jsonrpc: '2.0', id: req.id, result: keccak256(rawTx as `0x${string}`) }), how: 'withheld' };
    }
    if (rule?.kind === 'refuse') {
      return { text: JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: rule.code, message: rule.message } }), how: 'refused' };
    }
    if (rule?.kind === 'passThenError' && (rule.when === undefined || rule.when(params))) {
      // The chain has the request first, and answers it; then the client hears the error in place of that answer.
      const text = await upstream(raw);
      rule.forwarded(text);
      return { text: JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: rule.code, message: rule.message } }), how: 'passedThenRefused' };
    }
    if (rule?.kind === 'refuseWhen') {
      // This request is already counted as arrived, so the nth is the count since the rule less the ones before it.
      const nth = counted.filter((c) => c.method === req.method).length - (arrivedAtRule.get(req.method) ?? 0);
      if (rule.refuse(nth)) return { text: JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: rule.code, message: rule.message } }), how: 'refused' };
      return { text: (await passOn(req, params, raw)).text, how: 'passed' };
    }
    if (rule?.kind === 'refuseIf') {
      if (rule.refuse(params)) return { text: JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: rule.code, message: rule.message } }), how: 'refused' };
      return { text: (await passOn(req, params, raw)).text, how: 'passed' };
    }
    if (rule?.kind === 'answer') {
      return { text: JSON.stringify({ jsonrpc: '2.0', id: req.id, result: rule.result(params) }), how: 'answered' };
    }
    if (rule?.kind === 'rewrite') {
      const text = (await passOn(req, rule.params(params), null)).text;
      return { text, how: 'passed' };
    }
    if (rule?.kind === 'rewriteResult') {
      const text = (await passOn(req, params, raw)).text;
      const answer = JSON.parse(text) as Record<string, unknown>;
      if (!('result' in answer)) return { text, how: 'passed' };
      return { text: JSON.stringify({ ...answer, result: rule.result(params, answer.result) }), how: 'answered' };
    }
    if (rule?.kind === 'stallBody' && (rule.when === undefined || rule.when(params))) {
      rule.arrived();
      const passed = await passOn(req, params, raw);
      return { text: passed.text, how: 'stalledBody', stall: rule.released };
    }
    if (rule?.kind === 'hold' && (rule.when === undefined || rule.when(params))) {
      rule.arrived();
      await rule.released;
      // Answered under the rule in force now: the one the release installed, or none.
      const again = await answerOne(req, raw);
      return { text: again.text, how: again.text === null ? 'dropped' : 'held' };
    }
    // The finalized tag, answered here: the block the test named, or the head less the lag, read from the node by number.
    const passed = await passOn(req, params, raw);
    return { text: passed.text, how: passed.standIn ? 'answered' : 'passed' };
  }

  const server: Server = createServer((incoming, res) => {
    const chunks: Buffer[] = [];
    incoming.on('data', (c: Buffer) => chunks.push(c));
    incoming.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let parsed: JsonRpcRequest | JsonRpcRequest[];
      try {
        parsed = JSON.parse(raw) as JsonRpcRequest | JsonRpcRequest[];
      } catch {
        res.writeHead(400);
        return res.end();
      }
      const list = Array.isArray(parsed) ? parsed : [parsed];
      // Counted now, as they arrive: what the courier asked is on record before the node has said anything.
      const arrivedAt = Date.now();
      const arrived: Counted[] = list.map((r) => ({
        method: r.method,
        requestBytes: Buffer.byteLength(raw),
        answerBytes: 0,
        how: 'arrived' as const,
        arrivedAt,
        ...(r.method === 'eth_sendRawTransaction' && typeof r.params?.[0] === 'string' ? { sent: r.params[0] } : {}),
        ...(r.method !== 'eth_sendRawTransaction' && Array.isArray(r.params) ? { params: r.params } : {}),
      }));
      counted.push(...arrived);
      const logged: JournalEntry[] = list.map((r) => {
        const params = r.params ?? [];
        const rawTx = r.method === 'eth_sendRawTransaction' && typeof params[0] === 'string' && /^0x[0-9a-fA-F]*$/.test(params[0]) ? keccak256(params[0] as Hex).toLowerCase() : null;
        return { n: ++journalled, method: r.method, named: namedBy(r.method, params), ref: refOf(r.method, params), call: callOf(r.method, params), tx: rawTx, arrivedAt, answeredAt: null, how: 'arrived', answer: null, header: null };
      });
      journal.entries.push(...logged);
      Promise.all(list.map((r) => answerOne(r, JSON.stringify(r)))).then(
        (answers) => {
          const answeredAt = Date.now();
          logged.forEach((entry, i) => {
            const text = answers[i]?.text ?? null;
            const params = list[i]?.params ?? [];
            entry.answeredAt = answeredAt;
            entry.how = answers[i]?.how ?? 'passed';
            entry.answer = answerOf(entry.method, text);
            entry.header = headerOf(entry.method, text);
            // While a courier starts, a multicall's three block probes, decoded from the answer as it is passed on, beside
            // the header its block reference names: the start's node check's own call, as the courier read it.
            if (starting.open > 0 && isMulticall(entry.method, params)) {
              const ref = params[1] as { blockHash?: unknown } | undefined;
              const header = typeof ref?.blockHash === 'string' ? headerFor(journal, ref.blockHash) : null;
              const probe = probeOf(text);
              entry.probe = probe;
              entry.against = { header, differs: probeDiffers(probe, header) };
            }
            checkHeld(entry.method, params, text);
          });
          if (answers.some((a) => a.text === null)) {
            // Dropped: the connection is closed with no answer at all.
            arrived.forEach((entry, i) => {
              entry.how = answers[i]?.how ?? 'dropped';
              entry.answeredAt = answeredAt;
            });
            res.socket?.destroy();
            return;
          }
          const text = Array.isArray(parsed) ? `[${answers.map((a) => a.text).join(',')}]` : (answers[0]?.text ?? '');
          arrived.forEach((entry, i) => {
            entry.answerBytes = Buffer.byteLength(text);
            entry.how = answers[i]?.how ?? 'passed';
            entry.answeredAt = answeredAt;
          });
          const sized = answers.find((a) => a.sized !== undefined)?.sized;
          if (sized !== undefined) {
            writeSized(res, text, sized);
            return;
          }
          const stall = answers.find((a) => a.stall !== undefined)?.stall;
          if (stall !== undefined) {
            // The whole length declared, half the body sent, and the rest held: the client waits for bytes that never come.
            res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) });
            res.write(text.slice(0, Math.floor(text.length / 2)));
            void stall.then(() => res.socket?.destroy());
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(text);
        },
        () => {
          for (const entry of logged) Object.assign(entry, { answeredAt: Date.now(), how: 'failed', answer: 'the proxy answered 502: its request to the chain failed' });
          res.writeHead(502);
          res.end();
        },
      );
    });
  });
  /**
   * An answer of the size `oversize` asked, in pieces of 64 KiB as the connection takes them, so a client that stops
   * reading and closes is seen: `whole` is false where the connection closed before every byte went out.
   */
  function writeSized(res: import('node:http').ServerResponse, text: string, ask: OversizeAsk & { sent: SizedAnswer[] }): void {
    const plain = Buffer.from(text, 'utf8');
    const body = ask.encoding === 'gzip' ? gzipSync(plain) : plain;
    res.writeHead(200, {
      'content-type': 'application/json',
      ...(ask.encoding === 'gzip' ? { 'content-encoding': 'gzip' } : {}),
      ...(ask.length === 'true' ? { 'content-length': String(body.length) } : {}),
    });
    let offset = 0;
    let closed = false;
    const whole = new Promise<boolean>((resolve) => {
      res.once('close', () => {
        closed = true;
        resolve(res.writableFinished && offset >= body.length);
      });
    });
    ask.sent.push({ decoded: plain.length, onWire: body.length, whole });
    const pump = (): void => {
      while (!closed && offset < body.length) {
        const piece = body.subarray(offset, offset + 65_536);
        offset += piece.length;
        if (!res.write(piece)) {
          res.once('drain', pump);
          return;
        }
      }
      if (!closed) res.end();
    };
    pump();
  }

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  journal.label = `the chain proxy on port ${port}`;

  const count = (method?: string) => (method === undefined ? counted.length : counted.filter((c) => c.method === method).length);

  return {
    url: `http://127.0.0.1:${port}`,
    counted,
    count,
    sends() {
      return { eth_sendRawTransaction: count('eth_sendRawTransaction'), eth_sendTransaction: count('eth_sendTransaction') };
    },
    rule(method, rule) {
      changed(`${method}: ${rule === null ? 'its rule lifted' : `the rule ${rule.kind}`}`);
      if (rule === null) rules.delete(method);
      else {
        rules.set(method, rule);
        arrivedAtRule.set(method, count(method));
      }
    },
    clear() {
      changed('every rule lifted');
      rules.clear();
    },
    setFinal(number) {
      changed(number === null ? 'the final block no longer held at a number' : `the final block held at ${number}`, number ?? undefined);
      // The hold let go, or moved: the block at the height it held has the hash it had when it was held, or the change is kept.
      const was = pin;
      if (was !== null) {
        later(async () => {
          const kept = await was.kept;
          const now = await chainBlock(was.number);
          if (kept !== null && now !== null && kept !== now) journal.held.push(`${new Date().toISOString()}: the final block held at ${was.number}, whose hash was ${kept} when it was held, has ${now} at the release`);
        });
      }
      if (number === null) pin = null;
      else {
        // A height with no block yet, or one not read, keeps no hash, and nothing is held to one there.
        const kept = chainBlock(number).then((h) => (h === 'no block' ? null : h));
        pin = { number, kept };
        later(async () => {
          await kept;
        });
      }
      finalNumber = number;
    },
    heldFinalChanged() {
      return takeHeld(journal);
    },
    heldFinalChecked() {
      return heldChecked(journal);
    },
    finalFollows(lag) {
      changed(lag === null ? 'the final block no longer follows the head' : `the final block follows the head, ${lag} below it`);
      finalLag = lag;
    },
    stallBody(method, when) {
      let release = () => undefined as void;
      let arrivedResolve = () => undefined as void;
      const released = new Promise<void>((resolve) => (release = resolve));
      const arrived = new Promise<void>((resolve) => (arrivedResolve = resolve));
      changed(`${method}: the rule stallBody${when === undefined ? '' : ', of the requests it picks'}`);
      rules.set(method, { kind: 'stallBody', released, arrived: () => arrivedResolve(), ...(when === undefined ? {} : { when }) });
      return {
        arrived,
        release: () => {
          changed(`${method}: the stalled answers closed, the rule lifted`);
          rules.delete(method);
          release();
        },
      };
    },
    hold(method, when) {
      let release = () => undefined as void;
      let arrivedResolve = () => undefined as void;
      const released = new Promise<void>((resolve) => (release = resolve));
      const arrived = new Promise<void>((resolve) => (arrivedResolve = resolve));
      changed(`${method}: the rule hold${when === undefined ? '' : ', of the requests it picks'}`);
      rules.set(method, { kind: 'hold', released, arrived: () => arrivedResolve(), ...(when === undefined ? {} : { when }) });
      return {
        arrived,
        release: (then = null) => {
          changed(`${method}: the held requests let go${then === null ? '' : `, under the rule ${then.kind}`}`);
          if (then === null) rules.delete(method);
          else {
            rules.set(method, then);
            arrivedAtRule.set(method, count(method));
          }
          release();
        },
      };
    },
    drop(method) {
      changed(`${method}: the rule drop`);
      rules.set(method, { kind: 'drop' });
      arrivedAtRule.set(method, count(method));
    },
    dropNext(method) {
      changed(`${method}: the rule drop the next`);
      rules.set(method, { kind: 'dropOnce' });
      arrivedAtRule.set(method, count(method));
    },
    passAndHold(method) {
      let passedResolve = () => undefined as void;
      let releaseResolve = (_: { drop: boolean }) => undefined as void;
      const passed = new Promise<void>((resolve) => (passedResolve = resolve));
      const released = new Promise<{ drop: boolean }>((resolve) => (releaseResolve = resolve));
      changed(`${method}: the rule pass and hold the answer`);
      rules.set(method, { kind: 'passHold', passed: () => passedResolve(), released });
      return {
        passed,
        release: (how = {}) => {
          changed(`${method}: the held answer ${how.drop === true ? 'dropped' : 'let go'}`);
          releaseResolve({ drop: how.drop === true });
        },
      };
    },
    passThenError(method, error, when) {
      const forwarded: unknown[] = [];
      changed(`${method}: the rule pass, then answer error ${error.code}${when === undefined ? '' : ', for the requests it picks'}`);
      rules.set(method, { kind: 'passThenError', code: error.code, message: error.message, ...(when === undefined ? {} : { when }), forwarded: (answer) => forwarded.push(JSON.parse(answer) as unknown) });
      return {
        forwarded,
        stop: () => {
          changed(`${method}: the rule pass, then answer an error, lifted`);
          if (rules.get(method)?.kind === 'passThenError') rules.delete(method);
        },
      };
    },
    oversize(ask) {
      const { method, ...rest } = ask;
      const sent: SizedAnswer[] = [];
      changed(`${method}: the rule oversize, ${ask.bytes} bytes decoded, ${ask.encoding}, length ${ask.length}`);
      rules.set(method, { kind: 'oversize', sent, left: ask.times ?? Number.POSITIVE_INFINITY, ...rest });
      arrivedAtRule.set(method, count(method));
      return {
        sent,
        stop: () => {
          changed(`${method}: the rule oversize lifted`);
          if (rules.get(method)?.kind === 'oversize') rules.delete(method);
        },
      };
    },
    withhold() {
      const kept: string[] = [];
      let arrivedResolve = () => undefined as void;
      const arrived = new Promise<void>((resolve) => (arrivedResolve = resolve));
      changed('eth_sendRawTransaction: the rule withhold');
      rules.set('eth_sendRawTransaction', {
        kind: 'withhold',
        kept: (raw) => {
          kept.push(raw);
          arrivedResolve();
        },
      });
      return {
        kept,
        arrived,
        async forward() {
          const answers: unknown[] = [];
          for (const raw of kept) {
            const text = await upstream(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_sendRawTransaction', params: [raw] }));
            answers.push(JSON.parse(text) as unknown);
          }
          return answers;
        },
        stop() {
          changed('eth_sendRawTransaction: the rule withhold lifted');
          if (rules.get('eth_sendRawTransaction')?.kind === 'withhold') rules.delete('eth_sendRawTransaction');
        },
      };
    },
    close() {
      return new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    },
  };
}
