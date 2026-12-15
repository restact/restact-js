// #593: a frame's descendants never outlive its end, on the workerd front (ADR 0026 sections 8 and 9; protocol draft
// "Composition" rule 3: the tree runs its invocations one at a time). Rules asserted here (ADR 0026 sections 8 and 9, issue #593):
//   E: when a frame settles, every unsettled frame of its tree that started after it ends inside that settle (a sent
//      one is cancelled and ends timeout; an unsent one ends unavailable, nothing ran).
//   R: a nested frame is refused unavailable, nothing ran, while a settled frame's compose import still runs.
//   H: a nested frame's outcome is delivered only once its own compose import has returned; a root answers at once.
// The core's closure is played by the test: a fake run calls bridge.call("compose", ...) and the imports passed to the
// driver start the child through the public driver, as the core does. The cases drive the driver and the fake executor
// only. A case marked "pin" guards behaviour the rules must keep and does not depend on them.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type Behaviour,
  type Deferred,
  type Driver,
  deferred,
  type Ev,
  fakeBudgetNamespace,
  grantAsked,
  IN,
  isErr,
  isSettled,
  mk,
  type Outcome,
  okRun,
  type RunRec,
  SRC,
  sleep,
  TENANT,
  until,
  wasmCall,
} from "./workerd-front-helpers.ts";

const NOTHING_RAN = "the executor was unavailable and nothing ran";
const TREE = { token: "R", tenant: TENANT };
type Out = Outcome<unknown>;
type Script = Record<string, (rec: RunRec) => unknown>;

const never = () => new Promise<never>(() => {});
const owner = (raw: Driver, o: Record<string, unknown> = {}) =>
  raw.invoke(SRC, IN, { deadlineMs: 5000, ...o, tree: TREE });
// What the core does for a composed call: a nested frame of the live tree, through the public driver.
const nest = (raw: Driver, o: Record<string, unknown> = {}) =>
  raw.invoke(SRC, IN, { deadlineMs: 5000, ...o, tree: { ...TREE, nested: true } });
// The compose import the core hands a frame: awaits the route's work (the child's outcome), then answers.
const imports = (routes: Record<string, () => Promise<unknown>>) => ({
  compose: {
    invoke: async (route: string) => {
      await routes[route]?.();
      return IN;
    },
  },
});
const compose = (rec: RunRec, route: string) => rec.bridge.call("compose", "invoke", [route, IN]);

// A scenario that always ends what it started: signals aborted and gates opened, so no timer outlives a failed case.
function scenario(name: string, fn: (cx: Cx) => Promise<void>) {
  test(name, { timeout: 15_000 }, async () => {
    const stops: (() => void)[] = [];
    const cx: Cx = {
      ctl() {
        const c = new AbortController();
        stops.push(() => c.abort());
        return c;
      },
      gate() {
        const g = deferred<unknown>();
        stops.push(() => g.resolve(okRun()));
        return g;
      },
      async world(script: Script, extra: Record<string, unknown> = {}, base: Behaviour = {}) {
        const w = await mk(
          { ...base, run: (rec) => script[rec.opts.token as string]?.(rec) ?? okRun() },
          extra,
        );
        return { ...w, session: () => w.fake.sessions[0] };
      },
    };
    try {
      await fn(cx);
    } finally {
      for (const s of stops) s();
      await sleep(20);
    }
  });
}
type Cx = {
  ctl(): AbortController;
  gate(): Deferred<unknown>;
  world(
    script: Script,
    extra?: Record<string, unknown>,
    base?: Behaviour,
  ): Promise<
    Awaited<ReturnType<typeof mk>> & {
      session(): Awaited<ReturnType<typeof mk>>["fake"]["sessions"][number] | undefined;
    }
  >;
};

// R composes C (f2); C composes a grandchild through its import, which waits on a gate. C is then ended by its own
// signal while the import is still running, and the import starts the late frame. Shared by F1 and F10.
async function lateFrameCase(cx: Cx, startG: (raw: Driver) => Promise<Out>) {
  const gate = cx.gate();
  const ctlC = cx.ctl();
  const hold = cx.gate();
  const script: Script = {
    f1: async (rec) => {
      await compose(rec, "c");
      return hold.promise;
    },
    f2: (rec) => {
      void compose(rec, "g");
      return never();
    },
  };
  const { raw, fake, events } = await cx.world(script);
  let g: Promise<Out> | undefined;
  let importReturned = false;
  const root = owner(raw, {
    imports: imports({
      c: () =>
        nest(raw, {
          signal: ctlC.signal,
          imports: imports({
            g: async () => {
              await gate.promise;
              g = startG(raw);
              await g;
              importReturned = true;
            },
          }),
        }),
    }),
  });
  await until(() => (fake.sessions[0]?.runs.length ?? 0) === 2, "R and C running");
  await sleep(20); // C's run has made its compose call; the import is waiting on the gate
  ctlC.abort();
  await until(() => fake.sessions[0]?.cancels.includes("f2") === true, "C's cancel");
  const before = events.length;
  gate.resolve(undefined);
  await until(() => importReturned, "the late frame's answer");
  const late = await (g as Promise<Out>);
  await sleep(50);
  assert.ok(isErr(late, "unavailable"), "the late frame was not refused: " + JSON.stringify(late));
  assert.equal((late as { error: { message: string } }).error.message, NOTHING_RAN);
  assert.equal(
    fake.sessions[0]?.runs.length,
    2,
    "the late frame was sent to the executor (rule R): " + fake.sessions[0]?.runs.length + " runs",
  );
  assert.equal(events.length, before, "the late frame raised an event");
  assert.equal(fake.sessions[0]?.cancels.includes("f1"), false, "the root was cancelled");
  assert.equal(await isSettled(root), false, "the root ended with its child");
}

scenario(
  "F1: a nested frame composed by a frame that has ended is unavailable, nothing ran, while the root lives",
  (cx) => lateFrameCase(cx, (raw) => nest(raw, { deadlineMs: 5000 })),
);

scenario("F10: a late nested wasmVerbs.invoke frame is refused the same way", (cx) =>
  lateFrameCase(cx, (raw) =>
    raw.wasmVerbs.invoke(
      new Uint8Array(8),
      IN,
      wasmCall({ deadlineMs: 5000, tree: { ...TREE, nested: true } }),
    ),
  ),
);

scenario(
  "F2: when a frame ends, the frame it composed that is running is cancelled before the frame's outcome",
  async (cx) => {
    const ctlC = cx.ctl();
    const ctlG = cx.ctl();
    const hold = cx.gate();
    const order: string[] = [];
    const script: Script = {
      f1: async (rec) => {
        await compose(rec, "c");
        return hold.promise;
      },
      f2: (rec) => {
        void compose(rec, "g");
        return never();
      },
      f3: never,
    };
    const { raw, fake } = await cx.world(script);
    let g: Promise<Out> | undefined;
    let c: Promise<Out> | undefined;
    const root = owner(raw, {
      imports: imports({
        c: async () => {
          c = nest(raw, {
            signal: ctlC.signal,
            imports: imports({
              g: async () => {
                g = nest(raw, { signal: ctlG.signal });
                void g.then(() => order.push("G"));
                await g;
              },
            }),
          });
          void c.then(() => order.push("C"));
          await c;
        },
      }),
    });
    await until(() => (fake.sessions[0]?.runs.length ?? 0) === 3, "R, C and G running");
    ctlC.abort();
    await c;
    assert.ok(
      fake.sessions[0]?.cancels.includes("f3"),
      "G was not cancelled by the time C's outcome was delivered (rule E): " +
        JSON.stringify(fake.sessions[0]?.cancels),
    );
    assert.deepEqual(order, ["G", "C"], "C's outcome came before G ended");
    assert.ok(isErr(await (g as Promise<Out>), "timeout"));
    assert.equal(fake.sessions[0]?.cancels.includes("f1"), false, "the root was cancelled");
    assert.equal(await isSettled(root), false);
  },
);

scenario("F3: a nested frame's outcome waits until its compose import returns", async (cx) => {
  const gate = cx.gate();
  const ctlC = cx.ctl();
  const hold = cx.gate();
  const script: Script = {
    f1: async (rec) => {
      await compose(rec, "c");
      return hold.promise;
    },
    f2: (rec) => {
      void compose(rec, "g");
      return never();
    },
  };
  const { raw, fake } = await cx.world(script);
  let c: Promise<Out> | undefined;
  void owner(raw, {
    imports: imports({
      c: async () => {
        c = nest(raw, {
          signal: ctlC.signal,
          imports: imports({ g: async () => void (await gate.promise) }),
        });
        await c;
      },
    }),
  });
  await until(() => (fake.sessions[0]?.runs.length ?? 0) === 2, "R and C running");
  await sleep(20);
  ctlC.abort();
  assert.equal(
    await isSettled(c as Promise<Out>),
    false,
    "C's outcome was delivered while its import was still running (rule H)",
  );
  gate.resolve(undefined);
  const o = await (c as Promise<Out>);
  assert.ok(isErr(o, "timeout"), JSON.stringify(o));
});

scenario("F4 (pin): the root's outcome does not wait for its compose import", async (cx) => {
  const gate = cx.gate();
  const ctlR = cx.ctl();
  const script: Script = {
    f1: (rec) => {
      void compose(rec, "c");
      return never();
    },
  };
  const { raw, fake } = await cx.world(script);
  const root = owner(raw, {
    deadlineMs: 60_000,
    signal: ctlR.signal,
    imports: imports({ c: async () => void (await gate.promise) }),
  });
  await until(() => (fake.sessions[0]?.runs.length ?? 0) === 1, "R running");
  await sleep(20);
  ctlR.abort();
  assert.equal(await isSettled(root), true, "the root waited for its import");
  assert.ok(isErr(await root, "timeout"));
  await until(() => fake.sessions[0]?.disposed === 1, "dispose");
  assert.deepEqual(fake.sessions[0]?.order, ["run", "cancel", "release", "dispose"]);
});

scenario("F5 (pin): after the import returns, the parent's next child runs", async (cx) => {
  const gate = cx.gate();
  const ctlC = cx.ctl();
  const hold = cx.gate();
  const script: Script = {
    f1: async (rec) => {
      await compose(rec, "c");
      await compose(rec, "c2");
      return hold.promise;
    },
    f2: (rec) => {
      void compose(rec, "g");
      return never();
    },
  };
  const { raw, fake } = await cx.world(script);
  let c2: Promise<Out> | undefined;
  void owner(raw, {
    imports: imports({
      c: () =>
        nest(raw, {
          signal: ctlC.signal,
          imports: imports({
            g: async () => {
              await gate.promise;
              await nest(raw, { deadlineMs: 5000 });
            },
          }),
        }),
      c2: async () => {
        c2 = nest(raw);
        await c2;
      },
    }),
  });
  await until(() => (fake.sessions[0]?.runs.length ?? 0) === 2, "R and C running");
  await sleep(20);
  ctlC.abort();
  gate.resolve(undefined);
  await until(() => c2 !== undefined, "the parent's next child");
  const o = await (c2 as Promise<Out>);
  assert.equal(o.ok, true, "the next child was refused: " + JSON.stringify(o));
  assert.equal(fake.sessions[0]?.cancels.includes("f1"), false);
});

scenario(
  "F6: a protocol breach while composing ends the running child and holds the outcome",
  async (cx) => {
    const gate = cx.gate();
    const ctlG = cx.ctl();
    const hold = cx.gate();
    const script: Script = {
      f1: async (rec) => {
        await compose(rec, "c");
        return hold.promise;
      },
      f2: async (rec) => {
        void compose(rec, "g");
        await until(() => (fake.sessions[0]?.runs.length ?? 0) === 3, "G running");
        // a second message while the import is outstanding
        await rec.bridge.poll(1);
        return never();
      },
      f3: never,
    };
    const { raw, fake, events } = await cx.world(script);
    let c: Promise<Out> | undefined;
    let g: Promise<Out> | undefined;
    void owner(raw, {
      imports: imports({
        c: async () => {
          c = nest(raw, {
            imports: imports({
              g: async () => {
                g = nest(raw, { signal: ctlG.signal });
                await g;
                await gate.promise;
              },
            }),
          });
          await c;
        },
      }),
    });
    await until(() => events.some((e: Ev) => e.kind === "protocol-breach"), "the breach event");
    assert.ok(
      fake.sessions[0]?.cancels.includes("f3"),
      "G kept running after C's breach (rule E): " + JSON.stringify(fake.sessions[0]?.cancels),
    );
    assert.equal(
      await isSettled(c as Promise<Out>),
      false,
      "C's outcome was delivered before its import returned (rule H)",
    );
    gate.resolve(undefined);
    assert.ok(isErr(await (c as Promise<Out>), "host-error"));
    assert.ok(isErr(await (g as Promise<Out>), "timeout"));
  },
);

scenario("F7: a timer end cancels the running grandchild", async (cx) => {
  const ctlG = cx.ctl();
  const hold = cx.gate();
  const script: Script = {
    f1: async (rec) => {
      await compose(rec, "c");
      return hold.promise;
    },
    f2: (rec) => {
      void compose(rec, "g");
      return never();
    },
    f3: never,
  };
  const { raw, fake } = await cx.world(script);
  let g: Promise<Out> | undefined;
  let c: Promise<Out> | undefined;
  void owner(raw, {
    imports: imports({
      c: async () => {
        c = nest(raw, {
          deadlineMs: 40,
          imports: imports({
            g: async () => {
              g = nest(raw, { deadlineMs: 5000, signal: ctlG.signal });
              await g;
            },
          }),
        });
        await c;
      },
    }),
  });
  await until(() => c !== undefined, "C started");
  const t0 = performance.now();
  const o = await (c as Promise<Out>);
  assert.ok(isErr(o, "timeout"), JSON.stringify(o));
  assert.ok(performance.now() - t0 < 1500, "C ended long after its timer");
  assert.ok(
    fake.sessions[0]?.cancels.includes("f3"),
    "G was not cancelled when C's timer ended C (rule E): " +
      JSON.stringify(fake.sessions[0]?.cancels),
  );
  assert.ok(isErr(await (g as Promise<Out>), "timeout"));
});

scenario(
  "F8: with R, C, G and H, ending C cancels G and H before C's outcome, and R runs on",
  async (cx) => {
    const ctlC = cx.ctl();
    const ctlG = cx.ctl();
    const ctlH = cx.ctl();
    const hold = cx.gate();
    const order: string[] = [];
    const script: Script = {
      f1: async (rec) => {
        await compose(rec, "c");
        await compose(rec, "c2");
        return hold.promise;
      },
      f2: (rec) => {
        void compose(rec, "g");
        return never();
      },
      f3: (rec) => {
        void compose(rec, "h");
        return never();
      },
      f4: never,
    };
    const { raw, fake } = await cx.world(script);
    const track = (name: string, p: Promise<Out>) => {
      void p.then(() => order.push(name));
      return p;
    };
    let c: Promise<Out> | undefined;
    let c2: Promise<Out> | undefined;
    void owner(raw, {
      imports: imports({
        c: async () => {
          c = track(
            "C",
            nest(raw, {
              signal: ctlC.signal,
              imports: imports({
                g: () =>
                  track(
                    "G",
                    nest(raw, {
                      signal: ctlG.signal,
                      imports: imports({
                        h: () => track("H", nest(raw, { signal: ctlH.signal })),
                      }),
                    }),
                  ),
              }),
            }),
          );
          await c;
        },
        c2: async () => {
          c2 = nest(raw);
          await c2;
        },
      }),
    });
    await until(() => (fake.sessions[0]?.runs.length ?? 0) === 4, "R, C, G and H running");
    ctlC.abort();
    await (c as Promise<Out>);
    const cancels = fake.sessions[0]?.cancels ?? [];
    assert.ok(
      cancels.includes("f3") && cancels.includes("f4"),
      "G and H were not both cancelled by the time C's outcome was delivered (rule E): " +
        JSON.stringify(cancels),
    );
    assert.deepEqual(order, ["H", "G", "C"]);
    assert.equal(cancels.includes("f1"), false, "the root was cancelled");
    await until(() => c2 !== undefined, "R's next child");
    assert.equal(((await c2) as Out).ok, true);
  },
);

scenario(
  "F9: a descendant waiting for its budget lease when its composer ends is unavailable and returns its hold whole",
  async (cx) => {
    // Figure 10,000 s makes the lease unit 10,000 ms; R and C (deadline 1000) each reserve 4000 of the first 14,000 leased.
    // G (deadline 8001) needs 11,001 against 6000 idle, so its lease is asked and held open here.
    const late = deferred<void>();
    const bud = fakeBudgetNamespace({
      lease: async (req, n) => {
        if (n >= 1) await late.promise;
        return grantAsked(req);
      },
    });
    const ctlC = cx.ctl();
    const ctlG = cx.ctl();
    const hold = cx.gate();
    const script: Script = {
      f1: async (rec) => {
        await compose(rec, "c");
        return hold.promise;
      },
      f2: (rec) => {
        void compose(rec, "g");
        return never();
      },
    };
    const { raw, fake } = await cx.world(script, {
      budget: { childSecondsPerDay: 10_000, namespace: bud.ns },
    });
    let g: Promise<Out> | undefined;
    let c: Promise<Out> | undefined;
    void owner(raw, {
      deadlineMs: 1000,
      imports: imports({
        c: async () => {
          c = nest(raw, {
            deadlineMs: 1000,
            signal: ctlC.signal,
            imports: imports({
              g: async () => {
                g = nest(raw, { deadlineMs: 8001, signal: ctlG.signal });
                await g;
              },
            }),
          });
          await c;
        },
      }),
    });
    await until(() => bud.leases.length === 2 && g !== undefined, "G's lease in the air");
    assert.equal(fake.sessions[0]?.runs.length, 2, "G was sent before its lease was held");
    ctlC.abort();
    await c;
    assert.equal(
      await isSettled(g as Promise<Out>, 100),
      true,
      "G still waits for its lease after its composer ended (rule E)",
    );
    const o = await (g as Promise<Out>);
    assert.ok(isErr(o, "unavailable"), JSON.stringify(o));
    assert.equal((o as { error: { message: string } }).error.message, NOTHING_RAN);
    assert.equal(fake.sessions[0]?.runs.length, 2, "G ran");
    // The lease lands late. Idle is then 6000 + 15,001; a probe needing 20,000 is covered only if G holds nothing.
    late.resolve();
    await sleep(50);
    const probe = await nest(raw, { deadlineMs: 17_000 });
    assert.equal(probe.ok, true, "the probe was refused: " + JSON.stringify(probe));
    assert.equal(bud.leases.length, 2, "the probe needed a lease: G's hold was not returned whole");
  },
);

scenario(
  "F11 (pin): after an end at depth 4, a late frame of R's next child is still refused",
  async (cx) => {
    // The count of unsettled composes must stay exact when a mid-chain frame ends, or a later late frame slips through.
    const ctlC = cx.ctl();
    const ctlC2 = cx.ctl();
    const gate2 = cx.gate();
    const hold = cx.gate();
    const script: Script = {
      f1: async (rec) => {
        await compose(rec, "c");
        await compose(rec, "c2");
        return hold.promise;
      },
      f2: (rec) => {
        void compose(rec, "g");
        return never();
      },
      f3: (rec) => {
        void compose(rec, "h");
        return never();
      },
      f4: never,
      f5: (rec) => {
        void compose(rec, "g2");
        return never();
      },
    };
    const { raw, fake } = await cx.world(script);
    let c: Promise<Out> | undefined;
    let g2: Promise<Out> | undefined;
    void owner(raw, {
      imports: imports({
        c: async () => {
          c = nest(raw, {
            signal: ctlC.signal,
            imports: imports({
              g: () => nest(raw, { imports: imports({ h: () => nest(raw) }) }),
            }),
          });
          await c;
        },
        c2: async () => {
          await nest(raw, {
            signal: ctlC2.signal,
            imports: imports({
              g2: async () => {
                await gate2.promise;
                g2 = nest(raw, { deadlineMs: 5000 });
                await g2;
              },
            }),
          });
        },
      }),
    });
    await until(() => (fake.sessions[0]?.runs.length ?? 0) === 4, "R, C, G and H running");
    ctlC.abort();
    await c;
    await until(() => (fake.sessions[0]?.runs.length ?? 0) === 5, "C2 running");
    await sleep(20); // C2 has made its compose call; the import waits on the gate
    ctlC2.abort();
    gate2.resolve(undefined);
    await until(() => g2 !== undefined, "the late frame");
    const o = await (g2 as Promise<Out>);
    assert.ok(isErr(o, "unavailable"), "the late frame was admitted: " + JSON.stringify(o));
    assert.equal((o as { error: { message: string } }).error.message, NOTHING_RAN);
    assert.equal(fake.sessions[0]?.runs.length, 5, "the late frame was sent to the executor");
  },
);

scenario("F12: a rejected run of C ends its running child and holds C's outcome", async (cx) => {
  const gate = cx.gate();
  const ctlG = cx.ctl();
  const hold = cx.gate();
  const script: Script = {
    f1: async (rec) => {
      await compose(rec, "c");
      return hold.promise;
    },
    f2: async (rec) => {
      void compose(rec, "g");
      await until(() => (fake.sessions[0]?.runs.length ?? 0) === 3, "G running");
      throw new Error("the run failed");
    },
    f3: never,
  };
  const { raw, fake } = await cx.world(script);
  let c: Promise<Out> | undefined;
  let g: Promise<Out> | undefined;
  void owner(raw, {
    imports: imports({
      c: async () => {
        c = nest(raw, {
          imports: imports({
            g: async () => {
              g = nest(raw, { signal: ctlG.signal });
              await g;
              await gate.promise;
            },
          }),
        });
        await c;
      },
    }),
  });
  await until(() => fake.sessions[0]?.cancels.includes("f3") === true, "G's cancel");
  assert.equal(
    await isSettled(c as Promise<Out>),
    false,
    "C's outcome was delivered before its import returned (rule H)",
  );
  gate.resolve(undefined);
  const o = await (c as Promise<Out>);
  assert.equal(o.ok, false, "a rejected run is not a success: " + JSON.stringify(o));
  assert.ok(isErr(await (g as Promise<Out>), "timeout"));
});
