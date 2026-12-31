// One coalescer per core for the lines that say why a provider's principal was refused (ADR 0006, #679). The only
// keys are the fixed lines in core.ts and refuseSubject.ts, so the slot set is bounded by construction and no request
// text can reach it.
const WINDOW_MS = 60_000;

export function createPrincipalNotes(now: () => number): (line: string) => void {
  const slots = new Map<string, { at: number; dropped: number }>();
  return (line) => {
    // The answer is decided before this runs; a clock or a console that throws must not change it.
    try {
      const t = now();
      const s = slots.get(line);
      // A time before the last printed line counts as past the window. No timer: it never fires on workerd once its
      // request ends, so the held count is written by the next occurrence.
      if (s && t >= s.at && t - s.at < WINDOW_MS) {
        s.dropped++;
        return;
      }
      const text = s && s.dropped > 0 ? `${line} dropped=${s.dropped}` : line;
      slots.set(line, { at: t, dropped: 0 });
      console.warn(text);
    } catch {}
  };
}
