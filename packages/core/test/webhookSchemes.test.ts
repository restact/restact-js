import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, it } from "node:test";
import {
  importKey,
  KEY_FLOOR,
  keyBytes,
  mac,
  matches,
  parseFields,
  replayScope,
  retainUntilMs,
  SCHEMES,
  type Scheme,
  signedContent,
} from "../src/webhook.ts";

// Vectors are the four rows and the grammar table of the webhook-schemes registry
// (stackumi/restact registries/webhook-schemes.md). The expected values below were recomputed with
// node:crypto createHmac, never with the code under test; the "registry's expected values match an
// independent HMAC" test repeats that computation so a retyped digit fails here first.

const enc = new TextEncoder();
const dec = new TextDecoder();
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const hmac = (key: string | Uint8Array, content: string) =>
  createHmac("sha256", key).update(content).digest();

const GH = {
  key: "It's a Secret to Everybody",
  body: "Hello, World!",
  hex: "757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17",
  now: 1614265330n,
};
const ST = {
  key: "whsec_test_secret_0123",
  t: "1614265330",
  body: '{"id":"evt_1"}',
  hex: "70251bb3b7e9c02f5c90b83339e0d0a46a6c42dffa55bf643a3d8678c99400cb",
  hexT01: "187d843e0bf2aef8938a9753a7e0a200ba04d5bf656333f69877bd906a449da2",
  hexNoPrefix: "ea6ffc3529dc2b04c10bb47f7798868eb1d1687a0ba95aa40927e9d6dfa5087a",
  now: 1614265330n,
};
const SL = {
  key: "8f742231b10e8888abcd99yyyzzz85a5",
  t: "1531420618",
  body:
    "token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&team_domain=testteamnow&channel_id=G8PSS9T3V" +
    "&channel_name=foobar&user_id=U2CERLKJA&user_name=roadrunner&command=%2Fwebhook-collect&text=" +
    "&response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands%2FT1DC2JH3J%2F397700885554%2F96rGlfmibIGlgcZRskXaIFfN" +
    "&trigger_id=398738663015.47445629121.803a0bc887a14d10d2c447fce8b6703c",
  hex: "a2114d57b48eac39b9ad189dd8316235a7b4a8d21a10bd27519666489c69b503",
  now: 1531420618n,
};
const SW = {
  key: "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw",
  id: "msg_p5jXN8AQM9LWM0D4loKWxJek",
  t: "1614265330",
  body: '{"test": 2432232314}',
  sig: "g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=",
  now: 1614265330n,
};

type Pairs = ReadonlyArray<readonly [string, string]>;
function hdrs(pairs: Pairs): Headers {
  const h = new Headers();
  for (const [k, v] of pairs) h.append(k, v);
  return h;
}

type Outcome =
  | "verifies"
  | "missing-header"
  | "malformed-header"
  | "stale-timestamp"
  | "future-timestamp"
  | "mismatch"
  | "key-too-short";

// The primitives composed in the order the pipeline uses them: fields, key, MAC, compare.
async function check(
  scheme: Scheme,
  pairs: Pairs,
  body: string,
  keyValue: string,
  now: bigint,
): Promise<Outcome> {
  const parsed = parseFields(scheme, hdrs(pairs), now);
  if (!parsed.ok) return parsed.reason;
  const bytes = keyBytes(scheme, keyValue);
  if (bytes === undefined || bytes.length < KEY_FLOOR) return "key-too-short";
  const key = await importKey(bytes);
  const computed = await mac(key, signedContent(parsed.parsed, enc.encode(body)));
  return matches(parsed.parsed.candidates, computed) ? "verifies" : "mismatch";
}

const gh = (sig: string): Pairs => [["X-Hub-Signature-256", sig]];
const st = (sig: string): Pairs => [["Stripe-Signature", sig]];
const sl = (t: string, sig: string): Pairs => [
  ["X-Slack-Request-Timestamp", t],
  ["X-Slack-Signature", sig],
];
const sw = (sig: string, id = SW.id, t = SW.t): Pairs => [
  ["webhook-id", id],
  ["webhook-timestamp", t],
  ["webhook-signature", sig],
];

const runGh = (p: Pairs, now = GH.now) => check("github", p, GH.body, GH.key, now);
const runSt = (p: Pairs, now = ST.now) => check("stripe", p, ST.body, ST.key, now);
const runSl = (p: Pairs, now = SL.now) => check("slack", p, SL.body, SL.key, now);
const runSw = (p: Pairs, now = SW.now, key = SW.key) =>
  check("standard-webhooks", p, SW.body, key, now);

describe("webhook schemes: registry vectors", () => {
  it("the registry's expected values match an independent HMAC", () => {
    assert.equal(hex(hmac(GH.key, GH.body)), GH.hex);
    assert.equal(hex(hmac(ST.key, ST.t + "." + ST.body)), ST.hex);
    assert.equal(hex(hmac(ST.key, "0" + ST.t + "." + ST.body)), ST.hexT01);
    assert.equal(hex(hmac(ST.key.slice("whsec_".length), ST.t + "." + ST.body)), ST.hexNoPrefix);
    assert.equal(hex(hmac(SL.key, "v0:" + SL.t + ":" + SL.body)), SL.hex);
    const swKey = Buffer.from(SW.key.slice("whsec_".length), "base64");
    assert.equal(
      createHmac("sha256", swKey)
        .update(SW.id + "." + SW.t + "." + SW.body)
        .digest("base64"),
      SW.sig,
    );
  });

  it("SCHEMES lists the four registered schemes, sorted", () => {
    assert.deepEqual([...SCHEMES], ["github", "slack", "standard-webhooks", "stripe"]);
  });

  it("github: the row verifies", async () => {
    assert.equal(await runGh(gh("sha256=" + GH.hex)), "verifies");
  });
  it("stripe: the row verifies", async () => {
    assert.equal(await runSt(st("t=" + ST.t + ",v1=" + ST.hex)), "verifies");
  });
  it("slack: the row verifies", async () => {
    assert.equal(await runSl(sl(SL.t, "v0=" + SL.hex)), "verifies");
  });
  it("standard-webhooks: the row verifies", async () => {
    assert.equal(await runSw(sw("v1," + SW.sig)), "verifies");
  });

  it("a wrong key does not verify any row", async () => {
    assert.equal(
      await check("github", gh("sha256=" + GH.hex), GH.body, GH.key + "x", GH.now),
      "mismatch",
    );
    assert.equal(
      await check("slack", sl(SL.t, "v0=" + SL.hex), SL.body, SL.key.replace("8", "9"), SL.now),
      "mismatch",
    );
  });

  it("a changed body does not verify", async () => {
    assert.equal(
      await check("github", gh("sha256=" + GH.hex), GH.body + " ", GH.key, GH.now),
      "mismatch",
    );
  });
});

describe("webhook schemes: signed content", () => {
  const parsedOf = (scheme: Scheme, pairs: Pairs, now: bigint) => {
    const r = parseFields(scheme, hdrs(pairs), now);
    assert.equal(r.ok, true);
    if (!r.ok) throw new Error("unreachable");
    return r.parsed;
  };
  const body = enc.encode("B");

  it("github signs the body alone", () => {
    assert.equal(
      dec.decode(signedContent(parsedOf("github", gh("sha256=" + GH.hex), GH.now), body)),
      "B",
    );
  });
  it("stripe signs t, a dot, the body", () => {
    assert.equal(
      dec.decode(
        signedContent(parsedOf("stripe", st("t=" + ST.t + ",v1=" + ST.hex), ST.now), body),
      ),
      ST.t + ".B",
    );
  });
  it("slack signs v0, t, the body", () => {
    assert.equal(
      dec.decode(signedContent(parsedOf("slack", sl(SL.t, "v0=" + SL.hex), SL.now), body)),
      "v0:" + SL.t + ":B",
    );
  });
  it("standard-webhooks signs id, t, the body", () => {
    assert.equal(
      dec.decode(signedContent(parsedOf("standard-webhooks", sw("v1," + SW.sig), SW.now), body)),
      SW.id + "." + SW.t + ".B",
    );
  });
  it("the timestamp text is kept as received, leading zero included", () => {
    const p = parsedOf("stripe", st("t=01614265330,v1=" + ST.hexT01), ST.now);
    assert.equal(dec.decode(signedContent(p, body)), "01614265330.B");
  });
  it("body bytes are signed as given, not as text", async () => {
    const raw = Uint8Array.from([0xff, 0x00, 0xfe, 0x80]);
    const bytes = keyBytes("github", GH.key);
    assert.ok(bytes);
    const key = await importKey(bytes);
    const p = parsedOf("github", gh("sha256=" + GH.hex), GH.now);
    const got = await mac(key, signedContent(p, raw));
    assert.equal(hex(got), createHmac("sha256", GH.key).update(raw).digest("hex"));
  });
});

describe("webhook schemes: grammar vectors, github", () => {
  it("no X-Hub-Signature-256, with the legacy X-Hub-Signature present: missing-header", async () => {
    assert.equal(await runGh([["X-Hub-Signature", "sha1=abc"]]), "missing-header");
  });
  it("uppercase hex: malformed-header", async () => {
    assert.equal(await runGh(gh("sha256=" + GH.hex.toUpperCase())), "malformed-header");
  });
  it("63 hex digits: malformed-header", async () => {
    assert.equal(await runGh(gh("sha256=" + GH.hex.slice(0, 63))), "malformed-header");
  });
  it("65 hex digits: malformed-header", async () => {
    assert.equal(await runGh(gh("sha256=" + GH.hex + "0")), "malformed-header");
  });
  it("SHA256= prefix in uppercase: malformed-header", async () => {
    assert.equal(await runGh(gh("SHA256=" + GH.hex)), "malformed-header");
  });
  it("the field on two lines: malformed-header", async () => {
    const v = "sha256=" + GH.hex;
    assert.equal(
      await runGh([
        ["X-Hub-Signature-256", v],
        ["X-Hub-Signature-256", v],
      ]),
      "malformed-header",
    );
  });
  it("a byte outside visible ASCII, space and tab: malformed-header", async () => {
    for (const bad of ["\x01", "\x7f", "\xe9"]) {
      const v = "sha256=" + GH.hex.slice(0, 32) + bad + GH.hex.slice(33);
      assert.equal(await runGh(gh(v)), "malformed-header", JSON.stringify(bad));
    }
  });
  it("the clock is not read: any now verifies", async () => {
    assert.equal(await runGh(gh("sha256=" + GH.hex), 0n), "verifies");
    assert.equal(await runGh(gh("sha256=" + GH.hex), 9999999999999n), "verifies");
  });
  it("a correct MAC under a different body: mismatch", async () => {
    assert.equal(
      await check("github", gh("sha256=" + "0".repeat(64)), GH.body, GH.key, GH.now),
      "mismatch",
    );
  });
});

describe("webhook schemes: grammar vectors, slack", () => {
  const good = "v0=" + SL.hex;
  it("timestamp not-a-number and no signature: missing-header", async () => {
    assert.equal(await runSl([["X-Slack-Request-Timestamp", "not-a-number"]]), "missing-header");
  });
  it("a stale timestamp with no signature: missing-header", async () => {
    assert.equal(
      await runSl([["X-Slack-Request-Timestamp", SL.t]], SL.now + 1000n),
      "missing-header",
    );
  });
  it("a signature with no timestamp: missing-header", async () => {
    assert.equal(await runSl([["X-Slack-Signature", good]]), "missing-header");
  });
  it("timestamp 12ab: malformed-header", async () => {
    assert.equal(await runSl(sl("12ab", good)), "malformed-header");
  });
  it("uppercase hex: malformed-header", async () => {
    assert.equal(await runSl(sl(SL.t, "v0=" + SL.hex.toUpperCase())), "malformed-header");
  });
  for (const t of ["+1531420618", "-1", "1.5", "00000000000000000000"]) {
    it("timestamp " + t + ": malformed-header", async () => {
      assert.equal(await runSl(sl(t, good)), "malformed-header");
    });
  }
  it("nineteen nines: future-timestamp, no overflow", async () => {
    assert.equal(await runSl(sl("9999999999999999999", good)), "future-timestamp");
  });
  it("nineteen digits with leading zeros are accepted and signed as received", async () => {
    const t = "000000000" + SL.t;
    assert.equal(t.length, 19);
    const sig = "v0=" + hex(hmac(SL.key, "v0:" + t + ":" + SL.body));
    assert.equal(await runSl(sl(t, sig)), "verifies");
  });
  it("clock at timestamp + 300: verifies", async () => {
    assert.equal(await runSl(sl(SL.t, good), 1531420918n), "verifies");
  });
  it("clock at timestamp + 301: stale-timestamp", async () => {
    assert.equal(await runSl(sl(SL.t, good), 1531420919n), "stale-timestamp");
  });
  it("clock at timestamp - 301: future-timestamp", async () => {
    assert.equal(await runSl(sl(SL.t, good), 1531420317n), "future-timestamp");
  });
  it("clock at timestamp - 300: verifies", async () => {
    assert.equal(await runSl(sl(SL.t, good), 1531420318n), "verifies");
  });
  it("timestamp 1531420619 with the row's signature: mismatch", async () => {
    assert.equal(await runSl(sl("1531420619", good)), "mismatch");
  });
  it("the signature on two lines: malformed-header", async () => {
    assert.equal(
      await runSl([
        ["X-Slack-Request-Timestamp", SL.t],
        ["X-Slack-Signature", good],
        ["X-Slack-Signature", good],
      ]),
      "malformed-header",
    );
  });
  it("the timestamp on two lines: malformed-header", async () => {
    assert.equal(
      await runSl([
        ["X-Slack-Request-Timestamp", SL.t],
        ["X-Slack-Request-Timestamp", SL.t],
        ["X-Slack-Signature", good],
      ]),
      "malformed-header",
    );
  });
  it("a byte outside visible ASCII, space and tab: malformed-header", async () => {
    for (const bad of ["\x01", "\x7f", "\xe9"]) {
      const v = "v0=" + SL.hex.slice(0, 20) + bad + SL.hex.slice(21);
      assert.equal(await runSl(sl(SL.t, v)), "malformed-header", JSON.stringify(bad));
    }
  });
});

describe("webhook schemes: grammar vectors, slack order", () => {
  // Draft l.918-921: a malformed field is reported before a stale clock.
  it("a stale timestamp with a malformed signature: malformed-header", async () => {
    assert.equal(await runSl(sl(SL.t, "v0=zz"), SL.now + 301n), "malformed-header");
    assert.equal(await runSl(sl(SL.t, "sha256=" + SL.hex), SL.now - 301n), "malformed-header");
  });
});

describe("webhook schemes: grammar vectors, stripe", () => {
  const v1 = "v1=" + ST.hex;
  it("an empty element after the last comma: malformed-header", async () => {
    assert.equal(await runSt(st("t=" + ST.t + "," + v1 + ",")), "malformed-header");
  });
  it("an empty t: malformed-header", async () => {
    assert.equal(await runSt(st("t=," + v1)), "malformed-header");
  });
  it("an element without =: malformed-header", async () => {
    assert.equal(await runSt(st("t=" + ST.t + "," + v1 + ",junk")), "malformed-header");
  });
  it("v1=zz: mismatch", async () => {
    assert.equal(await runSt(st("t=" + ST.t + ",v1=zz")), "mismatch");
  });
  it("uppercase v1 hex: mismatch", async () => {
    assert.equal(await runSt(st("t=" + ST.t + ",v1=" + ST.hex.toUpperCase())), "mismatch");
  });
  it("other keys and v0 are ignored: verifies", async () => {
    assert.equal(
      await runSt(st("t=" + ST.t + ",v0=deadbeef," + v1 + ",scheme=x,v2=zz")),
      "verifies",
    );
  });
  it("elements split at the first =: verifies", async () => {
    assert.equal(await runSt(st("t=" + ST.t + "," + v1 + ",note=a=b")), "verifies");
  });
  it("a second v1 may match: verifies", async () => {
    assert.equal(await runSt(st("t=" + ST.t + ",v1=" + "0".repeat(64) + "," + v1)), "verifies");
  });
  it("t=01614265330 is signed as received: verifies", async () => {
    assert.equal(await runSt(st("t=01614265330,v1=" + ST.hexT01)), "verifies");
  });
  it("t=1614265330 with the leading-zero MAC: mismatch", async () => {
    assert.equal(await runSt(st("t=" + ST.t + ",v1=" + ST.hexT01)), "mismatch");
  });
  it("the MAC under the key without whsec_: mismatch", async () => {
    assert.equal(await runSt(st("t=" + ST.t + ",v1=" + ST.hexNoPrefix)), "mismatch");
  });
  it("stale and future by 301 seconds", async () => {
    assert.equal(await runSt(st("t=" + ST.t + "," + v1), ST.now + 301n), "stale-timestamp");
    assert.equal(await runSt(st("t=" + ST.t + "," + v1), ST.now - 301n), "future-timestamp");
    assert.equal(await runSt(st("t=" + ST.t + "," + v1), ST.now + 300n), "verifies");
  });
  it("no Stripe-Signature field: missing-header", async () => {
    assert.equal(await runSt([]), "missing-header");
  });
  // Draft l.970-972: a field with no t, two t, or no v1 is malformed.
  it("two t elements: malformed-header", async () => {
    assert.equal(await runSt(st("t=" + ST.t + ",t=" + ST.t + "," + v1)), "malformed-header");
  });
  it("no v1 element: malformed-header", async () => {
    assert.equal(await runSt(st("t=" + ST.t)), "malformed-header");
    assert.equal(await runSt(st("t=" + ST.t + ",v0=deadbeef")), "malformed-header");
  });
  it("no t element: malformed-header, never a throw", async () => {
    assert.equal(await runSt(st(v1)), "malformed-header");
  });
  // Draft l.918-921: missing, then malformed, then stale; a stale t with no v1 is malformed.
  it("a stale t with no v1: malformed-header, not stale-timestamp", async () => {
    assert.equal(await runSt(st("t=" + ST.t), ST.now + 301n), "malformed-header");
    assert.equal(await runSt(st("t=" + ST.t), ST.now - 301n), "malformed-header");
  });
  it("the field on two lines: malformed-header", async () => {
    const v = "t=" + ST.t + "," + v1;
    assert.equal(
      await runSt([
        ["Stripe-Signature", v],
        ["Stripe-Signature", v],
      ]),
      "malformed-header",
    );
  });
});

describe("webhook schemes: grammar vectors, standard-webhooks", () => {
  it("a bare v1 entry: malformed-header", async () => {
    assert.equal(await runSw(sw("v1")), "malformed-header");
  });
  it("only an entry of another version: malformed-header", async () => {
    assert.equal(await runSw(sw("v2,abcd")), "malformed-header");
  });
  it("an empty entry between others is ignored: verifies", async () => {
    assert.equal(await runSw(sw("v2,xxxx  v1," + SW.sig + " v0,yyyy")), "verifies");
  });
  it("an unpadded v1: mismatch", async () => {
    assert.equal(await runSw(sw("v1," + SW.sig.replace(/=+$/, ""))), "mismatch");
  });
  it("a URL-safe v1: mismatch", async () => {
    assert.equal(await runSw(sw("v1," + SW.sig.replace("+", "-").replace("/", "_"))), "mismatch");
  });
  it("v1 of 31 and 33 bytes: mismatch", async () => {
    const real = Buffer.from(SW.sig, "base64");
    const short = real.subarray(0, 31).toString("base64");
    const long = Buffer.concat([real, Buffer.from([0])]).toString("base64");
    assert.equal(await runSw(sw("v1," + short)), "mismatch");
    assert.equal(await runSw(sw("v1," + long)), "mismatch");
  });
  it("only svix-* fields: missing-header", async () => {
    assert.equal(
      await runSw([
        ["svix-id", SW.id],
        ["svix-timestamp", SW.t],
        ["svix-signature", "v1," + SW.sig],
      ]),
      "missing-header",
    );
  });
  it("each webhook-* field missing: missing-header", async () => {
    for (const drop of ["webhook-id", "webhook-timestamp", "webhook-signature"]) {
      const p = sw("v1," + SW.sig).filter(([k]) => k !== drop);
      assert.equal(await runSw(p), "missing-header", drop);
    }
  });
  it("a non-numeric timestamp: malformed-header", async () => {
    assert.equal(await runSw(sw("v1," + SW.sig, SW.id, "12ab")), "malformed-header");
  });
  // Draft l.918-921: every missing field is reported before any malformed one.
  it("a malformed timestamp with the signature missing: missing-header", async () => {
    const p = sw("v1," + SW.sig, SW.id, "12ab").filter(([k]) => k !== "webhook-signature");
    assert.equal(await runSw(p), "missing-header");
  });
  // Draft l.986-987: a v1 in any form but the padded base64 of 32 bytes never matches; read as canonical,
  // as restactd's decoder does, so stray trailing bits are another form.
  it("a v1 with non-canonical trailing bits: mismatch", async () => {
    const odd = SW.sig.replace("E=", "F=");
    assert.notEqual(odd, SW.sig);
    assert.deepEqual(Buffer.from(odd, "base64"), Buffer.from(SW.sig, "base64"));
    assert.equal(await runSw(sw("v1," + odd)), "mismatch");
  });
  // Draft l.989-990: a key value that does not decode is handled as a key below the floor.
  it("a 16-byte key with non-canonical trailing bits: key-too-short", async () => {
    assert.equal(
      await runSw(sw("v1," + SW.sig), SW.now, "whsec_AQEBAQEBAQEBAQEBAQEBAR=="),
      "key-too-short",
    );
  });
  it("stale and future by 301 seconds", async () => {
    assert.equal(await runSw(sw("v1," + SW.sig), SW.now + 301n), "stale-timestamp");
    assert.equal(await runSw(sw("v1," + SW.sig), SW.now - 301n), "future-timestamp");
  });
  it("the signature field on two lines: malformed-header", async () => {
    assert.equal(
      await runSw([...sw("v1," + SW.sig), ["webhook-signature", "v1," + SW.sig]]),
      "malformed-header",
    );
  });
  it("the id on two lines: malformed-header", async () => {
    assert.equal(await runSw([...sw("v1," + SW.sig), ["webhook-id", SW.id]]), "malformed-header");
  });
  it("a different id changes the signed content: mismatch", async () => {
    assert.equal(await runSw(sw("v1," + SW.sig, SW.id + "x")), "mismatch");
  });
  it("the key whsec_!!!!not base64!!!!: key-too-short", async () => {
    assert.equal(
      await runSw(sw("v1," + SW.sig), SW.now, "whsec_!!!!not base64!!!!"),
      "key-too-short",
    );
  });
  it("a 16-byte key written without its padding: key-too-short", async () => {
    assert.equal(
      await runSw(sw("v1," + SW.sig), SW.now, "whsec_AQEBAQEBAQEBAQEBAQEBAQ"),
      "key-too-short",
    );
  });
});

describe("webhook schemes: key floor, every scheme", () => {
  const short = Buffer.alloc(15, 7);
  it("a 15-byte key with a signature computed under it: key-too-short", async () => {
    const k = short.toString("latin1");
    assert.equal(
      await check("github", gh("sha256=" + hex(hmac(short, GH.body))), GH.body, k, GH.now),
      "key-too-short",
    );
    assert.equal(
      await check(
        "stripe",
        st("t=" + ST.t + ",v1=" + hex(hmac(short, ST.t + "." + ST.body))),
        ST.body,
        k,
        ST.now,
      ),
      "key-too-short",
    );
    assert.equal(
      await check(
        "slack",
        sl(SL.t, "v0=" + hex(hmac(short, "v0:" + SL.t + ":" + SL.body))),
        SL.body,
        k,
        SL.now,
      ),
      "key-too-short",
    );
    const b64 = short.toString("base64");
    const sig = createHmac("sha256", short)
      .update(SW.id + "." + SW.t + "." + SW.body)
      .digest("base64");
    assert.equal(await runSw(sw("v1," + sig), SW.now, "whsec_" + b64), "key-too-short");
  });
  it("a 16-byte key is accepted", async () => {
    const k16 = Buffer.alloc(16, 7);
    const k = k16.toString("latin1");
    assert.equal(
      await check("github", gh("sha256=" + hex(hmac(k16, GH.body))), GH.body, k, GH.now),
      "verifies",
    );
  });
  it("KEY_FLOOR is 16", () => {
    assert.equal(KEY_FLOOR, 16);
  });
});

describe("webhook schemes: keyBytes", () => {
  it("github, slack and stripe use the stored value as UTF-8, stripe keeping whsec_", () => {
    assert.deepEqual(keyBytes("github", GH.key), enc.encode(GH.key));
    assert.deepEqual(keyBytes("slack", SL.key), enc.encode(SL.key));
    assert.deepEqual(keyBytes("stripe", ST.key), enc.encode(ST.key));
  });
  it("a multi-byte value is encoded as UTF-8", () => {
    assert.deepEqual(keyBytes("github", "kéy"), enc.encode("kéy"));
  });
  it("github and slack do not strip a whsec_ prefix", () => {
    assert.deepEqual(
      keyBytes("github", "whsec_abcdefghijklmnop"),
      enc.encode("whsec_abcdefghijklmnop"),
    );
    assert.deepEqual(
      keyBytes("slack", "whsec_abcdefghijklmnop"),
      enc.encode("whsec_abcdefghijklmnop"),
    );
  });
  it("standard-webhooks strips whsec_ and decodes padded base64", () => {
    assert.deepEqual(
      keyBytes("standard-webhooks", SW.key),
      new Uint8Array(Buffer.from("MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw", "base64")),
    );
  });
  it("standard-webhooks accepts the base64 alone", () => {
    assert.deepEqual(
      keyBytes("standard-webhooks", "MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw"),
      keyBytes("standard-webhooks", SW.key),
    );
  });
  it("standard-webhooks: padded 16 bytes decode, the unpadded form does not", () => {
    assert.equal(keyBytes("standard-webhooks", "whsec_AQEBAQEBAQEBAQEBAQEBAQ==")?.length, 16);
    assert.equal(keyBytes("standard-webhooks", "whsec_AQEBAQEBAQEBAQEBAQEBAQ"), undefined);
  });
  it("standard-webhooks: a value that does not decode is undefined", () => {
    assert.equal(keyBytes("standard-webhooks", "whsec_!!!!not base64!!!!"), undefined);
    assert.equal(keyBytes("standard-webhooks", "whsec_AQE-AQE_AQEBAQEBAQEBAQ=="), undefined);
  });
  it("standard-webhooks keys of 15 and 16 bytes report their length for the floor", () => {
    assert.equal(
      keyBytes("standard-webhooks", "whsec_" + Buffer.alloc(15, 1).toString("base64"))?.length,
      15,
    );
    assert.equal(
      keyBytes("standard-webhooks", "whsec_" + Buffer.alloc(16, 1).toString("base64"))?.length,
      16,
    );
  });
});

describe("webhook schemes: importKey and mac", () => {
  it("imports a raw, non-extractable key usable for sign only", async () => {
    const key = await importKey(enc.encode(GH.key));
    assert.equal(key.extractable, false);
    assert.deepEqual([...key.usages], ["sign"]);
    assert.equal(key.algorithm.name, "HMAC");
    await assert.rejects(crypto.subtle.exportKey("raw", key));
    await assert.rejects(crypto.subtle.verify("HMAC", key, new Uint8Array(32), new Uint8Array(1)));
  });
  it("zero-fills the bytes it was given", async () => {
    const bytes = enc.encode(GH.key);
    assert.ok(bytes.some((b) => b !== 0));
    await importKey(bytes);
    assert.ok(bytes.every((b) => b === 0));
  });
  it("the imported key still signs after the input is zeroed", async () => {
    const key = await importKey(enc.encode(GH.key));
    const out = await mac(key, enc.encode(GH.body));
    assert.equal(hex(out), GH.hex);
  });
  it("mac returns 32 bytes", async () => {
    const key = await importKey(enc.encode(GH.key));
    const out = await mac(key, new Uint8Array(0));
    assert.equal(out.length, 32);
  });
});

describe("webhook schemes: matches", () => {
  const m = hmac("k".repeat(16), "content");
  const mm = new Uint8Array(m);
  const flip = (i: number) => {
    const c = new Uint8Array(mm);
    c[i] = (c[i] ?? 0) ^ 0x01;
    return c;
  };
  it("an equal 32-byte candidate matches", () => {
    assert.equal(matches([new Uint8Array(mm)], mm), true);
  });
  it("no candidates, no match", () => {
    assert.equal(matches([], mm), false);
  });
  it("a one-bit difference at any byte does not match", () => {
    for (let i = 0; i < 32; i++) assert.equal(matches([flip(i)], mm), false, "byte " + i);
  });
  it("any one candidate may match", () => {
    assert.equal(matches([flip(0), new Uint8Array(mm), flip(31)], mm), true);
  });
  it("a 31-byte prefix never matches", () => {
    assert.equal(matches([mm.slice(0, 31)], mm), false);
  });
  it("a 33-byte extension never matches", () => {
    const c = new Uint8Array(33);
    c.set(mm);
    assert.equal(matches([c], mm), false);
  });
  it("an empty candidate never matches", () => {
    assert.equal(matches([new Uint8Array(0)], mm), false);
  });
});

describe("webhook schemes: replayScope", () => {
  const m1 = new Uint8Array(32).fill(1);
  const m2 = new Uint8Array(32).fill(2);
  it("is a 64-digit lowercase hex digest", async () => {
    assert.match(await replayScope("POST /hooks/{id}:recv", "/secrets/k", m1), /^[0-9a-f]{64}$/);
  });
  it("is deterministic", async () => {
    assert.equal(await replayScope("r", "p", m1), await replayScope("r", "p", m1));
  });
  it("differs per MAC", async () => {
    assert.notEqual(await replayScope("r", "p", m1), await replayScope("r", "p", m2));
  });
  it("differs per route and per reference", async () => {
    assert.notEqual(await replayScope("r1", "p", m1), await replayScope("r2", "p", m1));
    assert.notEqual(await replayScope("r", "p1", m1), await replayScope("r", "p2", m1));
  });
  it("length-prefixes its parts: a shifted boundary is another scope", async () => {
    assert.notEqual(await replayScope("a:b", "c", m1), await replayScope("a", "b:c", m1));
    assert.notEqual(await replayScope("ab", "c", m1), await replayScope("a", "bc", m1));
  });
  it("never carries the raw MAC", async () => {
    const s = await replayScope("r", "p", m1);
    assert.ok(!s.includes(hex(m1)));
  });
});

describe("webhook schemes: retainUntilMs", () => {
  const now = 1_700_000_000_000;
  const parsed = (scheme: Scheme, pairs: Pairs, clock: bigint) => {
    const r = parseFields(scheme, hdrs(pairs), clock);
    assert.equal(r.ok, true);
    if (!r.ok) throw new Error("unreachable");
    return r.parsed;
  };
  it("stripe: t + 360 s", () => {
    assert.equal(
      retainUntilMs(parsed("stripe", st("t=" + ST.t + ",v1=" + ST.hex), ST.now), now),
      1614265330 * 1000 + 360_000,
    );
  });
  it("slack: timestamp + 360 s", () => {
    assert.equal(
      retainUntilMs(parsed("slack", sl(SL.t, "v0=" + SL.hex), SL.now), now),
      1531420618 * 1000 + 360_000,
    );
  });
  it("standard-webhooks: timestamp + 360 s", () => {
    assert.equal(
      retainUntilMs(parsed("standard-webhooks", sw("v1," + SW.sig), SW.now), now),
      1614265330 * 1000 + 360_000,
    );
  });
  it("github: now + 72 h", () => {
    assert.equal(
      retainUntilMs(parsed("github", gh("sha256=" + GH.hex), GH.now), now),
      now + 72 * 3_600_000,
    );
  });
  it("a timestamp-scheme result does not depend on now", () => {
    const p = parsed("slack", sl(SL.t, "v0=" + SL.hex), SL.now);
    assert.equal(retainUntilMs(p, now), retainUntilMs(p, now + 5_000));
  });
});

// Registry vs restactd: a byte outside visible ASCII (space and tab aside) in any field of any scheme is malformed,
// so one delivery verifies on every server or on none.
describe("webhook schemes: bytes outside visible ASCII, stripe and standard-webhooks", () => {
  // NUL, CR and LF cannot be set in a Headers value at all.
  const outside = ["\x01", "\x1f", "\x7f", "\x80", "\xe9", "\xff"];
  const swSigned = (id: string) =>
    hmac(Buffer.from(SW.key.slice(6), "base64"), id + "." + SW.t + "." + SW.body).toString(
      "base64",
    );

  it("the control: a signed delivery under a plain id verifies", async () => {
    assert.equal(await runSw(sw("v1," + swSigned(SW.id))), "verifies");
  });

  it("webhook-id carrying one such byte is malformed-header, though its signature is valid", async () => {
    for (const bad of outside) {
      const id = "msg_" + bad + "x";
      assert.equal(
        await runSw(sw("v1," + swSigned(id), id)),
        "malformed-header",
        JSON.stringify(bad),
      );
    }
  });

  it("webhook-id at the edges of visible ASCII verifies", async () => {
    for (const id of ["!", "~", "msg_!~"]) {
      assert.equal(await runSw(sw("v1," + swSigned(id), id)), "verifies", JSON.stringify(id));
    }
  });

  it("webhook-signature carrying one such byte in an entry it would otherwise skip is malformed-header", async () => {
    for (const bad of outside) {
      const sig = "v2,ab" + bad + "cd v1," + SW.sig;
      assert.equal(await runSw(sw(sig)), "malformed-header", JSON.stringify(bad));
    }
  });

  it("webhook-timestamp carrying one such byte is malformed-header", async () => {
    for (const bad of outside) {
      assert.equal(
        await runSw(sw("v1," + SW.sig, SW.id, SW.t + bad)),
        "malformed-header",
        JSON.stringify(bad),
      );
    }
  });

  it("Stripe-Signature carrying one such byte in an element it would otherwise skip is malformed-header", async () => {
    for (const bad of outside) {
      const v = "t=" + ST.t + ",v1=" + ST.hex + ",v0=ab" + bad + "cd";
      assert.equal(await runSt(st(v)), "malformed-header", JSON.stringify(bad));
    }
  });

  it("Stripe-Signature with such a byte in a v1 value is malformed-header, not mismatch", async () => {
    for (const bad of outside) {
      const v = "t=" + ST.t + ",v1=" + ST.hex.slice(0, 20) + bad + ST.hex.slice(21);
      assert.equal(await runSt(st(v)), "malformed-header", JSON.stringify(bad));
    }
  });

  it("space and tab inside webhook-id verify, with a valid MAC", async () => {
    for (const id of ["msg 1", "msg\t1"]) {
      assert.equal(await runSw(sw("v1," + swSigned(id), id)), "verifies", JSON.stringify(id));
    }
  });

  it("a tab inside an ignored webhook-signature entry verifies", async () => {
    assert.equal(await runSw(sw("v2,a\tb v1," + SW.sig)), "verifies");
  });

  it("a space or tab inside an ignored Stripe-Signature element verifies", async () => {
    for (const sep of [" ", "\t"]) {
      const v = "t=" + ST.t + ",v1=" + ST.hex + ",v0=a" + sep + "b";
      assert.equal(await runSt(st(v)), "verifies", JSON.stringify(sep));
    }
  });

  it("an empty webhook-id is malformed-header, though a MAC over the empty id is valid", async () => {
    assert.equal(await runSw(sw("v1," + swSigned(""), "")), "malformed-header");
  });

  it("an empty webhook-id with the signature missing is still missing-header", async () => {
    const p = sw("v1," + SW.sig, "").filter(([k]) => k !== "webhook-signature");
    assert.equal(await runSw(p), "missing-header");
  });
});
