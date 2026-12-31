import assert from "node:assert/strict";
import { test } from "node:test";
import { isObj as isContractObject } from "../src/contract/checks.ts";
import { isObj, member, own, readOwnDirect } from "../src/own.ts";

test("runner records exclude arrays while contract checks accept them", () => {
  assert.equal(isObj([]), false);
  assert.equal(isContractObject([]), true);
  assert.equal(isObj(null), false);
  assert.equal(isObj(Object.create(null)), true);
});

test("own reads differ on getters and on a proxy wrapping a data property", () => {
  let getters = 0;
  const gets: PropertyKey[] = [];
  const target = Object.assign(Object.create({ inherited: true }), { data: "stored" });
  Object.defineProperty(target, "accessor", {
    get() {
      getters++;
      return "computed";
    },
  });
  const proxy = new Proxy(target, {
    get(o, key) {
      gets.push(key);
      return key === "data" ? "trapped" : Reflect.get(o, key);
    },
  });
  for (const read of [own, member, readOwnDirect]) {
    assert.equal(read(proxy, "missing"), undefined);
    assert.equal(read(proxy, "inherited"), undefined);
  }
  assert.equal(own(proxy, "data"), "stored");
  assert.equal(own(proxy, "accessor"), undefined);
  assert.equal(member(proxy, "accessor"), undefined);
  assert.deepEqual(gets, []);
  assert.equal(member(proxy, "data"), "trapped");
  assert.equal(readOwnDirect(proxy, "data"), "trapped");
  assert.equal(readOwnDirect(proxy, "accessor"), "computed");
  assert.equal(getters, 1);
  assert.deepEqual(gets, ["data", "data", "accessor"]);
});

test("a failed ownership check propagates before any proxy get", () => {
  const failure = new Error("descriptor");
  let gets = 0;
  const proxy = new Proxy(
    {},
    {
      getOwnPropertyDescriptor() {
        throw failure;
      },
      get() {
        gets++;
      },
    },
  );
  for (const read of [own, member, readOwnDirect])
    assert.throws(
      () => read(proxy, "key"),
      (e) => e === failure,
    );
  assert.equal(gets, 0);
});
