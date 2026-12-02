import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { exitCode, loadReplay, measureNode, printedLines, readMeasureSettings, recordName, type MeasureOptions } from '../courier/chain/measure';

// `yarn measure:node`: measures what the courier's node answers, read only
// (courier/chain/measure.ts). It reads its settings, runs the measurement,
// prints its lines and writes its record to runs/. Exit 0: the sizing is
// complete and every required read qualified; 1: anything else; 2: a setting
// was refused, and the node was asked nothing.

export interface MeasureIo {
  /** Where each printed line goes. */
  out: (line: string) => void;
  /** The folder the record is written to: the repo's runs/. */
  runs: URL;
  /** The commit this build is. */
  commit: () => string;
  /** The tests' own: a sleep of nothing, a shallower ladder and a rig Cross figure. The command passes none of them. */
  measure?: Pick<MeasureOptions, 'sleep' | 'ladder' | 'rigCross' | 'rigReadC'>;
}

export async function main(env: Record<string, string | undefined>, io: MeasureIo): Promise<0 | 1 | 2> {
  const read = readMeasureSettings(env);
  if ('refused' in read) {
    for (const line of read.refused) io.out(line);
    return 2;
  }
  const { settings } = read;
  let replay = null;
  if (settings.replayFile !== null) {
    replay = await loadReplay(settings.replayFile);
    if (replay === null) {
      io.out('measure:node: settings: CROSS_REPLAY_FILE is invalid');
      return 2;
    }
  }
  const record = await measureNode(settings, { ...io.measure, commit: io.commit(), replay });
  await mkdir(io.runs, { recursive: true });
  const name = recordName(record);
  await writeFile(new URL(name, io.runs), `${JSON.stringify(record, null, 2)}\n`);
  for (const line of printedLines(record, `runs/${name}`)) io.out(line);
  return exitCode(record);
}

/** The commit of the checkout the command runs in, or `not read` where git cannot say. */
function headCommit(): string {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return 'not read';
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.env, { out: (line) => console.log(line), runs: new URL('../runs/', import.meta.url), commit: headCommit });
}
