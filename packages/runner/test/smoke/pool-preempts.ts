// The pool on Deno and Bun cannot stop a wasm loop or a JS verb kept from QuickJS's interrupt check at its deadline
// (#487), so it reports preempts: false and createCore refuses it unless the host vouches for every verb (#524).
import { createCore, memoryStore } from "../../../core/src/index.ts";
import { createPool } from "../../src/node/index.ts";

const body = (code: string): string => `function invoke(input) { ${code} }`;
const principal = {
  configured: false,
  identityFields: [],
  challenge: 'Bearer realm="restact"',
  authenticate: () =>
    Promise.resolve({
      principal: { sub: null, roles: [], groups: [], scopes: [], claims: new Map() },
    }),
};

export async function preemptsSmoke(): Promise<string[]> {
  const log: string[] = [];
  const check = (name: string, pass: boolean, detail: unknown) =>
    log.push(`${pass ? "ok" : "FAIL"} pool ${name}${pass ? "" : ` ${JSON.stringify(detail)}`}`);
  const pool = createPool({ size: 1, maxWorkers: 1 });
  try {
    check("reports preempts false", (pool as { preempts?: unknown }).preempts === false, {
      preempts: (pool as { preempts?: unknown }).preempts,
    });
    const make = (trustedVerbs?: boolean) => {
      const m = memoryStore();
      return createCore({
        basePath: "/restact",
        runner: pool,
        ...(trustedVerbs === undefined ? {} : { trustedVerbs }),
        objects: m.objects,
        verbs: m.verbs,
        artifacts: m.artifacts,
        principal,
      });
    };
    let refusal: unknown;
    try {
      make();
    } catch (e) {
      refusal = e;
    }
    check(
      "createCore refuses it without trustedVerbs",
      refusal instanceof TypeError && /cannot preempt/.test(refusal.message),
      String(refusal),
    );
    let refusalFalse: unknown;
    try {
      make(false);
    } catch (e) {
      refusalFalse = e;
    }
    check(
      "createCore refuses it with trustedVerbs: false",
      refusalFalse instanceof TypeError && /cannot preempt/.test(refusalFalse.message),
      String(refusalFalse),
    );
    // Only reached when the refusal above is absent, which is the failing state; the run is the trusted path.
    const core = (() => {
      try {
        return make(true);
      } catch (e) {
        check("createCore constructs with trustedVerbs: true", false, String(e));
        return undefined;
      }
    })();
    if (core) {
      const dep = await core.fetch(
        new Request("http://localhost/restact/v1/modules?verb=smoke%2Fp%3Av&kind=action", {
          method: "POST",
          headers: { "content-type": "text/javascript" },
          body: body("return 'up'"),
        }),
        {},
        null,
      );
      const inv = await core.fetch(
        new Request("http://localhost/restact/v1/smoke/p:v", { method: "POST", body: "{}" }),
        {},
        null,
      );
      const text = await inv.text();
      check(
        "a verb runs through a trusted core",
        dep.status === 201 && inv.status === 200 && text.includes("up"),
        { dep: dep.status, inv: inv.status, text },
      );
    }
  } finally {
    await pool.close();
  }
  return log;
}
