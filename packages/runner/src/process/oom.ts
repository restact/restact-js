// V8's out-of-memory line on a child's stderr (ADR 0024 section 9): a line that starts `FATAL ERROR:` or `# Fatal` and says
// `out of memory`. The scanner reads every byte once and keeps no line: the marker is matched as the bytes arrive, and the
// words by a ring of their own length, so a line of any size costs at most 13 held bytes. Pure: no node: import.
const MARKERS: readonly Uint8Array[] = ["FATAL ERROR:", "# Fatal"].map((s) =>
  Uint8Array.from(s, (c) => c.charCodeAt(0)),
);
const WORDS = Uint8Array.from("out of memory", (c) => c.charCodeAt(0));
const NEWLINE = 0x0a;

export type OomScanner = {
  push(chunk: Uint8Array): void;
  readonly seen: boolean;
  // Bytes kept between chunks. Test only.
  readonly held: number;
};

export function createOomScanner(): OomScanner {
  let seen = false;
  // The line's position, and which markers its bytes still match. The marker only counts from the first byte of a line.
  let at = 0;
  const alive = MARKERS.map(() => true);
  let marked = false;
  const ring = new Uint8Array(WORDS.length);
  let filled = 0;
  let head = 0; // the ring's next slot

  const newLine = (): void => {
    at = 0;
    alive.fill(true);
    marked = false;
    filled = 0;
    head = 0;
  };

  const byte = (b: number): void => {
    if (b === NEWLINE) {
      newLine();
      return;
    }
    if (!marked) {
      let any = false;
      for (let m = 0; m < MARKERS.length; m++) {
        const marker = MARKERS[m] as Uint8Array;
        if (alive[m] !== true) continue;
        if (at < marker.length && marker[at] === b) {
          any = true;
          if (at + 1 === marker.length) marked = true;
        } else {
          alive[m] = false;
        }
      }
      at++;
      // A line that matches no marker at its start can never be one.
      if (!any && !marked) {
        alive.fill(false);
        return;
      }
      if (!marked) return;
      // The words may follow the marker at once; the ring starts empty after it.
      filled = 0;
      head = 0;
      return;
    }
    ring[head] = b;
    head = (head + 1) % WORDS.length;
    if (filled < WORDS.length) filled++;
    if (filled < WORDS.length || b !== WORDS[WORDS.length - 1]) return;
    for (let i = 0; i < WORDS.length; i++) {
      if (ring[(head + i) % WORDS.length] !== WORDS[i]) return;
    }
    seen = true;
  };

  return {
    push(chunk) {
      if (seen) return;
      for (let i = 0; i < chunk.length && !seen; i++) byte(chunk[i] as number);
    },
    get seen() {
      return seen;
    },
    get held() {
      return marked ? filled : 0;
    },
  };
}
