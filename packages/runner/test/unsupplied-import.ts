// A host import the embedder does not supply (#594): the guest and the outcome must name it, "<iface>.<fn> is not supplied",
// on every driver. Shared by the Node suite (in-process, thread pool, the child slots on Node) and the Deno and Bun smokes,
// so the runtimes the child pool really runs on are held to what the in-process runner and the thread pool already meet.
// No imports are passed, so each call below reaches the host as an unsupplied one.
const enc = new TextEncoder();
const dec = new TextDecoder();
const SEP = "\x01";

// llm.complete needs a well-formed request, or the guest's own validation answers before the host is asked.
const CALLS: [name: string, call: string, text: string][] = [
  ["event.publish", 'publish("t", "n")', "event.publish is not supplied"],
  [
    "llm.complete",
    'llm.complete({ connector: "c", messages: [{ role: "user", content: "hi" }] })',
    "llm.complete is not supplied",
  ],
];

type Out =
  | { ok: true; value: Uint8Array }
  | { ok: false; error: { code: string; message: string; minted?: boolean } };
export type Invoker = {
  invoke(src: string, input: Uint8Array, opts: { deadlineMs: number }): Promise<Out>;
};
export type Case = { name: string; pass: boolean; detail: unknown };

export async function unsuppliedCases(pool: Invoker): Promise<Case[]> {
  const cases: Case[] = [];
  for (const [name, call, text] of CALLS) {
    // "no throw" would mean the import was never refused; it fails the case for that reason, not for the message.
    const caught = `function invoke(i) { try { ${call}; return "no throw"; } catch (e) { return String(e.message); } }`;
    const o = await pool.invoke(caught, enc.encode(""), { deadlineMs: 30_000 });
    // The message opens with the separator, as the other drivers' do, so the first piece is empty.
    const got = o.ok ? dec.decode(o.value).split(SEP).slice(1) : o;
    cases.push({
      name: `${name} not supplied: a caught call sees the import named`,
      pass:
        o.ok &&
        JSON.stringify(got) === JSON.stringify(["restact-host-error", "unsupported-feature", text]),
      detail: got,
    });
    const un = await pool.invoke(
      `function invoke(i) { ${call}; return "no throw"; }`,
      enc.encode(""),
      {
        deadlineMs: 30_000,
      },
    );
    cases.push({
      name: `${name} not supplied: an uncaught call ends unsupported-feature, minted`,
      pass:
        !un.ok &&
        un.error.code === "unsupported-feature" &&
        un.error.message === text &&
        un.error.minted === true,
      detail: un,
    });
  }
  return cases;
}
