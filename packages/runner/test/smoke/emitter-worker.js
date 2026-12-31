// The workerd side of emitter-workerd.test.ts: one emitter for the whole isolate, on workerd's own global setTimeout.
import { createEmitter } from "../../src/events.ts";

const got = [];
const em = createEmitter({
  onEvent: (e) => void got.push({ id: e.correlationId, dropped: e.dropped, kind: e.kind }),
  now: () => performance.now(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (t) => globalThis.clearTimeout(t),
});
const ev = (id) => ({
  kind: "protocol-breach",
  slot: 0,
  correlationId: id,
  classification: "test",
  security: true,
});

export default {
  async fetch(req) {
    const id = new URL(req.url).searchParams.get("id");
    if (id) em.emit(ev(id));
    return Response.json(got);
  },
};
