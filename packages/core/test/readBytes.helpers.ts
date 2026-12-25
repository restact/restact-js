// Synthetic request bodies for the `readBytes` tests (#828). Each pull gives one chunk and the high water mark is 0,
// so a pull happens only when the reader has asked for the next chunk and is done with the last.
export const TARGET = "http://localhost/x";

export function source(
  chunk: (i: number) => Uint8Array | undefined,
  o: {
    atEnd?: (c: ReadableStreamDefaultController<Uint8Array>) => unknown;
    cancel?: () => Promise<void>;
  } = {},
) {
  const seen = { pulls: 0, cancelled: false };
  let i = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(c) {
        seen.pulls++;
        const next = chunk(i++);
        if (next) return c.enqueue(next);
        if (o.atEnd) await o.atEnd(c);
        else c.close();
      },
      cancel() {
        seen.cancelled = true;
        return o.cancel?.();
      },
    },
    { highWaterMark: 0 },
  );
  const req = new Request(TARGET, { method: "POST", body, duplex: "half" } as RequestInit);
  return { req, seen };
}
