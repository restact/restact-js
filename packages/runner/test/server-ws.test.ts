// The server's ws check (ADR 0042 section 10, plan Task 12). Each test name carries an X4a1 number. Fixtures are
// node_modules/ws trees under the OS temp directory; no socket is involved, so /tmp is allowed here.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { loadWs, WS_RANGE, wsVersionOk } from "../src/node/external/ws.ts";

describe("X4a1.09 wsVersionOk", () => {
  test("the range", () => {
    assert.equal(WS_RANGE, "^8.23.2");
  });
  for (const v of ["8.23.2", "8.23.10", "8.24.0", "8.100.0"]) {
    test(v + " passes", () => assert.equal(wsVersionOk(v), true));
  }
  for (const v of ["8.22.0", "8.23.1", "9.0.0", "7.5.10", "8.24.0-rc.1", ""]) {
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
  for (const version of ["8.23.2", "8.24.0"]) {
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
  for (const version of ["8.22.0", "8.23.1", "9.0.0"]) {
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
    const r = await loadWs(base.pathname);
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(r.version, "8.24.0");
  });
});
