// The in-process runner takes an import as the pool and the drivers do: the interface object and the function are own
// data properties, whichever way the verb is called.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Outcome } from "./contract.ts";
import { LEVELS, proxied } from "./guard-proxy.ts";
import {
  D,
  enc,
  err,
  type JImports,
  type JRunner,
  makeJ,
  okV,
  skipNoJspi,
  verb,
} from "./inprocess-jspi-helpers.ts";
import { pollutedAsync } from "./pollute.ts";

const SUBJECT = verb("return String(caller.subject())");
const UP = verb("return 'up'");

type Mode = {
  label: string;
  skip: false | string;
  opts: Record<string, unknown>;
  call(
    r: JRunner,
    src: string,
    imports: unknown,
  ): Outcome<Uint8Array> | Promise<Outcome<Uint8Array>>;
};
const viaInvoke: Mode["call"] = (r, src, imports) =>
  r.invoke(src, enc(""), { deadlineMs: D, imports: imports as JImports });
const modes: Mode[] = [
  { label: "invoke", skip: false, opts: { asyncImports: false }, call: viaInvoke },
  {
    label: "invokeSync",
    skip: false,
    opts: { asyncImports: false },
    call: (r, src, imports) =>
      r.invokeSync(src, enc(""), { deadlineMs: D, imports: imports as JImports }),
  },
  { label: "JSPI invoke", skip: skipNoJspi, opts: { asyncImports: true }, call: viaInvoke },
];

const shapes: [string, (ran: () => string) => unknown][] = [
  ["an inherited function", (ran) => ({ identity: Object.create({ subject: ran }) })],
  ["an inherited interface object", (ran) => Object.create({ identity: { subject: ran } })],
  [
    "a getter for the function",
    (ran) => ({
      identity: {
        get subject() {
          ran();
          return ran;
        },
      },
    }),
  ],
  [
    "a getter for the interface object",
    (ran) => ({
      get identity() {
        ran();
        return { subject: ran };
      },
    }),
  ],
  [
    "a class instance's method",
    (ran) => ({
      identity: new (class {
        subject() {
          return ran();
        }
      })(),
    }),
  ],
  [
    "a function as the interface object",
    (ran) => ({ identity: Object.assign(() => {}, { subject: ran }) }),
  ],
  [
    "an array as the interface object",
    (ran) => ({ identity: Object.assign([], { subject: ran }) }),
  ],
];

for (const { label, skip, opts, call } of modes) {
  // Loaded once per case: invokeSync needs a runner whose modules are compiled.
  const withRunner = async (f: (r: JRunner) => Promise<void>) => {
    const r = await makeJ(opts);
    try {
      assert.equal(okV(await r.invoke(UP, enc(""), { deadlineMs: D })), "up");
      await f(r);
    } finally {
      await r.close();
    }
  };
  const unsupported = (o: Outcome<Uint8Array>) => {
    const e = err(o);
    assert.equal(e.code, "unsupported-feature");
    assert.equal(e.message, "identity.subject is not supplied");
    assert.equal(e.minted, true);
  };

  for (const [shape, make] of shapes)
    test(`own imports, ${label}: ${shape} is unsupported and nothing runs`, { skip }, () =>
      withRunner(async (r) => {
        let ran = 0;
        const imports = make(() => {
          ran++;
          return "alice";
        });
        unsupported(await call(r, SUBJECT, imports));
        assert.equal(ran, 0, "an inherited function or a getter ran");
        assert.equal(okV(await call(r, UP, undefined)), "up", "the next call was affected");
      }),
    );

  test(`own imports, ${label}: an import on Object.prototype is not supplied`, { skip }, () =>
    withRunner(async (r) => {
      let ran = 0;
      const subject = () => {
        ran++;
        return "alice";
      };
      unsupported(
        await pollutedAsync("identity", { subject }, async () => await call(r, SUBJECT, {})),
      );
      unsupported(
        await pollutedAsync(
          "subject",
          subject,
          async () => await call(r, SUBJECT, { identity: {} }),
        ),
      );
      assert.equal(ran, 0, "the inherited import ran");
    }),
  );

  test(
    `own imports, ${label}: a getter stays unsupported with value on Object.prototype`,
    { skip },
    () =>
      withRunner(async (r) => {
        let ran = 0;
        const identity = {
          get subject() {
            ran++;
            return () => "alice";
          },
        };
        unsupported(
          await pollutedAsync(
            "value",
            () => "polluted",
            async () => await call(r, SUBJECT, { identity }),
          ),
        );
        assert.equal(ran, 0, "the getter ran");
      }),
  );

  test(`own imports, ${label}: a refused function with a result type is catchable`, { skip }, () =>
    withRunner(async (r) => {
      let ran = 0;
      const src = verb(
        "try { compose('v', '') } catch (e) { return String(e.message).indexOf('unsupported-feature') >= 0 ? 'refused' : e.message } return 'ran'",
      );
      const compose = Object.create({ invoke: () => void ran++ });
      assert.equal(okV(await call(r, src, { compose })), "refused");
      assert.equal(ran, 0);
    }),
  );

  test(
    `own imports, ${label}: an own function, a class's arrow field included, is served with this the interface object`,
    {
      skip,
    },
    () =>
      withRunner(async (r) => {
        let self: unknown;
        const identity = {
          subject(this: unknown) {
            self = this;
            return "alice";
          },
        };
        assert.equal(okV(await call(r, SUBJECT, { identity })), "alice");
        assert.equal(self, identity);
        class Caller {
          name = "bob";
          subject = () => this.name;
        }
        assert.equal(okV(await call(r, SUBJECT, { identity: new Caller() })), "bob");
      }),
  );

  for (const level of LEVELS) {
    test(
      `own imports, ${label}: the function a guarding Proxy as ${level} hands out is the one called`,
      {
        skip,
      },
      () =>
        withRunner(async (r) => {
          const p = proxied(level, "identity", "subject");
          assert.equal(okV(await call(r, SUBJECT, p.guarding())), "v");
          assert.deepEqual(p.trail, p.guarded);
          assert.equal(p.seen.self, p.seen.object, "this is not the interface object looked up");
        }),
    );

    test(`own imports, ${label}: a trap-only Proxy as ${level} is unsupported`, { skip }, () =>
      withRunner(async (r) => {
        const p = proxied(level, "identity", "subject");
        unsupported(await call(r, SUBJECT, p.trapOnly()));
        assert.ok(!p.trail.includes("raw"), "the trap's function ran");
      }),
    );

    test(
      `own imports, ${label}: a Proxy as ${level} that hands out nothing is unsupported`,
      {
        skip,
      },
      () =>
        withRunner(async (r) => {
          const p = proxied(level, "identity", "subject");
          unsupported(await call(r, SUBJECT, p.denying()));
          assert.deepEqual(p.trail, p.read, "the raw function ran past the guard");
        }),
    );

    test(
      `own imports, ${label}: a Proxy as ${level} whose trap throws is a host failure`,
      { skip },
      () =>
        withRunner(async (r) => {
          const p = proxied(level, "identity", "subject");
          const e = err(await call(r, SUBJECT, p.throwing()));
          assert.equal(e.code, "host-error");
          assert.ok(!e.message.includes("guard says no"), "the trap's text reached the outcome");
          assert.deepEqual(p.trail, p.read, "the raw function ran past the guard");
        }),
    );
  }
}
