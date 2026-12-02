import { firstFailedRequired, type NodeCheck } from './node';

// The node's gate, kept for the life of the process. A start check that
// passed opens it, and nothing here runs again. A start check that failed
// keeps it shut, and the whole check is made again on its own, one attempt at
// a time: 15 seconds after the failed check ends, then 30, doubling to every
// 10 minutes. Each attempt reads the chain afresh. The gate opens only on one
// attempt whose every required part passed, and that attempt's whole verdict
// is what every reader sees from then on; parts of two attempts are never
// combined. The gate holds no store, lane, key or way to send: it opens this
// gate and no other hold, and an attempt that ends after the gate is stopped
// is dropped. As it opens it calls the one wake it was given, the lane's, so
// that the bets left waiting go on under the lane's own checks; the wake takes
// no lane and starts no run.

export const RECHECK = { firstMs: 15_000, capMs: 600_000 } as const;

/** The wait before recheck n (n = 1, 2, …), counted from the end of the failed check before it. */
export function recheckDelayMs(n: number, schedule: { firstMs: number; capMs: number } = RECHECK): number {
  return Math.min(schedule.firstMs * 2 ** (n - 1), schedule.capMs);
}

export type RecheckState = 'not needed' | 'waiting' | 'checking' | 'passed' | 'stopped';

export interface RecheckStatus {
  state: RecheckState;
  rechecks: number;
  nextAt: string | null;
  openedAt: string | null;
  last: NodeCheck | null;
}

export interface NodeGate {
  verdict(): NodeCheck;
  recheck(): RecheckStatus;
  stop(): void;
}

/** The line written after a failed check, the start's or a recheck's. */
function failedLine(check: NodeCheck | null, thrown: unknown, nextAt: Date, delayMs: number): string {
  // With no latest header, nothing else was asked: every part holds the header read's own failure, so the line names
  // the read that failed.
  const first = check === null ? null : check.latest === null ? { part: 'the latest header', saw: check.relaySenderSlot.saw } : firstFailedRequired(check);
  const what = first !== null ? `${first.part}: ${first.saw}` : `the check: ${thrown instanceof Error ? thrown.name : typeof thrown}`;
  return `courier: the node's check failed (${what}); it is checked again at ${nextAt.toISOString()}, in ${delayMs / 1000} seconds`;
}

export function createNodeGate(
  start: NodeCheck,
  deps: { check: () => Promise<NodeCheck>; now: () => Date; log: (line: string) => void; onPass?: () => void; schedule?: { firstMs: number; capMs: number } },
): NodeGate {
  const schedule = deps.schedule ?? RECHECK;
  let verdict = start;
  let state: RecheckState = start.usable ? 'not needed' : 'waiting';
  let rechecks = 0;
  let nextAt: Date | null = null;
  let openedAt: Date | null = null;
  let last: NodeCheck | null = null;
  let timer: NodeJS.Timeout | null = null;
  // Raised by stop: an attempt that began under an earlier number, or ends after the stop, is dropped.
  let generation = 0;
  let stopped = false;

  /** The next attempt, after the one before it has ended: never more than one in flight. */
  const schedule_ = (after: NodeCheck | null, thrown: unknown) => {
    const delayMs = recheckDelayMs(rechecks + 1, schedule);
    nextAt = new Date(deps.now().getTime() + delayMs);
    state = 'waiting';
    deps.log(failedLine(after, thrown, nextAt, delayMs));
    // Unreferenced: the gate's wait never keeps a process alive that is ending, as a start refused after the check does.
    timer = setTimeout(() => void attempt(), delayMs);
    timer.unref();
  };

  async function attempt(): Promise<void> {
    timer = null;
    const mine = generation;
    state = 'checking';
    nextAt = null;
    let result: NodeCheck | null = null;
    let thrown: unknown = null;
    try {
      result = await deps.check();
    } catch (err) {
      thrown = err;
    }
    if (stopped || mine !== generation) return;
    rechecks += 1;
    if (result !== null) last = result;
    if (result !== null && result.usable) {
      // The one complete passing attempt, whole, in one statement.
      verdict = result;
      state = 'passed';
      openedAt = deps.now();
      deps.log(`courier: the node's check passed whole on recheck ${rechecks}, at block ${result.latest?.number ?? 'unknown'}; the node's gate is open`);
      deps.onPass?.();
      return;
    }
    schedule_(result, thrown);
  }

  if (!start.usable) schedule_(start, null);

  return {
    verdict: () => verdict,
    recheck: () => ({ state, rechecks, nextAt: nextAt === null ? null : nextAt.toISOString(), openedAt: openedAt === null ? null : openedAt.toISOString(), last }),
    stop() {
      stopped = true;
      generation += 1;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      nextAt = null;
      state = 'stopped';
    },
  };
}
