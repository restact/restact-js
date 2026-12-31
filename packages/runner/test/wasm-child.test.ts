// #314 W3c (ADR 0026 sections 6 and 7, W3b decisions section 3, section 6 "W3c" item 2): the wr child runs a wasm verb's RUN
// frame on the JSPI build of the pinned wasm_runner and forwards its imports to the front. On Node 24 against the real
// glue and the real fixtures; every case skips on Node 22 with the reason (JSPI is absent there). The reference is the
// in-process driver's wasmVerbs.invoke, so each case says "the same outcome, minted bit included, as in process".
import assert from "node:assert/strict";
import { test } from "node:test";
import { escapeAndCut, type LogEntry } from "../src/stubs.ts";
import { encodeRun } from "../src/wasmFrame.ts";
import {
  b,
  type Case,
  cat,
  compiledFixtures,
  errorOf,
  FUEL,
  type Instantiate,
  loadWasmChild,
  loadWr,
  MEM,
  okValue,
  recorded,
  runCase,
  u16,
  utf8,
  wrFwd,
} from "./wasm-child-helpers.ts";
import { skipNoJspi } from "./workerd-child-helpers.ts";

const T = { skip: skipNoJspi, timeout: 60_000 };
const dec = (u: Uint8Array) => new TextDecoder().decode(u);
const child = async () => loadWasmChild(await loadWr());

// One entry per behaviour of the committed fixtures (test/fixtures/wasm/README.md). Each runs on both drivers.
const CASES: Case[] = [
  { name: "probe echoes its input", fx: "probe", input: cat(b(0), utf8("hi")) },
  { name: "probe returns 16 random bytes", fx: "probe", input: b(7) },
  { name: "probe counter starts at 1 in a fresh instance", fx: "probe", input: b(8) },
  { name: "probe trap is trap, minted", fx: "probe", input: b(3) },
  { name: "probe forging cpu-budget is invalid-input, not minted", fx: "probe", input: b(4) },
  { name: "probe loop is cpu-budget, minted", fx: "probe", input: b(1), fuel: 1_000_000 },
  {
    name: "a memory cap below the verb's initial memory is memory-limit",
    fx: "probe",
    input: b(2),
    memory: 131071,
  },
  {
    name: "a wrong expected hash is internal and the verb never runs",
    fx: "probe",
    input: cat(b(6), utf8("ran")),
    hash: "a".repeat(64),
  },
  {
    name: "a flipped artifact byte is internal",
    fx: "probe",
    input: cat(b(6), utf8("ran")),
    flip: true,
  },
  {
    name: "compose is answered by the front and its bytes are the verb's result",
    fx: "probe",
    input: cat(b(5, 5), utf8("child"), utf8("xyz")),
    imports: { compose: { invoke: () => utf8("kid") } },
  },
  {
    name: "a refused compose reaches the verb as its err and passing it up is minted",
    fx: "probe",
    input: cat(b(5, 1), utf8("c")),
    imports: {
      compose: {
        invoke: () => {
          throw { code: "forbidden", message: "not you" };
        },
      },
    },
  },
  {
    name: "a compose that fails in the host ends host-error and its text stays out",
    fx: "probe",
    input: cat(b(5, 1), utf8("c")),
    imports: {
      compose: {
        invoke: () => {
          throw new Error("SECRET-HOST-DETAIL");
        },
      },
    },
  },
  {
    name: "an unsupplied compose is unsupported-feature, minted",
    fx: "probe",
    input: cat(b(5, 5), utf8("child")),
  },
  {
    name: "objects: get reaches the front and its text comes back",
    fx: "objects",
    input: utf8("name"),
    imports: { object: { get: () => ({ tag: "text", val: "alice" }) } },
  },
  {
    name: "objects: an absent property is an empty payload",
    fx: "objects",
    input: utf8("name"),
    imports: { object: { get: () => undefined } },
  },
  {
    name: "identity: subject reaches the front",
    fx: "identity",
    input: b(),
    imports: { identity: { subject: () => "bob" } },
  },
  {
    name: "identity: an anonymous caller is an empty payload",
    fx: "identity",
    input: b(),
    imports: { identity: { subject: () => undefined } },
  },
  {
    name: "host.api-root reaches the front",
    fx: "api-root",
    input: b(),
    imports: { host: { apiRoot: () => "/pub/act" } },
  },
  {
    name: "http: true runs a verb that imports request and response",
    fx: "http-handler",
    input: cat(b(1), u16(201), utf8("made")),
    http: true,
    imports: { response: { setStatus: () => undefined } },
  },
  {
    name: "http-handler without http is refused: it needs mode 0x03",
    fx: "http-handler",
    input: b(0),
  },
  {
    name: "request.header gives the front's string",
    fx: "http-handler",
    input: cat(b(3), utf8("x-a")),
    http: true,
    imports: { request: { header: () => "hello" } },
  },
];

test("the fixture list covers every fixture artifacts.json records", () => {
  const covered = new Set(CASES.map((c) => c.fx));
  for (const name of Object.keys(recorded())) assert.ok(covered.has(name), `no case runs ${name}`);
});

for (const c of CASES) {
  test(`wr child equals the in-process driver: ${c.name}`, T, async () => {
    const { ref, got } = await runCase(await child(), c);
    // random bytes differ per run, so only their length is comparable.
    if (c.name.includes("random")) {
      assert.ok(ref.ok && got.ok);
      assert.equal((got as { value: Uint8Array }).value.length, 16);
      return;
    }
    // Minted is part of the outcome: the core trusts it to tell the runner's own codes from a verb's.
    assert.deepEqual(got, ref);
    assert.doesNotMatch(JSON.stringify(got), /SECRET-HOST-DETAIL/);
  });
}

test("the host failure's text stays out of the outcome", T, async () => {
  const c = CASES.find((x) => x.name.startsWith("a compose that fails in the host")) as Case;
  const { got } = await runCase(await child(), c);
  const e = errorOf(got);
  assert.deepEqual([e.code, e.minted], ["host-error", true]);
  assert.doesNotMatch(JSON.stringify(e), /SECRET-HOST-DETAIL/);
});

test(
  "compose reaches fwd.call as (compose, invoke, [verb, input]) with no remainingMs; the verb sees the front's bytes",
  T,
  async () => {
    const input = cat(b(5, 5), utf8("child"), utf8("xyz"));
    const { got, calls } = await runCase(await child(), {
      name: "",
      fx: "probe",
      input,
      imports: { compose: { invoke: () => utf8("kid") } },
    });
    assert.equal(dec(okValue(got)), "kid");
    assert.equal(calls.length, 1, "the compose import never reached fwd.call");
    assert.deepEqual([calls[0]?.iface, calls[0]?.fn], ["compose", "invoke"]);
    const args = calls[0]?.args as unknown[];
    // The child holds no deadline and lent fuel never leaves it: two arguments, verb then input.
    assert.equal(args.length, 2, "compose was forwarded more than the verb and the input");
    assert.equal(args[0], "child");
    assert.deepEqual(args[1], utf8("xyz"));
  },
);

test("object and identity calls arrive on fwd.call with the guest's arguments", T, async () => {
  const o = await runCase(await child(), {
    name: "",
    fx: "objects",
    input: utf8("title"),
    imports: { object: { get: () => ({ tag: "text", val: "t" }) } },
  });
  assert.equal(dec(okValue(o.got)), "t");
  assert.deepEqual(
    o.calls.map((c) => [c.iface, c.fn, c.args]),
    [["object", "get", ["title"]]],
  );
  const i = await runCase(await child(), {
    name: "",
    fx: "identity",
    input: b(),
    imports: { identity: { subject: () => "carol" } },
  });
  assert.equal(dec(okValue(i.got)), "carol");
  assert.deepEqual(
    i.calls.map((c) => [c.iface, c.fn]),
    [["identity", "subject"]],
  );
});

test(
  "host.log reaches fwd.log in the in-process driver's shape, and never fwd.call",
  T,
  async () => {
    const { got, ref, refLogs, logs, calls } = await runCase(await child(), {
      name: "",
      fx: "probe",
      input: cat(b(6), utf8("hello")),
    });
    assert.deepEqual(got, ref);
    assert.equal(refLogs.length, 1, "the reference logged nothing, so this proves nothing");
    // The child sends the raw line and the host escapes it once, so the escaped child line is the in-process one.
    assert.deepEqual(
      logs.map((l) => ({ ...(l as LogEntry), line: escapeAndCut((l as LogEntry).line).line })),
      refLogs,
    );
    assert.deepEqual(calls, []);
  },
);

// fuel.compose is the runtime build's own import (ADR 0015 section 8). The child answers it from the front and hands the
// lent fuel straight back, so no fuel is credited or lost. The wrapper below watches the import the child supplies.
function watchFuel(base: Instantiate) {
  const seen: { verb: unknown; input: unknown; lent: unknown; reply: unknown; back: unknown }[] =
    [];
  let captured: Record<string, Record<string, unknown>> | undefined;
  const instantiate: Instantiate = async (get, imports) => {
    captured = imports;
    const key = Object.keys(imports).find((k) => k.startsWith("restactd:wasm-runner/fuel"));
    assert.ok(key, "the child's imports hold no restactd:wasm-runner/fuel");
    const fuel = imports[key] as { compose: (...a: unknown[]) => unknown };
    return base(get, {
      ...imports,
      [key]: {
        ...fuel,
        compose: async (verb: unknown, input: unknown, lent: unknown) => {
          const r = (await fuel.compose(verb, input, lent)) as { reply: unknown; back: unknown };
          seen.push({ verb, input, lent, reply: r?.reply, back: r?.back });
          return r;
        },
      },
    });
  };
  return { instantiate, seen, imports: () => captured };
}

test(
  "fuel.compose hands back exactly the fuel it was lent, for an ok reply and for a refusal",
  T,
  async () => {
    const deps = await loadWr();
    for (const [name, handler, want] of [
      ["ok", () => utf8("kid"), { tag: "ok", val: utf8("kid") }],
      [
        "refusal",
        () => {
          throw { code: "forbidden", message: "not you" };
        },
        { tag: "err", val: { code: "forbidden", message: "not you" } },
      ],
    ] as const) {
      const w = watchFuel(deps.instantiate);
      const c = await loadWasmChild({ ...deps, instantiate: w.instantiate });
      const f = wrFwd({ compose: { invoke: handler } });
      const { env } = await compiledFixtures();
      const probe = env.probe as { hash: string; artifact: Uint8Array };
      const frame = encodeRun({
        hash: probe.hash,
        fuel: FUEL,
        memory: MEM,
        artifact: probe.artifact,
        input: cat(b(5, 1), utf8("c")),
      });
      await c.run(frame, f.fwd, { kind: "wr" });
      // The intercept fired: a rename of the import breaks this loudly instead of passing at zero calls.
      assert.equal(w.seen.length, 1, `${name}: fuel.compose was never reached`);
      const s = w.seen[0] as (typeof w.seen)[number];
      assert.equal(typeof s.lent, "bigint");
      assert.equal(s.back, s.lent, `${name}: back is not lent`);
      assert.deepEqual(s.reply, want, name);
      assert.deepEqual(
        f.calls.map((x) => (x.args as unknown[]).length),
        [2],
        `${name}: lent reached the front`,
      );
    }
  },
);

test(
  "a fuel-exhausting loop is cpu-budget with fuel bounded small, and the host answers the next run",
  T,
  async () => {
    const c = await child();
    const loop = await runCase(c, { name: "", fx: "probe", input: b(1), fuel: 1_000_000 });
    const e = errorOf(loop.got);
    assert.deepEqual([e.code, e.minted], ["cpu-budget", true]);
    assert.deepEqual(loop.events, [], "a loop that makes no import call reached the front");
    // The same child object serves the next call: nothing the failed run left behind blocks it.
    const next = await runCase(c, { name: "", fx: "probe", input: cat(b(0), utf8("ok")) });
    assert.equal(dec(okValue(next.got)), "ok");
  },
);

test(
  "every run is a fresh instance: the guest counter is 1 twice, and two at once do not share one",
  T,
  async () => {
    const c = await child();
    const one = async () => okValue((await runCase(c, { name: "", fx: "probe", input: b(8) })).got);
    assert.deepEqual(await one(), b(1, 0, 0, 0));
    assert.deepEqual(await one(), b(1, 0, 0, 0));
    assert.deepEqual(await Promise.all([one(), one()]), [b(1, 0, 0, 0), b(1, 0, 0, 0)]);
  },
);

test(
  "after a failure nothing reaches fwd, whatever imports the instance still holds",
  T,
  async () => {
    const deps = await loadWr();
    const w = watchFuel(deps.instantiate);
    const c = await loadWasmChild({ ...deps, instantiate: w.instantiate });
    const f = wrFwd({
      compose: {
        invoke: () => {
          throw new Error("front exploded");
        },
      },
    });
    const { env } = await compiledFixtures();
    const probe = env.probe as { hash: string; artifact: Uint8Array };
    const frame = encodeRun({
      hash: probe.hash,
      fuel: FUEL,
      memory: MEM,
      artifact: probe.artifact,
      input: cat(b(5, 1), utf8("c")),
    });
    const out = await c.run(frame, f.fwd, { kind: "wr" });
    assert.equal(errorOf(out).code, "host-error");
    const before = f.calls.length;
    assert.equal(before, 1, "the failing call never reached fwd.call, so this proves nothing");
    // A verb that escaped, or a late callback, calls the imports it was given after the run ended.
    const imports = w.imports() as Record<string, Record<string, (...a: unknown[]) => unknown>>;
    const attempts: (() => unknown)[] = [
      () => imports["rest-act:plugin/compose"]?.invoke?.("v", utf8("x")),
      () => imports["rest-act:plugin/object"]?.get?.("p"),
      () => imports["rest-act:plugin/identity"]?.subject?.(),
      () => imports["restactd:wasm-runner/fuel"]?.compose?.("v", utf8("x"), 5n),
    ];
    for (const attempt of attempts) {
      await Promise.resolve()
        .then(attempt)
        .then(
          () => assert.fail("a late import call succeeded"),
          () => undefined,
        );
    }
    assert.equal(f.calls.length, before, "an import called after the failure reached fwd");
  },
);

test("a cpu-budget run leaves nothing for a late import call either", T, async () => {
  const deps = await loadWr();
  const w = watchFuel(deps.instantiate);
  const c = await loadWasmChild({ ...deps, instantiate: w.instantiate });
  const f = wrFwd({ compose: { invoke: () => utf8("x") } });
  const { env } = await compiledFixtures();
  const probe = env.probe as { hash: string; artifact: Uint8Array };
  const frame = encodeRun({
    hash: probe.hash,
    fuel: 1_000_000,
    memory: MEM,
    artifact: probe.artifact,
    input: b(1),
  });
  assert.equal(errorOf(await c.run(frame, f.fwd, { kind: "wr" })).code, "cpu-budget");
  const imports = w.imports() as Record<string, Record<string, (...a: unknown[]) => unknown>>;
  await Promise.resolve()
    .then(() => imports["rest-act:plugin/compose"]?.invoke?.("v", utf8("x")))
    .then(
      () => assert.fail("a late compose succeeded"),
      () => undefined,
    );
  assert.deepEqual(f.calls, []);
});

// W5b (ADR 0026 section 2, #359): the wr child honours the same raw-line and Reply rules as the js child.
async function probeRun(
  input: Uint8Array,
  fwd: ReturnType<typeof wrFwd>["fwd"],
  opts: object = {},
) {
  const { env } = await compiledFixtures();
  const probe = env.probe as { hash: string; artifact: Uint8Array };
  const frame = encodeRun({
    hash: probe.hash,
    fuel: FUEL,
    memory: MEM,
    artifact: probe.artifact,
    input,
  });
  return (await child()).run(frame, fwd, { kind: "wr", ...opts });
}
const logged = (f: { logs: unknown[] }) => f.logs as LogEntry[];
const SAMPLE = `say "hi" \\ ${String.fromCharCode(0x7f, 0x9b)} ${String.fromCodePoint(0x202e)} end`;

test("a wasm log line reaches fwd.log raw, cut just past 4 KiB when long", T, async () => {
  const f = wrFwd();
  okValue(await probeRun(cat(b(6), utf8(SAMPLE)), f.fwd));
  const [line, ...rest] = logged(f);
  assert.deepEqual(rest, []);
  assert.ok(line, "the intercept did not fire: no line reached fwd.log");
  assert.equal(line.line, SAMPLE);
  assert.equal(line.truncated, false);
  const long = wrFwd();
  okValue(await probeRun(cat(b(6), utf8("z".repeat(9000))), long.fwd));
  assert.equal(logged(long)[0]?.line, "z".repeat(4097));
  assert.equal(logged(long)[0]?.truncated, true);
});

test("a wasm call with opts.log false sends no line", T, async () => {
  const on = wrFwd();
  okValue(await probeRun(cat(b(6), utf8("hello")), on.fwd));
  assert.equal(on.logs.length, 1, "control: the verb logs when the front wants lines");
  const off = wrFwd();
  okValue(await probeRun(cat(b(6), utf8("hello")), off.fwd, { log: false }));
  assert.deepEqual(off.logs, []);
});

// compose carries the reply forms (probe op 5 composes verb "child" with input "xyz").
const composeInput = () => cat(b(5, 5), utf8("child"), utf8("xyz"));

test(
  "a refuse reply reaches the wasm verb as its err, and an unsupported reply as unsupported-feature",
  T,
  async () => {
    const refused = wrFwd({}, 20_000, () => ({
      k: "refuse",
      code: "forbidden",
      message: "not you",
    }));
    // The probe passes the refusal up, which ends the call with the refusal's code, as the in-process case above does.
    const r = errorOf(await probeRun(composeInput(), refused.fwd));
    assert.deepEqual([r.code, r.message], ["forbidden", "not you"]);
    assert.equal(
      refused.calls.length,
      1,
      "the intercept did not fire: compose never reached fwd.call",
    );
    const none = wrFwd({}, 20_000, () => ({ k: "unsupported" }));
    const u = errorOf(await probeRun(composeInput(), none.fwd));
    assert.equal(u.code, "unsupported-feature");
    assert.equal(none.calls.length, 1);
  },
);

// The identity fixture imports identity.subject, so the same table also runs through an import that is not compose: a
// decoder that only handles compose, or lets a bad reply through as ok, fails here.
async function identityRun(fwd: ReturnType<typeof wrFwd>["fwd"]) {
  const { env } = await compiledFixtures();
  const fx = env.identity as { hash: string; artifact: Uint8Array };
  const frame = encodeRun({
    hash: fx.hash,
    fuel: FUEL,
    memory: MEM,
    artifact: fx.artifact,
    input: b(),
  });
  return (await child()).run(frame, fwd, { kind: "wr" });
}
for (const [name, reply] of [
  ["a host reply", () => ({ k: "host", message: "SECRET-HOST-DETAIL" })],
  ["the old bare result", () => utf8("SECRET-HOST-DETAIL")],
  ["an unknown k", () => ({ k: "bogus", v: "SECRET-HOST-DETAIL" })],
  ["null", () => null],
  ["a string", () => "SECRET-HOST-DETAIL"],
  // A rejection must not reach the verb as a refusal it could pass up, and its text must stay out.
  [
    "a rejection with a plain {code, message}",
    () => Promise.reject({ code: "forbidden", message: "SECRET-HOST-DETAIL" }),
  ],
] as const) {
  for (const [via, run, input] of [
    ["compose", probeRun, composeInput()],
    ["identity.subject", identityRun, undefined],
  ] as const) {
    test(`wasm ${via} answered by ${name} is a host-error with no text of it`, T, async () => {
      const f = wrFwd({}, 20_000, async () => reply());
      const out = input ? await probeRun(input, f.fwd) : await run(f.fwd);
      const e = errorOf(out);
      assert.deepEqual([e.code, e.minted], ["host-error", true]);
      assert.doesNotMatch(JSON.stringify(e), /SECRET-HOST-DETAIL/);
      assert.equal(f.calls.length, 1, `the intercept did not fire: ${via} never reached fwd.call`);
    });
  }
}
