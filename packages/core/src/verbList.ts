import { after } from "./objects.ts";
import type { MaybePromise, VerbHeader, VerbStore } from "./types.ts";

// Every header (or every one named `verb`), page by page. A sync store gives an array, not a promise, because
// `shape` reads it inside a synchronous import in process.
export function allHeaders(verbs: VerbStore, verb?: string): MaybePromise<VerbHeader[]> {
  const out: VerbHeader[] = [];
  const page = (cursor?: string): MaybePromise<VerbHeader[]> =>
    after(verbs.list(verb, cursor), (pg) => {
      out.push(...pg.items);
      return pg.next === undefined ? out : page(pg.next);
    });
  return page();
}
