// Shared by the Deno, Bun and workerd core smokes; runs on each and on Node (workerd's checks run from Node).
// Raw sockets, because fetch() would normalize the path and add a Host before the server saw it.
import { connect } from "node:net";
import { ASYNC_IMPORTS } from "../../../runner/test/smoke/expect.ts";

export type Runtime = "deno" | "bun" | "workerd";

function raw(
  port: number,
  target: string,
  host: boolean,
  post?: string,
  type = "application/json",
) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const chunks: Buffer[] = [];
    const sock = connect(port, "127.0.0.1", () =>
      sock.write(
        post === undefined
          ? `GET ${target} HTTP/1.1\r\n${host ? "Host: localhost\r\n" : ""}Connection: close\r\n\r\n`
          : `POST ${target} HTTP/1.1\r\nHost: localhost\r\nContent-Type: ${type}\r\nContent-Length: ${Buffer.byteLength(post)}\r\nConnection: close\r\n\r\n${post}`,
      ),
    );
    sock.on("data", (d) => chunks.push(d));
    sock.on("error", reject);
    sock.setTimeout(5000, () => sock.destroy(new Error("no response within 5 s")));
    sock.on("close", () => {
      const text = Buffer.concat(chunks).toString("latin1");
      const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(text)?.[1]);
      if (!(status > 0)) return reject(new Error(`no HTTP status line in: ${text}`));
      resolve({ status, body: text.split("\r\n\r\n").slice(1).join("\r\n\r\n") });
    });
  });
}

// A request with a method and the caller the smoke's provider reads from `x-smoke-as`.
function as(
  port: number,
  method: string,
  target: string,
  who: string,
  body?: string,
  type = "application/json",
  extra = "",
) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const chunks: Buffer[] = [];
    const len =
      body === undefined
        ? ""
        : `Content-Type: ${type}\r\nContent-Length: ${Buffer.byteLength(body)}\r\n`;
    const sock = connect(port, "127.0.0.1", () =>
      sock.write(
        `${method} ${target} HTTP/1.1\r\nHost: localhost\r\nx-smoke-as: ${who}\r\n${extra}${len}Connection: close\r\n\r\n${body ?? ""}`,
      ),
    );
    sock.on("data", (d) => chunks.push(d));
    sock.on("error", reject);
    sock.setTimeout(5000, () => sock.destroy(new Error("no response within 5 s")));
    sock.on("close", () => {
      const text = Buffer.concat(chunks).toString("latin1");
      const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(text)?.[1]);
      if (!(status > 0)) return reject(new Error(`no HTTP status line in: ${text}`));
      resolve({ status, body: text.split("\r\n\r\n").slice(1).join("\r\n\r\n") });
    });
  });
}

const code = (body: string) => /"restact_code"\s*:\s*"([^"]+)"/.exec(body)?.[1];

// `seen` holds the request.url each handler call received, or null where the server cannot report it (workerd).
export async function checks(rt: Runtime, port: number, seen: string[] | null): Promise<string[]> {
  const log: string[] = [];
  const check = (name: string, pass: boolean, detail: unknown) =>
    log.push(`${pass ? "ok" : "FAIL"} ${name}${pass ? "" : ` ${JSON.stringify(detail)}`}`);
  const disco = "/restact/.well-known/restact";

  const d = await raw(port, disco, true);
  check("discovery", d.status === 200 && d.body.includes('"service"'), d);

  // ADR 0017: the facet answers on every runtime with four tools. The slice drops any chunked-encoding framing.
  const t = await raw(port, "/restact/mcp", true, '{"jsonrpc":"2.0","id":1,"method":"tools/list"}');
  let tools = 0;
  try {
    const j = t.body.slice(t.body.indexOf("{"), t.body.lastIndexOf("}") + 1);
    tools = (JSON.parse(j) as { result: { tools: unknown[] } }).result.tools.length;
  } catch {}
  check("mcp tools/list lists four tools", t.status === 200 && tools === 4, t);

  // ADR 0013 amendment (#15): the in-process runner reports asyncImports where the engine has JSPI, and the smoke
  // then serves it a store that answers with promises. The expected value per runtime is pinned here, not assumed.
  const imp = await raw(port, "/__smoke/imports", true);
  let reported: { asyncImports?: unknown; asyncStore?: unknown } = {};
  try {
    reported = JSON.parse(imp.body.slice(imp.body.indexOf("{"), imp.body.lastIndexOf("}") + 1));
  } catch {}
  const want = ASYNC_IMPORTS[rt];
  check(
    `asyncImports is ${want} on ${rt}`,
    imp.status === 200 && reported.asyncImports === want,
    imp,
  );
  check(
    "the object store is async exactly where asyncImports is true",
    reported.asyncStore === reported.asyncImports,
    imp,
  );

  // ADR 0013: the object import runs in process wherever the core does. Deploy a verb bound to /smoke/obj, call
  // path, get and set, then read the committed result back over the data plane.
  const src =
    "function invoke(input) { const before = obj.get('n'); obj.set('n', 7); obj.set('s', 'hi');" +
    " return JSON.stringify([obj.path(), before, obj.get('n')]); }";
  const dep = await raw(
    port,
    "/restact/act/modules?verb=smoke%2Fobj%3Av&kind=action",
    true,
    src,
    "text/javascript",
  );
  check("object verb deploys", dep.status === 201, dep);
  const inv = await raw(port, "/restact/act/smoke/obj:v", true, "{}");
  let out: unknown;
  try {
    out = JSON.parse(inv.body.slice(inv.body.indexOf("["), inv.body.lastIndexOf("]") + 1));
  } catch {}
  check(
    "object verb returns path, get and set",
    inv.status === 200 && JSON.stringify(out) === '["smoke/obj",null,7]',
    inv,
  );
  const stored = await raw(port, "/restact/act/smoke/obj", true);
  check(
    "object verb's set is stored",
    stored.status === 200 &&
      /"n"\s*:\s*7\b/.test(stored.body) &&
      /"s"\s*:\s*"hi"/.test(stored.body),
    stored,
  );

  // ADR 0040: a native function answers with its bytes, and one whose promise never settles is answered 504 at its wall.
  // The core behind /native has the in-process runner, trustedVerbs and a VerbStore with no write methods.
  const first = await raw(port, "/native/act/smoke/first:echo", true);
  check(
    "native function answers its bytes",
    first.status === 200 && first.body.includes("native-first"),
    first,
  );
  const hang = await raw(port, "/native/act/smoke/second:hang", true);
  check(
    "native function that never settles is 504",
    hang.status === 504 && code(hang.body) === "timeout",
    hang,
  );

  // ADR 0039: a bare GET of an object path runs its `get` accessor, on the runtime's own runner and store.
  const acc = await raw(
    port,
    "/restact/act/modules?verb=smoke%2Faccessor%3Aget&kind=function",
    true,
    "function invoke() { return 'from-accessor'; }",
    "text/javascript",
  );
  check("accessor verb deploys", acc.status === 201, acc);
  const got = await raw(port, "/restact/act/smoke/accessor", true);
  check(
    "a bare GET runs the get accessor",
    got.status === 200 && got.body.includes("from-accessor"),
    got,
  );

  // ADR 0038: a root call of an opted-in verb writes an object its caller may not write, on the runtime's own runner.
  const anchor = await as(port, "PUT", "/restact/act/smoke/ra", "alice", "{}");
  check("owner's object is created", anchor.status < 300, anchor);
  const ra = await as(
    port,
    "POST",
    "/restact/act/modules?verb=smoke%2Fra%3Av&kind=action&exec=public&runs_as=owner",
    "alice",
    "function invoke() { obj.set('n', 'by-owner'); return 'done'; }",
    "text/javascript",
  );
  check("runs-as-owner verb deploys", ra.status === 201, ra);
  const direct = await as(port, "PUT", "/restact/act/smoke/ra", "bob", '{"n":"by-bob"}');
  check("control: bob may not write the object himself", direct.status >= 400, direct);
  const lent = await as(port, "POST", "/restact/act/smoke/ra:v", "bob", "{}");
  check(
    "bob's call of the opted-in verb runs",
    lent.status === 200 && lent.body.includes("done"),
    lent,
  );
  const wrote = await as(port, "GET", "/restact/act/smoke/ra", "alice");
  check(
    "the verb wrote as its owner, what bob may not write",
    wrote.status === 200 && wrote.body.includes("by-owner") && !wrote.body.includes("by-bob"),
    wrote,
  );

  // Deno and workerd hand over the URL unparsed, so the core refuses; Bun normalizes first (documented, not a bug).
  const refuses = rt !== "bun";
  for (const [name, target] of [
    ["dot segment", "/restact/x/../.well-known/restact"],
    ["backslash", "/restact\\.well-known\\restact"],
  ] as const) {
    const r = await raw(port, target, true);
    const pass = refuses
      ? r.status === 400 && code(r.body) === "invalid-input"
      : r.status === 200 && code(r.body) === undefined;
    check(`${name} is ${refuses ? "400 invalid-input" : "200 (Bun normalizes)"}`, pass, r);
  }

  const before = seen?.length ?? 0;
  const n = await raw(port, disco, false);
  if (rt === "deno") {
    // #56: Deno answers a Host-less HTTP/1.1 request, and the handler sees localhost.
    const url = seen?.[before];
    check(
      "no Host: Deno serves it as localhost",
      n.status === 200 && url === `http://localhost:${port}${disco}`,
      { n, url },
    );
  } else {
    // Bun and workerd refuse it themselves; the core must not have run.
    check(
      "no Host is 400 before the core",
      n.status === 400 && code(n.body) === undefined && (seen?.length ?? 0) === before,
      n,
    );
  }
  return log;
}
