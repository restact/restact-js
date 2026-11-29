// ADR 0027 section 9: a read the binding gate, the cascade or the guard makes that throws, rejects or answers
// something no store may answer is 503 unavailable. It is never a pass and never the non-reader answer.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ObjectStore } from "../src/index.ts";
import {
  FAILS,
  type GuardObjects,
  objectExists,
  over,
  policyBlind,
  verbIds,
} from "./cascade.helpers.ts";
import { PATH, type Rig, rig, seed } from "./dataPlane.helpers.ts";
import { deploy, putCode, putPolicy } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { putRaw } from "./invoke.helpers.ts";

type Fault = [string, () => unknown];
const unavailable = (res: Response) => assertProblem(res, 503, "unavailable");
const stored = async (r: Rig) =>
  JSON.stringify(
    await Promise.all(
      (await verbIds(r)).map(async (id) => {
        const i = id.lastIndexOf(":");
        const rec = await r.innerVerbs.get(id.slice(0, i), id.slice(i + 1));
        return rec && { ...rec, code: [...rec.code] };
      }),
    ),
  );

// Answers a getAccess may not give: an owner that is neither a string nor null.
const badAccess: Fault[] = [
  ["a number owner", () => ({ owner: 5, version: "v1" })],
  ["an object owner", () => ({ owner: {}, version: "v1" })],
  ["no owner member", () => ({ version: "v1" })],
  // A store answer is data; a getter that throws must not escape as a crash or a 500.
  [
    "an owner getter that throws",
    () => ({
      get owner(): string {
        throw new Error("owner");
      },
      version: "v1",
    }),
  ],
  [
    "a version getter that throws",
    () => ({
      owner: "alice",
      get version(): string {
        throw new Error("version");
      },
    }),
  ],
  [
    "a policy getter that throws",
    () => ({
      owner: "alice",
      version: "v1",
      get policy(): never {
        throw new Error("policy");
      },
    }),
  ],
];
const failures: Fault[] = [["a throw", FAILS.throws], ["a rejection", FAILS.rejects], ...badAccess];

describe("binding: a failing getAccess of the anchor is 503, never a pass", () => {
  const routes: [string, (r: Rig, as: string) => Promise<Response>][] = [
    ["POST /modules", (r, as) => deploy(r, "pets/fido:noise", { as })],
    ["PUT code", (r, as) => putCode(r, "/pets/fido:noise", { as })],
    ["PUT policy", (r, as) => putPolicy(r, "/pets/fido:noise", { read: ["owner"] }, as)],
    ["DELETE code", (r, as) => r.call("DELETE", "/pets/fido:noise/code", { as })],
  ];
  for (const [route, act] of routes) {
    for (const [fname, fault] of failures) {
      for (const as of ["alice", "bob"]) {
        it(`${route}, ${fname}, as ${as === "alice" ? "the owner" : "a non-reader"}`, async () => {
          let armed = false;
          let hit = 0;
          const r = rig({
            objects: (i) =>
              over(i, {
                getAccess: (real: ObjectStore, ...a: never[]) => {
                  if (armed && (a as unknown[])[0] === PATH) {
                    hit++;
                    return fault();
                  }
                  return (real.getAccess as (...x: unknown[]) => unknown)(...a);
                },
              }),
          });
          await seed(r.inner, PATH, { owner: "alice", policy: policyBlind });
          await putRaw(r, "pets/fido:noise", { owner: "alice" });
          const before = await stored(r);
          armed = true;
          await unavailable(await act(r, as));
          assert.ok(hit >= 1, "the anchor's access was read (the intercept fired)");
          assert.equal(await stored(r), before, "no verb written, changed or removed");
        });
      }
    }
  }
});

describe("cascade: a failing anchored or verb policy is 503, never a pass or the non-reader answer", () => {
  const entry = {
    pattern: "pets/fido",
    name: "x",
    declarations: {},
    owner: "alice",
    version: "v1",
  };
  const pages: Fault[] = [
    ["a throw", FAILS.throws],
    ["a rejection", FAILS.rejects],
    ["an entry with a number owner", () => ({ items: [{ ...entry, owner: 5 }] })],
    ["an entry that is null", () => ({ items: [null] })],
    ["an entry with no pattern", () => ({ items: [{ ...entry, pattern: undefined }] })],
    ["items that is not a list", () => ({ items: "nope" })],
    ["no page", () => undefined],
  ];
  for (const [fname, fault] of pages) {
    for (const as of ["alice", "carol"]) {
      it(`anchored answers ${fname}, as ${as === "alice" ? "a reader" : "a non-reader"}`, async () => {
        let hit = 0;
        const r = rig({
          verbs: (i) =>
            over(i, {
              anchored: () => {
                hit++;
                return fault();
              },
            }),
        });
        await seed(r.inner, PATH, { owner: "alice", policy: policyBlind });
        await putRaw(r, "pets/fido:mine", { owner: "alice" });
        const before = await verbIds(r);
        await unavailable(await r.call("DELETE", PATH, { as }));
        assert.equal(hit, 1, "anchored was read (the intercept fired)");
        assert.ok(await objectExists(r, PATH), "the object stays");
        assert.deepEqual(await verbIds(r), before);
      });
    }
  }

  for (const as of ["alice", "carol"]) {
    it(`a stored verb policy that does not parse is 503, as ${as === "alice" ? "a reader" : "a non-reader"}`, async () => {
      const r = rig();
      await seed(r.inner, PATH, { owner: "alice", policy: policyBlind });
      // read is not a rule list: the stored header is malformed
      await putRaw(r, "pets/fido:odd", { owner: "alice", policy: { read: 5 } });
      const before = await verbIds(r);
      await unavailable(await r.call("DELETE", PATH, { as }));
      assert.ok(await objectExists(r, PATH));
      assert.deepEqual(await verbIds(r), before);
    });
  }
});

describe("guard: a failing foreignBelow is 503, never a pass", () => {
  const answers: Fault[] = [
    ["a throw", FAILS.throws],
    ["a rejection", FAILS.rejects],
    ["a string no store may give", () => "maybe"],
    ["undefined", () => undefined],
    ["null", () => null],
    ["a boolean", () => false],
  ];
  for (const [fname, fault] of answers) {
    it(`${fname} refuses the create and writes nothing`, async () => {
      let hit = 0;
      const r = rig({
        objects: (i) =>
          over(i, {
            foreignBelow: () => {
              hit++;
              return fault();
            },
          }) as GuardObjects,
      });
      await seed(r.inner, "/zoo/rex", { owner: "alice" });
      await unavailable(await r.call("PUT", "/zoo", { as: "alice", body: { n: 1 } }));
      assert.equal(hit, 1, "foreignBelow was read (the intercept fired)");
      assert.equal(await objectExists(r, "/zoo"), false, "nothing was created");
    });
  }
});
