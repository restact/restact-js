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
    cursor = got.next;
  }

  async function finish(first: Promise<Page<VerbHeader>>): Promise<VerbHeader[]> {
    let pg = await first;
    for (;;) {
      for (const h of pg.items) out.push(h);
      if (pg.next === undefined) return out;
      pg = await verbs.list(verb, pg.next);
    }
  }
}
