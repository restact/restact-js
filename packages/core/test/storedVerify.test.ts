// ADR 0027 sections 5 and 14: the rig is a core without webhooks, which does not advertise webhook-verification, so a
// redeploy or a code replacement of a stored record that carries `verify` (written by another host) is refused and
// writes nothing. The check follows every authority decision, so a caller who may not write learns nothing of the
// record's declarations.
// `meta` shows `httpVerb` only on a host that advertises verb-http-handler.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { VerbStore } from "../src/index.ts";
import { anchor, ENTRIES, MODES, putRaw } from "./binding.helpers.ts";
import type { Rig } from "./dataPlane.helpers.ts";
import { member } from "./deploy.helpers.ts";
import { httpRig } from "./http.helpers.ts";
import { assertFired, MALFORMED, malformedThrough, THROWS } from "./storedRecords.helpers.ts";

const ROUTE = "a/b:v";
const PLAIN = { requestHeaders: [], produces: [], redirects: "none" };
const VERIFY = { scheme: "standard-webhooks", secret: "ref" };
// What each kind of stored `verify` is: a member, an empty one, a null one (the gate is the member's presence), and an
// httpVerb whose reads throw (a record that cannot be read cannot be judged: 503, nothing written).
const GATED: [string, Record<string, unknown>][] = [
  ["a verify member", { kind: "action", httpVerb: { ...PLAIN, verify: VERIFY } }],
  ["an empty verify member", { kind: "action", httpVerb: { ...PLAIN, verify: {} } }],
  ["a null verify member", { kind: "action", httpVerb: { ...PLAIN, verify: null } }],
];

const snapshot = (r: Rig) => r.innerVerbs.get("a/b", "v");

async function seedGated(
  r: Rig,
  declarations: Record<string, unknown>,
  policy?: Record<string, unknown>,
) {
  await putRaw(r, ROUTE, { declarations, ...(policy ? { policy } : {}) });
}

async function refusedForVerify(res: Response) {
  assert.equal(res.status, 501, await res.clone().text());
  const b = (await res.json()) as Record<string, unknown>;
  assert.equal(b.restact_code, "unsupported-feature");
  assert.match(String(b.detail), /webhook-verification/);
}

for (const [mode, mk] of MODES) {
  describe(`${mode} binding: a record that carries verify on a host without webhook-verification (#291)`, () => {
    for (const [what, decl] of GATED) {
      for (const [entry, send] of ENTRIES) {
        it(`${entry} of ${what} is 501 unsupported-feature naming webhook-verification and changes nothing`, async () => {
          const r = mk();
          await anchor(r, "/a/b", "alice");
          await seedGated(r, decl);
          const before = await snapshot(r);
          assert.ok(before, "the record is stored");
          await refusedForVerify(await send(r, ROUTE, "alice", "export default () => 'new'"));
          assert.deepEqual(
            await snapshot(r),
            before,
            "code, declarations, owner and version are unchanged",
          );
        });
      }
    }

    it("a record whose httpVerb getter throws is 503 unavailable and unchanged, so a trap cannot hide verify", async () => {
      const hits = { n: 0 };
      const trap = (v: VerbStore): VerbStore => {
        const fix = <T extends { name: string; declarations: unknown }>(h: T): T => {
          if (h.name !== "v") return h;
          hits.n++;
          return {
            ...h,
            declarations: Object.defineProperty({ kind: "action" }, "httpVerb", {
              get: THROWS,
              enumerable: true,
            }),
          };
        };
        return {
          ...v,
          list: (verb, c) => {
            const page = v.list(verb, c) as Awaited<ReturnType<VerbStore["list"]>>;
            return { ...page, items: page.items.map(fix) };
          },
          candidates: (p, n) => (v.candidates(p, n) as never[]).map(fix),
          get: (p, n) => {
            const rec = v.get(p, n) as { name: string; declarations: unknown } | undefined;
            return rec && fix(rec);
          },
        } as VerbStore;
      };
      const r = mk({ verbs: trap });
      await anchor(r, "/a/b", "alice");
      await putRaw(r, ROUTE, { declarations: { kind: "action" } });
      const before = await snapshot(r);
      for (const [, send] of ENTRIES) {
        const res = await send(r, ROUTE, "alice", "export default () => 'new'");
        assert.equal(res.status, 503, await res.clone().text());
        assert.equal(((await res.json()) as Record<string, unknown>).restact_code, "unavailable");
      }
      assert.deepEqual(await snapshot(r), before, "nothing was written");
      assert.ok(hits.n > 0, "the record was handed back through the interception");
    });

    // A record the store cannot read (a declarations getter that throws) cannot be judged, so the write is refused
    // with 503 and writes nothing. A record whose declarations are not an object cannot carry verify, so the write is
    // the repair path and succeeds. `names` is emptied after the write to show the stored record is then well formed.
    for (const m of MALFORMED.filter((x) => x.level === "record")) {
      for (const [entry, send] of ENTRIES) {
        if (m.status === 503) {
          it(`${entry} of a record with ${m.what} is 503 unavailable and writes nothing`, async () => {
            const hits = { n: 0 };
            const names = ["v"];
            const r = mk({ verbs: (v) => malformedThrough(names, m.edit, hits)(v) });
            await anchor(r, "/a/b", "alice");
            await seedGated(r, { kind: "action" });
            const before = await snapshot(r);
            const res = await send(r, ROUTE, "alice", "export default () => 'new'");
            assertFired(hits);
            assert.equal(res.status, 503, await res.clone().text());
            assert.equal(
              ((await res.json()) as Record<string, unknown>).restact_code,
              "unavailable",
            );
            assert.deepEqual(
              await snapshot(r),
              before,
              "code, declarations, owner and version are unchanged",
            );
          });
          it(`${entry} of a record with ${m.what} by a caller who may not write is refused as for a readable record`, async () => {
            const answer = async (broken: boolean) => {
              const hits = { n: 0 };
              const r = mk({
                verbs: (v) => malformedThrough(broken ? ["v"] : [], m.edit, hits)(v),
              });
              await anchor(r, "/a/b", "alice");
              await seedGated(
                r,
                { kind: "action" },
                { read: ["public"], execute: ["public"], write: ["owner"] },
              );
              const res = await send(r, ROUTE, "bob", "export default () => 'new'");
              if (broken) assertFired(hits);
              return { status: res.status, body: await res.text() };
            };
            const control = await answer(false);
            assert.equal(control.status, 403, control.body);
            assert.deepEqual(await answer(true), control, "the record's state is not revealed");
          });
        } else {
          it(`${entry} of a record with ${m.what} succeeds and leaves a well-formed record`, async () => {
            const hits = { n: 0 };
            const names = ["v"];
            const r = mk({ verbs: (v) => malformedThrough(names, m.edit, hits)(v) });
            await anchor(r, "/a/b", "alice");
            await seedGated(r, { kind: "action" });
            const before = await snapshot(r);
            const res = await send(r, ROUTE, "alice", "export default () => 'new'");
            assertFired(hits);
            assert.equal(res.status, 200, await res.clone().text());
            names.length = 0;
            const after = await snapshot(r);
            assert.notDeepEqual(after, before, "the write changed the record");
            assert.equal(typeof after?.declarations, "object");
            assert.notEqual(after?.declarations, null);
            // A code replacement writes the plain action's declarations; a redeploy writes what its own parameters say.
            if (entry === "PUT code") assert.deepEqual(after?.declarations, { kind: "action" });
            assert.equal((await r.call("GET", "/a/b:v/meta", { as: "alice" })).status, 200);
          });
        }
      }
    }

    for (const [entry, send] of ENTRIES) {
      it(`${entry} by a caller who may not write answers as it does for a record without verify`, async () => {
        const answer = async (decl: Record<string, unknown>) => {
          const r = mk();
          await anchor(r, "/a/b", "alice");
          await seedGated(r, decl, { read: ["public"], execute: ["public"], write: ["owner"] });
          const before = await snapshot(r);
          const res = await send(r, ROUTE, "bob", "export default () => 'new'");
          assert.deepEqual(await snapshot(r), before);
          return { status: res.status, body: await res.text() };
        };
        const withVerify = await answer({ kind: "action", httpVerb: { ...PLAIN, verify: VERIFY } });
        const without = await answer({ kind: "action" });
        assert.equal(without.status, 403, "the control refuses the writer: " + without.body);
        assert.deepEqual(withVerify, without);
        assert.doesNotMatch(withVerify.body, /webhook|verify/i);
      });
    }

    for (const [entry, send] of ENTRIES) {
      it(`${entry} of a record without verify still succeeds`, async () => {
        const r = mk();
        await anchor(r, "/a/b", "alice");
        await seedGated(r, { kind: "action" });
        const res = await send(r, ROUTE, "alice", "export default () => 'new'");
        assert.equal(res.status, 200, await res.clone().text());
      });
    }
  });
}

// Strict only: bob may write the verb record but not the anchor, so the binding decision refuses him before the
// record is read.
describe("strict binding: a caller the binding decision refuses never sees the verify refusal (#291)", () => {
  const strict = MODES[0][1];
  for (const [entry, send] of ENTRIES) {
    it(`${entry}: the refusal is the same with and without verify`, async () => {
      const answer = async (decl: Record<string, unknown>) => {
        const r = strict();
        await anchor(r, "/a/b", "alice");
        await seedGated(r, decl, { read: ["public"], execute: ["public"], write: ["public"] });
        const before = await snapshot(r);
        const res = await send(r, ROUTE, "bob", "export default () => 'new'");
        assert.deepEqual(await snapshot(r), before);
        return { status: res.status, body: await res.text() };
      };
      const withVerify = await answer({ kind: "action", httpVerb: { ...PLAIN, verify: VERIFY } });
      const without = await answer({ kind: "action" });
      assert.ok(
        without.status === 403 || without.status === 409,
        "the control is refused by the binding: " + without.body,
      );
      assert.deepEqual(withVerify, without);
    });
  }
});

describe("meta of a stored HTTP verb and verb-http-handler (#291)", () => {
  const metaOf = async (r: Rig) => {
    const res = await r.call("GET", "/a/b:v/meta", { as: "alice" });
    assert.equal(res.status, 200, await res.clone().text());
    return (await res.json()) as Record<string, unknown>;
  };
  const stored = { kind: "action", httpVerb: { ...PLAIN, verify: VERIFY } };

  it("omits httpVerb on a host that does not advertise verb-http-handler", async () => {
    const r = httpRig({ httpVerbs: null });
    await putRaw(r, ROUTE, { declarations: stored });
    assert.equal(member(await metaOf(r), "httpVerb"), undefined);
  });

  it("keeps httpVerb on a host that advertises it", async () => {
    const r = httpRig();
    await putRaw(r, ROUTE, { declarations: { kind: "action", httpVerb: PLAIN } });
    const m = member(await metaOf(r), "httpVerb") as Record<string, unknown> | undefined;
    assert.ok(m, "httpVerb is shown");
    assert.deepEqual(m.requestHeaders, []);
  });
});
