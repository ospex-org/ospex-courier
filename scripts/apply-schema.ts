import { pathToFileURL } from 'node:url';
import { applySchema as applyTo, authorityLine, databaseAuthority, databaseRefusal, errorCode, isCertificateFailure, openPool, StoreRefused } from '../courier/records/store';

// The release step (Procfile `release:`, or `yarn db:apply`): applies
// db/schema.sql to DATABASE_URL, through the same function the web process
// opens its connection with, so the two verify the same authority. Every
// statement in the file is safe to run again. Prints what the database is
// verified against, then one line, and never the URL.

/**
 * The release, with its settings: the exit code, 0 when the schema was
 * applied. `pinnedAuthority` is a test authority standing in for
 * db/database-ca.pem; the command line passes none.
 */
export async function applySchema(env: Record<string, string | undefined>, options: { pinnedAuthority?: URL; log?: (line: string) => void } = {}): Promise<number> {
  const log = options.log ?? ((line: string) => console.log(line));
  const databaseUrl = (env.DATABASE_URL ?? '').trim();
  if (databaseUrl === '') {
    log('schema not applied: DATABASE_URL is not set');
    return 1;
  }

  let pool;
  try {
    const authority = databaseAuthority(new URL(databaseUrl), (env.DATABASE_CA_FILE ?? '').trim(), options.pinnedAuthority);
    pool = openPool(databaseUrl, authority?.pem ?? null);
    log(authorityLine(authority));
  } catch (err) {
    log(`schema not applied: ${err instanceof StoreRefused ? err.message : 'DATABASE_URL could not be read as a postgres:// URL'}`);
    return 1;
  }
  try {
    await applyTo(pool);
    log('schema applied: db/schema.sql');
    return 0;
  } catch (err) {
    log(isCertificateFailure(err) ? `schema not applied: ${databaseRefusal(err)}` : `schema not applied to DATABASE_URL${errorCode(err)}`);
    return 1;
  } finally {
    await pool.end().catch(() => undefined);
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await applySchema(process.env);
}
