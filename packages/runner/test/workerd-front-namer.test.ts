// W6a review (#314): the keyed tenant namer's failure and memo behaviour, seen through the driver with Web Crypto
// intercepted. The clock advances here (Node).
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { IN, isErr, mk, opts, SRC, TENANT, TENANT_KEY } from "./workerd-front-helpers.ts";

const KEYED = { tenantKey: TENANT_KEY };
const as = (tenant: string, i: number) => opts({ tree: { token: "t" + i, tenant } });

test("a failed key import answers unavailable for that call only; the next call imports again and succeeds", async () => {
  const real = crypto.subtle.importKey.bind(crypto.subtle);
  let imports = 0;
  const spy = mock.method(crypto.subtle, "importKey", (...a: unknown[]) => {
    imports++;
    if (imports === 1) return Promise.reject(new Error("import refused"));
    return (real as (...x: unknown[]) => Promise<CryptoKey>)(...a);
  });
  try {
    const { driver } = await mk({}, KEYED);
    const first = await driver.invoke(SRC, IN, as(TENANT, 0));
    assert.ok(isErr(first, "unavailable"), JSON.stringify(first));
    const second = await driver.invoke(SRC, IN, as(TENANT, 1));
    assert.equal(second.ok, true, JSON.stringify(second));
    // The intercept fired, and the failed import was not kept.
    assert.equal(imports, 2);
    assert.equal(spy.mock.callCount(), 2);
  } finally {
    spy.mock.restore();
  }
});

test("the namer's memo is bounded: a tenant seen, then 1,024 others, is signed again", async () => {
  const real = crypto.subtle.sign.bind(crypto.subtle);
  const signed: string[] = [];
  const spy = mock.method(crypto.subtle, "sign", (alg: unknown, key: unknown, data: Uint8Array) => {
    signed.push(new TextDecoder().decode(data));
    return (real as (...x: unknown[]) => Promise<ArrayBuffer>)(alg, key, data);
  });
  try {
    const { driver } = await mk({}, KEYED);
    const run = async (tenant: string, i: number) =>
      assert.equal((await driver.invoke(SRC, IN, as(tenant, i))).ok, true);
    await run(TENANT, 0);
    for (let i = 1; i <= 1024; i++) await run(i.toString(16).padStart(16, "0"), i);
    await run(TENANT, 2000);
    // The intercept fired for every tenant.
    assert.equal(signed.length >= 1026, true, "sign was not intercepted");
    assert.equal(signed.filter((m) => m.endsWith("\0" + TENANT)).length, 2);
  } finally {
    spy.mock.restore();
  }
});
