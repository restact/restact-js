// ADR 0009 section 4: limits. Line numbers are the draft's.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAX_INPUT_BYTES, MAX_SOURCE_BYTES } from "../../runner/src/frame.ts";
import type { Rig } from "./dataPlane.helpers.ts";
import { deploy, discovery, entryFor, member, rig, stored } from "./deploy.helpers.ts";
import { assertProblem, stubRunner } from "./helpers.ts";
import { httpRig } from "./http.helpers.ts";
import { HEAP, MAX_INPUT, MAX_SOURCE, put, putFn, putRaw, verbProblem } from "./invoke.helpers.ts";

const MiB = 1024 * 1024;

const refused501 = async (res: Response, param: string) => {
  const body = await assertProblem(res, 501, "unsupported-feature");
  assert.match(JSON.stringify(body), new RegExp(param));
};

describe("wall clock (l.949-951, l.1158)", () => {
  for (const [name, query, want] of [
    ["2000 with no wall_ms", "", 2000],
    ["500 with wall_ms=500", "wall_ms=500", 500],
    ["30000 with wall_ms=60000, clamped", "wall_ms=60000", 30000],
  ] as const) {
    it(`deadlineMs is ${name}`, async () => {
      const r = rig();
      await put(r, "a:v", { query });
      assert.equal((await r.call("POST", "/a:v", { as: "alice", body: "x" })).status, 200);
      assert.equal(r.stub.calls[0]?.opts.deadlineMs, want);
    });
  }

  it("discovery shows the clamped value, 30 seconds, for wall_ms=60000", async () => {
    const r = rig();
    await put(r, "a:v", { query: "wall_ms=60000" });
    const caps = member(await entryFor(r, "a:v", "alice"), "capabilities") as Record<
      string,
      unknown
    >;
    assert.equal(caps.maxDurationSeconds, 30);
  });
});

describe("memory (l.1158, N1)", () => {
  const capsOf = async (r: Rig) =>
    member(await entryFor(r, "a:v", "alice"), "capabilities") as Record<string, unknown>;
  // `stub` is the runner the rig calls, so its calls are counted (the rig's own `stub` is not called).
  const noHeapCap = () => {
    const stub = Object.assign(stubRunner(), { preempts: true });
    return { ...rig({ runner: stub }), stub };
  };

  for (const mb of [1, 8, 23]) {
    it(`mem_mb=${mb} is stored as ${mb} MiB and reaches the runner as heapBytes`, async () => {
      const r = rig();
      await put(r, "a:v", { query: `mem_mb=${mb}` });
      assert.equal((await capsOf(r)).maxMemoryBytes, mb * MiB);
      assert.equal((await r.call("POST", "/a:v", { as: "alice", body: "x" })).status, 200);
      assert.equal(r.stub.calls[0]?.opts.heapBytes, mb * MiB);
    });
  }

  for (const mb of [64, 24, 99999]) {
    it(`mem_mb=${mb} is stored as the runner's 24 MiB heap and passes it as heapBytes`, async () => {
      const r = rig();
      await put(r, "a:v", { query: `mem_mb=${mb}` });
      assert.equal((await capsOf(r)).maxMemoryBytes, HEAP);
      assert.equal((await r.call("POST", "/a:v", { as: "alice", body: "x" })).status, 200);
      assert.equal(r.stub.calls[0]?.opts.heapBytes, HEAP);
    });
  }

  it("with no mem_mb the runner gets no heapBytes key", async () => {
    const r = rig();
    await put(r, "a:v");
    assert.equal((await r.call("POST", "/a:v", { as: "alice", body: "x" })).status, 200);
    assert.equal(r.stub.calls.length, 1);
    assert.equal("heapBytes" in (r.stub.calls[0]?.opts ?? {}), false);
  });

  for (const mb of [8, 1, 23]) {
    it(`without heapCap, mem_mb=${mb} is 501 unsupported-feature naming mem_mb, and nothing is stored`, async () => {
      const r = noHeapCap();
      await refused501(await deploy(r, "a:v", { as: "alice", query: `mem_mb=${mb}` }), "mem_mb");
      assert.deepEqual(await stored(r), []);
    });
  }

  it("without heapCap, mem_mb=24 and above still deploy as the 24 MiB heap", async () => {
    const r = noHeapCap();
    await put(r, "a:v", { query: "mem_mb=64" });
    assert.equal((await capsOf(r)).maxMemoryBytes, HEAP);
  });

  it("a refused mem_mb on a replacement leaves the existing verb as it was", async () => {
    const r = noHeapCap();
    await put(r, "a:v", { src: "OLD" });
    await refused501(
      await deploy(r, "a:v", { as: "alice", src: "NEW", query: "mem_mb=8" }),
      "mem_mb",
    );
    assert.equal(new TextDecoder().decode((await stored(r))[0]?.code as Uint8Array), "OLD");
  });

  // A record written by a core whose runner could cap the heap, read by one that cannot: running it uncapped would
  // widen the limit the owner chose.
  it("without heapCap, a stored limit below 24 MiB is 501 at invoke and the runner is not called", async () => {
    const r = noHeapCap();
    await putRaw(r, "a:v", {
      declarations: { kind: "action", capabilities: { maxMemoryBytes: 8 * MiB } },
    });
    await verbProblem(
      await r.call("POST", "/a:v", { as: "alice", body: "x" }),
      501,
      "unsupported-feature",
    );
    assert.equal(r.stub.calls.length, 0);
  });

  // The runner takes a whole number of bytes from 1 MiB; any other stored limit would end host-error, so it is refused.
  for (const [what, bytes] of [
    ["512 KiB", 512 * 1024],
    ["a fraction of a byte", 1.5 * MiB + 0.5],
    ["NaN", Number.NaN],
  ] as const) {
    it(`with heapCap, a stored limit of ${what} is 501 at invoke and the runner is not called`, async () => {
      const r = rig();
      await putRaw(r, "a:v", {
        declarations: { kind: "action", capabilities: { maxMemoryBytes: bytes } },
      });
      await verbProblem(
        await r.call("POST", "/a:v", { as: "alice", body: "x" }),
        501,
        "unsupported-feature",
      );
      assert.equal(r.stub.calls.length, 0);
    });
  }

  it("the invoke 501 comes after authority: a caller who may not run the verb gets 403", async () => {
    const r = noHeapCap();
    await putRaw(r, "a:v", {
      declarations: { kind: "action", capabilities: { maxMemoryBytes: 8 * MiB } },
      policy: { execute: ["sub:alice"] },
    });
    await verbProblem(await r.call("POST", "/a:v", { as: "bob", body: "x" }), 403, "forbidden");
    assert.equal(r.stub.calls.length, 0);
  });

  // The memory refusal comes after the other holds: a record that is also held for its HTTP token, its webhook
  // verification or an unadvertised feature answers that hold's 501 (the two token holds name their token), never the
  // memory limit's.
  const held: [string, Record<string, unknown>, RegExp, boolean][] = [
    [
      "an HTTP verb on a host without httpVerbs",
      { httpVerb: { requestHeaders: [], produces: [], redirects: "none" } },
      /verb-http-handler/,
      false,
    ],
    [
      "a verify-gated HTTP verb",
      {
        httpVerb: {
          requestHeaders: [],
          produces: [],
          redirects: "none",
          verify: { scheme: "standard-webhooks" },
        },
      },
      /webhook-verification/,
      true,
    ],
  ];
  for (const [what, extra, token, http] of held) {
    it(`${what} with a memory limit below the heap is 501 naming its own hold, not the memory limit`, async () => {
      // The verify hold sits after the HTTP one, so it needs a host that does run HTTP verbs.
      const r = http ? httpRig() : rig();
      await putRaw(r, "a:v", {
        declarations: { kind: "action", capabilities: { maxMemoryBytes: 512 * 1024 }, ...extra },
      });
      const body = await verbProblem(
        await r.call("POST", "/a:v", { as: "alice", body: "x" }),
        501,
        "unsupported-feature",
      );
      assert.match(String(body.detail), token);
      assert.doesNotMatch(String(body.detail), /memory limit/);
      assert.equal(r.stub.calls.length, 0);
    });
  }

  it("an unadvertised required feature with a memory limit below the heap is 501 without the memory detail", async () => {
    const r = rig();
    await putRaw(r, "a:v", {
      declarations: {
        kind: "action",
        requiresFeatures: ["x-no-such-feature"],
        capabilities: { maxMemoryBytes: 512 * 1024 },
      },
    });
    const body = await verbProblem(
      await r.call("POST", "/a:v", { as: "alice", body: "x" }),
      501,
      "unsupported-feature",
    );
    assert.doesNotMatch(String(body.detail ?? ""), /memory limit/);
    assert.equal(r.stub.calls.length, 0);
  });

  it("the memory refusal itself names the limit (control for the cases above)", async () => {
    const r = rig();
    await putRaw(r, "a:v", {
      declarations: { kind: "action", capabilities: { maxMemoryBytes: 512 * 1024 } },
    });
    const body = await verbProblem(
      await r.call("POST", "/a:v", { as: "alice", body: "x" }),
      501,
      "unsupported-feature",
    );
    assert.match(String(body.detail), /memory limit/);
  });

  it("without heapCap, a stored 24 MiB limit still runs", async () => {
    const r = noHeapCap();
    await putRaw(r, "a:v", {
      declarations: { kind: "action", capabilities: { maxMemoryBytes: HEAP } },
    });
    assert.equal((await r.call("POST", "/a:v", { as: "alice", body: "x" })).status, 200);
    assert.equal(r.stub.calls.length, 1);
  });
});

describe("input (12 MiB, l.1166)", () => {
  it("the core's cap equals the runner's MAX_INPUT_BYTES", () => {
    assert.equal(MAX_INPUT_BYTES, MAX_INPUT);
    assert.equal(MAX_INPUT, 12582912);
  });

  it("a body of exactly 12 MiB runs, whatever maxObjectBytes is", async () => {
    const r = rig();
    await put(r, "a:v");
    const res = await r.call("POST", "/a:v", { as: "alice", body: "x".repeat(MAX_INPUT) });
    assert.equal(res.status, 200);
    assert.equal(r.stub.calls[0]?.input.length, MAX_INPUT);
  });

  it("12 MiB + 1 is 413 payload-too-large and the runner is not called", async () => {
    const r = rig();
    await put(r, "a:v");
    const res = await r.call("POST", "/a:v", { as: "alice", body: "x".repeat(MAX_INPUT + 1) });
    await verbProblem(res, 413, "payload-too-large");
    assert.deepEqual(r.stub.calls, []);
  });

  it("an ?input= value over 12 MiB is 413 too, and one of exactly 12 MiB runs", async () => {
    const r = rig();
    await putFn(r, "a:v");
    const over = await r.call("GET", `/a:v?input=${"x".repeat(MAX_INPUT + 1)}`, { as: "alice" });
    await verbProblem(over, 413, "payload-too-large");
    assert.deepEqual(r.stub.calls, []);
    const exact = await r.call("GET", `/a:v?input=${"x".repeat(MAX_INPUT)}`, { as: "alice" });
    assert.equal(exact.status, 200);
  });

  it("an oversize body is weighed after authority: a stranger is 403, not 413", async () => {
    const r = rig();
    await put(r, "a:v", { query: "exec=owner" });
    const res = await r.call("POST", "/a:v", { as: "bob", body: "x".repeat(MAX_INPUT + 1) });
    await verbProblem(res, 403, "forbidden");
  });
});

describe("source (256 KiB)", () => {
  it("the core's cap equals the runner's MAX_SOURCE_BYTES", () => {
    assert.equal(MAX_SOURCE_BYTES, MAX_SOURCE);
    assert.equal(MAX_SOURCE, 262144);
  });

  it("a deploy of exactly 256 KiB of source succeeds", async () => {
    const r = rig();
    await put(r, "a:v", { src: "x".repeat(MAX_SOURCE) });
    assert.equal((await stored(r)).length, 1);
  });

  it("256 KiB + 1 is 413 payload-too-large and nothing is stored", async () => {
    const r = rig();
    const res = await deploy(r, "a:v", { as: "alice", src: "x".repeat(MAX_SOURCE + 1) });
    await assertProblem(res, 413, "payload-too-large");
    assert.deepEqual(await stored(r), []);
  });

  it("a multibyte source is weighed in bytes, not characters", async () => {
    const r = rig();
    const res = await deploy(r, "a:v", { as: "alice", src: "é".repeat(MAX_SOURCE / 2 + 1) });
    await assertProblem(res, 413, "payload-too-large");
    assert.deepEqual(await stored(r), []);
  });

  it("maxObjectBytes still applies when it is smaller", async () => {
    const r = rig({ maxObjectBytes: 64 });
    await assertProblem(
      await deploy(r, "a:v", { as: "alice", src: "x".repeat(200) }),
      413,
      "payload-too-large",
    );
  });
});

describe("compute and defaults (l.1166, l.1800-1801, l.1822-1830)", () => {
  it("defaultCapabilities carries the four members and no maxComputeUnits", async () => {
    const r = rig();
    const { service } = (await (await discovery(r, "alice")).json()) as {
      service: { defaultCapabilities: Record<string, unknown> };
    };
    assert.deepEqual(service.defaultCapabilities, {
      networkAccess: "none",
      maxDurationSeconds: 2,
      maxMemoryBytes: 25165824,
      maxInputBytes: 12582912,
    });
  });

  it("fuel stays 501", async () => {
    const r = rig();
    await refused501(await deploy(r, "a:v", { as: "alice", query: "fuel=1" }), "fuel");
  });
});
