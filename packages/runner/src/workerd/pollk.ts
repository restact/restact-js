// The adaptive poll interval of the workerd front (ADR 0026 section 5). Pure: the caller supplies every timestamp.
// The child counts k ticks between polls; the front answers how many to count next so a poll lands just past the
// deadline. A hostile child ignores the answer; the executor's cpuMs ends it.

const K0 = 256; // the child's first interval
const K_MIN = 16;
const K_CAP = 65_536;
const SLICE_MS = 150;
const SLACK_MS = 20;
const R0_MS = 14; // the assumed round trip until a smaller gap is seen
const EST_FLOOR_MS = 0.001;
const GROWTH = 4;

export type PollAnswer = { stop: true } | { stop: false; k: number };

export type PollK = { answer(arrivedAt: number): PollAnswer };

export function createPollK(o: { sentAt: number; deadlineAt: number }): PollK {
  let polls = 0;
  let lastAt = 0;
  let r = R0_MS;
  let tau = 0;
  let kPrev = K0;
  return {
    answer(t) {
      const left = o.deadlineAt - t;
      if (left <= 0) return { stop: true };
      polls++;
      let est: number;
      if (polls === 1) {
        // The front cannot see when the interval began (queueing, cold load and instantiation fall inside it), so
        // this estimate answers poll 1 only. Keeping it as tau would hold K low after a cold start.
        est = Math.max(EST_FLOOR_MS, t - o.sentAt - R0_MS) / K0;
      } else {
        const gap = t - lastAt;
        r = Math.min(r, gap);
        const e = Math.max(EST_FLOOR_MS, gap - r);
        // The child counts at least kPrev ticks, so e / kPrev overstates the cost: polls come early, never late.
        tau = Math.max(tau, e / kPrev);
        est = tau;
      }
      const k = Math.max(
        K_MIN,
        Math.min(Math.floor(Math.min(SLICE_MS, left + SLACK_MS) / est), GROWTH * kPrev, K_CAP),
      );
      lastAt = t;
      kPrev = k;
      return { stop: false, k };
    },
  };
}
