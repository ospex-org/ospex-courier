import { applySchema } from '../../scripts/apply-schema';

// The release step as the tests run it: the release's own function, in this
// process, with a test authority standing in for db/database-ca.pem. The
// release's command line passes none; a test that runs the command line as
// the Procfile does names its authority with DATABASE_CA_FILE instead.

export interface Release {
  /** The exit code the release's command line would give. */
  code: number;
  /** What it printed, line by line. */
  lines: string[];
}

export async function runRelease(env: Record<string, string | undefined>, pinnedAuthority?: URL): Promise<Release> {
  const lines: string[] = [];
  const code = await applySchema(env, { ...(pinnedAuthority === undefined ? {} : { pinnedAuthority }), log: (line) => lines.push(line) });
  return { code, lines };
}
