// The external executor's guide as a project on disk (ADR 0042 X7): its blocks written as the page has them, bundled by
// its own command and served by the pinned workerd. Only the listen port and the socket's path are replaced.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { within } from "../../runner/test/external-server-helpers.ts";
import { guideBlock } from "../../runner/test/guide-blocks.ts";
import { ensureGen } from "../../runner/test/helpers.ts";
import { bin as WORKERD } from "../../runner/test/smoke/workerd-serve.ts";
import { HONO } from "./harness.ts";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const at = (path: string) => join(ROOT, path);

export const GUIDE_SOCKET = "/run/restact/executor.sock";

// The page's text with one value replaced. It must be there exactly once, so that a changed block is not run half moved.
export function replaced(text: string, from: string, to: string): string {
  assert.equal(text.split(from).length, 2, `one "${from}" in the block`);
  return text.replace(from, () => to);
}

// The packages resolve to the sources, so no build is needed. The tsconfig is read by esbuild and leaves the guide's
// command as it is.
export function guideProject(dir: string): void {
  ensureGen();
  writeFileSync(join(dir, "package.json"), '{ "type": "module" }');
  const paths = {
    "@restact/core": [at("packages/core/src/index.ts")],
    "@restact/core/bearer": [at("packages/core/src/bearer.ts")],
    "@restact/hono": [at("packages/hono/src/index.ts")],
    "@restact/runner/workerd/external": [at("packages/runner/src/workerd/external.ts")],
  };
  writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { paths } }));
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  for (const [name, from] of [
    ["hono", `packages/hono/node_modules/${HONO}`],
    ["miniflare", "packages/runner/node_modules/miniflare"],
    ["ws", "packages/runner/node_modules/ws"],
  ] as const) {
    symlinkSync(realpathSync(at(from)), join(dir, "node_modules", name));
  }
}

export function writeSources(dir: string): void {
  writeFileSync(join(dir, "app.ts"), guideBlock("ts", "// app.ts"));
  writeFileSync(join(dir, "worker.ts"), guideBlock("ts", "// worker.ts"));
}

export function esbuild(dir: string, args: string[]): { status: number | null; out: string } {
  const r = spawnSync(at("packages/hono/node_modules/.bin/esbuild"), args, {
    cwd: dir,
    encoding: "utf8",
    timeout: 15_000,
  });
  return { status: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

// The guide's command, its arguments run by the workspace's esbuild.
export function bundle(dir: string): { status: number | null; out: string } {
  const lines = guideBlock("sh", "# bundle the Worker")
    .split("\n")
    .filter((l) => l !== "" && !l.startsWith("#"));
  assert.equal(lines.length, 1, "one command in the bundle block");
  const [npx, tool, ...args] = (lines[0] as string).split(/\s+/);
  assert.deepEqual([npx, tool], ["npx", "esbuild"]);
  return esbuild(dir, args);
}

export const guideKeys = () => ({
  RESTACT_TENANT_KEY: randomBytes(32).toString("hex"),
  RESTACT_ETAG_KEY: randomBytes(32).toString("hex"),
  RESTACT_TOKEN_KEY: randomBytes(32).toString("hex"),
});

export function writeConfig(dir: string, socketPath: string): void {
  const text = replaced(
    replaced(guideBlock("capnp", "# config.capnp"), "127.0.0.1:8080", "127.0.0.1:0"),
    GUIDE_SOCKET,
    socketPath,
  );
  writeFileSync(join(dir, "config.capnp"), text);
}

// workerd on dir/config.capnp with that environment and no more. A start that fails leaves no process.
export async function startWorkerd(dir: string, env: Record<string, string>, ms = 20_000) {
  const proc = spawn(WORKERD, ["serve", "--control-fd=3", "config.capnp"], {
    cwd: dir,
    env,
    stdio: ["ignore", "pipe", "pipe", "pipe"],
  });
  let log = "";
  for (const pipe of [proc.stdout, proc.stderr]) {
    pipe?.on("data", (d) => {
      log += d;
    });
  }
  const closed = new Promise<void>((resolve) => {
    proc.on("close", () => resolve());
  });
  const end = async (): Promise<void> => {
    proc.kill("SIGKILL");
    await within("workerd to end", closed, 5_000);
  };
  try {
    const listening = new Promise<number>((resolve, reject) => {
      const control = proc.stdio[3] as NodeJS.ReadableStream;
      createInterface({ input: control }).on("line", (line) => {
        const m = JSON.parse(line) as { event: string; port: number };
        if (m.event === "listen") resolve(m.port);
      });
      proc.once("error", reject);
      closed.then(() => reject(new Error(`workerd ended before it listened: ${log}`)));
    });
    const port = await within("workerd to listen", listening, ms);
    return { url: `http://127.0.0.1:${port}`, log: () => log, end };
  } catch (e) {
    await end();
    throw e;
  }
}

// An HS256 token of the guide's issuer and audience, signed with the key's text as app.ts reads it.
function token(key: string): string {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const head = part({ alg: "HS256", typ: "JWT" });
  const body = part({ iss: "local", aud: "restact", sub: "ada", iat: now, exp: now + 600 });
  const signed = `${head}.${body}`;
  return `${signed}.${createHmac("sha256", key).update(signed).digest("base64url")}`;
}

export type Reply = { status: number; body: string; headers: Headers };

export function client(url: string, key: string, signal?: AbortSignal) {
  const auth = `Bearer ${token(key)}`;
  const send = async (
    method: string,
    path: string,
    body?: string,
    type = "application/json",
  ): Promise<Reply> => {
    const res = await fetch(url + path, {
      method,
      headers: { authorization: auth, ...(body === undefined ? {} : { "content-type": type }) },
      ...(body === undefined ? {} : { body }),
      signal: signal ?? AbortSignal.timeout(20_000),
    });
    return { status: res.status, body: await res.text(), headers: res.headers };
  };
  return {
    discovery: () => send("GET", "/restact/.well-known/restact"),
    put: () => send("PUT", "/restact/act/ada", "{}"),
    deploy: (code: string, wallMs?: number) =>
      send(
        "POST",
        `/restact/act/modules?verb=ada:hi&kind=action${wallMs === undefined ? "" : `&wall_ms=${wallMs}`}`,
        `function invoke(input) { ${code} }`,
        "text/javascript",
      ),
    call: (input: string) => send("POST", "/restact/act/ada:hi", input, "application/octet-stream"),
  };
}

export type Client = ReturnType<typeof client>;

// Discovery, the owner's object, the verb and one call of it.
export async function deployAndCall(
  c: Client,
  code = "return 'hi ' + input",
  wallMs?: number,
): Promise<void> {
  const is = (r: Reply, status: number) => assert.equal(r.status, status, r.body);
  is(await c.discovery(), 200);
  is(await c.put(), 201);
  is(await c.deploy(code, wallMs), 201);
  const called = await c.call("there");
  is(called, 200);
  assert.equal(called.body, "hi there");
}
