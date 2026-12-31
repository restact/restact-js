// Kill-rate backoff for one executor slot (ADR 0026 section 10). Pure: every timestamp comes from the caller, in
// milliseconds, so the rule can be tested without a clock.
//
// A child whose run rejects is a kill. Four kills inside 60 s trip a backoff that doubles per trip, from 1 s to 30 s,
// and the ladder resets after a quiet minute. A backoff started at t for d ms covers [t, t + d).

const WINDOW_MS = 60_000;
const TRIP_KILLS = 4;
const FIRST_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 30_000;
// 2 ** 5 s is the first rung at or past the 30 s cap; higher rungs would only grow the exponent.
const MAX_RUNG = 5;

export type KillRate = {
  /** Records one child end that rejected. */
  kill(now: number): void;
  /** Whether a backoff covers `now`. */
  backingOff(now: number): boolean;
};

export function createKillRate(): KillRate {
  // The last TRIP_KILLS kill times, oldest first; older ones cannot matter to the rule.
  const kills: number[] = [];
  let seen = Number.NEGATIVE_INFINITY;
  let until = Number.NEGATIVE_INFINITY;
  let lastKill = Number.NEGATIVE_INFINITY;
  let rung = 0;

  // A reading below the largest one seen counts as that one, so a clock that steps back can neither end a backoff early
  // nor age a kill out of the window early.
  const clamp = (now: number): number => {
    if (now > seen) seen = now;
    return seen;
  };

  return {
    kill(now) {
      const t = clamp(now);
      const backing = t < until;
      if (!backing && t - Math.max(until, lastKill) >= WINDOW_MS) rung = 0;
      lastKill = t;
      kills.push(t);
      if (kills.length > TRIP_KILLS) kills.shift();
      // Kills made during a backoff stay in the window but do not extend it.
      if (backing || kills.length < TRIP_KILLS) return;
      if (t - (kills[0] as number) >= WINDOW_MS) return;
      until = t + Math.min(MAX_BACKOFF_MS, FIRST_BACKOFF_MS * 2 ** rung);
      if (rung < MAX_RUNG) rung++;
    },
    backingOff(now) {
      return clamp(now) < until;
    },
  };
}
