// A deploy parameter whose percent-decoded bytes are not UTF-8 is refused 400 invalid-input before anything is stored
// (CORE/PATH-UTF8-02); a malformed escape such as %zz is not bytes and keeps its literal form.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { composeRig } from "./compose.helpers.ts";
import { rig } from "./dataPlane.helpers.ts";
import { entryFor, listing, member, SRC, stored } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";

type R = ReturnType<typeof rig>;
// `query` is sent exactly as written, so the escapes reach the server undecoded.
const raw = (r: R, query: string) =>
  r.call("POST", `/modules?${query}`, {
    as: "alice",
    body: SRC,
    headers: { "content-type": "text/javascript" },
  });

async function refusedNothingStored(r: R, res: Response, parameter: string, detail?: RegExp) {
  const body = (await assertProblem(res, 400, "invalid-input")) as {
    detail?: string;
    errors?: { source?: { parameter?: string } }[];
  };
  assert.equal(body.errors?.[0]?.source?.parameter, parameter, "the refusal names the parameter");
  if (detail) assert.match(body.detail ?? "", detail);
  assert.deepEqual(await stored(r), [], "nothing was deployed");
  assert.deepEqual(await listing(r, "alice"), [], "discovery shows no verb");
}

describe("deploy refuses a parameter that is not UTF-8 (CORE/PATH-UTF8-02)", () => {
  const routes: [string, string][] = [
    ["a lone 0xFF byte", "conf-u8d%FF:x"],
    ["a truncated sequence in a definition pattern", "a%C3/%7Bid%7D:x"],
    ["an encoded lone surrogate", "conf%ED%A0%80:x"],
  ];
  for (const [what, route] of routes) {
    it(`verb with ${what} is 400 invalid-input and stores nothing`, async () => {
      const r = rig();
      await refusedNothingStored(r, await raw(r, `verb=${route}&kind=action`), "verb");
    });
  }

  it("a calls entry with %FF is refused and stores nothing", async () => {
    const r = composeRig();
    await refusedNothingStored(r, await raw(r, "verb=r:v&kind=action&calls=a%FF%3Av"), "calls");
  });

  for (const [what, value] of [
    ["%FF", "a%FFb"],
    ["lowercase hex %ff", "a%ffb"],
    ["a sequence split by another character", "a%C3x%A9b"],
  ]) {
    it(`a description with ${what} is refused and stores nothing`, async () => {
      const r = rig();
      await refusedNothingStored(
        r,
        await raw(r, `verb=ok:x&kind=action&description=${value}`),
        "description",
      );
    });
  }

  it("a parameter key that is not UTF-8 is refused as an unrecognized parameter and stores nothing", async () => {
    const r = rig();
    await refusedNothingStored(
      r,
      await raw(r, "verb=ok:x&kind=action&descr%FFiption=x"),
      "descr\u{FFFD}iption",
      /unrecognized parameter/,
    );
  });

  it("a + in a description is a space and its valid multi-byte escape decodes", async () => {
    const r = rig();
    const res = await raw(r, "verb=ok:x&kind=action&description=a+b%C3%A9");
    assert.equal(res.status, 201, await res.clone().text());
    assert.equal(member(await entryFor(r, "ok:x", "alice"), "description"), "a bé");
  });

  it("a valid multi-byte route and description deploy and keep their text exactly", async () => {
    const r = rig();
    const res = await raw(r, "verb=caf%C3%A9:x&kind=action&description=caf%C3%A9");
    assert.equal(res.status, 201, await res.clone().text());
    const e = await entryFor(r, "café:x", "alice");
    assert.ok(e, "the route is stored decoded, as sent");
    assert.equal(member(e, "description"), "café");
  });

  it("a literal malformed escape in description keeps its text (not bytes, so not refused)", async () => {
    const r = rig();
    const res = await raw(r, "verb=ok:x&kind=action&description=a%zzb");
    assert.equal(res.status, 201, await res.clone().text());
    assert.equal(member(await entryFor(r, "ok:x", "alice"), "description"), "a%zzb");
  });
});

describe("the data plane refuses a path that is not UTF-8 (guards)", () => {
  for (const p of ["/a%FF", "/a%ED%A0%80"]) {
    for (const m of ["GET", "PUT", "DELETE"]) {
      it(`${m} ${p} is 400 invalid-input`, async () => {
        const r = rig();
        const res = await r.call(m, p, { as: "alice", ...(m === "PUT" ? { body: {} } : {}) });
        await assertProblem(res, 400, "invalid-input");
      });
    }
  }

  for (const m of ["GET", "POST"]) {
    it(`${m} of a verb route /a%FF:x is 400 invalid-input`, async () => {
      const r = rig();
      await assertProblem(await r.call(m, "/a%FF:x", { as: "alice" }), 400, "invalid-input");
    });
  }
});
