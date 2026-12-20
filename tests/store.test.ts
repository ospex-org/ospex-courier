import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import pg from 'pg';
import { authorityLine, connectionSettings, databaseAuthority, databaseRefusal, errorCode, failureCode, isCertificateFailure, missingSchema, openPool, POOL_WAIT_EXHAUSTED, StoreRefused } from '../courier/records/store';
import { startService, StartupRefused } from '../courier/startup';
import { closeEach } from './support/close';
import { testServer } from './support/database';
import { runRelease } from './support/release';
import { makeAuthorities, startTlsFront, type TestAuthorities, type TlsFront } from './support/tls';

// The store's connection: what it reads from DATABASE_URL, and the TLS check
// proved against a test authority. A TLS front presents a certificate from
// authority A; the store connects when given A and is refused when given B,
// or when the certificate names another host. A database at 127.0.0.2 is off
// this machine to the courier, so it is verified against the pinned bundle,
// for which the tests stand authority A in (the release's own function, and
// the web's start, each given the stand-in; the production bundle is never
// touched). Its name is checked against the address itself. The release step
// makes its connection through the same function, so it is also run as the
// Procfile runs it, against a front, with each authority named.

const db = testServer();
let database: { name: string; url: string };
let authorities: TestAuthorities;
let front: TlsFront;
let otherNameFront: TlsFront;
/** At 127.0.0.2: A's certificate for that address; A's certificate for db.example.test; A's certificate for localhost and 127.0.0.1. */
let ipFront: TlsFront;
let ipOtherNameFront: TlsFront;
let ipLocalhostFront: TlsFront;
let serverPort: number;
let credentials: { user: string; password: string };

const run = promisify(execFile);
const ROOT = new URL('../', import.meta.url);

/** The database's URL through a front, with localhost as the host so the certificate's name is checked against it. */
function throughFront(port: number): string {
  const url = new URL(database.url);
  url.hostname = 'localhost';
  url.port = String(port);
  return url.toString();
}

/** A database's URL through a front, at the host the front listens on: localhost or 127.0.0.2. */
function through(f: TlsFront, host: 'localhost' | '127.0.0.2', name = database.name): string {
  const url = new URL(db.urlFor(name));
  url.hostname = host;
  url.port = String(f.port);
  return url.toString();
}

/** A file in the test authorities' folder, as a path and as the URL a stand-in for the pinned bundle is given as. */
const file = (name: string) => join(authorities.dir, name);
const standIn = (name: string) => pathToFileURL(file(name));

/** The web's settings, with a node that does not answer: a start that gets past its database refuses at the node. */
const WEB = {
  POLYGON_RPC_URL: 'http://127.0.0.1:1',
  SIGNPOST_ADDRESS: '0x9A676e781A523b5d0C0e43731313A708CB607508',
  BETTING_ENTRY_ID: '1',
  COURIER_ADDRESS: '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65',
  DOOR_ACCOUNTS: 'any',
  PORT: '0',
};
const AT_THE_NODE = /^POLYGON_RPC_URL: the node did not answer eth_chainId/;

/** The web's start, in this process: its refusal and the lines it printed. Every start here refuses, at its database or at its node. */
async function webStart(env: Record<string, string>, pinned?: URL): Promise<{ refusal: string; lines: string[] }> {
  const lines: string[] = [];
  try {
    const service = await startService({ ...WEB, ...env }, { log: (l) => lines.push(l), ...(pinned === undefined ? {} : { pinnedAuthority: pinned }) });
    await service.close();
  } catch (err) {
    assert.ok(err instanceof StartupRefused, `a refusal to start, not ${String(err)}`);
    return { refusal: err.message, lines };
  }
  assert.fail('the web started with no node to read');
}

before(async () => {
  database = await db.createWithSchema('store');
  const direct = new URL(database.url);
  serverPort = Number(direct.port === '' ? 5432 : direct.port);
  credentials = { user: decodeURIComponent(direct.username), password: decodeURIComponent(direct.password) };
  authorities = makeAuthorities();
  front = await startTlsFront(serverPort, authorities.serverCert, authorities.serverKey);
  otherNameFront = await startTlsFront(serverPort, authorities.otherNameCert, authorities.otherNameKey);
  ipFront = await startTlsFront(serverPort, authorities.ipCert, authorities.ipKey, '127.0.0.2');
  ipOtherNameFront = await startTlsFront(serverPort, authorities.otherNameCert, authorities.otherNameKey, '127.0.0.2');
  ipLocalhostFront = await startTlsFront(serverPort, authorities.serverCert, authorities.serverKey, '127.0.0.2');
  // The files a stand-in or DATABASE_CA_FILE can name: both authorities in one bundle; and four that hold no usable
  // certificate: nothing, plain text, a private key (authority A's own), and a certificate's block that does not parse.
  writeFileSync(file('ab.pem'), authorities.authorityA + authorities.authorityB);
  writeFileSync(file('empty.pem'), '');
  writeFileSync(file('text.pem'), 'these are the database authorities\n');
  writeFileSync(file('key.pem'), readFileSync(file('a.key'), 'utf8'));
  writeFileSync(file('unparsable.pem'), '-----BEGIN CERTIFICATE-----\nnot a certificate, though its block says so\n-----END CERTIFICATE-----\n');
});

after(() => closeEach(() => front.close(), () => otherNameFront.close(), () => ipFront.close(), () => ipOtherNameFront.close(), () => ipLocalhostFront.close(), () => db.end()));

test('only the URL\'s user, password, host, port and database are read; its options cannot turn TLS off', () => {
  const settings = connectionSettings('postgres://u:p%40ss@db.example:6543/courier?sslmode=disable&ssl=0', 'AUTHORITY PEM');
  assert.equal(settings.host, 'db.example');
  assert.equal(settings.port, 6543);
  assert.equal(settings.user, 'u');
  assert.equal(settings.password, 'p@ss');
  assert.equal(settings.database, 'courier');
  const ssl = settings.ssl as { ca?: unknown; rejectUnauthorized?: unknown; checkServerIdentity?: unknown };
  assert.deepEqual(Object.keys(ssl).sort(), ['ca', 'checkServerIdentity', 'rejectUnauthorized']);
  assert.equal(ssl.ca, 'AUTHORITY PEM');
  assert.equal(ssl.rejectUnauthorized, true);
  assert.equal(typeof ssl.checkServerIdentity, 'function');
});

test('with no authority, a database on this machine is reached plain and one elsewhere is refused', () => {
  assert.equal(connectionSettings('postgres://u:p@127.0.0.1:5440/c', null).ssl, false);
  assert.equal(connectionSettings('postgres://u:p@localhost/c', null).ssl, false);
  assert.throws(() => connectionSettings('postgres://u:p@db.example/c', null), (err: unknown) => err instanceof StoreRefused && /no certificate authority is pinned/.test(err.message));
  assert.throws(() => connectionSettings('mysql://u:p@127.0.0.1/c', null), StoreRefused);
  assert.throws(() => connectionSettings('not a url', null), StoreRefused);
});

test('a named authority file that cannot be read refuses, and falls back to nothing', () => {
  const off = new URL('postgres://u:p@db.example.test/c');
  assert.throws(() => databaseAuthority(off, join(authorities.dir, 'no-such-file.pem')), (err: unknown) => err instanceof StoreRefused && err.message === 'DATABASE_CA_FILE could not be read');
  assert.deepEqual(databaseAuthority(off, join(authorities.dir, 'a.pem')), { pem: authorities.authorityA, source: 'DATABASE_CA_FILE', certificates: 1 });
  // Where the pinned bundle is absent, there is no authority, and the host off this machine is refused before any connection.
  assert.equal(databaseAuthority(off, undefined, standIn('no-such-bundle.pem')), null);
  assert.throws(() => connectionSettings(off.toString(), null), (err: unknown) => err instanceof StoreRefused && /no certificate authority is pinned/.test(err.message));
});

test('given the authority that issued the server\'s certificate, the store connects over TLS', async () => {
  const before = front.handshakes;
  const pool = openPool(throughFront(front.port), authorities.authorityA);
  try {
    const { rows } = await pool.query<{ one: number; ssl: boolean }>('SELECT 1 AS one, (SELECT count(*) > 0 FROM pg_stat_ssl WHERE pid = pg_backend_pid() AND ssl) AS ssl');
    assert.equal(rows[0]?.one, 1);
    assert.equal(front.handshakes, before + 1, 'the connection went through the TLS front');
  } finally {
    await pool.end();
  }
});

test('given another authority, the store is refused, and names the refusal without the host', async () => {
  const before = front.handshakes;
  const pool = openPool(throughFront(front.port), authorities.authorityB);
  try {
    await assert.rejects(pool.query('SELECT 1'), (err: unknown) => {
      assert.ok(isCertificateFailure(err), `a certificate failure, not ${failureCode(err)}: ${(err as Error).message}`);
      const sentence = databaseRefusal(err);
      assert.match(sentence, /^DATABASE_URL: the database's certificate did not verify \([A-Z_]+\)$/);
      assert.ok(!sentence.includes('localhost') && !sentence.includes(String(front.port)));
      return true;
    });
    assert.equal(front.handshakes, before, 'no handshake completed');
  } finally {
    await pool.end();
  }
});

test('a certificate from the right authority for another name is refused on the name', async () => {
  const pool = openPool(throughFront(otherNameFront.port), authorities.authorityA);
  try {
    await assert.rejects(pool.query('SELECT 1'), (err: unknown) => {
      assert.ok(isCertificateFailure(err), `a certificate failure, not ${failureCode(err)}`);
      assert.equal(failureCode(err), 'ERR_TLS_CERT_ALTNAME_INVALID');
      return true;
    });
  } finally {
    await pool.end();
  }
});

test('the release step connects through the same function: applied with the right authority, refused with another', async () => {
  const env = { ...process.env, DATABASE_URL: throughFront(front.port), PATH: process.env.PATH };
  const good = await run(process.execPath, ['--import', 'tsx', 'scripts/apply-schema.ts'], { cwd: ROOT, env: { ...env, DATABASE_CA_FILE: join(authorities.dir, 'a.pem') } });
  assert.match(good.stdout, /^courier: the database's certificate will be verified against DATABASE_CA_FILE \(1 certificates\)\r?\nschema applied: db\/schema\.sql\r?\n$/);
  await assert.rejects(
    run(process.execPath, ['--import', 'tsx', 'scripts/apply-schema.ts'], { cwd: ROOT, env: { ...env, DATABASE_CA_FILE: join(authorities.dir, 'b.pem') } }),
    (err: unknown) => {
      const e = err as { code?: number; stdout?: string };
      assert.equal(e.code, 1);
      // What it is verified against, then one line, and nothing else: no URL, no host, no user, no password.
      assert.match(e.stdout ?? '', /^courier: the database's certificate will be verified against DATABASE_CA_FILE \(1 certificates\)\r?\nschema not applied: DATABASE_URL: the database's certificate did not verify \([A-Z_]+\)\r?\n$/);
      assert.ok(credentials.user !== '', 'the test URL names a user');
      return true;
    },
  );
  // A named file that is not there: refused, not reached with verification off.
  await assert.rejects(
    run(process.execPath, ['--import', 'tsx', 'scripts/apply-schema.ts'], { cwd: ROOT, env: { ...env, DATABASE_CA_FILE: join(authorities.dir, 'missing.pem') } }),
    (err: unknown) => {
      assert.match((err as { stdout?: string }).stdout ?? '', /^schema not applied: DATABASE_CA_FILE could not be read/m);
      return true;
    },
  );
});

test("a pool's wait for a connection that runs out is the driver's own codeless message, which the routes read as the database being unavailable", async () => {
  // One connection, a short wait: a second connect() while the first client is held waits the whole wait and fails.
  const pool = new pg.Pool({ ...connectionSettings(database.url, null, 1), connectionTimeoutMillis: 200 });
  const held = await pool.connect();
  try {
    await assert.rejects(pool.connect(), (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(failureCode(err), undefined, 'no code: the message is what tells it');
      assert.match(err.message, POOL_WAIT_EXHAUSTED);
      return true;
    });
  } finally {
    held.release();
    await pool.end();
  }
});

test('the failure helpers find a code down a cause chain and show nothing else', () => {
  const inner = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432 user=courier'), { code: 'ECONNREFUSED' });
  const outer = new Error('the pool failed', { cause: inner });
  assert.equal(failureCode(outer), 'ECONNREFUSED');
  assert.equal(errorCode(outer), ' (ECONNREFUSED)');
  assert.equal(databaseRefusal(outer), 'DATABASE_URL: the database did not answer (ECONNREFUSED)');
  assert.equal(errorCode(new Error('no code')), '');
  writeFileSync(join(authorities.dir, '.read'), 'the test ran');
});

// The pinned bundle and the host's identity.

const BUNDLE_SHA256 = '90a6f1a7978a1b1b096dca6c57511ca48d3b8cf052f8e704baf358f34ea2f21b';

test('the pinned bundle is the file its source publishes: its digest, and every block a certificate', (t) => {
  const bytes = readFileSync(new URL('../db/database-ca.pem', import.meta.url));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), BUNDLE_SHA256);
  const text = bytes.toString('utf8');
  const labels = [...text.matchAll(/-----BEGIN ([^\r\n]*?)-----/g)].map((m) => m[1]);
  const blocks = text.match(/-----BEGIN CERTIFICATE-----\n[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
  assert.ok(labels.length > 0 && labels.every((l) => l === 'CERTIFICATE'), 'every block is a certificate');
  assert.equal(blocks.length, labels.length, 'every block is whole');
  const notAfter = blocks.map((b) => new Date(new X509Certificate(b).validTo).toISOString()).sort();
  t.diagnostic(`db/database-ca.pem: ${blocks.length} certificates; notAfter from ${notAfter[0]} to ${notAfter.at(-1)}`);
  assert.equal(databaseAuthority(new URL('postgres://u:p@db.example.test/c'), undefined)?.certificates, blocks.length);
});

test('with no file named, a database off this machine is verified against the pinned bundle', () => {
  for (const host of ['db.example.test', '127.0.0.2', '[2001:db8::7]']) {
    for (const named of [undefined, '']) {
      const authority = databaseAuthority(new URL(`postgres://u:p@${host}:5432/c`), named);
      assert.equal(authority?.source, 'db/database-ca.pem');
      assert.equal(authority?.pem, readFileSync(new URL('../db/database-ca.pem', import.meta.url), 'utf8'), host);
    }
  }
});

test('a database on this machine is reached without TLS unless a file is named', async () => {
  assert.equal(databaseAuthority(new URL('postgres://u:p@localhost/d'), undefined), null);
  for (const host of ['localhost', '127.0.0.1', '[::1]']) {
    assert.equal(databaseAuthority(new URL(`postgres://u:p@${host}/d`), undefined), null, host);
    assert.equal(databaseAuthority(new URL(`postgres://u:p@${host}/d`), ''), null, host);
    assert.equal(databaseAuthority(new URL(`postgres://u:p@${host}/d`), file('a.pem'))?.source, 'DATABASE_CA_FILE', host);
  }
  // The release, at a database on this machine, plain: its line says so.
  const fresh = await db.createDatabase('plain');
  const release = await runRelease({ DATABASE_URL: db.urlFor(fresh) });
  assert.deepEqual(release, { code: 0, lines: ['courier: the database is on this machine and is reached without TLS', 'schema applied: db/schema.sql'] });
});

test('the pinned bundle verifies a test host, and the release applies the schema through it', async () => {
  const fresh = await db.createDatabase('pinned');
  const url = through(ipFront, '127.0.0.2', fresh);
  const before = ipFront.handshakes;
  // An empty database: the release has something to apply.
  const look = openPool(url, authorities.authorityA, 1);
  try {
    assert.ok((await missingSchema(look)).length > 0, 'the database starts without the schema');
    const release = await runRelease({ DATABASE_URL: url }, standIn('ab.pem'));
    assert.deepEqual(release, { code: 0, lines: ["courier: the database's certificate will be verified against db/database-ca.pem (2 certificates)", 'schema applied: db/schema.sql'] });
    assert.deepEqual(await missingSchema(look), []);
  } finally {
    await look.end();
  }
  // The web, given the same stand-in, gets past its database and its schema to the node.
  const web = await webStart({ DATABASE_URL: url }, standIn('ab.pem'));
  assert.match(web.refusal, AT_THE_NODE);
  assert.ok(web.lines.includes("courier: the database's certificate will be verified against db/database-ca.pem (2 certificates)"), web.lines.join(' | '));
  assert.ok(ipFront.handshakes > before, 'the connections went through the front at 127.0.0.2');
});

test('a named authority verifies localhost by its name', async () => {
  const fresh = await db.createDatabase('named');
  const url = through(front, 'localhost', fresh);
  const release = await runRelease({ DATABASE_URL: url, DATABASE_CA_FILE: file('a.pem') });
  assert.deepEqual(release, { code: 0, lines: ["courier: the database's certificate will be verified against DATABASE_CA_FILE (1 certificates)", 'schema applied: db/schema.sql'] });
  const web = await webStart({ DATABASE_URL: url, DATABASE_CA_FILE: file('a.pem') });
  assert.match(web.refusal, AT_THE_NODE);
  assert.ok(web.lines.includes("courier: the database's certificate will be verified against DATABASE_CA_FILE (1 certificates)"), web.lines.join(' | '));
});

// Each case below is its own subtest, so a fault shows its red in every case it reaches, not only the first.

test('an unrelated authority fails, through the release and the web process', async (t) => {
  const cases: Array<{ what: string; f: TlsFront; env: Record<string, string>; pinned?: URL }> = [
    { what: 'the stand-in for the pinned bundle, at 127.0.0.2', f: ipFront, env: { DATABASE_URL: through(ipFront, '127.0.0.2') }, pinned: standIn('b.pem') },
    { what: 'DATABASE_CA_FILE, at localhost', f: front, env: { DATABASE_URL: through(front, 'localhost'), DATABASE_CA_FILE: file('b.pem') } },
  ];
  for (const c of cases) {
    await t.test(c.what, async () => {
      const before = c.f.handshakes;
      const release = await runRelease(c.env, c.pinned);
      assert.equal(release.code, 1);
      assert.match(release.lines.at(-1) ?? '', /^schema not applied: DATABASE_URL: the database's certificate did not verify \([A-Z_]+\)$/);
      await assert.rejects(startService({ ...WEB, ...c.env }, { log: () => undefined, ...(c.pinned === undefined ? {} : { pinnedAuthority: c.pinned }) }), /did not verify/);
      assert.equal(c.f.handshakes, before, 'no handshake completed');
    });
  }
});

test('a certificate for another host fails, through the release and the web process: by IP and by DNS', async (t) => {
  const cases: Array<{ what: string; env: Record<string, string>; pinned?: URL }> = [
    // A trusts the certificate; it names db.example.test, and the database is at 127.0.0.2.
    { what: 'by IP, a certificate for db.example.test', env: { DATABASE_URL: through(ipOtherNameFront, '127.0.0.2') }, pinned: standIn('a.pem') },
    // A trusts the certificate; it names localhost and 127.0.0.1, and the database is at 127.0.0.2.
    { what: 'by IP, a certificate for localhost and 127.0.0.1', env: { DATABASE_URL: through(ipLocalhostFront, '127.0.0.2') }, pinned: standIn('a.pem') },
    // A trusts the certificate; it names db.example.test, and the database is at localhost.
    { what: 'by DNS, a certificate for db.example.test', env: { DATABASE_URL: through(otherNameFront, 'localhost'), DATABASE_CA_FILE: file('a.pem') } },
  ];
  for (const c of cases) {
    await t.test(c.what, async () => {
      const release = await runRelease(c.env, c.pinned);
      assert.equal(release.code, 1);
      assert.equal(release.lines.at(-1), "schema not applied: DATABASE_URL: the database's certificate did not verify (ERR_TLS_CERT_ALTNAME_INVALID)");
      await assert.rejects(startService({ ...WEB, ...c.env }, { log: () => undefined, ...(c.pinned === undefined ? {} : { pinnedAuthority: c.pinned }) }), /did not verify/);
    });
  }
});

test('an empty file, plain text, a private key and a certificate that does not parse are each refused by their own sentence, through the release and the web process', async (t) => {
  const files: Array<[name: string, sentence: string]> = [
    ['empty.pem', 'holds no certificate; name a file of PEM certificates'],
    ['text.pem', 'holds no certificate; name a file of PEM certificates'],
    ['key.pem', 'holds a block that is not a certificate; remove it'],
    ['unparsable.pem', 'holds a certificate that does not parse; replace the file'],
  ];
  for (const [name, sentence] of files) {
    const sources: Array<{ source: string; f: TlsFront; env: Record<string, string>; pinned?: URL }> = [
      { source: 'DATABASE_CA_FILE', f: front, env: { DATABASE_URL: through(front, 'localhost'), DATABASE_CA_FILE: file(name) } },
      { source: 'db/database-ca.pem', f: ipFront, env: { DATABASE_URL: through(ipFront, '127.0.0.2') }, pinned: standIn(name) },
    ];
    for (const s of sources) {
      await t.test(`${name} as ${s.source}`, async () => {
        const expected = `${s.source} ${sentence}`;
        const sentenceWhole = new RegExp(`^${expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
        const before = s.f.handshakes;
        await assert.rejects(startService({ ...WEB, ...s.env }, { log: () => undefined, ...(s.pinned === undefined ? {} : { pinnedAuthority: s.pinned }) }), (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, sentenceWhole);
          assert.ok(err instanceof StartupRefused);
          return true;
        });
        const release = await runRelease(s.env, s.pinned);
        assert.equal(release.code, 1);
        assert.match(release.lines.at(-1) ?? '', new RegExp(`^schema not applied: ${sentenceWhole.source.slice(1)}`));
        assert.equal(release.lines.length, 1, 'nothing printed before the refusal');
        assert.equal(s.f.handshakes, before, 'refused before any connection');
      });
    }
  }
});

test('the three lines name only where the authority came from and its count: no file text, no URL', () => {
  const a = databaseAuthority(new URL('postgres://u:p@db.example.test/c'), file('ab.pem'));
  assert.equal(authorityLine(a), "courier: the database's certificate will be verified against DATABASE_CA_FILE (2 certificates)");
  const pinned = databaseAuthority(new URL('postgres://u:p@db.example.test/c'), undefined, standIn('a.pem'));
  assert.equal(authorityLine(pinned), "courier: the database's certificate will be verified against db/database-ca.pem (1 certificates)");
  assert.equal(authorityLine(null), 'courier: the database is on this machine and is reached without TLS');
  for (const line of [authorityLine(a), authorityLine(pinned)]) {
    assert.ok(!line.includes('BEGIN') && !line.includes(authorities.dir) && !line.includes('db.example.test'), line);
  }
});

test('the tests\' start file stands a test authority in for the pinned bundle, and nothing the app runs reads that setting', async () => {
  const start = async (pinned: string) => {
    const env = { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, ...WEB, DATABASE_URL: through(ipFront, '127.0.0.2'), COURIER_TEST_PINNED_CA: pinned };
    try {
      const done = await run(process.execPath, ['--import', 'tsx', 'tests/support/hooked-server.ts'], { cwd: ROOT, env, timeout: 60_000 });
      return done.stdout;
    } catch (err) {
      return (err as { stdout?: string }).stdout ?? '';
    }
  };
  const refused = (await start(file('b.pem'))).split(/\r?\n/);
  assert.ok(refused.includes("courier: the database's certificate will be verified against db/database-ca.pem (1 certificates)"), refused.join(' | '));
  assert.ok(refused.some((l) => /^courier did not start: DATABASE_URL: the database's certificate did not verify \([A-Z_]+\)$/.test(l)), refused.join(' | '));
  const verified = (await start(file('ab.pem'))).split(/\r?\n/);
  assert.ok(verified.includes("courier: the database's certificate will be verified against db/database-ca.pem (2 certificates)"), verified.join(' | '));
  assert.ok(verified.some((l) => /^courier did not start: POLYGON_RPC_URL: the node did not answer eth_chainId/.test(l)), verified.join(' | '));
  // The app's own files never name the setting: courier/ (its start file and its settings among them) and scripts/ (the release).
  const named: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const p = join(dir, entry);
      if (statSync(p).isDirectory()) walk(p);
      else if (readFileSync(p, 'utf8').includes('COURIER_TEST_PINNED_CA')) named.push(p);
    }
  };
  walk(fileURLToPath(new URL('../courier', import.meta.url)));
  walk(fileURLToPath(new URL('../scripts', import.meta.url)));
  assert.deepEqual(named, []);
});
