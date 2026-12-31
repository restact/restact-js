// Principal refusal notes (docs/decisions/0006-principal-provider.md, "Amendment, 2026-12-15 (#679)"): when the core
// refuses a provider's answer or principal it tells the host, through console.warn, which member was refused and by
// which rule. The line is a fixed text holding no value from the answer or the request, lines are coalesced per key,
// and the wire answer stays 500 internal (503 unavailable for a provider that throws).
//
// The file also pins that the check is as strict as ADR 0006's fail-closed list: each member of the principal is read
// exactly once, in order, and the copy is validated after it is taken, so a getter that answers differently on a second
// read cannot pass.
//
// Clock: the coalescer in src/principalNotes.ts is unit-tested with an injected clock. The core is driven end to end
// with mock.method(performance, "now"), which is how it reads time; there is no createCore option for it. The exact
// 60_000 ms boundary is not pinned (the tests use 59_999 and 60_001). Adapter parity is not exercised here: the
// adapters add nothing to these lines and this file drives the shared core.
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { assertProblem, DISCOVERY, fakeProvider, get, makeCore } from "./helpers.ts";

const C = "CANARY-7f3a91";
const A = "the provider's answer was refused";
const P = "the provider's principal was refused";
const I = "the principal passed to invoke was refused";
const line = (subject: string, rule: string) => `restact: ${subject}: ${rule}`;
const UNAVAILABLE =
  "restact: the provider's authenticate threw or rejected; its error is not logged";

const ANSWER_RULES = [
  "it must be an object",
  'refuse must be "unauthorized"',
  "challenge must be a non-empty string when present",
  "challenge must be a legal header field value",
  "refuse threw when read",
  "challenge threw when read",
  "principal threw when read",
];
const MEMBERS = ["sub", "roles", "groups", "scopes", "claims"] as const;
const LISTS = ["roles", "groups", "scopes"] as const;
const PRINCIPAL_RULES = [
  "it must be an object",
  "sub must be a string or null",
  "sub must not be empty",
  "sub must hold no U+0000 and no lone surrogate",
  ...LISTS.map((m) => `${m} must be an array`),
  ...LISTS.map((m) => `${m} must hold only strings`),
  "claims must be a Map",
  "claims keys must be strings",
  "claims values other than act must be strings",
  ...MEMBERS.map((m) => `${m} threw when read`),
];

// Every text the core may print for this feature: the closed list a line must come from.
const FIXED = new Set<string>([
  UNAVAILABLE,
  ...ANSWER_RULES.map((r) => line(A, r)),
  ...PRINCIPAL_RULES.map((r) => line(P, r)),
  ...[...PRINCIPAL_RULES, "principal threw when read"].map((r) => line(I, r)),
]);

const boom = (): never => {
  throw new Error(`${C}-thrown`);
};

// A well-formed principal that carries canaries, so any leak of a value shows.
const good = () => ({
  sub: `${C}-sub`,
  roles: [`${C}-role`],
  groups: [],
  scopes: [],
  claims: new Map([[`${C}-key`, `${C}-val`]]),
});
// Keeps a getter in the patch as a getter; a spread would call it.
const principal = (patch: object) =>
  Object.defineProperties(
    {},
    { ...Object.getOwnPropertyDescriptors(good()), ...Object.getOwnPropertyDescriptors(patch) },
  );

const revoked = () => {
  const r = Proxy.revocable([], {});
  r.revoke();
  return r.proxy;
};
const NUL = "sub must hold no U+0000 and no lone surrogate";
type PCase = { name: string; rule: string; p: () => unknown };
const PCASES: PCase[] = [
  { name: "principal null", rule: "it must be an object", p: () => null },
  { name: "principal a string", rule: "it must be an object", p: () => C },
  { name: "principal a function", rule: "it must be an object", p: () => () => 1 },
  { name: "principal absent", rule: "it must be an object", p: () => undefined },
  {
    name: "sub undefined",
    rule: "sub must be a string or null",
    p: () => principal({ sub: undefined }),
  },
  { name: "sub a number", rule: "sub must be a string or null", p: () => principal({ sub: 7 }) },
  { name: "sub empty", rule: "sub must not be empty", p: () => principal({ sub: "" }) },
  { name: "sub holds U+0000", rule: NUL, p: () => principal({ sub: `${C}\x00x` }) },
  { name: "sub holds a lone surrogate", rule: NUL, p: () => principal({ sub: `${C}\u{d800}` }) },
  ...LISTS.flatMap((m): PCase[] => [
    { name: `${m} a string`, rule: `${m} must be an array`, p: () => principal({ [m]: C }) },
    {
      name: `${m} undefined`,
      rule: `${m} must be an array`,
      p: () => principal({ [m]: undefined }),
    },
    {
      name: `${m} holds a number`,
      rule: `${m} must hold only strings`,
      p: () => principal({ [m]: [C, 1] }),
    },
    // An empty slot is not a string, whatever Array.from makes of it.
    {
      name: `${m} has an empty slot`,
      rule: `${m} must hold only strings`,
      p: () => principal({ [m]: Object.assign([C, "b"], { length: 3 }) }),
    },
  ]),
  {
    name: "claims a plain object",
    rule: "claims must be a Map",
    p: () => principal({ claims: { [C]: C } }),
  },
  {
    name: "claims undefined",
    rule: "claims must be a Map",
    p: () => principal({ claims: undefined }),
  },
  {
    name: "claims a non-string key",
    rule: "claims keys must be strings",
    p: () => principal({ claims: new Map<unknown, string>([[1, C]]) }),
  },
  {
    name: "claims a non-string value",
    rule: "claims values other than act must be strings",
    p: () => principal({ claims: new Map<string, unknown>([[C, 1]]) }),
  },
  {
    name: "claims a structured non-act value",
    rule: "claims values other than act must be strings",
    p: () => principal({ claims: new Map<string, unknown>([[C, { [C]: C }]]) }),
  },
  ...MEMBERS.map(
    (m): PCase => ({
      name: `${m} getter throws`,
      rule: `${m} threw when read`,
      p: () =>
        principal({
          get [m]() {
            return boom();
          },
        }),
    }),
  ),
  {
    name: "roles is a revoked Proxy",
    rule: "roles threw when read",
    p: () => principal({ roles: revoked() }),
  },
  {
    name: "groups iterator throws",
    rule: "groups threw when read",
    p: () => principal({ groups: Object.assign([C], { [Symbol.iterator]: boom }) }),
  },
  {
    name: "claims instanceof throws",
    rule: "claims threw when read",
    p: () => principal({ claims: new Proxy(new Map(), { getPrototypeOf: boom }) }),
  },
  {
    name: "claims iterator throws",
    rule: "claims threw when read",
    p: () => principal({ claims: Object.assign(new Map([[C, C]]), { [Symbol.iterator]: boom }) }),
  },
];

type ACase = { name: string; rule: string; answer: () => unknown };
const ACASES: ACase[] = [
  { name: "answer null", rule: "it must be an object", answer: () => null },
  { name: "answer a string", rule: "it must be an object", answer: () => C },
  { name: "answer a number", rule: "it must be an object", answer: () => 7 },
  {
    name: "answer a function",
    rule: "it must be an object",
    answer: () => () => ({ principal: good() }),
  },
  {
    name: "refuse another value",
    rule: 'refuse must be "unauthorized"',
    answer: () => ({ refuse: C }),
  },
  {
    name: "refuse present but undefined",
    rule: 'refuse must be "unauthorized"',
    answer: () => ({ refuse: undefined }),
  },
  {
    name: "challenge empty",
    rule: "challenge must be a non-empty string when present",
    answer: () => ({ refuse: "unauthorized", challenge: "" }),
  },
  {
    name: "challenge a number",
    rule: "challenge must be a non-empty string when present",
    answer: () => ({ refuse: "unauthorized", challenge: 5 }),
  },
  {
    name: "challenge holds CR LF",
    rule: "challenge must be a legal header field value",
    answer: () => ({ refuse: "unauthorized", challenge: `Bearer ${C}\r\nX-Evil: 1` }),
  },
  {
    name: "challenge not Latin-1",
    rule: "challenge must be a legal header field value",
    answer: () => ({ refuse: "unauthorized", challenge: `Bearer ${C}\u{4e2d}` }),
  },
  {
    name: "refuse getter throws",
    rule: "refuse threw when read",
    answer: () => ({
      get refuse() {
        return boom();
      },
    }),
  },
  {
    name: "refuse in-test throws",
    rule: "refuse threw when read",
    answer: () => new Proxy({}, { has: boom }),
  },
  {
    name: "challenge getter throws",
    rule: "challenge threw when read",
    answer: () => ({
      refuse: "unauthorized",
      get challenge() {
        return boom();
      },
    }),
  },
  {
    name: "principal getter throws",
    rule: "principal threw when read",
    answer: () => ({
      get principal() {
        return boom();
      },
    }),
  },
];

type Spy = ReturnType<typeof spies>;
function spies() {
  const warn = mock.method(console, "warn", () => {});
  // Anything but warn would be a second channel the amendment does not allow.
  const others = (["log", "info", "error", "debug", "trace"] as const).map((m) =>
    mock.method(console, m, () => {}),
  );
  return { warn, others, args: () => warn.mock.calls.map((c) => c.arguments) };
}
afterEach(() => mock.restoreAll());

// The shape every line has: one string argument from the fixed list (a dropped suffix aside), no canary, and no
// other console method touched. The deepEqual also proves the spy saw the calls, so a rename fails loudly.
function assertLines(s: Spy, expected: string[]) {
  assert.deepEqual(
    s.args(),
    expected.map((l) => [l]),
  );
  for (const [text] of s.args()) {
    assert.ok(
      FIXED.has(String(text).replace(/ dropped=\d+$/, "")),
      `not a fixed line: ${String(text)}`,
    );
    assert.ok(!String(text).includes("CANARY"), "no value reaches the line");
  }
  for (const o of s.others) assert.equal(o.mock.callCount(), 0, "only console.warn is used");
}

const fetchDiscovery = (core: ReturnType<typeof makeCore>) => core.fetch(get(DISCOVERY), {}, null);
const coreFor = (answer: () => unknown) => makeCore({ principal: fakeProvider(answer as never) });

// The caller must learn nothing of the rule: same fixed problem for every 500, and the rule text is not in it.
async function assertFixedProblem(res: Response, status: number, code: string) {
  const body = await assertProblem(res, status, code);
  assert.doesNotMatch(JSON.stringify(body), /refused|must be|must hold|threw|CANARY|restact:/);
  return body;
}

describe("principal refusal notes: the line for every rule", () => {
  for (const c of ACASES) {
    it(`answer: ${c.name} prints its rule, answers 500 internal`, async () => {
      const s = spies();
      const res = await fetchDiscovery(coreFor(c.answer));
      await assertFixedProblem(res, 500, "internal");
      assertLines(s, [line(A, c.rule)]);
    });
  }
  it("covers all 7 answer rules", () => {
    assert.deepEqual([...new Set(ACASES.map((c) => c.rule))].sort(), [...ANSWER_RULES].sort());
  });

  for (const c of PCASES) {
    it(`provider principal: ${c.name} prints its rule, answers 500 internal`, async () => {
      const s = spies();
      const res = await fetchDiscovery(coreFor(() => ({ principal: c.p() })));
      await assertFixedProblem(res, 500, "internal");
      assertLines(s, [line(P, c.rule)]);
    });
  }
  it("covers all 18 principal rules", () => {
    assert.equal(PRINCIPAL_RULES.length, 18);
    assert.deepEqual([...new Set(PCASES.map((c) => c.rule))].sort(), [...PRINCIPAL_RULES].sort());
  });

  for (const [name, fail] of [
    ["throws", () => boom()],
    ["rejects", () => Promise.reject(new Error(`${C}-down`))],
  ] as const) {
    it(`a provider that ${name} prints the 503 line and answers 503 unavailable`, async () => {
      const s = spies();
      const res = await fetchDiscovery(coreFor(fail));
      await assertFixedProblem(res, 503, "unavailable");
      assertLines(s, [UNAVAILABLE]);
    });
  }

  it("the same line is printed over the MCP facet, with a provider that reads the request, and the answer is unchanged", async () => {
    const s = spies();
    // The provider builds claims from the body, so a leak of request bytes into the line would show.
    const provider = fakeProvider((async (req: Request) => ({
      principal: { ...good(), claims: { body: await req.clone().text() } },
    })) as never);
    const core = makeCore({ principal: provider, mcp: true } as never);
    const res = await core.fetch(
      get("/restact/mcp?q=CANARY-url", "localhost", {
        method: "POST",
        headers: { "content-type": "application/json", "x-canary": C },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { c: C } }),
      }),
      {},
      null,
    );
    assert.equal(provider.calls, 1, "the facet reached the provider");
    await assertFixedProblem(res, 500, "internal");
    assertLines(s, [line(P, "claims must be a Map")]);
  });
});

describe("principal refusal notes: core.invoke", () => {
  const refused = { ok: false, status: 500, code: "internal" };
  for (const c of PCASES) {
    it(`${c.name} prints the invoke subject and returns the same 500`, async () => {
      const s = spies();
      const out = await makeCore().invoke("", new Uint8Array(), { principal: c.p() } as never);
      assert.deepEqual(out, refused);
      assertLines(s, [line(I, c.rule)]);
    });
  }
  it("a throwing read of principal from the options object", async () => {
    const s = spies();
    const o = {
      get principal(): never {
        return boom();
      },
    };
    const out = await makeCore().invoke("", new Uint8Array(), o as never);
    assert.deepEqual(out, refused);
    assertLines(s, [line(I, "principal threw when read")]);
  });
});

describe("principal refusal notes: the first failing rule is named", () => {
  const order: [string, object, string][] = [
    [
      "sub before roles, groups, scopes and claims",
      { sub: "", roles: "x", groups: "x", scopes: "x", claims: {} },
      "sub must not be empty",
    ],
    [
      "roles before groups, scopes and claims",
      { roles: "x", groups: "x", scopes: [1], claims: {} },
      "roles must be an array",
    ],
    [
      "roles' string check before groups",
      { roles: [1], groups: "x" },
      "roles must hold only strings",
    ],
    [
      "groups before scopes and claims",
      { groups: "x", scopes: [1], claims: {} },
      "groups must be an array",
    ],
    ["scopes before claims", { scopes: [1], claims: {} }, "scopes must hold only strings"],
    [
      "a key before its value",
      { claims: new Map<unknown, unknown>([[1, 2]]) },
      "claims keys must be strings",
    ],
  ];
  for (const [name, patch, rule] of order) {
    it(name, async () => {
      const s = spies();
      await fetchDiscovery(coreFor(() => ({ principal: principal(patch) })));
      assertLines(s, [line(P, rule)]);
    });
  }
});

describe("principal refusal notes: no value reaches the line", () => {
  it("a provider that builds a faulty principal from the URL and a header", async () => {
    const s = spies();
    // The provider reads the request, so the canaries in the URL and header end up in the faulty sub.
    const provider = fakeProvider(((req: Request) => ({
      principal: {
        sub: `${req.headers.get("x-canary")}\x00${new URL(req.url).search}`,
        roles: [],
        groups: [],
        scopes: [],
        claims: new Map(),
      },
    })) as never);
    const res = await fetchDiscoveryWith(provider);
    await assertFixedProblem(res, 500, "internal");
    assertLines(s, [line(P, NUL)]);
  });

  it("a refusal's challenge and a provider's error text never appear", async () => {
    const s = spies();
    const bad = await fetchDiscovery(
      coreFor(() => ({ refuse: "unauthorized", challenge: `Bearer ${C}\r\nx` })),
    );
    await assertFixedProblem(bad, 500, "internal");
    const down = await fetchDiscovery(coreFor(() => Promise.reject(new Error(`${C}-secret`))));
    await assertFixedProblem(down, 503, "unavailable");
    const getter = await fetchDiscovery(
      coreFor(() => ({
        get principal() {
          return boom();
        },
      })),
    );
    await assertFixedProblem(getter, 500, "internal");
    assertLines(s, [
      line(A, "challenge must be a legal header field value"),
      UNAVAILABLE,
      line(A, "principal threw when read"),
    ]);
  });
});

// A log of the reads a hostile provider's objects see, so a second read of a member is a failure and not a pass.
const reads = (log: string[], target: object, names: readonly string[]) =>
  new Proxy(target, {
    get(t, k, r) {
      if (typeof k === "string" && names.includes(k)) log.push(`get ${k}`);
      return Reflect.get(t, k, r);
    },
    has(t, k) {
      if (typeof k === "string" && names.includes(k)) log.push(`has ${k}`);
      return Reflect.has(t, k);
    },
  });

describe("principal refusal notes: each member is read once, and copied before it is checked", () => {
  const ORDER = MEMBERS.map((m) => `get ${m}`);

  it("a good principal's five members are read once each, in order, through a provider", async () => {
    const s = spies();
    const log: string[] = [];
    const res = await fetchDiscovery(coreFor(() => ({ principal: reads(log, good(), MEMBERS) })));
    assert.equal(res.status, 200);
    assert.deepEqual(log, ORDER);
    assertLines(s, []);
  });

  it("a refused principal's five members are read once each, in order, through a provider", async () => {
    const s = spies();
    const log: string[] = [];
    const bad = principal({ roles: C });
    const res = await fetchDiscovery(coreFor(() => ({ principal: reads(log, bad, MEMBERS) })));
    await assertFixedProblem(res, 500, "internal");
    assert.deepEqual(log, ORDER);
    assertLines(s, [line(P, "roles must be an array")]);
  });

  it("the five members are read once each, in order, through core.invoke", async () => {
    spies();
    const log: string[] = [];
    const out = await makeCore().invoke("", new Uint8Array(), {
      principal: reads(log, good(), MEMBERS),
    } as never);
    assert.notDeepEqual(out, { ok: false, status: 500, code: "internal" });
    assert.deepEqual(log, ORDER);
  });

  // The first read is faulty and every later one is clean: a check that re-reads the member would accept it.
  const flips: [string, () => object, string][] = [
    [
      "sub",
      () => {
        let n = 0;
        return {
          get sub() {
            return n++ ? "alice" : 7;
          },
        };
      },
      "sub must be a string or null",
    ],
    [
      "roles",
      () => {
        let n = 0;
        return {
          get roles() {
            return n++ ? [] : C;
          },
        };
      },
      "roles must be an array",
    ],
    [
      "claims",
      () => {
        let n = 0;
        return {
          get claims() {
            return n++ ? new Map() : { [C]: C };
          },
        };
      },
      "claims must be a Map",
    ],
  ];
  for (const [m, patch, rule] of flips) {
    it(`a ${m} that is faulty on the first read and clean after is refused through a provider`, async () => {
      const s = spies();
      const res = await fetchDiscovery(coreFor(() => ({ principal: principal(patch()) })));
      await assertFixedProblem(res, 500, "internal");
      assertLines(s, [line(P, rule)]);
    });
    it(`a ${m} that is faulty on the first read and clean after is refused through core.invoke`, async () => {
      const s = spies();
      const out = await makeCore().invoke("", new Uint8Array(), {
        principal: principal(patch()),
      } as never);
      assert.deepEqual(out, { ok: false, status: 500, code: "internal" });
      assertLines(s, [line(I, rule)]);
    });
  }

  // fakeProvider resolves the answer, which also reads `then`; only the answer's own members are logged.
  const ANS = ["refuse", "challenge", "principal"];
  it("a refusal answer is read: has refuse, get challenge, get refuse, once each", async () => {
    spies();
    const log: string[] = [];
    const res = await fetchDiscovery(
      coreFor(() => reads(log, { refuse: "unauthorized", challenge: 'Bearer realm="x"' }, ANS)),
    );
    assert.equal(res.status, 401);
    assert.deepEqual(log, ["has refuse", "get challenge", "get refuse"]);
  });

  it("a principal answer is read: has refuse, get principal, once each", async () => {
    spies();
    const log: string[] = [];
    const res = await fetchDiscovery(coreFor(() => reads(log, { principal: good() }, ANS)));
    assert.equal(res.status, 200);
    assert.deepEqual(log, ["has refuse", "get principal"]);
  });
});

async function fetchDiscoveryWith(provider: ReturnType<typeof fakeProvider>) {
  return makeCore({ principal: provider }).fetch(
    get(`${DISCOVERY}?q=CANARY-url`, "localhost", { headers: { "x-canary": C } }),
    {},
    null,
  );
}

describe("principal refusal notes: strictness is unchanged", () => {
  const accepted: [string, () => unknown][] = [
    ["sub null", () => ({ ...good(), sub: null })],
    [
      "empty arrays and no claims",
      () => ({ sub: "alice", roles: [], groups: [], scopes: [], claims: new Map() }),
    ],
    ["frozen arrays", () => ({ ...good(), roles: Object.freeze(["r"]) })],
    ["a well-formed surrogate pair in sub", () => ({ ...good(), sub: "\xe9\u{1f600}" })],
    [
      "an act claim with a structured value",
      () => ({
        ...good(),
        claims: new Map<string, unknown>([
          ["act", { sub: "x" }],
          ["k", "v"],
        ]),
      }),
    ],
  ];
  for (const [name, p] of accepted) {
    it(`${name} still authenticates and prints nothing`, async () => {
      const s = spies();
      const res = await fetchDiscovery(coreFor(() => ({ principal: p() })));
      assert.equal(res.status, 200);
      assertLines(s, []);
      // The spy is live: a warn made now is seen, so the empty list above means no line.
      console.warn("probe");
      assert.equal(s.warn.mock.callCount(), 1);
    });
    it(`${name} through invoke is not refused and prints nothing`, async () => {
      const s = spies();
      // An empty route is refused after the principal passed, with a 400 of its own.
      const out = await makeCore().invoke("", new Uint8Array(), { principal: p() } as never);
      assert.equal((out as { code?: string }).code, "invalid-input");
      assertLines(s, []);
    });
  }

  it("a well-formed refuse is 401 and prints nothing", async () => {
    const s = spies();
    for (const answer of [
      { refuse: "unauthorized" },
      { refuse: "unauthorized", challenge: 'Bearer error="invalid_token"' },
    ]) {
      const res = await fetchDiscovery(coreFor(() => answer));
      await assertProblem(res, 401, "unauthorized");
    }
    assertLines(s, []);
  });

  it("a deadline that passes while the provider runs is 504 and prints nothing", async () => {
    const s = spies();
    const provider = fakeProvider(
      (() =>
        new Promise((f) =>
          setTimeout(() => f({ principal: { ...good(), claims: {} } }), 300),
        )) as never,
    );
    const res = await fetchDiscovery(makeCore({ principal: provider, requestTimeoutMs: 50 }));
    await assertProblem(res, 504, "timeout");
    assert.equal(provider.calls, 1);
    assertLines(s, []);
  });
});

describe("principal refusal notes: how often, through createCore with performance.now mocked", () => {
  const RULE = line(P, "claims must be a Map");
  const OTHER = line(P, "sub must not be empty");
  const bad = () => ({ principal: { ...good(), claims: {} } });

  function clocked(start = 5_000) {
    const clock = { t: start };
    const now = mock.method(performance, "now", () => clock.t);
    return { clock, now };
  }

  it("prints the first at once, counts repeats in the window, prints the next after it with dropped=n", async () => {
    const s = spies();
    const { clock, now } = clocked();
    const core = coreFor(bad);
    await fetchDiscovery(core);
    assertLines(s, [RULE]);
    for (const dt of [1, 30_000, 59_999]) {
      clock.t = 5_000 + dt;
      await fetchDiscovery(core);
    }
    assertLines(s, [RULE]);
    clock.t = 5_000 + 60_001;
    const res = await fetchDiscovery(core);
    await assertFixedProblem(res, 500, "internal");
    assertLines(s, [RULE, `${RULE} dropped=3`]);
    assert.ok(now.mock.callCount() > 0, "the core's clock is performance.now");
  });

  it("a different rule prints at once inside another rule's window", async () => {
    const s = spies();
    clocked();
    let n = 0;
    const core = coreFor(() => (n++ === 0 ? bad() : { principal: { ...good(), sub: "" } }));
    await fetchDiscovery(core);
    await fetchDiscovery(core);
    assertLines(s, [RULE, OTHER]);
  });

  it("two cores do not share slots", async () => {
    const s = spies();
    clocked();
    await fetchDiscovery(coreFor(bad));
    await fetchDiscovery(coreFor(bad));
    assertLines(s, [RULE, RULE]);
  });

  it("a console.warn that throws does not change the answer", async () => {
    const s = spies();
    s.warn.mock.mockImplementation(() => boom());
    const res = await fetchDiscovery(coreFor(bad));
    await assertFixedProblem(res, 500, "internal");
    assert.equal(s.warn.mock.callCount(), 1, "the core tried to print");
  });

  it("a clock that goes backwards counts as past the window", async () => {
    const s = spies();
    const { clock } = clocked(50_000);
    const core = coreFor(bad);
    await fetchDiscovery(core);
    clock.t = 10_000;
    await fetchDiscovery(core);
    assertLines(s, [RULE, RULE]);
  });
});

describe("principalNotes coalescer (internal module, injected clock)", () => {
  const KEY = line(P, "claims must be a Map");
  const OTHER = line(P, "sub must not be empty");
  async function make(start = 5_000) {
    const { createPrincipalNotes } = await import("../src/principalNotes.ts");
    const clock = { t: start };
    return { clock, note: createPrincipalNotes(() => clock.t) };
  }

  it("is not exported from the package index", async () => {
    const mod = await import("../src/principalNotes.ts");
    const index = (await import("../src/index.ts")) as Record<string, unknown>;
    assert.ok(Object.keys(mod).length > 0);
    for (const name of Object.keys(mod)) assert.ok(!(name in index), `${name} leaks into index.ts`);
  });

  it("prints the first occurrence at once, as one string argument", async () => {
    const s = spies();
    const { note } = await make();
    note(KEY);
    assert.deepEqual(s.args(), [[KEY]]);
  });

  it("prints nothing for repeats inside 60 s and appends dropped=n after, without it when n is 0", async () => {
    const s = spies();
    const { clock, note } = await make();
    note(KEY);
    for (const dt of [1, 20_000, 59_999]) {
      clock.t = 5_000 + dt;
      note(KEY);
    }
    assert.equal(s.args().length, 1);
    clock.t = 5_000 + 60_001;
    note(KEY);
    // The count was reset by that line: a quiet minute prints plain.
    clock.t = 5_000 + 60_001 + 60_001;
    note(KEY);
    assert.deepEqual(s.args(), [[KEY], [`${KEY} dropped=3`], [KEY]]);
  });

  it("does not extend the window with dropped occurrences", async () => {
    const s = spies();
    const { clock, note } = await make(0);
    note(KEY);
    clock.t = 30_000;
    note(KEY);
    clock.t = 61_000;
    note(KEY);
    assert.deepEqual(s.args(), [[KEY], [`${KEY} dropped=1`]]);
  });

  it("keys do not share a window", async () => {
    const s = spies();
    const { clock, note } = await make();
    note(KEY);
    clock.t += 10;
    note(OTHER);
    clock.t += 10;
    note(KEY);
    assert.deepEqual(s.args(), [[KEY], [OTHER]]);
  });

  it("two coalescers share nothing", async () => {
    const s = spies();
    const a = await make();
    const b = await make();
    a.note(KEY);
    b.note(KEY);
    assert.deepEqual(s.args(), [[KEY], [KEY]]);
  });

  it("a clock that goes backwards counts as past the window", async () => {
    const s = spies();
    const { clock, note } = await make(50_000);
    note(KEY);
    clock.t = 10_000;
    note(KEY);
    assert.deepEqual(s.args(), [[KEY], [KEY]]);
  });

  it("arms no timer", async () => {
    spies();
    const timers = mock.method(globalThis, "setTimeout", () => 0 as never);
    const { clock, note } = await make();
    note(KEY);
    clock.t += 1;
    note(KEY);
    assert.equal(timers.mock.callCount(), 0);
  });

  it("swallows a console.warn that throws", async () => {
    const s = spies();
    s.warn.mock.mockImplementation(() => boom());
    const { note } = await make();
    assert.doesNotThrow(() => note(KEY));
    assert.equal(s.warn.mock.callCount(), 1, "it tried to print");
  });
});
