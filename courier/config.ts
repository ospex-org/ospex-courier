import { getAddress, isAddress, type Address, type Hex } from 'viem';

// The courier's settings, read from the environment. Every problem is listed
// at once, and no value is ever echoed: a problem names the setting and what
// is wrong with it.
//
// The list: the database, the node, where the set is, the key's address, the
// low-wallet mark, the door's accounts and the port.
// COURIER_ADDRESS is the address of the key the
// courier sends from: an address, not a secret. The bet's check is made from
// it, its lane is named by it, and the relay's sender is held to it at every
// check, so it is required, and never taken from the chain. The key itself
// (COURIER_KEYSTORE_JSON, COURIER_KEYSTORE_PASSWORD) is read at the start, in
// courier/startup.ts, and kept only inside the signer.

/** What DOOR_ACCOUNTS says where the door takes orders from every account. */
export const ANY_ACCOUNT = 'any';

/** The most addresses DOOR_ACCOUNTS may list. */
export const MAX_DOOR_ACCOUNTS = 64;

/** The accounts the door takes new orders from: any, or those on the operator's list, each address in lower case. */
export type DoorAccounts = typeof ANY_ACCOUNT | ReadonlySet<string>;

export interface CourierConfig {
  /** The courier's own Postgres. */
  databaseUrl: string;
  /** The node. https anywhere; plain http only to this machine, where the tests run a local chain. */
  rpcUrl: string;
  /** The signpost, and the betting entry's number on it: where the set is. */
  signpostAddress: Address;
  bettingEntryId: bigint;
  /** The address of the key the courier sends from: its lane's name, the sender of the bet's check, and what the relay's sender must be. */
  courierAddress: Address;
  /** Under this many POL the key's wallet is reported low. 3 unless set. */
  lowPol: number;
  /** The accounts the door takes new orders from. The door's rule and nothing else's: no bet's check or send reads it. */
  doorAccounts: DoorAccounts;
  port: number;
  /**
   * The file holding the certificate authority the database is verified
   * against, when it is not the pinned db/database-ca.pem: a test authority.
   * It can name another authority and nothing else; verification is never off.
   */
  databaseCaFile?: string;
  /**
   * The file holding the published list of reporters, when it is not the
   * repository's published-reporters.json: the tests name the rig's reporter.
   * It can name another list and nothing else; the game rule is never off.
   */
  publishedReportersFile?: string;
  /**
   * A transaction of the chain that reverted, which the node check at start
   * traces with the call tracer, to see that the node traces. Without it the
   * trace is not tried at start, and the courier still traces each reverted
   * Cross; a node that cannot trace refuses nothing.
   */
  traceCheckTransaction?: Hex;
}

export type ConfigResult = { ok: true; config: CourierConfig } | { ok: false; problems: string[] };

export const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** https anywhere; plain http only to this machine. */
export function isAcceptableRpcUrl(text: string): boolean {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return false;
  }
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
}

function isPostgresUrl(text: string): boolean {
  try {
    const url = new URL(text);
    return (url.protocol === 'postgres:' || url.protocol === 'postgresql:') && url.hostname !== '';
  } catch {
    return false;
  }
}

export const DEFAULT_LOW_POL = 3;

/** DOOR_ACCOUNTS as the door reads it, or what is wrong with it, which never echoes an entry. */
function readDoorAccounts(text: string): { accounts: DoorAccounts } | { problem: string } {
  if (text === '') return { problem: 'DOOR_ACCOUNTS is not set' };
  if (text === ANY_ACCOUNT) return { accounts: ANY_ACCOUNT };
  const entries = text.split(',').map((entry) => entry.trim());
  if (entries.includes(ANY_ACCOUNT)) return { problem: `DOOR_ACCOUNTS holds ${ANY_ACCOUNT} beside another entry: it must be ${ANY_ACCOUNT} alone, or a list of addresses` };
  if (!entries.every((entry) => isAddress(entry))) return { problem: `DOOR_ACCOUNTS must be ${ANY_ACCOUNT}, or a list of addresses separated by commas` };
  const listed = new Set(entries.map((entry) => entry.toLowerCase()));
  if (listed.size < entries.length) return { problem: 'DOOR_ACCOUNTS lists an address twice' };
  if (listed.size > MAX_DOOR_ACCOUNTS) return { problem: `DOOR_ACCOUNTS lists more than ${MAX_DOOR_ACCOUNTS} addresses` };
  return { accounts: listed };
}

/** Validates the courier's settings and names what is wrong. Never echoes a value. */
export function readCourierConfig(env: Record<string, string | undefined>): ConfigResult {
  const problems: string[] = [];
  const get = (name: string) => (env[name] ?? '').trim();

  const databaseUrl = get('DATABASE_URL');
  if (databaseUrl === '') problems.push('DATABASE_URL is not set');
  else if (!isPostgresUrl(databaseUrl)) problems.push('DATABASE_URL must be a postgres:// URL');

  const rpcUrl = get('POLYGON_RPC_URL');
  if (rpcUrl === '') problems.push('POLYGON_RPC_URL is not set');
  else if (!isAcceptableRpcUrl(rpcUrl)) problems.push('POLYGON_RPC_URL must be an https:// URL (plain http only to this machine, for a local chain)');

  const signpostAddress = get('SIGNPOST_ADDRESS');
  if (signpostAddress === '') problems.push('SIGNPOST_ADDRESS is not set');
  else if (!isAddress(signpostAddress)) problems.push('SIGNPOST_ADDRESS is not an address');

  const courierAddress = get('COURIER_ADDRESS');
  if (courierAddress === '') problems.push('COURIER_ADDRESS is not set');
  else if (!isAddress(courierAddress)) problems.push('COURIER_ADDRESS is not an address');

  const entryText = get('BETTING_ENTRY_ID');
  if (entryText === '') problems.push('BETTING_ENTRY_ID is not set');
  else if (!/^[0-9]{1,18}$/.test(entryText)) problems.push('BETTING_ENTRY_ID must be a whole number: the betting entry\'s place on the signpost');

  const lowPolText = get('COURIER_LOW_POL');
  let lowPol = DEFAULT_LOW_POL;
  if (lowPolText !== '') {
    if (!/^[0-9]{1,9}(\.[0-9]{1,18})?$/.test(lowPolText)) problems.push('COURIER_LOW_POL must be a number of POL, such as 3 or 2.5');
    else lowPol = Number(lowPolText);
  }

  const doorAccounts = readDoorAccounts(get('DOOR_ACCOUNTS'));
  if ('problem' in doorAccounts) problems.push(doorAccounts.problem);

  // 0 is a port too: any free one, which is how the tests start the process beside one another.
  const portText = get('PORT');
  const port = Number(portText);
  if (portText === '') problems.push('PORT is not set');
  else if (!/^[0-9]{1,5}$/.test(portText) || port > 65535) problems.push('PORT must be a whole number from 0 to 65535');

  const databaseCaFile = get('DATABASE_CA_FILE');
  const publishedReportersFile = get('PUBLISHED_REPORTERS_FILE');
  const traceCheckTransaction = get('TRACE_CHECK_TRANSACTION');
  if (traceCheckTransaction !== '' && !/^0x[0-9a-fA-F]{64}$/.test(traceCheckTransaction)) problems.push('TRACE_CHECK_TRANSACTION must be a transaction hash: 0x and 64 hex characters');

  if (problems.length > 0 || 'problem' in doorAccounts) return { ok: false, problems };
  return {
    ok: true,
    config: {
      databaseUrl,
      rpcUrl,
      signpostAddress: signpostAddress as Address,
      bettingEntryId: BigInt(entryText),
      courierAddress: getAddress(courierAddress),
      lowPol,
      doorAccounts: doorAccounts.accounts,
      port,
      ...(databaseCaFile === '' ? {} : { databaseCaFile }),
      ...(publishedReportersFile === '' ? {} : { publishedReportersFile }),
      ...(traceCheckTransaction === '' ? {} : { traceCheckTransaction: traceCheckTransaction.toLowerCase() as Hex }),
    },
  };
}
