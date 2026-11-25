import type { Deadline } from "./deadline.ts";
import { isThenable } from "./objects.ts";
import type { MaybePromise, Page, VerbHeader, VerbStore } from "./types.ts";

// Every header (or every one named `verb`), page by page, for discovery and the deploy `calls` check. Sync pages are
// walked in a loop, so a sync store gives an array, not a promise, and a long walk adds no stack.
export function allHeaders(
  verbs: VerbStore,
  verb?: string,
  dl?: Deadline,
): MaybePromise<VerbHeader[]> {
  const out: VerbHeader[] = [];
  const sent = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const got = dl ? dl.gate((o) => verbs.list(verb, cursor, o)) : verbs.list(verb, cursor);
    if (isThenable(got)) return finish(got as Promise<Page<VerbHeader>>);
    // A loop, not push(...items): a spread of a large page overflows the argument limit.
    for (const h of got.items) out.push(h);
    if (got.next === undefined) return out;
    advance(got);
    cursor = got.next;
  }

  // Fail closed on a store whose cursors loop, however long the cycle: an endless walk would hold the request until
  // it times out.
  function advance(pg: Page<VerbHeader>): void {
    if (pg.items.length === 0 || (pg.next !== undefined && sent.has(pg.next)))
      throw new Error("VerbStore.list did not advance its cursor");
    if (pg.next !== undefined) sent.add(pg.next);
  }

  async function finish(first: Promise<Page<VerbHeader>>): Promise<VerbHeader[]> {
    let pg = await first;
    for (;;) {
      for (const h of pg.items) out.push(h);
      if (pg.next === undefined) return out;
      advance(pg);
      cursor = pg.next;
      pg = await (dl ? dl.gate((o) => verbs.list(verb, cursor, o)) : verbs.list(verb, cursor));
    }
  }
}
