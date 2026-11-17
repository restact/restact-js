import { isThenable } from "./objects.ts";
import type { MaybePromise, Page, VerbHeader, VerbStore } from "./types.ts";

// Every header (or every one named `verb`), page by page. Sync pages are walked in a loop, so a sync store gives an
// array, not a promise (`shape` reads it inside a synchronous import in process) and a long walk adds no stack.
export function allHeaders(verbs: VerbStore, verb?: string): MaybePromise<VerbHeader[]> {
  const out: VerbHeader[] = [];
  let cursor: string | undefined;
  for (;;) {
    const got = verbs.list(verb, cursor);
    if (isThenable(got)) return finish(got as Promise<Page<VerbHeader>>);
    // A loop, not push(...items): a spread of a large page overflows the argument limit.
    for (const h of got.items) out.push(h);
    if (got.next === undefined) return out;
    advance(got, cursor);
    cursor = got.next;
  }

  // Fail closed on a store whose cursor does not advance: an endless walk would hold the request until it times out.
  function advance(pg: Page<VerbHeader>, sent: string | undefined): void {
    if (pg.items.length === 0 || pg.next === sent)
      throw new Error("VerbStore.list did not advance its cursor");
  }

  async function finish(first: Promise<Page<VerbHeader>>): Promise<VerbHeader[]> {
    let pg = await first;
    for (;;) {
      for (const h of pg.items) out.push(h);
      if (pg.next === undefined) return out;
      advance(pg, cursor);
      cursor = pg.next;
      pg = await verbs.list(verb, cursor);
    }
  }
}
