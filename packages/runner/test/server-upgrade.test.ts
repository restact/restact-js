// ADR 0042 slice X4b: which HTTP upgrade requests the executor server takes (src/node/external/upgrade.ts). A web page
// reaches a loopback port and, through DNS rebinding, names the server, so most cases are requests it must not take.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  EXECUTOR_PATH,
  expectedHost,
  judgeUpgrade,
  refusalBytes,
  type UpgradeHead,
} from "../src/node/external/upgrade.ts";

const HOST = "127.0.0.1:8080";
type Over = { method?: string | undefined; url?: string | undefined; headers?: string[] };
// rawHeaders is the flat name, value list that Node gives, with duplicates kept.
const head = (o: Over = {}): UpgradeHead => ({
  method: "method" in o ? o.method : "GET",
  url: "url" in o ? o.url : "/restact-executor",
  rawHeaders: o.headers ?? ["Host", HOST, "Upgrade", "websocket"],
});
const judge = (o: Over = {}) => judgeUpgrade(head(o), HOST);
const plus = (...extra: string[]) => ["Host", HOST, "Upgrade", "websocket", ...extra];
const NOT_FOUND = { k: "refuse", status: 404 };
const origin = { k: "refuse", status: 403, why: "origin" };
const host = { k: "refuse", status: 403, why: "host" };

test("X4b4.01 a GET of the path with one websocket Upgrade and the right Host is taken", () => {
  assert.equal(EXECUTOR_PATH, "/restact-executor");
  assert.deepEqual(judge(), { k: "ok" });
  assert.deepEqual(judge({ headers: ["host", HOST, "upgrade", "WebSocket"] }), { k: "ok" });
});

const NOT_THE_ENDPOINT: [string, Over][] = [
  ["POST", { method: "POST" }],
  ["no method", { method: undefined }],
  ["the target /", { url: "/" }],
  ["a trailing slash", { url: "/restact-executor/" }],
  ["a query", { url: "/restact-executor?x=1" }],
  ["an absolute target", { url: "http://restact-executor/restact-executor" }],
  ["no target", { url: undefined }],
  ["no Upgrade", { headers: ["Host", HOST] }],
  ["Upgrade: h2c", { headers: ["Host", HOST, "Upgrade", "h2c"] }],
  ["a list of protocols", { headers: ["Host", HOST, "Upgrade", "websocket, h2c"] }],
  ["two Upgrade headers", { headers: plus("upgrade", "websocket") }],
];
for (const [name, over] of NOT_THE_ENDPOINT) {
  test("X4b4.01 404: " + name, () => assert.deepEqual(judge(over), NOT_FOUND));
}

const BROWSER: [string, string, string][] = [
  ["an Origin", "Origin", "https://example.com"],
  ["Origin: null", "Origin", "null"],
  ["an empty Origin", "Origin", ""],
  ["an origin in lower case", "origin", "https://example.com"],
  ["Sec-Fetch-Mode", "Sec-Fetch-Mode", "websocket"],
  ["sec-fetch-site", "sec-fetch-site", "same-origin"],
];
for (const [name, header, value] of BROWSER) {
  test("X4b4.02 403 origin: " + name, () => {
    assert.deepEqual(judge({ headers: plus(header, value) }), origin);
  });
}

const base = ["Upgrade", "websocket"];
const WRONG_HOST: [string, string[]][] = [
  ["another name", ["Host", "attacker.example:8080"]],
  ["upper case", ["Host", "RESTACT-EXECUTOR"]],
  ["the Unix name with a port", ["Host", "restact-executor:80"]],
  ["localhost", ["Host", "localhost:8080"]],
  ["no port", ["Host", "127.0.0.1"]],
  ["no Host", []],
  ["the right Host twice", ["Host", HOST, "host", HOST]],
  ["the right Host, then a wrong one", ["Host", HOST, "Host", "attacker.example"]],
  ["a wrong Host, then the right one", ["Host", "attacker.example", "Host", HOST]],
];
for (const [name, hosts] of WRONG_HOST) {
  test("X4b4.02 403 host: " + name, () => {
    assert.deepEqual(judge({ headers: [...hosts, ...base] }), host);
  });
}

test("X4b4.02 the order is 404, then origin, then host", () => {
  const withOrigin = plus("Origin", "https://example.com");
  assert.deepEqual(judge({ url: "/", headers: withOrigin }), NOT_FOUND);
  const both = ["Host", "attacker.example", ...base, "Origin", "https://example.com"];
  assert.deepEqual(judge({ headers: both }), origin);
});

test("X4b4.03 expectedHost for a Unix path and both loopback addresses", () => {
  const unix = { k: "unix", path: "/run/x.sock" } as const;
  assert.equal(expectedHost(unix, "/run/x.sock"), "restact-executor");
  // The port is the one the listener got, not the 0 it asked for.
  const v4 = { k: "loopback", host: "127.0.0.1", port: 0 } as const;
  assert.equal(expectedHost(v4, { host: "127.0.0.1", port: 41_234 }), "127.0.0.1:41234");
  const v6 = { k: "loopback", host: "::1", port: 0 } as const;
  assert.equal(expectedHost(v6, { host: "::1", port: 41_234 }), "[::1]:41234");
});

test("X4b4.03 refusalBytes is a status line, two headers and no body", () => {
  const text = (status: 403 | 404 | 503): unknown => refusalBytes(status);
  assert.equal(typeof text(503), "string");
  const rest = "\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";
  assert.equal(text(503), "HTTP/1.1 503 Service Unavailable" + rest);
  assert.equal(text(403), "HTTP/1.1 403 Forbidden" + rest);
  assert.equal(text(404), "HTTP/1.1 404 Not Found" + rest);
});
