// The tree-wide verb log budget (stackumi/restact-js#315): one budget per invocation tree, drawn on by every frame,
// closed by the first entry that does not fit, and reported by one host-made "dropped" marker at the root's settle.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act, type CRig, composeRig, post, prog, put, type Step } from "./compose.helpers.ts";
import { who } from "./invoke.helpers.ts";

type Entry = {
  stream: string;
  line: string;
  truncated: boolean;
  dropped?: { lines: number; bytes: number };
};
type Seen = { e: Entry; f: { route: string; depth: number } };

const bytes = (s: string) => new TextEncoder().encode(s).length;
const lines = (prefix: string, n: number): Step[] =>
  Array.from({ length: n }, (_, i): Step => ["log", `${prefix}-${i}`]);
const textOf = async (res: Response) => ({ status: res.status, text: await res.text() });

// A line starting with "!" reaches the sink as stderr, so the budget's stream coverage is observable.
function withStderr(r: CRig) {
  const orig = r.stub.handler;
  r.stub.handler = (c) => {
    const sink = c.opts.onLog;
    if (sink) {
      c.opts.onLog = (e) => sink(e.line.startsWith("!") ? { ...e, stream: "stderr" } : e);
    }
    return orig(c);
  };
}

// A root t:v that logs its own steps, then calls each child (declared) in order, then its tail steps.
async function tree(
  r: CRig,
  root: Step[],
  children: { name: string; steps: Step[] }[],
  tail: Step[] = [],
) {
  for (const c of children) await put(r, c.name, { src: prog(...c.steps, ["out", "ok"]) });
  await act(
    r,
    "t:v",
    [...root, ...children.map((c): Step => ["call", c.name]), ...tail, ["out", "done"]],
    children.map((c) => c.name),
  );
}

const run = async (r: CRig, as = "alice") => {
  const seen: Seen[] = [];
  const out = await r.core.invoke("t:v", new Uint8Array(), {
    principal: who(as),
    onLog: (e, f) => seen.push({ e: e as Entry, f }),
  });
  return { out, seen };
};
const markers = (seen: Seen[]) => seen.filter((s) => s.e.stream === "dropped");
const verbLines = (seen: Seen[]) => seen.filter((s) => s.e.stream !== "dropped");

describe("the tree log budget (defaults)", () => {
  it("256 lines are delivered across a tree of five frames, then one marker counts the rest", async () => {
    const r = composeRig();
    const kids = ["c1", "c2", "c3", "c4"].map((n) => ({ name: `${n}:v`, steps: lines(n, 64) }));
    await tree(r, lines("root", 64), kids);
    const { out, seen } = await run(r);
    assert.ok(out.ok, "the verb succeeds");
    const want = [
      ...lines("root", 64),
      ...lines("c1", 64),
      ...lines("c2", 64),
      ...lines("c3", 64),
    ].map((s) => s[1]);
    assert.deepEqual(
      verbLines(seen).map((s) => s.e.line),
      want,
    );
    const lost = lines("c4", 64).map((s) => bytes(s[1]));
    assert.equal(seen.length, 257);
    const last = seen[seen.length - 1] as Seen;
    assert.equal(last.e.stream, "dropped");
    assert.equal(last.e.truncated, false);
    assert.deepEqual(last.e.dropped, { lines: 64, bytes: lost.reduce((a, b) => a + b, 0) });
    assert.deepEqual(last.f, { route: "t:v", depth: 0 });
    assert.match(last.e.line, /^tree log budget exhausted: 64 lines \(\d+ bytes\) dropped$/);
    assert.equal(markers(seen).length, 1);
  });

  it("the byte total is 256 KiB: the first line that does not fit and every later one are dropped, even a short one", async () => {
    const r = composeRig();
    const big = "x".repeat(4000);
    const bigs = (n: number): Step[] => Array.from({ length: n }, (): Step => ["log", big]);
    // 40 + 25 big lines fill 260000 bytes; the 66th would make 264000 > 262144.
    await tree(
      r,
      bigs(40),
      [{ name: "c:v", steps: [...bigs(26), ["log", "tiny"]] }],
      [["log", "after"]],
    );
    const { out, seen } = await run(r);
    assert.ok(out.ok);
    const got = verbLines(seen);
    assert.equal(got.length, 65);
    assert.ok(got.reduce((a, s) => a + bytes(s.e.line), 0) <= 262144);
    assert.ok(
      got.every((s) => s.e.line === big),
      "neither tiny nor after was delivered",
    );
    assert.equal(markers(seen).length, 1);
    const last = seen[seen.length - 1] as Seen;
    assert.equal(last.e.stream, "dropped");
    assert.deepEqual(last.e.dropped, { lines: 3, bytes: 4000 + 4 + 5 });
    assert.deepEqual(last.f, { route: "t:v", depth: 0 });
  });

  it("stderr entries draw on the same budget as log entries", async () => {
    const r = composeRig({ maxTreeLogLines: 3 });
    withStderr(r);
    await tree(
      r,
      [
        ["log", "a"],
        ["log", "!b"],
      ],
      [
        {
          name: "c:v",
          steps: [
            ["log", "!c"],
            ["log", "!d"],
          ],
        },
      ],
    );
    const { seen } = await run(r);
    assert.deepEqual(
      verbLines(seen).map((s) => [s.e.stream, s.e.line]),
      [
        ["log", "a"],
        ["stderr", "!b"],
        ["stderr", "!c"],
      ],
    );
    assert.deepEqual((seen[3] as Seen).e.dropped, { lines: 1, bytes: 2 });
  });
});

describe("the options", () => {
  it("maxTreeLogLines: 3 delivers 3 lines then the marker", async () => {
    const r = composeRig({ maxTreeLogLines: 3 });
    await tree(r, lines("r", 2), [{ name: "c:v", steps: lines("c", 3) }]);
    const { seen } = await run(r);
    assert.deepEqual(
      verbLines(seen).map((s) => s.e.line),
      ["r-0", "r-1", "c-0"],
    );
    assert.equal(seen.length, 4);
    assert.deepEqual((seen[3] as Seen).e.dropped, { lines: 2, bytes: 6 });
  });

  it("a small maxTreeLogBytes counts UTF-8 bytes of the line", async () => {
    const r = composeRig({ maxTreeLogBytes: 10 });
    await tree(
      r,
      [
        ["log", "éé"],
        ["log", "éé"],
      ],
      [{ name: "c:v", steps: [["log", "éé"]] }],
    );
    const { seen } = await run(r);
    assert.equal(verbLines(seen).length, 2);
    assert.deepEqual((seen[2] as Seen).e.dropped, { lines: 1, bytes: 4 });
  });

  it("with both set the first limit reached wins", async () => {
    const byBytes = composeRig({ maxTreeLogLines: 5, maxTreeLogBytes: 6 });
    await tree(
      byBytes,
      lines("a", 4).map(() => ["log", "ab"] as Step),
      [],
    );
    const one = await run(byBytes);
    assert.equal(verbLines(one.seen).length, 3);
    assert.deepEqual((one.seen[3] as Seen).e.dropped, { lines: 1, bytes: 2 });

    const byLines = composeRig({ maxTreeLogLines: 2, maxTreeLogBytes: 1000 });
    await tree(byLines, lines("a", 4), []);
    const two = await run(byLines);
    assert.equal(verbLines(two.seen).length, 2);
    assert.equal((two.seen[2] as Seen).e.dropped?.lines, 2);
  });

  for (const opt of ["maxTreeLogLines", "maxTreeLogBytes"] as const) {
    it(`${opt}: a non-positive-integer value throws a TypeError naming it; undefined is the default`, () => {
      for (const v of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "3", 2 ** 53, null]) {
        assert.throws(
          () => composeRig({ [opt]: v }),
          (e: unknown) =>
            e instanceof TypeError && e.message === `createCore: ${opt} must be a positive integer`,
          `${opt}: ${String(v)}`,
        );
      }
      assert.doesNotThrow(() => composeRig({ [opt]: undefined }));
      assert.doesNotThrow(() => composeRig({ [opt]: 1 }));
    });
  }
});

describe("what is and is not a marker", () => {
  it("nothing dropped means no marker, including an exact fit", async () => {
    const r = composeRig({ maxTreeLogLines: 3 });
    await tree(r, lines("r", 1), [{ name: "c:v", steps: lines("c", 2) }]);
    const { seen } = await run(r);
    assert.equal(seen.length, 3);
    assert.equal(markers(seen).length, 0);
    const exactBytes = composeRig({ maxTreeLogBytes: 6 });
    await tree(
      exactBytes,
      [
        ["log", "abc"],
        ["log", "def"],
      ],
      [],
    );
    assert.equal(markers((await run(exactBytes)).seen).length, 0);
  });

  it("a verb that logs the marker's text still arrives as stream log with no dropped field", async () => {
    const r = composeRig({ maxTreeLogLines: 2 });
    const forged = "tree log budget exhausted: 1 lines (1 bytes) dropped";
    await tree(
      r,
      [["log", forged]],
      [
        {
          name: "c:v",
          steps: [
            ["log", forged],
            ["log", forged],
          ],
        },
      ],
    );
    const { seen } = await run(r);
    const verb = verbLines(seen);
    assert.equal(verb.length, 2);
    assert.ok(
      verb.every((s) => s.e.stream === "log" && s.e.dropped === undefined && s.e.line === forged),
    );
    assert.equal(markers(seen).length, 1, "only the host's marker has stream dropped");
    assert.equal(seen[2]?.e.stream, "dropped");
  });
});

describe("one budget per tree", () => {
  it("two sequential invocations each get the full budget", async () => {
    const r = composeRig({ maxTreeLogLines: 3 });
    await tree(r, lines("r", 4), []);
    const a = await run(r);
    const b = await run(r);
    for (const { seen } of [a, b]) {
      assert.deepEqual(
        verbLines(seen).map((s) => s.e.line),
        ["r-0", "r-1", "r-2"],
      );
      assert.deepEqual((seen[3] as Seen).e.dropped, { lines: 1, bytes: 3 });
    }
  });

  it("two concurrent trees do not share a budget", async () => {
    const r = composeRig({ maxTreeLogLines: 4 });
    await tree(r, lines("r", 3), [{ name: "c:v", steps: lines("c", 3) }]);
    const [a, b] = await Promise.all([run(r, "alice"), run(r, "bob")]);
    for (const { out, seen } of [a, b]) {
      assert.ok(out.ok);
      assert.deepEqual(
        verbLines(seen).map((s) => s.e.line),
        ["r-0", "r-1", "r-2", "c-0"],
      );
      assert.deepEqual((seen[4] as Seen).e.dropped, { lines: 2, bytes: 6 });
      assert.equal(seen.length, 5);
    }
  });
});

describe("both sinks", () => {
  it("createCore's log gets the budget and the marker before the HTTP response resolves", async () => {
    const seen: Seen[] = [];
    const r = composeRig({
      maxTreeLogLines: 3,
      log: (e, f) => seen.push({ e: e as Entry, f }),
    });
    await tree(r, lines("r", 2), [{ name: "c:v", steps: lines("c", 3) }]);
    const res = await post(r, "t:v");
    assert.deepEqual(await textOf(res), { status: 200, text: "done" });
    assert.deepEqual(
      verbLines(seen).map((s) => s.e.line),
      ["r-0", "r-1", "c-0"],
    );
    const last = seen[seen.length - 1] as Seen;
    assert.equal(last.e.stream, "dropped");
    assert.deepEqual(last.e.dropped, { lines: 2, bytes: 6 });
    assert.deepEqual(last.f, { route: "t:v", depth: 0 });
  });

  it("with onLog given to core.invoke the core's log gets neither lines nor marker", async () => {
    const core: Seen[] = [];
    const r = composeRig({ maxTreeLogLines: 1, log: (e, f) => core.push({ e: e as Entry, f }) });
    await tree(r, lines("r", 3), []);
    const { seen } = await run(r);
    assert.equal(seen.length, 2);
    assert.deepEqual(core, []);
  });
});

describe("a throwing sink", () => {
  it("never fails the verb, for lines or for the marker", async () => {
    const r = composeRig({ maxTreeLogLines: 2 });
    await tree(r, lines("r", 2), [{ name: "c:v", steps: lines("c", 2) }]);
    let calls = 0;
    const out = await r.core.invoke("t:v", new Uint8Array(), {
      principal: who("alice"),
      onLog: () => {
        calls++;
        throw new Error("sink down");
      },
    });
    assert.ok(out.ok, "the verb still succeeds");
    assert.equal(calls, 3, "two lines and the marker were each offered to the sink");
  });
});
