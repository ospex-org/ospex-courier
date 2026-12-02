import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  getContractAddress,
  http,
  keccak256,
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
} from 'viem';
import { mnemonicToAccount, type HDAccount } from 'viem/accounts';
import { MULTICALL_ADDRESS } from '../../courier/chain/abi';
import { openRigTimeline, type RigAction, type RigTimeline } from './journal';

// The chain rig: a local chain (anvil) with the set deployed from the
// contracts repository pinned as a submodule, from its build artifacts. A
// six-decimal coin; a stock timelock with a test key as its proposer and a
// 60-second delay; the games set, with a fixture reporter as its first-n
// reporter, so games can be created and their starts written; the betting set,
// bootstrapped and finalized; the relay; a signpost with the set's entry,
// added through the timelock as it will be live; accounts with coin, an
// allowance to the positions contract and the relay registered. Every
// contract of the set is the production contract. What the rig does to its
// chain is kept on its timeline (tests/support/journal.ts), on the clock the
// proxy's journal keeps, for the print of a courier's start.

const ARTIFACTS = new URL('../../contracts/out/', import.meta.url);

/** The pinned commit of the contracts repository: what the entry's commit field carries. */
export const CONTRACTS_COMMIT: Hex = '0xe017cf330a2680afab82b65752611070d5c0bb25';

/** anvil's own test mnemonic; its accounts hold the local chain's coin and nothing else, anywhere. */
const TEST_MNEMONIC = 'test test test test test test test test test test test junk';

export const CHAIN_ID = 31337;
export const TIMELOCK_DELAY = 60n;
/** The games set's launch terms, written out: n 24 hours, the day-7 and day-30 clocks, 1 USDC. */
export const TERMS = { window: 86_400n, day7Clock: 604_800n, day30Clock: 2_592_000n, fee: 1_000_000n };
/** What each funded account starts with: 1,000,000 USDC in six decimals. */
export const PURSE = 1_000_000_000_000n;

export interface Artifact {
  abi: Abi;
  bytecode: Hex;
}

export function artifact(file: string, name: string): Artifact {
  const json = JSON.parse(readFileSync(new URL(`${file}/${name}.json`, ARTIFACTS), 'utf8')) as { abi: Abi; bytecode: { object: Hex } };
  return { abi: json.abi, bytecode: json.bytecode.object };
}

export interface Rig {
  url: string;
  anvil: ChainProcess;
  publicClient: PublicClient;
  accounts: {
    deployer: HDAccount;
    timelockKey: HDAccount;
    maker: HDAccount;
    taker: HDAccount;
    /** The relay's first sender: the courier's key, account 4 of the local chain's published test accounts. */
    sender: HDAccount;
    /** Another courier's sender: the key of a second relay the funded accounts register, for the tests' own Crosses. */
    otherSender: HDAccount;
    creator: HDAccount;
    stranger: HDAccount;
  };
  addresses: {
    timelock: Address;
    coin: Address;
    reporter: Address;
    /** Every first-n reporter the games set approves, in order: the reporter, and a second where the rig is asked for two. */
    reporters: Address[];
    games: Address;
    core: Address;
    markets: Address;
    positions: Address;
    matching: Address;
    moneyline: Address;
    spread: Address;
    total: Address;
    relay: Address;
    /** Another courier's relay: the tests send their own Crosses through it, so the courier's key sends only its own. */
    otherRelay: Address;
    signpost: Address;
  };
  /** The betting entry's number on the signpost. */
  bettingEntryId: bigint;
  /** The one game created, its start written. */
  gameId: bigint;
  abis: Record<string, Abi>;
  rpc(method: string, params: unknown[]): Promise<unknown>;
  mine(blocks: number): Promise<void>;
  increaseTime(seconds: bigint): Promise<void>;
  setCode(address: Address, code: Hex): Promise<void>;
  /** Runs a call on `target` through the timelock as it runs live: the key schedules it, the delay passes, a stranger executes it. */
  throughTimelock(target: Address, data: Hex): Promise<void>;
  wallet(account: HDAccount): WalletClient;
  /** A transaction from `who`, mined; throws when it reverts. */
  write(who: HDAccount, to: Address, abi: Abi, functionName: string, args?: readonly unknown[]): Promise<Hex>;
  read<T>(to: Address, abi: Abi, functionName: string, args?: readonly unknown[]): Promise<T>;
  /** The account at this index of the test mnemonic. */
  account(index: number): HDAccount;
  /** Gives an account coin, an allowance to the positions contract and the relay registered. */
  fund(who: HDAccount): Promise<void>;
  /** The next block mined carries this time. */
  setNextBlockTime(time: bigint): Promise<void>;
  /** The latest block's time. */
  time(): Promise<bigint>;
  /** One more game, created by the creator; its start written by the reporter when `startWritten` is true. Returns its id. */
  createGame(options?: { startWritten?: boolean }): Promise<bigint>;
  /**
   * What the rig did to its chain, on the clock the proxy's journal keeps: each mining or time change, snapshot or revert
   * and each transaction of its own, with when it began and ended; and the chain's new heads while a courier starts.
   */
  timeline: RigTimeline;
  close(): Promise<void>;
}

/** The rig's requests that change its chain, kept on its timeline: the chain's own methods, and a transaction it sends. */
const CHANGES = /^(anvil_|evm_)|^eth_sendRawTransaction$|^eth_sendTransaction$/;

export interface ChainProcess {
  process: ChildProcess;
  port: number;
}

async function freePort(): Promise<number> {
  const { createServer } = await import('node:net');
  return new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const address = s.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

async function startAnvil(genesisTime?: bigint, keptStates?: number): Promise<ChainProcess> {
  const port = await freePort();
  const at = genesisTime === undefined ? [] : ['--timestamp', genesisTime.toString()];
  // A chain that keeps only its latest states: its blocks and receipts are all kept, and so is the state at each of
  // the latest blocks, the number given; it mines tens of thousands of empty blocks about twice as fast.
  const kept = keptStates === undefined ? [] : ['--prune-history', String(keptStates)];
  const child = spawn('anvil', ['--port', String(port), '--host', '127.0.0.1', '--chain-id', String(CHAIN_ID), '--silent', ...at, ...kept], {
    stdio: 'ignore',
    env: { ...process.env, FOUNDRY_DISABLE_NIGHTLY_WARNING: '1' },
  });
  // The chain never outlives the test process, and never keeps it alive: a test that fails before its rig is
  // closed must not leave a chain running or a runner waiting on it. The listener leaves with the child.
  child.unref();
  const onExit = () => {
    if (child.exitCode === null) child.kill();
  };
  process.once('exit', onExit);
  child.once('exit', () => process.off('exit', onExit));
  const url = `http://127.0.0.1:${port}`;
  const started = Date.now();
  for (;;) {
    if (child.exitCode !== null) throw new Error(`anvil exited with ${child.exitCode} before it listened`);
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }) });
      if (res.ok) break;
    } catch {
      // not yet
    }
    if (Date.now() - started > 30_000) throw new Error('anvil did not listen within 30 seconds');
    await new Promise((r) => setTimeout(r, 100));
  }
  return { process: child, port };
}

/**
 * Starts the rig. `genesisTime` starts the chain's clock at that second instead of the wall clock's: a chain a day
 * behind the wall clock is made so, since a running chain's time never goes back. `coin` chooses the set's coin.
 * `blockTime` puts the chain on a clock once the set is deployed and the accounts funded: a block every that many
 * seconds, with its pool open, so a transaction waits for the next block and a test can place one of its own, at a
 * higher tip, before another in the same block. Without it every transaction is mined at once, in a block of its own.
 * `keptStates` keeps the state at only that many of the latest blocks, every block and receipt still kept: for a chain
 * that must grow by a day of blocks inside a test's time.
 */
export async function startRig(options: { genesisTime?: bigint; coin?: 'TestCoin' | 'RefusingCoin' | 'FalseCoin'; blockTime?: number; keptStates?: number; reporters?: 1 | 2 } = {}): Promise<Rig> {
  const anvil = await startAnvil(options.genesisTime, options.keptStates);
  const url = `http://127.0.0.1:${anvil.port}`;
  const transport = http(url, { retryCount: 0 });
  const chain = { id: CHAIN_ID, name: 'rig', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [url] } } } as const;
  const publicClient = createPublicClient({ chain, transport, pollingInterval: 50 });
  const account = (index: number) => mnemonicToAccount(TEST_MNEMONIC, { addressIndex: index });
  const accounts = {
    deployer: account(0),
    timelockKey: account(1),
    maker: account(2),
    taker: account(3),
    sender: account(4),
    creator: account(5),
    stranger: account(6),
    otherSender: account(7),
  };
  const wallet = (who: HDAccount) => createWalletClient({ account: who, chain, transport });
  const timeline = openRigTimeline(`the rig's chain on port ${anvil.port}`, `ws://127.0.0.1:${anvil.port}`);
  /** One of the rig's changes to its chain, kept on its timeline from its start to its end: a raw transaction by its hash alone. */
  const kept = async <T,>(what: string, work: () => Promise<T>, answered: (v: T) => string | null): Promise<T> => {
    const action: RigAction = { at: Date.now(), done: null, what, answer: null };
    timeline.actions.push(action);
    try {
      const v = await work();
      action.answer = answered(v);
      return v;
    } catch (err) {
      action.answer = `failed (${err instanceof Error ? err.name : typeof err})`;
      throw err;
    } finally {
      action.done = Date.now();
    }
  };
  const said = (v: unknown): string | null => (typeof v === 'string' ? (v.length > 80 ? `${v.slice(0, 80)}…` : v) : v === null || v === undefined ? null : typeof v === 'boolean' || typeof v === 'number' ? String(v) : 'answered');
  const rpc = async (method: string, params: unknown[]): Promise<unknown> => {
    const once = async () => {
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      const body = (await res.json()) as { result?: unknown; error?: { message: string } };
      if (body.error) throw new Error(`${method}: ${body.error.message}`);
      return body.result;
    };
    if (!CHANGES.test(method)) return once();
    const shown = method === 'eth_sendRawTransaction' && typeof params[0] === 'string' ? [`a transaction ${keccak256(params[0] as Hex)}`] : params;
    return kept(`${method} ${JSON.stringify(shown)}`, once, said);
  };

  const abis: Record<string, Abi> = {};
  const deploy = async (who: HDAccount, file: string, name: string, args: readonly unknown[] = []): Promise<Address> => {
    const art = artifact(file, name);
    abis[name] = art.abi;
    const hash = await wallet(who).deployContract({ abi: art.abi, bytecode: art.bytecode, args, account: who, chain } as never);
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success' || !receipt.contractAddress) throw new Error(`deploying ${name} failed`);
    return receipt.contractAddress;
  };
  const write = (who: HDAccount, to: Address, abi: Abi, functionName: string, args: readonly unknown[] = []): Promise<Hex> =>
    kept(
      `a transaction of ${who.address}: ${functionName} on ${to}`,
      async () => {
        const hash = await wallet(who).sendTransaction({ to, data: encodeFunctionData({ abi, functionName, args } as never), account: who, chain } as never);
        const receipt = await publicClient.waitForTransactionReceipt({ hash });
        if (receipt.status !== 'success') throw new Error(`${functionName} on ${to} reverted`);
        return hash;
      },
      (hash) => hash,
    );
  const read = async <T,>(to: Address, abi: Abi, functionName: string, args: readonly unknown[] = []): Promise<T> =>
    (await publicClient.readContract({ address: to, abi, functionName, args } as never)) as T;

  // The multicall contract, at the address it has on Polygon.
  const multicall = JSON.parse(readFileSync(new URL('../fixtures/multicall3.json', import.meta.url), 'utf8')) as { code: Hex; codeHash: Hex };
  if (keccak256(multicall.code) !== multicall.codeHash) throw new Error('the multicall fixture does not hash as it says');
  await rpc('anvil_setCode', [MULTICALL_ADDRESS, multicall.code]);

  // The stock timelock: the key proposes and cancels, anyone executes, no admin.
  const timelock = await deploy(accounts.deployer, 'TimelockController.sol', 'TimelockController', [TIMELOCK_DELAY, [accounts.timelockKey.address], ['0x0000000000000000000000000000000000000000'], '0x0000000000000000000000000000000000000000']);
  // A six-decimal coin; anyone mints.
  // The coin: the plain test coin, or one that can refuse (a blocked account's transfer, a pay-back), each built from
  // the pinned fixtures. Whichever it is, its interface is the plain coin's and more, and is kept as TestCoin's too.
  const coinName = options.coin ?? 'TestCoin';
  const coin = await deploy(accounts.deployer, 'CoinFixtures.sol', coinName);
  if (coinName !== 'TestCoin') abis.TestCoin = abis[coinName] as Abi;
  // The reporter needs the games address at its own deploy, and the games set needs the reporter's: predict the
  // games address from the deployer's nonce, as the deploy script will. Where the rig is asked for two first-n
  // reporters, the second is deployed after the first, and every game copies both.
  const reporterCount = options.reporters ?? 1;
  const nonce = await publicClient.getTransactionCount({ address: accounts.deployer.address });
  const predictedGames = getContractAddress({ from: accounts.deployer.address, nonce: BigInt(nonce + reporterCount) });
  const reporter = await deploy(accounts.deployer, 'GamesBase.sol', 'MockReporter', [predictedGames]);
  const reporters = [reporter];
  if (reporterCount === 2) reporters.push(await deploy(accounts.deployer, 'GamesBase.sol', 'MockReporter', [predictedGames]));
  const reporterHashes = await Promise.all(reporters.map(async (r) => keccak256((await publicClient.getCode({ address: r })) ?? '0x')));
  const games = await deploy(accounts.deployer, 'OspexGames.sol', 'OspexGames', [timelock, coin, TERMS, reporters, reporters.map(() => 1), reporterHashes]);
  if (games.toLowerCase() !== predictedGames.toLowerCase()) throw new Error('the games set did not land at its predicted address');

  // The betting set: the core with the games set and the coin, the six modules on the core, bootstrapped under
  // their types, finalized.
  // The block itself, not getBlockNumber, which the client caches for its polling interval.
  const coreDeployBlock = (await publicClient.getBlock()).number;
  const core = await deploy(accounts.deployer, 'OspexBetting.sol', 'OspexBetting', [games, coin]);
  const markets = await deploy(accounts.deployer, 'OspexMarkets.sol', 'OspexMarkets', [core]);
  const positions = await deploy(accounts.deployer, 'OspexPositions.sol', 'OspexPositions', [core]);
  const matching = await deploy(accounts.deployer, 'OspexMatching.sol', 'OspexMatching', [core]);
  const moneyline = await deploy(accounts.deployer, 'OspexMoneylineScorer.sol', 'OspexMoneylineScorer', [core]);
  const spread = await deploy(accounts.deployer, 'OspexSpreadScorer.sol', 'OspexSpreadScorer', [core]);
  const total = await deploy(accounts.deployer, 'OspexTotalScorer.sol', 'OspexTotalScorer', [core]);
  const coreAbi = abis.OspexBetting as Abi;
  const types = await Promise.all(['MARKET_MODULE', 'POSITION_MODULE', 'MATCHING_MODULE', 'MONEYLINE_SCORER_MODULE', 'SPREAD_SCORER_MODULE', 'TOTAL_SCORER_MODULE'].map((t) => read<Hex>(core, coreAbi, t)));
  await write(accounts.deployer, core, coreAbi, 'bootstrapModules', [types, [markets, positions, matching, moneyline, spread, total]]);
  await write(accounts.deployer, core, coreAbi, 'finalize');

  // The relay, with its first sender; and another courier's, with a sender of its own.
  const relay = await deploy(accounts.deployer, 'OspexCourierRelay.sol', 'OspexCourierRelay', [matching, accounts.sender.address]);
  const otherRelay = await deploy(accounts.deployer, 'OspexCourierRelay.sol', 'OspexCourierRelay', [matching, accounts.otherSender.address]);

  // The signpost: the games set is its first entry, written by the constructor; the betting set is added through
  // the timelock, as a set is listed live.
  const signpost = await deploy(accounts.deployer, 'OspexSignpost.sol', 'OspexSignpost', [timelock, 0, '0x0000000000000000000000000000000000000000', [games], CONTRACTS_COMMIT, coreDeployBlock - 1n]);
  const signpostAbi = abis.OspexSignpost as Abi;
  const timelockAbi = abis.TimelockController as Abi;
  let salt = 0;
  const throughTimelock = async (target: Address, data: Hex): Promise<void> => {
    const s: Hex = `0x${(++salt).toString(16).padStart(64, '0')}`;
    const zero: Hex = `0x${'0'.repeat(64)}`;
    await write(accounts.timelockKey, timelock, timelockAbi, 'schedule', [target, 0n, data, zero, s, TIMELOCK_DELAY]);
    await rpc('evm_increaseTime', [Number(TIMELOCK_DELAY)]);
    await rpc('anvil_mine', ['0x1']);
    await write(accounts.stranger, timelock, timelockAbi, 'execute', [target, 0n, data, zero, s]);
  };
  await throughTimelock(
    signpost,
    encodeFunctionData({ abi: signpostAbi, functionName: 'addEntry', args: [1, coin, [core, markets, positions, matching, moneyline, spread, total, relay], CONTRACTS_COMMIT, coreDeployBlock] } as never),
  );
  const bettingEntryId = (await read<bigint>(signpost, signpostAbi, 'entryCount')) - 1n;

  // Two accounts with coin, an allowance to the positions contract and the relay registered; a creator who can
  // pay the creation fee.
  const coinAbi = abis.TestCoin as Abi;
  const matchingAbi = abis.OspexMatching as Abi;
  const fund = async (who: HDAccount): Promise<void> => {
    // anvil gives ether to its first ten accounts only; any other needs some to pay for its own transactions.
    await rpc('anvil_setBalance', [who.address, `0x${(100n * 10n ** 18n).toString(16)}`]);
    await write(accounts.deployer, coin, coinAbi, 'mint', [who.address, PURSE]);
    await write(who, coin, coinAbi, 'approve', [positions, 2n ** 256n - 1n]);
    await write(who, matching, matchingAbi, 'registerCourier', [relay]);
    await write(who, matching, matchingAbi, 'registerCourier', [otherRelay]);
  };
  for (const who of [accounts.maker, accounts.taker]) await fund(who);
  await write(accounts.deployer, coin, coinAbi, 'mint', [accounts.creator.address, PURSE]);
  await write(accounts.creator, coin, coinAbi, 'approve', [games, 2n ** 256n - 1n]);

  // One game, its start written by the first-n reporter: a game the courier carries.
  const gamesAbi = abis.OspexGames as Abi;
  const readings = [
    { seat: 1, kind: 2, homeScore: 104, awayScore: 97 },
    { seat: 2, kind: 2, homeScore: 104, awayScore: 97 },
    { seat: 3, kind: 1, homeScore: 88, awayScore: 90 },
    { seat: 4, kind: 0, homeScore: 0, awayScore: 0 },
  ];
  let gamesMade = 0;
  const createGame = async (options: { startWritten?: boolean } = {}): Promise<bigint> => {
    const now = (await publicClient.getBlock()).timestamp;
    const date = now + 86_400n;
    const n = ++gamesMade;
    await write(accounts.creator, games, gamesAbi, 'createGame', ['nba', `Home ${n}`, `Away ${n}`, date, [{ seat: 3, id: `g-${77_120 + n}` }, { seat: 1, id: String(18_432 + n) }], TERMS.fee]);
    const id = await read<bigint>(games, gamesAbi, 'gameCount');
    if (options.startWritten !== false) {
      await write(accounts.deployer, reporter, abis.MockReporter as Abi, 'send', [{ gameId: id, kind: 1, start: date + 613n, homeScore: 0, awayScore: 0, readings, payout: '0x0000000000000000000000000000000000000000' }]);
    }
    return id;
  };
  const gameId = await createGame();

  // Enough blocks behind the head for a read 50 back, a second apart, so the block 50 back has an earlier time than
  // the head: the node check's timed call needs two blocks of two times.
  await rpc('anvil_mine', ['0x3c', '0x1']);

  // The clock, where one is asked for: from here a block every `blockTime` seconds, and no block for a transaction alone.
  if (options.blockTime !== undefined) {
    await rpc('evm_setAutomine', [false]);
    await rpc('evm_setIntervalMining', [options.blockTime]);
  }

  return {
    url,
    anvil,
    publicClient,
    accounts,
    addresses: { timelock, coin, reporter, reporters, games, core, markets, positions, matching, moneyline, spread, total, relay, otherRelay, signpost },
    bettingEntryId,
    gameId,
    abis,
    rpc,
    async mine(blocks) {
      await rpc('anvil_mine', [`0x${blocks.toString(16)}`]);
    },
    async increaseTime(seconds) {
      await rpc('evm_increaseTime', [Number(seconds)]);
      await rpc('anvil_mine', ['0x1']);
    },
    async setCode(address, code) {
      await rpc('anvil_setCode', [address, code]);
    },
    throughTimelock,
    wallet,
    write,
    read,
    account,
    fund,
    async setNextBlockTime(time) {
      await rpc('evm_setNextBlockTimestamp', [Number(time)]);
    },
    async time() {
      return (await publicClient.getBlock()).timestamp;
    },
    createGame,
    timeline,
    async close() {
      timeline.closed = true;
      const child = anvil.process;
      if (child.exitCode !== null || child.signalCode !== null) return;
      // The chain's process is held from here until it has exited, and the wait's own timer too: a file's close goes
      // on to drop its database after this, and a test process with nothing else left to wait on would otherwise end
      // first, with the close never finished and the database left behind.
      child.ref();
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2_000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
        child.kill();
      });
    },
  };
}
