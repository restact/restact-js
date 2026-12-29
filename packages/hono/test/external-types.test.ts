// The guide of the external executor (ADR 0042) gives the front an app from makeApp. Here that app is a Hono app with
// this adapter, returned as it is, which is how Hono is used on workerd. Types only: nothing is run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { typeCheckGuide } from "../../runner/test/guide-types.ts";

const APP = `import { createCore, memoryStore } from "@restact/core";
import { restact } from "@restact/hono";
import type { ExternalDriver } from "@restact/runner/workerd/external";
import { Hono } from "hono";

export function makeApp(runner: ExternalDriver, _env: unknown) {
  const m = memoryStore();
  const core = createCore({
    basePath: "",
    runner,
    objects: m.objects,
    verbs: m.verbs,
    artifacts: m.artifacts,
    principal: {
      configured: true,
      identityFields: [],
      challenge: "Bearer",
      authenticate: async () => ({
        principal: { sub: null, roles: [], groups: [], scopes: [], claims: new Map() },
      }),
    },
    etagKey: "e".repeat(32),
  });
  const app = new Hono();
  app.all("*", restact(core));
  return app;
}
`;

test("X6k.06 a Hono app type-checks in both front examples of the guide", () => {
  assert.equal(typeCheckGuide(APP), "");
});
