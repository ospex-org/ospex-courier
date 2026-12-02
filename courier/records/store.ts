import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { checkServerIdentity, type PeerCertificate } from 'node:tls';
import pg from 'pg';
import { LOOPBACK_HOSTS } from '../config';
import { createConditions, type Conditions } from './conditions';
import { createEvents, type Events } from './events';
import { createGames, createOrders, type Games, type Orders } from './orders';
import { createRuns, type Runs } from './runs';
import { createStops, type Stops } from './stops';

// The courier's own Postgres (db/schema.sql): how it is reached, and the
// records kept in it. The release step and the web process open their
// connection through openPool, and nowhere else.

export class StoreRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StoreRefused';
  }
}

/**
 * The certificate authorities the courier verifies its database against, off
 * this machine: db/database-ca.pem, the public bundle of the database
 * service's authorities, copied byte for byte from where its source publishes
 * it (the README names the source and the digest).
 */
const PINNED_AUTHORITY = new URL('../../db/database-ca.pem', import.meta.url);

/** The authorities a connection is verified against: the PEM text, the name it is known by, and its certificates' count. */
export interface DatabaseAuthority {
  pem: string;
  /** The name a line or a refusal gives it, never its text. */
  source: 'DATABASE_CA_FILE' | 'db/database-ca.pem';
  certificates: number;
}

/**
 * The authority a connection to `url` is verified against. A file that
 * DATABASE_CA_FILE names applies to any host (an empty setting names none).
 * With none named, a database on this machine is reached plain (null), and
 * one off it is verified against the pinned bundle; where that file is
 * absent, null, and connectionSettings refuses the host. A named file that
 * cannot be read refuses rather than falling back to anything, and so does a
 * file whose text is not PEM certificates alone. `pinned` is the bundle's
 * place: only the tests name another, to stand in for it.
 */
export function databaseAuthority(url: URL, named: string | undefined, pinned: URL = PINNED_AUTHORITY): DatabaseAuthority | null {
  if (named !== undefined && named !== '') {
    let text: string;
    try {
      text = readFileSync(named, 'utf8');
    } catch {
      throw new StoreRefused('DATABASE_CA_FILE could not be read');
    }
    return checkedAuthority(text, 'DATABASE_CA_FILE');
  }
  if (LOOPBACK_HOSTS.has(url.hostname)) return null;
  let text: string;
  try {
    text = readFileSync(pinned, 'utf8');
  } catch {
    return null;
  }
  return checkedAuthority(text, 'db/database-ca.pem');
}

/**
 * A file's text as authorities: every PEM block in it a certificate, at least
 * one of them, and each one parsed. Nonempty text is not a certificate, and a
 * private key in the file is refused rather than handed to TLS. Whether the
 * certificates' issuers are trusted, and whether the server's certificate
 * names the host, are TLS's checks at the connection.
 */
function checkedAuthority(text: string, source: DatabaseAuthority['source']): DatabaseAuthority {
  const labels = [...text.matchAll(/-----BEGIN ([^\r\n]*?)-----/g)].map((m) => m[1]);
  if (labels.some((label) => label !== 'CERTIFICATE')) throw new StoreRefused(`${source} holds a block that is not a certificate; remove it`);
  if (labels.length === 0) throw new StoreRefused(`${source} holds no certificate; name a file of PEM certificates`);
  const blocks = text.match(/-----BEGIN CERTIFICATE-----\r?\n[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
  if (blocks.length !== labels.length) throw new StoreRefused(`${source} holds a certificate that does not parse; replace the file`);
  for (const block of blocks) {
    try {
      new X509Certificate(block);
    } catch {
      throw new StoreRefused(`${source} holds a certificate that does not parse; replace the file`);
    }
  }
  return { pem: text, source, certificates: blocks.length };
}

/** The line the web process and the release print before their first connection: what the database is verified against. */
export function authorityLine(authority: DatabaseAuthority | null): string {
  return authority === null
    ? 'courier: the database is on this machine and is reached without TLS'
    : `courier: the database's certificate will be verified against ${authority.source} (${authority.certificates} certificates)`;
}

/**
 * pg's settings for DATABASE_URL. Only the URL's user, password, host, port
 * and database are read; its query options are ignored, so none of them (such
 * as sslmode=disable) can replace the TLS settings decided here.
 *
 * With an authority the connection uses TLS and checks the server's
 * certificate against that authority and its name against the host, whatever
 * the host: that is how the tests prove the check against a test authority,
 * and how the app reaches its add-on. The name is checked here against the
 * host DATABASE_URL names, a DNS name or an address alike: pg gives TLS a
 * name to check for a DNS name only, and for an address none. With no
 * authority, a database on this machine is reached plain, and one anywhere
 * else is refused.
 */
export function connectionSettings(databaseUrl: string, authority: string | null, max = 4): pg.PoolConfig {
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    throw new StoreRefused('DATABASE_URL could not be read as a postgres:// URL');
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') throw new StoreRefused('DATABASE_URL could not be read as a postgres:// URL');
  const local = LOOPBACK_HOSTS.has(url.hostname);
  if (authority === null && !local) {
    throw new StoreRefused('DATABASE_URL names a database off this machine and no certificate authority is pinned (db/database-ca.pem): it is not reached with verification off');
  }
  const database = decodeURIComponent(url.pathname.replace(/^\//, ''));
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1');
  return {
    host,
    port: url.port === '' ? 5432 : Number(url.port),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    ...(database === '' ? {} : { database }),
    ssl: authority === null ? false : { ca: authority, rejectUnauthorized: true, checkServerIdentity: (_name: string, cert: PeerCertificate) => checkServerIdentity(host, cert) },
    max,
    connectionTimeoutMillis: POOL_WAIT_MS,
  };
}

/** How long a request waits for a connection of a pool before it is answered as the database being unavailable. */
export const POOL_WAIT_MS = 10_000;

/** The message pg gives when that wait runs out; it carries no code. */
export const POOL_WAIT_EXHAUSTED = /timeout exceeded when trying to connect/i;

/**
 * A pool on DATABASE_URL. The one function the release step and the web
 * process make their connection through, with the authority
 * databaseAuthority decided for it, or one a test passes. `max` is the pool's
 * connections: four for the reads and the records, one for the door (below).
 */
export function openPool(databaseUrl: string, authority: string | null, max = 4): pg.Pool {
  return new pg.Pool(connectionSettings(databaseUrl, authority, max));
}

const SCHEMA = new URL('../../db/schema.sql', import.meta.url);

/** Applies db/schema.sql: the release step, and the tests' throwaway databases. Every statement in it runs again safely. */
export async function applySchema(pool: pg.Pool): Promise<void> {
  await pool.query(await readFile(SCHEMA, 'utf8'));
}

/** The error's short code, such as ECONNREFUSED or a Postgres SQLSTATE, found down its cause chain. */
export function failureCode(err: unknown): string | undefined {
  let e: unknown = err;
  for (let depth = 0; depth < 8 && typeof e === 'object' && e !== null; depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && /^[A-Z0-9_]{2,48}$/.test(code)) return code;
    e = (e as { cause?: unknown }).cause;
  }
  return undefined;
}

/** " (CODE)" for an error that carries a short code, else "". A driver's message can name the host or the user, so only the code is shown. */
export function errorCode(err: unknown): string {
  const code = failureCode(err);
  return code === undefined ? '' : ` (${code})`;
}

/** The codes Node gives a TLS connection whose certificate, or the name in it, does not check out. */
const CERTIFICATE_CODES = new Set([
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'HOSTNAME_MISMATCH',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_DECRYPT_CERT_SIGNATURE',
  'UNABLE_TO_DECODE_ISSUER_PUBLIC_KEY',
  'CERT_SIGNATURE_FAILURE',
  'CERT_NOT_YET_VALID',
  'CERT_HAS_EXPIRED',
  'ERROR_IN_CERT_NOT_BEFORE_FIELD',
  'ERROR_IN_CERT_NOT_AFTER_FIELD',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'CERT_CHAIN_TOO_LONG',
  'CERT_REVOKED',
  'INVALID_CA',
  'PATH_LENGTH_EXCEEDED',
  'INVALID_PURPOSE',
  'CERT_UNTRUSTED',
  'CERT_REJECTED',
]);

export function isCertificateFailure(err: unknown): boolean {
  const code = failureCode(err);
  return code !== undefined && CERTIFICATE_CODES.has(code);
}

/** The sentence for a database the courier cannot use. It names DATABASE_URL and no part of it. */
export function databaseRefusal(err: unknown): string {
  return isCertificateFailure(err)
    ? `DATABASE_URL: the database's certificate did not verify${errorCode(err)}`
    : `DATABASE_URL: the database did not answer${errorCode(err)}`;
}

/**
 * The columns this build reads and writes, by table. Start-up refuses unless
 * every one is there: db/schema.sql's IF NOT EXISTS matches names only, so a
 * table made by an earlier schema is found out here and not at the first
 * statement that needs the column. Passing says nothing about indexes,
 * constraints or triggers.
 */
export const COLUMNS_USED: ReadonlyArray<readonly [table: string, column: string]> = [
  ['runs', 'id'],
  ['runs', 'started_at'],
  ['runs', 'stopped_at'],
  ['runs', 'stop_reason'],
  ['events', 'number'],
  ['events', 'at'],
  ['events', 'run'],
  ['events', 'kind'],
  ['events', 'order_hash'],
  ['events', 'bet_hash'],
  ['events', 'account'],
  ['events', 'game_id'],
  ['events', 'reason'],
  ['events', 'facts'],
  ['conditions', 'id'],
  ['conditions', 'key'],
  ['conditions', 'opened_at'],
  ['conditions', 'opened_line'],
  ['conditions', 'cleared_at'],
  ['conditions', 'cleared_line'],
  ['conditions', 'facts'],
  ['orders', 'hash'],
  ['orders', 'role'],
  ['orders', 'account'],
  ['orders', 'game_id'],
  ['orders', 'scorer'],
  ['orders', 'line_ticks'],
  ['orders', 'position_type'],
  ['orders', 'odds_tick'],
  ['orders', 'risk_amount'],
  ['orders', 'nonce'],
  ['orders', 'expiry'],
  ['orders', 'min_fill'],
  ['orders', 'signature'],
  ['orders', 'market_key'],
  ['orders', 'side'],
  ['orders', 'record_number'],
  ['orders', 'received_at'],
  ['orders', 'received_block'],
  ['orders', 'received_hash'],
  ['orders', 'received_time'],
  ['orders', 'ended'],
  ['orders', 'ended_at'],
  ['orders', 'ended_block'],
  ['orders', 'ended_block_hash'],
  ['orders', 'ended_final'],
  ['orders', 'bet_state'],
  ['stops', 'hash'],
  ['stops', 'account'],
  ['stops', 'received_at'],
  ['stops', 'ahead'],
  ['stops', 'message_id'],
  ['stops', 'original'],
  ['stops', 'original_expiry'],
  ['stops', 'grant_number'],
  ['stop_messages', 'id'],
  ['stop_messages', 'account'],
  ['stop_messages', 'signer'],
  ['stop_messages', 'message'],
  ['stop_messages', 'signature'],
  ['stop_messages', 'received_at'],
  ['stop_messages', 'block_number'],
  ['stop_messages', 'block_hash'],
  ['stop_messages', 'block_time'],
  ['accounts', 'account'],
  ['accounts', 'budget'],
  ['accounts', 'budget_at'],
  ['accounts', 'refused'],
  ['accounts', 'last_refused_at'],
  ['games', 'game_id'],
  ['games', 'start'],
  ['games', 'reporters_published'],
  ['games', 'start_unreadable_at'],
  ['lanes', 'sender'],
  ['lanes', 'epoch'],
  ['lanes', 'owner_run'],
  ['lanes', 'held_bet'],
  ['lanes', 'reservation'],
  ['lanes', 'open_cross'],
  ['lanes', 'reserved_at'],
  ['lanes', 'shut_line'],
  ['lanes', 'verified_nonce_to'],
  ['lanes', 'verified_block_number'],
  ['lanes', 'verified_block_hash'],
  ['crosses', 'bet_hash'],
  ['crosses', 'lane'],
  ['crosses', 'epoch'],
  ['crosses', 'reservation'],
  ['crosses', 'block_number'],
  ['crosses', 'block_hash'],
  ['crosses', 'block_time'],
  ['crosses', 'sender'],
  ['crosses', 'nonce'],
  ['crosses', 'gas_limit'],
  ['crosses', 'max_fee_per_gas'],
  ['crosses', 'max_priority_fee'],
  ['crosses', 'tx_hash'],
  ['crosses', 'state'],
  ['crosses', 'hand_offs'],
  ['crosses', 'node_answer'],
  ['crosses', 'receipt_block_number'],
  ['crosses', 'receipt_block_hash'],
  ['crosses', 'final_block_number'],
  ['crosses', 'final_block_hash'],
  ['crosses', 'replaced_by'],
  ['crosses', 'revert_reason'],
  ['crosses', 'not_sent_reason'],
  ['crosses', 'checked'],
  ['crosses', 'updated_at'],
  ['crosses', 'intent_at'],
  ['crosses', 'signed_at'],
  ['crosses', 'gate_at'],
  ['crosses', 'answered_at'],
  ['crosses', 'receipt_seen_at'],
  ['crosses', 'outcome_at'],
  ['crosses', 'gas_used'],
  ['crosses', 'effective_gas_price'],
  ['crosses', 'revert_evidence'],
  ['crosses', 'revert_data'],
  ['crosses', 'replaced_by_ours'],
  ['crosses', 'recorded'],
  ['legs', 'bet_hash'],
  ['legs', 'position'],
  ['legs', 'order_hash'],
  ['legs', 'expected_maker_risk'],
  ['legs', 'expected_taker_risk'],
  ['legs', 'recorded_maker_risk'],
  ['legs', 'recorded_taker_risk'],
  ['legs', 'skip_reason'],
];

/** The tables the schema makes, all of which must exist. */
export const TABLES = ['orders', 'stops', 'stop_messages', 'lanes', 'crosses', 'legs', 'events', 'conditions', 'accounts', 'runs', 'games'] as const;

/** The tables and columns of COLUMNS_USED and TABLES that the database does not have, as "table" or "table.column". */
export async function missingSchema(pool: pg.Pool): Promise<string[]> {
  const { rows } = await pool.query<{ table_name: string; column_name: string }>(
    `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = current_schema()`,
  );
  const have = new Set(rows.map((r) => `${r.table_name}.${r.column_name}`));
  const tables = new Set(rows.map((r) => r.table_name));
  const missing: string[] = [];
  for (const t of TABLES) if (!tables.has(t)) missing.push(t);
  for (const [t, c] of COLUMNS_USED) if (tables.has(t) && !have.has(`${t}.${c}`)) missing.push(`${t}.${c}`);
  return missing;
}

/** A table's size and its rows, as the database reports them: the estimate of rows the planner keeps, and the bytes with indexes. */
export interface TableFigures {
  table: string;
  /** The planner's estimate of live rows, refreshed by analyze; -1 before the first. */
  rowsEstimated: number;
  bytesWithIndexes: number;
  /** bytesWithIndexes over the rows, where there are rows enough for the figure to mean anything (1,000 or more); else null. */
  bytesPerRow: number | null;
}

export interface Store {
  /** The pool every read and record goes through: four connections. */
  pool: pg.Pool;
  /**
   * The door's own pool, one connection: the admission transaction of a post
   * (the budgets' rows, locked, through the record's commit, a read of the chain
   * inside it) runs on it, one post at a time in this process. Posts wait for
   * it holding nothing, so they never hold the other pool's connections idle
   * on the courier's row, and every other route is answered meanwhile; the
   * courier's row serializes the posts across processes anyway. A post that
   * waits the pool's time out is answered as the database being unavailable.
   */
  door: pg.Pool;
  /**
   * The lane's own pool, one connection: the bet's check runs its transactions and its two statements (the candidate
   * query and the marks) on it, each a statement or a short transaction, never held across a read of the chain. So
   * the book's readers waiting on the node never keep the lane waiting for a connection; only a row lock can.
   */
  lane: pg.Pool;
  runs: Runs;
  events: Events;
  conditions: Conditions;
  orders: Orders;
  stops: Stops;
  games: Games;
  /** The database's size in bytes, as the database reports it. */
  databaseSize(): Promise<number>;
  /** The number of the newest report line (a condition's opening or clearing, or an incident), or null. */
  newestReportLine(): Promise<number | null>;
  /** The orders table's maintenance settings, as the database holds them (pg_class.reloptions). */
  maintenance(): Promise<Record<string, string>>;
  /** The size and rows of the tables that grow with every admitted request. */
  growth(): Promise<TableFigures[]>;
  close(): Promise<void>;
}

const REPORT_KINDS = ['condition opened', 'condition cleared', 'incident'];

export function createStore(pool: pg.Pool, door: pg.Pool, log: (line: string) => void = () => undefined, lane: pg.Pool = door): Store {
  // An idle connection the database drops raises an error on the pool itself, which with no listener would end the
  // process. It is logged by its code and the pool makes a new connection at the next query.
  pool.on('error', (err) => log(`database: an idle connection failed${errorCode(err)}`));
  door.on('error', (err) => log(`database: the door's idle connection failed${errorCode(err)}`));
  if (lane !== door) lane.on('error', (err) => log(`database: the lane's idle connection failed${errorCode(err)}`));
  return {
    pool,
    door,
    lane,
    runs: createRuns(pool),
    events: createEvents(pool),
    conditions: createConditions(pool),
    orders: createOrders(pool),
    stops: createStops(pool),
    games: createGames(),
    async databaseSize() {
      const { rows } = await pool.query<{ size: string }>('SELECT pg_database_size(current_database())::text AS size');
      return Number(rows[0]?.size ?? '0');
    },
    async newestReportLine() {
      const { rows } = await pool.query<{ number: string | null }>('SELECT max(number) AS number FROM events WHERE kind = ANY($1)', [REPORT_KINDS]);
      const n = rows[0]?.number;
      return n === null || n === undefined ? null : Number(n);
    },
    async maintenance() {
      // The orders table of this schema, named with its schema: another schema's table of the same name is not it.
      const { rows } = await pool.query<{ reloptions: string[] | null }>(
        `SELECT c.reloptions FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = current_schema() AND c.relname = 'orders' AND c.relkind = 'r'`,
      );
      const out: Record<string, string> = {};
      for (const option of rows[0]?.reloptions ?? []) {
        const i = option.indexOf('=');
        if (i > 0) out[option.slice(0, i)] = option.slice(i + 1);
      }
      return out;
    },
    async growth() {
      const { rows } = await pool.query<{ table: string; rows: string; bytes: string }>(
        `SELECT c.relname AS table, c.reltuples::text AS rows, pg_total_relation_size(c.oid)::text AS bytes
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = current_schema() AND c.relkind = 'r' AND c.relname IN ('orders', 'events', 'stops', 'stop_messages', 'crosses', 'legs', 'accounts')
         ORDER BY c.relname`,
      );
      return rows.map((r) => {
        const estimated = Math.round(Number(r.rows));
        const bytes = Number(r.bytes);
        return { table: r.table, rowsEstimated: estimated, bytesWithIndexes: bytes, bytesPerRow: estimated >= 1000 ? Math.round(bytes / estimated) : null };
      });
    },
    async close() {
      await Promise.all([pool.end(), door.end(), ...(lane === door ? [] : [lane.end()])]);
    },
  };
}
