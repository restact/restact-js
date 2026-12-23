// The pool on Deno and Bun runs each slot as a child process that is killed at the deadline, so it reports
// preempts: true and createCore takes it without trustedVerbs. The in-process runner still cannot preempt, so the
// core still refuses it unless the host vouches for every verb (ADR 0019): that refusal is checked here too, so the
// acceptance of the pool is not a core that accepts everything.
import { createCore, memoryStore } from "../../../core/src/index.ts";
import { createRunner } from "../../src/index.ts";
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
const coreOver = (runner: unknown, trustedVerbs?: boolean) => {
  const m = memoryStore();
  return createCore({
    basePath: "/restact",
    runner: runner as never,
    ...(trustedVerbs === undefined ? {} : { trustedVerbs }),
    objects: m.objects,
    verbs: m.verbs,
    artifacts: m.artifacts,
    principal,
  });
};
const attempt = (fn: () => unknown): unknown => {
  try {
    return fn();
  } catch (e) {
    return e;
  }
};

export async function preemptsSmoke(): Promise<string[]> {
  const log: string[] = [];
  const check = (name: string, pass: boolean, detail: unknown) =>
    log.push(`${pass ? "ok" : "FAIL"} pool ${name}${pass ? "" : ` ${JSON.stringify(detail)}`}`);
  const pool = createPool({ size: 1, maxWorkers: 2 }); // a parent and its leaf each hold a slot
  const inproc = createRunner();
  try {
    check("reports preempts true", (pool as { preempts?: unknown }).preempts === true, {
      preempts: (pool as { preempts?: unknown }).preempts,
    });
    check(
      "reports composes true, so the core advertises composition there",
      (pool as { composes?: unknown }).composes === true,
      {
        composes: (pool as { composes?: unknown }).composes,
      },
    );
    check("the in-process runner still reports preempts false", inproc.preempts === false, {
      preempts: inproc.preempts,
    });
    const refused = (e: unknown) => e instanceof TypeError && /cannot preempt/.test(e.message);
    for (const over of [undefined, false]) {
      const e = attempt(() => coreOver(inproc, over));
      check(
        `createCore still refuses the in-process runner with trustedVerbs: ${over}`,
        refused(e),
        String(e),
      );
    }
    // Reached through a constructed core only when the pool is accepted, which is the passing state.
    const built = attempt(() => coreOver(pool));
    check(
      "createCore takes the pool without trustedVerbs",
      !(built instanceof Error),
      String(built),
    );
    if (!(built instanceof Error)) {
      const core = built as ReturnType<typeof coreOver>;
      const dep = await core.fetch(
        new Request("http://localhost/restact/act/modules?verb=smoke%2Fp%3Av&kind=action", {
          method: "POST",
          headers: { "content-type": "text/javascript" },
          body: body("return 'up'"),
        }),
        {},
        null,
      );
      const inv = await core.fetch(
        new Request("http://localhost/restact/act/smoke/p:v", { method: "POST", body: "{}" }),
        {},
        null,
      );
      const text = await inv.text();
      const disc = await core.fetch(
        new Request("http://localhost/restact/.well-known/restact"),
        {},
        null,
      );
      const features =
        ((await disc.json()) as { service?: { features?: string[] } }).service?.features ?? [];
      check(
        "discovery lists the composition token",
        disc.status === 200 && features.includes("composition"),
        {
          status: disc.status,
          features,
        },
      );
      check(
        "an untrusted verb runs through a core built without trustedVerbs",
        dep.status === 201 && inv.status === 200 && text.includes("up"),
        { dep: dep.status, inv: inv.status, text },
      );
      // The parent's compose goes to a leaf that runs in another slot; a 501 here means the core refused to compose.
      const deploy = (q: string, code: string) =>
        core.fetch(
          new Request(`http://localhost/restact/act/modules?verb=${q}&kind=action`, {
            method: "POST",
            headers: { "content-type": "text/javascript" },
            body: body(code),
          }),
          {},
          null,
        );
      const leaf = await deploy("smoke%2Fp%3Aleaf", "return 'leaf:' + input");
      await leaf.text();
      const parent = await deploy(
        "smoke%2Fp%3Aparent&calls=smoke%2Fp%3Aleaf",
        "return 'parent>' + compose('smoke/p:leaf', input)",
      );
      const parentText = parent.status === 201 ? "" : await parent.text();
      const composed = await core.fetch(
        new Request("http://localhost/restact/act/smoke/p:parent", { method: "POST", body: "{}" }),
        {},
        null,
      );
      const composedText = await composed.text();
      check(
        "a parent verb composes a leaf and answers 200 with the leaf's value",
        leaf.status === 201 &&
          parent.status === 201 &&
          composed.status === 200 &&
          composedText.includes("parent>leaf:"),
        {
          leaf: leaf.status,
          parent: parent.status,
          status: composed.status,
          parentText,
          text: composedText,
        },
      );
    }
  } finally {
    await pool.close();
    inproc.close();
  }
  return log;
}
