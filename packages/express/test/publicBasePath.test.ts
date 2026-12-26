// #37 over Express 4 and 5: the app sits behind a proxy that strips the prefix, so basePath is "" and the references
// must still carry the public prefix the client used. Routing works with no prefix on the request.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { Core, Principal, PrincipalProvider } from "@restact/core";
import { createCore, memoryStore } from "../../core/src/index.ts";
import { ensureAnchor } from "../../core/test/helpers.ts";
import { stripProxy } from "../../core/test/stripProxy.helpers.ts";
import { restact } from "../src/index.ts";
import { listen, MAJORS } from "./harness.ts";

const ALICE: Principal = { sub: "alice", roles: [], groups: [], scopes: [], claims: new Map() };
const PUBLIC = "/restact";

// basePath "" because the proxy strips the prefix before the app sees the request; publicBasePath is what the
// references must say for the client that reached the app through the proxy.
function splitCore() {
  const m = memoryStore();
  const principal: PrincipalProvider = {
    configured: true,
    identityFields: ["authorization"],
    challenge: 'Bearer realm="restact"',
    authenticate: () => Promise.resolve({ principal: ALICE }),
  };
  const real = createCore({
    basePath: "",
    publicBasePath: PUBLIC,
    // An HTTP verb answers what request.apiRoot() reads; any other verb echoes its input.
    httpVerbs: {},
    runner: {
      preempts: true,
      httpFrames: true,
      invoke: (
        _s: string,
        i: Uint8Array,
        o: { http?: boolean; imports?: { request?: { apiRoot?: () => string } } },
      ) =>
        Promise.resolve({
          ok: true as const,
          value: o.http ? new TextEncoder().encode(String(o.imports?.request?.apiRoot?.())) : i,
        }),
    },
    etagKey: "k".repeat(32),
    objects: m.objects,
    verbs: m.verbs,
    artifacts: m.artifacts,
    principal,
  } as Parameters<typeof createCore>[0]);
  const seen: string[] = [];
  const core: Core = {
    ...real,
    fetch(request, host, target) {
      seen.push(new URL(request.url).pathname);
      return real.fetch(request, host, target);
    },
  };
  return { core, seen };
}

// Deploys a:v, then reads its code through /a/b so the core names the ancestor in Content-Location.
async function scenario(client: string, headers: Record<string, string> = {}) {
  const send = (path: string, init: RequestInit = {}) =>
    fetch(`${client}${PUBLIC}${path}`, { ...init, headers: { ...init.headers, ...headers } });
  await ensureAnchor(send, "a:v");
  const dep = await send("/act/modules?verb=a%3Av&kind=action", {
    method: "POST",
    headers: { "content-type": "text/javascript" },
    body: "export default () => 1",
  });
  // 200 when an earlier test in this file already deployed it.
  assert.ok([200, 201].includes(dep.status), await dep.clone().text());
  const res = await send("/act/a/b:v/code");
  assert.equal(res.status, 200);
  return { res, send };
}

for (const [label, ex] of MAJORS) {
  describe(`${label} behind a prefix-stripping proxy`, () => {
    let app: Awaited<ReturnType<typeof listen>>;
    let proxy: Awaited<ReturnType<typeof stripProxy>>;
    let seen: string[];

    before(async () => {
      const rig = splitCore();
      seen = rig.seen;
      const express = ex();
      express.use(restact(rig.core));
      app = await listen(express);
      proxy = await stripProxy(app.origin, PUBLIC);
    });
    after(async () => {
      await proxy.close();
      await app.close();
    });

    it("answers a verb property read with Content-Location carrying the public prefix", async () => {
      const { res } = await scenario(proxy.origin);
      assert.equal(res.headers.get("content-location"), `${PUBLIC}/act/a:v/code`);
      // The intercepts fired: the proxy stripped, and the app routed the unprefixed path.
      assert.ok(
        proxy.forwarded.includes("/act/a/b:v/code"),
        "the proxy forwarded the stripped path",
      );
      assert.ok(seen.includes("/act/a/b:v/code"), "the core was handed the stripped path");
    });

    it("serves discovery at the unprefixed path the app sees", async () => {
      const res = await fetch(`${proxy.origin}${PUBLIC}/.well-known/restact`);
      assert.equal(res.status, 200);
      assert.ok(seen.includes("/.well-known/restact"));
    });

    it("answers request.apiRoot() with the public prefix, whatever the caller forwards", async () => {
      const send = (path: string, init: RequestInit = {}) =>
        fetch(`${proxy.origin}${PUBLIC}${path}`, init);
      await ensureAnchor(send, "a:root");
      const dep = await send("/act/modules?verb=a%3Aroot&kind=action&http=true", {
        method: "POST",
        headers: { "content-type": "text/javascript" },
        body: "export default () => 1",
      });
      assert.equal(dep.status, 201, await dep.clone().text());
      const res = await send("/act/a:root", {
        method: "POST",
        headers: { "x-forwarded-prefix": "/evil", "x-forwarded-host": "evil.example" },
      });
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(await res.text(), `${PUBLIC}/act`);
      assert.ok(proxy.forwarded.includes("/act/a:root"), "the proxy forwarded the stripped path");
    });

    it("X-Forwarded-Prefix from the caller changes nothing", async () => {
      const { res } = await scenario(proxy.origin, {
        "x-forwarded-prefix": "/evil",
        "x-forwarded-host": "evil.example",
      });
      assert.equal(res.headers.get("content-location"), `${PUBLIC}/act/a:v/code`);
    });
  });
}

// #347: the uri names the configured public origin whatever the proxy's forwarding fields say.
for (const [label, ex] of MAJORS) {
  describe(`${label} publicOrigin`, () => {
    it("an MCP binary uri names publicOrigin and ignores a forged X-Forwarded-Host", async () => {
      const m = memoryStore();
      const core = createCore({
        basePath: "",
        publicBasePath: PUBLIC,
        publicOrigin: "https://pub.example",
        mcp: true,
        runner: {
          preempts: true,
          invoke: () =>
            Promise.resolve({ ok: true as const, value: new Uint8Array([0xff, 0xfe, 0x89]) }),
        },
        etagKey: "k".repeat(32),
        objects: m.objects,
        verbs: m.verbs,
        artifacts: m.artifacts,
        principal: {
          configured: true,
          identityFields: ["authorization"],
          challenge: 'Bearer realm="restact"',
          authenticate: () => Promise.resolve({ principal: ALICE }),
        },
      } as Parameters<typeof createCore>[0]);
      const express = ex();
      express.use(restact(core));
      const srv = await listen(express);
      try {
        const send = (path: string, init: RequestInit = {}) =>
          fetch(`${srv.origin}${path}`, {
            ...init,
            headers: {
              "x-forwarded-host": "evil.example",
              "x-forwarded-proto": "https",
              ...init.headers,
            },
          });
        await ensureAnchor(send, "a:v");
        const dep = await send(
          "/act/modules?verb=a%3Av&kind=action&produces=application%2Fx-thing",
          {
            method: "POST",
            headers: { "content-type": "text/javascript" },
            body: "export default () => 1",
          },
        );
        assert.ok([200, 201].includes(dep.status), await dep.clone().text());
        const res = await send("/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "call_action", arguments: { route: "a:v" } },
          }),
        });
        const out = (await res.json()) as {
          result?: { content: { resource?: { uri: string } }[] };
        };
        const uri = out.result?.content[0]?.resource?.uri;
        assert.equal(uri, `https://pub.example${PUBLIC}/act/a:v`);
      } finally {
        await srv.close();
      }
    });
  });
}
