// The server's ws check (ADR 0042 section 10, plan Task 12). Each test name carries an X4a1 number. Fixtures are
// node_modules/ws trees under the OS temp directory; no socket is involved, so /tmp is allowed here.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { serverRefusalText } from "../src/node/external/refusals.ts";
import {
  loadWs,
  MAX_BUFFERED_CHUNKS,
  WS_OPTIONS,
  WS_RANGE,
  wsVersionOk,
} from "../src/node/external/ws.ts";

describe("X4a1.09 wsVersionOk", () => {
  test("the range", () => {
    assert.equal(WS_RANGE, "^8.23.4");
  });
  for (const v of ["8.23.4", "8.23.10", "8.24.0", "8.100.0"]) {
    test(v + " passes", () => assert.equal(wsVersionOk(v), true));
  }
  for (const v of ["8.22.0", "8.23.1", "8.23.2", "9.0.0", "7.5.10", "8.24.0-rc.1", ""]) {
    test(JSON.stringify(v) + " fails", () => assert.equal(wsVersionOk(v), false));
  }
});

const G = globalThis as unknown as { __restactWsImports?: number };
const imports = () => G.__restactWsImports ?? 0;

// One fixture tree: root/node_modules/ws, with a package.json body and an index.js that counts and throws unless the
// version is allowed, so a refused version that still gets imported is caught.
function fixture(
  t: { after: (f: () => void) => void },
  pkg: string | undefined,
  importable: boolean,
): URL {
  const root = mkdtempSync(join(tmpdir(), "restact-ws-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  if (pkg !== undefined) {
    const dir = join(root, "node_modules", "ws");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), pkg);
    writeFileSync(
      join(dir, "index.js"),
      "globalThis.__restactWsImports = (globalThis.__restactWsImports ?? 0) + 1;\n" +
        (importable
          ? "exports.WebSocketServer = class WebSocketServer {};\n"
          : 'throw new Error("a refused ws was imported");\n'),
    );
  }
  return pathToFileURL(join(root, "x.js"));
}
const pkgOf = (version: string): string =>
  JSON.stringify({
    name: "ws",
    version,
    exports: { ".": "./index.js", "./package.json": "./package.json" },
  });

describe("X4a1.10 loadWs", () => {
  for (const version of ["8.23.4", "8.24.0"]) {
    test(version + " loads", async (t) => {
      const before = imports();
      const r = await loadWs(fixture(t, pkgOf(version), true));
      assert.ok(r.ok, JSON.stringify(r));
      assert.equal(r.version, version);
      assert.equal(typeof r.ws.WebSocketServer, "function");
      // The import happened; the refusals below rely on this counter.
      assert.equal(imports(), before + 1);
    });
  }
  for (const version of ["8.22.0", "8.23.2", "9.0.0"]) {
    test(version + " is ws-version and is never imported", async (t) => {
      const before = imports();
      const r = await loadWs(fixture(t, pkgOf(version), false));
      assert.ok(!r.ok);
      assert.equal(r.refusal.code, "ws-version");
      assert.equal(r.refusal.values.found, version);
      assert.equal(imports(), before);
    });
  }
  test("a package.json that is not JSON is unreadable", async (t) => {
    const before = imports();
    const r = await loadWs(fixture(t, "{ not json", false));
    assert.ok(!r.ok);
    assert.equal(r.refusal.code, "ws-version");
    assert.equal(r.refusal.values.found, "unreadable");
    assert.equal(imports(), before);
  });
  test("a package.json without version is unreadable", async (t) => {
    const r = await loadWs(
      fixture(
        t,
        JSON.stringify({ name: "ws", exports: { "./package.json": "./package.json" } }),
        false,
      ),
    );
    assert.ok(!r.ok);
    assert.equal(r.refusal.code, "ws-version");
    assert.equal(r.refusal.values.found, "unreadable");
  });
  test("a non-string version is unreadable", async (t) => {
    const r = await loadWs(fixture(t, pkgOf("8.24.0").replace('"8.24.0"', "824"), false));
    assert.ok(!r.ok);
    assert.equal(r.refusal.values.found, "unreadable");
  });
  test("no node_modules/ws is ws-missing and names the base", async (t) => {
    const base = fixture(t, undefined, false);
    const r = await loadWs(base);
    assert.ok(!r.ok);
    assert.equal(r.refusal.code, "ws-missing");
    assert.ok(String(r.refusal.values.base).includes("x.js"), JSON.stringify(r.refusal));
  });
  test("a path string base works as a URL base does", async (t) => {
    const base = fixture(t, pkgOf("8.24.0"), true);
    const r = await loadWs(fileURLToPath(base));
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(r.version, "8.24.0");
  });
});

// The version is read where ws/package.json resolves and the import comes from where ws resolves; a nearer entry that
// has no package.json must not let a farther, allowed ws vouch for it.
const tree = (t: { after: (f: () => void) => void }, files: Record<string, string>): URL => {
  const root = mkdtempSync(join(tmpdir(), "restact-ws-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(root, rel, ".."), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  return pathToFileURL(join(root, "a", "b", "x.js"));
};
const COUNT = "globalThis.__restactWsImports = (globalThis.__restactWsImports ?? 0) + 1;\n";
const FAR = {
  "node_modules/ws/package.json": pkgOf("8.24.0"),
  "node_modules/ws/index.js": "exports.WebSocketServer = class {};\n",
};

describe("X4a1.11 the checked package is the imported package", () => {
  test("a nearer ws directory with no package.json is refused and not imported", async (t) => {
    const before = imports();
    const r = await loadWs(tree(t, { ...FAR, "a/node_modules/ws/index.js": COUNT }));
    assert.ok(!r.ok, JSON.stringify(r));
    assert.equal(r.refusal.code, "ws-version");
    assert.equal(imports(), before);
  });
  test("a nearer node_modules/ws.js is refused and not imported", async (t) => {
    const before = imports();
    const r = await loadWs(tree(t, { ...FAR, "a/node_modules/ws.js": COUNT }));
    assert.ok(!r.ok, JSON.stringify(r));
    assert.equal(r.refusal.code, "ws-version");
    assert.equal(imports(), before);
  });
});

describe("X4a1.12 the module's shape", () => {
  const near = (index: string) => ({
    "a/node_modules/ws/package.json": pkgOf("8.24.0"),
    "a/node_modules/ws/index.js": index,
  });
  test("a ws with no WebSocketServer is refused, not ok with undefined", async (t) => {
    const r = await loadWs(tree(t, near("module.exports = {};\n")));
    assert.ok(!r.ok, JSON.stringify(r));
  });
  test("a CommonJS module.exports = WebSocket with WebSocketServer as a property loads", async (t) => {
    const r = await loadWs(
      tree(
        t,
        near(
          "function WebSocket() {}\nWebSocket.WebSocketServer = class WebSocketServer {};\nWebSocket.Server = WebSocket.WebSocketServer;\nmodule.exports = WebSocket;\n",
        ),
      ),
    );
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(typeof r.ws.WebSocketServer, "function");
  });
});

// The package's own install, resolved as the server resolves it: from the module that loads ws.
describe("X4b2.05 the server's ws options on the installed ws", () => {
  test("X4b2.05 ws 8.23.4 holds them", async () => {
    const r = await loadWs(new URL("../src/node/external/ws.ts", import.meta.url));
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(r.version, "8.23.4");
    const Server = r.ws.WebSocketServer as new (
      o: object,
    ) => {
      options: Record<string, unknown> & {
        handleProtocols(p: Set<string>, req?: unknown): unknown;
      };
    };
    const { options } = new Server(WS_OPTIONS);
    assert.equal(options.noServer, true);
    assert.equal(options.perMessageDeflate, false);
    assert.equal(options.maxPayload, 1_048_576);
    assert.equal(options.clientTracking, false);
    assert.equal(options.closeTimeout, 5_000);
    // The most reads of one message that the server holds before it ends the connection.
    assert.equal(options.maxBufferedChunks, 4_096);
    // Each fragment and each unsent pong costs memory that neither ledger counts.
    assert.equal(options.maxFragments, 1_024);
    assert.equal(options.maxPendingAutoPongs, 8);
    // Otherwise ws selects the client's first subprotocol, which the front refuses.
    assert.equal(options.handleProtocols(new Set(["a"])), false);
  });
});

describe("X4b2.06 package.json", () => {
  test("X4b2.06 ws is an optional peer, pinned for development, and nothing is a dependency", () => {
    const pkg = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as Record<string, Record<string, unknown> | undefined>;
    assert.deepEqual(pkg.peerDependencies, { ws: "^8.23.4" });
    assert.deepEqual(pkg.peerDependenciesMeta?.ws, { optional: true });
    assert.equal(pkg.devDependencies?.ws, "8.23.4");
    assert.equal(pkg.dependencies, undefined);
  });
});

test("X6a.01 the minimum of ws is 8.23.4", () => {
  for (const v of ["8.23.2", "8.23.3"]) assert.equal(wsVersionOk(v), false, v);
  for (const v of ["8.23.4", "8.24.0"]) assert.equal(wsVersionOk(v), true, v);
});

// An operator follows the refusal text and the page it links, so a stale number there installs a refused ws.
test("X6a.02 the manifest, the range, the refusal's fix and the docs name one minimum", () => {
  const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
  const pkg = JSON.parse(read("../package.json")) as { peerDependencies: { ws: string } };
  const docs = read("../../../docs/external-executor.md");
  const texts: [string, string][] = [
    ["package.json's peer range", pkg.peerDependencies.ws],
    ["WS_RANGE", WS_RANGE],
    ["WS_FIX", serverRefusalText({ code: "ws-missing", values: { base: "x" } })],
  ];
  for (const code of ["ws-missing", "ws-version"]) {
    const section = docs.split(`\n### ${code}\n`)[1]?.split(/\n##/)[0];
    assert.ok(section, `the docs have no heading ${code}`);
    texts.push([`the docs under ${code}`, section]);
  }
  for (const [where, text] of texts) {
    const found = text.match(/\^?\b8\.\d+\.\d+/g) ?? [];
    assert.ok(found.length > 0, `${where} names no version`);
    for (const v of found) assert.equal(v.replace("^", ""), "8.23.4", where);
  }
});

test("X6a.03 the server still passes ws 4,096 as maxBufferedChunks", async () => {
  assert.equal(MAX_BUFFERED_CHUNKS, 4_096);
  const r = await loadWs(new URL("../src/node/external/ws.ts", import.meta.url));
  assert.ok(r.ok, JSON.stringify(r));
  const Server = r.ws.WebSocketServer as new (
    o: object,
  ) => { options: { maxBufferedChunks: number } };
  assert.equal(new Server(WS_OPTIONS).options.maxBufferedChunks, 4_096);
});
