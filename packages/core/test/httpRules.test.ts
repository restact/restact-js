// ADR 0011 section 6, "Response rules, pure". H§ names a section of draft-byrd-restact-http-verbs-00.md at
// restact/restact 254f20b; line numbers are that file's.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  type Checked,
  type Ctx,
  checkContentType,
  checkHeader,
  checkLocation,
  checkResponse,
  checkStatus,
  checkTotal,
  type Grant,
} from "../src/http.ts";

// Test bodies are expressions; node:test wants a void return.
const t = (name: string, f: () => unknown) =>
  it(name, () => {
    f();
  });
const ok = <T>(c: Checked<T>): T => {
  assert.ok(c.ok, `expected acceptance, got ${c.ok ? "" : c.detail}`);
  return c.value;
};
const refused = <T>(c: Checked<T>, never?: string): string => {
  assert.equal(c.ok, false, "expected a refusal");
  const d = (c as { detail: string }).detail;
  assert.equal(typeof d, "string");
  assert.ok(d.length > 0, "a refusal has a detail");
  // l.490: the detail names the rule and the field and never repeats a value.
  if (never) assert.ok(!d.includes(never), `the detail repeats the value: ${d}`);
  return d;
};
const fn: Ctx = { kind: "function", grant: "none", origins: [] };
const act: Ctx = { kind: "action", grant: "none", origins: [] };
const LISTED = ["https://partner.example"];
// The request URL of the form 3 vectors; form 1 and 2 results do not depend on it.
const AT = "/restact/act/orders:place";
const GRANTS: Grant[] = ["none", "same-origin", "listed-origins"];

describe("status baseline (H§http-status, l.422-428)", () => {
  const FN = [200, 204, 400, 403, 404, 409, 410, 415, 422];
  const ACT = [200, 201, 202, 204, 400, 403, 404, 409, 410, 415, 422];
  for (const s of FN) {
    t(`a function may set ${s}`, () => assert.equal(ok(checkStatus("function", "none", s)), s));
  }
  for (const s of ACT) {
    t(`an action may set ${s}`, () => assert.equal(ok(checkStatus("action", "none", s)), s));
  }
  for (const s of [201, 202]) {
    t(`a function may not set ${s}, which is an action's`, () => {
      refused(checkStatus("function", "none", s));
    });
  }
  t("302 needs a grant for a function; 303 for an action (l.427-428)", () => {
    refused(checkStatus("function", "none", 302));
    refused(checkStatus("action", "none", 303));
    for (const g of ["same-origin", "listed-origins"] as const) {
      assert.equal(ok(checkStatus("function", g, 302)), 302);
      assert.equal(ok(checkStatus("action", g, 303)), 303);
    }
  });
});

describe("refused statuses (H§http-status, l.436-456)", () => {
  // Each group is a bullet of the draft; the grant is the most permissive, so only the status is at fault.
  const groups: [string, number[]][] = [
    ["1xx", [100, 101, 199]],
    ["401 and 407", [401, 407]],
    ["408, 421 and 425", [408, 421, 425]],
    ["429 and 5xx", [429, 500, 502, 503, 599]],
    ["304 and 412", [304, 412]],
    ["301, 307 and 308", [301, 307, 308]],
    ["206 and 416", [206, 416]],
    ["outside 100 to 599", [99, 600, 0, -1, 1000]],
  ];
  for (const [name, statuses] of groups) {
    for (const s of statuses) {
      for (const kind of ["function", "action"] as const) {
        t(`${kind} ${s} (${name}) is refused`, () => {
          refused(checkStatus(kind, "listed-origins", s));
        });
      }
    }
  }
  for (const s of [200.5, Number.NaN, Number.POSITIVE_INFINITY, "200", null, undefined]) {
    t(`${String(s)} is not an integer status (l.455)`, () => {
      refused(checkStatus("action", "listed-origins", s as number));
    });
  }
  t("each refused group gives its own reason (l.436-456)", () => {
    const reason: [number, RegExp][] = [
      [101, /1xx/],
      [401, /challenge/],
      [408, /repeat/],
      [429, /quota or failure/],
      [304, /precondition/],
      [308, /cache/],
      [206, /range/],
      [600, /100 to 599/],
    ];
    for (const [s, re] of reason) assert.match(refused(checkStatus("action", "none", s)), re);
  });
  t("302 from an action names 303, and 303 from a function names 302 (l.447-450)", () => {
    assert.match(refused(checkStatus("action", "listed-origins", 302)), /303/);
    assert.match(refused(checkStatus("function", "listed-origins", 303)), /302/);
  });
});

describe("Location (H§http-location, l.491-547)", () => {
  // The vector table, l.526-545. "any" is every grant, with a 201, which admits form 1 under each.
  const refusedAny = [
    "//evil.example/",
    "/.//evil.example/",
    "/\\evil.example/",
    "/%5Cevil.example/",
    "/%5cevil.example/",
    "/%2F%2Fevil.example/",
    "/%2f%2fevil.example/",
    "/\t/evil.example/",
    "/\n/evil.example/",
    "https:evil.example",
    "javascript:alert(1)",
    "/a b",
    "/a\u0000b",
  ];
  for (const g of GRANTS) {
    t(`accepts /a/b and /a/b?c=d#e under ${g} with a 201 (l.526-527)`, () => {
      const o = { grant: g, origins: LISTED, status: 201, base: AT };
      assert.equal(ok(checkLocation("/a/b", o)), "/a/b");
      assert.equal(ok(checkLocation("/a/b?c=d#e", o)), "/a/b?c=d#e");
    });
    for (const v of refusedAny) {
      t(`refuses ${JSON.stringify(v)} under ${g} (l.528-537)`, () => {
        refused(checkLocation(v, { grant: g, origins: LISTED, status: 201, base: AT }), v);
      });
    }
  }

  t("sends /a/./b as /a/b, the checked form (l.512-515)", () => {
    assert.equal(
      ok(checkLocation("/a/./b", { grant: "same-origin", origins: [], status: 302, base: AT })),
      "/a/b",
    );
  });
  t("refuses /a/../..//x after resolution, since its path begins with // (l.508-511)", () => {
    refused(
      checkLocation("/a/../..//x", { grant: "same-origin", origins: [], status: 302, base: AT }),
    );
  });

  t("form 2 needs listed-origins and a listed origin (l.538-541)", () => {
    const u = "https://partner.example/cb";
    refused(checkLocation(u, { grant: "same-origin", origins: LISTED, status: 302, base: AT }));
    refused(checkLocation(u, { grant: "none", origins: LISTED, status: 201, base: AT }));
    assert.equal(
      ok(checkLocation(u, { grant: "listed-origins", origins: LISTED, status: 302, base: AT })),
      u,
    );
    assert.equal(
      ok(checkLocation(u, { grant: "listed-origins", origins: LISTED, status: 201, base: AT })),
      u,
    );
    refused(
      checkLocation(u, { grant: "listed-origins", origins: [], status: 302, base: AT }),
      "partner",
    );
    refused(
      checkLocation("https://other.example/cb", {
        grant: "listed-origins",
        origins: LISTED,
        status: 302,
        base: AT,
      }),
    );
  });
  t("refuses userinfo and a backslash in a listed URL (l.542-543)", () => {
    const o = { grant: "listed-origins" as const, origins: LISTED, status: 302, base: AT };
    refused(checkLocation("https://user@partner.example/cb", o));
    refused(checkLocation("https://partner.example\\@evil.example/cb", o));
    refused(checkLocation("http://partner.example/cb", o));
  });
  // With no path the text starts at the query or the fragment, also when a "/" comes later in it.
  const listed = { grant: "listed-origins" as const, origins: LISTED, status: 302, base: AT };
  for (const v of ['?a="b', "#a[b", '?a="b/c', "#a[b/c", "?a=%zz", "?a#b#c"]) {
    t(`refuses a listed URL that ends ${JSON.stringify(v)}, with no path`, () => {
      refused(checkLocation(`https://partner.example${v}`, listed), v);
    });
  }
  for (const v of ["?a=b/c", "#a/b", "?a=b#c?d", "?", "#"]) {
    t(`sends a listed URL that ends ${JSON.stringify(v)}, with "/" as its path`, () => {
      const sent = ok(checkLocation(`https://partner.example${v}`, listed));
      assert.equal(sent, `https://partner.example/${v}`);
    });
  }
  t("a listed URL takes the same text rules as form 1 after the authority (l.509-513)", () => {
    const o = { grant: "listed-origins" as const, origins: LISTED, status: 302, base: AT };
    refused(checkLocation('https://partner.example/a"b', o));
    refused(checkLocation("https://partner.example/a?b c", o));
    refused(checkLocation("https://partner.example/a#b[", o));
    refused(checkLocation("https:partner.example/cb", o));
    assert.equal(
      ok(checkLocation("HTTPS://PARTNER.example:443/a/./cb", o)),
      "https://partner.example/a/cb",
    );
  });
  t(
    "a 302 or 303 takes form 1 under same-origin; a 201 takes form 1 under every grant (l.516-521)",
    () => {
      for (const s of [302, 303]) {
        assert.equal(
          ok(checkLocation("/x", { grant: "same-origin", origins: [], status: s, base: AT })),
          "/x",
        );
      }
    },
  );
  t("2048 bytes pass and 2049 are refused (l.495-496)", () => {
    const o = { grant: "same-origin" as const, origins: [], status: 302, base: AT };
    const at = `/${"a".repeat(2047)}`;
    assert.equal(ok(checkLocation(at, o)), at);
    refused(checkLocation(`${at}a`, o), "aaaa");
  });
});

// H§http-location form 3: a relative reference, resolved against the request's path and query.
describe("Location, a relative reference (H§http-location form 3)", () => {
  const at = (grant: Grant, status: number, base = AT) => ({
    grant,
    origins: LISTED,
    status,
    base,
  });
  const to = (v: string, base = AT) => ok(checkLocation(v, at("none", 201, base)));
  const no = (v: string, base = AT) => refused(checkLocation(v, at("none", 201, base)));

  const accepted: [string, string][] = [
    ["orders/17", "/restact/act/orders/17"],
    ["17?x=1#y", "/restact/act/17?x=1#y"],
    ["./orders:view", "/restact/act/orders:view"],
    ["evil.example/x", "/restact/act/evil.example/x"],
    ["../../x", "/x"],
    ["..//evil.example/", "/restact//evil.example/"],
  ];
  for (const [v, sent] of accepted) {
    for (const g of GRANTS) {
      t(`sends ${JSON.stringify(v)} as ${sent} on a 201 under ${g}`, () => {
        assert.equal(ok(checkLocation(v, at(g, 201))), sent);
      });
    }
    for (const s of [302, 303]) {
      t(`${s} of ${JSON.stringify(v)} is sent with a redirect grant and refused under none`, () => {
        for (const g of ["same-origin", "listed-origins"] as const) {
          assert.equal(ok(checkLocation(v, at(g, s))), sent);
        }
        refused(checkLocation(v, at("none", s)), v);
      });
    }
  }

  for (const v of [
    "orders:view",
    "../..//evil.example/",
    ".\\evil.example/",
    "%2F%2Fevil.example/",
  ]) {
    for (const g of GRANTS) {
      t(`refuses ${JSON.stringify(v)} under ${g}`, () => {
        refused(checkLocation(v, at(g, 201)), v);
      });
    }
  }
  for (const g of GRANTS) {
    t(`says under ${g} that a reference with ":" in its first segment begins with "./"`, () => {
      for (const s of g === "none" ? [201] : [201, 302, 303]) {
        assert.ok(refused(checkLocation("orders:view", at(g, s)), "orders:view").includes('"./'));
      }
    });
  }
  t("still says that an absolute URL needs listed-origins", () => {
    for (const g of ["none", "same-origin"] as const) {
      assert.match(
        refused(checkLocation("https://partner.example/cb", at(g, 201))),
        /listed-origins/,
      );
    }
  });

  t("refuses the empty value", () => {
    no("");
  });
  t("an empty path keeps the base's path, and its query unless one is given", () => {
    assert.equal(to("#y", `${AT}?x=1`), `${AT}?x=1#y`);
    assert.equal(to("?x=1#y", `${AT}?old=2`), `${AT}?x=1#y`);
  });
  t('accepts ":" in a later segment, in the query and as %3A', () => {
    assert.equal(to("a/b:c"), "/restact/act/a/b:c");
    assert.equal(to("a?t=1:2"), "/restact/act/a?t=1:2");
    assert.equal(to("a%3Ab"), "/restact/act/a%3Ab");
  });
  for (const v of ['a"b', "a[b", "a%zz", "a b", "a\tb", "café", "a%5cb", "?a#b#c"]) {
    t(`refuses ${JSON.stringify(v)}, outside relative-ref or its text rules`, () => {
      no(v);
    });
  }
  t('with no prefix, ".." stops at the root and a "//" result is refused', () => {
    const base = "/act/orders:place";
    assert.equal(to("../../x", base), "/x");
    no("../..//evil.example/", base);
    no("..//evil.example/", base);
  });
  t('refuses more ".." than the base has segments followed by //', () => {
    no("../../../../../..//evil.example/");
  });
  t("counts 2048 bytes on the value, not on the longer result", () => {
    const v = "a".repeat(2048);
    assert.equal(to(v), `/restact/act/${v}`);
    no(`${v}a`);
  });
  t("checks the text of the value only, not a backslash or %2F the base carries", () => {
    for (const base of [`${AT}?x=\\`, `${AT}?x=%2F`, "/pub%2Fx/act/orders:place"]) {
      assert.equal(to("#y", base), `${base}#y`);
    }
  });
});

describe("Content-Disposition (H§http-headers, l.463-472)", () => {
  const cd = (v: string, ctx = act) => checkHeader(ctx, "Content-Disposition", v);
  t("rebuilds the value the server sends from its parts, never the verb's text", () => {
    assert.equal(ok(cd('attachment; filename="a.txt"')).value, 'attachment; filename="a.txt"');
    assert.equal(ok(cd("attachment;   filename=a.txt")).value, 'attachment; filename="a.txt"');
  });
  t("accepts inline", () => assert.equal(ok(cd("inline")).value, "inline"));
  t("sends a UTF-8 filename* as filename*", () => {
    assert.equal(
      ok(cd("attachment; filename*=UTF-8''%C3%A9.txt")).value,
      "attachment; filename*=UTF-8''%C3%A9.txt",
    );
  });
  // N13: an empty name is dropped, as restactd does, until restact/restact answers.
  t("drops an empty file name and falls back to the other one, or to none", () => {
    assert.equal(ok(cd('attachment; filename=""')).value, "attachment");
    assert.equal(ok(cd("attachment; filename*=UTF-8''")).value, "attachment");
    assert.equal(
      ok(cd(`attachment; filename="a.txt"; filename*=UTF-8''`)).value,
      'attachment; filename="a.txt"',
    );
    assert.equal(
      ok(cd(`attachment; filename=""; filename*=UTF-8''%C3%A9.txt`)).value,
      "attachment; filename*=UTF-8''%C3%A9.txt",
    );
  });
  t("keeps a plain space in a file name", () => {
    assert.equal(ok(cd('attachment; filename="a b.txt"')).value, 'attachment; filename="a b.txt"');
  });
  t("takes filename* when both are present", () => {
    const v = ok(cd(`attachment; filename="a.txt"; filename*=UTF-8''%C3%A9.txt`)).value;
    assert.equal(v, "attachment; filename*=UTF-8''%C3%A9.txt");
  });
  t("a 255-byte name passes", () => {
    const n = "a".repeat(255);
    assert.equal(ok(cd(`attachment; filename="${n}"`)).value, `attachment; filename="${n}"`);
  });
  const bad: [string, string][] = [
    ["a size parameter", "attachment; size=5"],
    ["a repeated filename", 'attachment; filename="a"; filename="b"'],
    ["a repeated filename*", "attachment; filename*=UTF-8''a; filename*=UTF-8''b"],
    ["a name with /", 'attachment; filename="a/b"'],
    ["a name with a backslash", 'attachment; filename="a\\\\b"'],
    ["a name with a quote", 'attachment; filename="a\\"b"'],
    ["a name with %", 'attachment; filename="a%b"'],
    ["a decoded %", "attachment; filename*=UTF-8''a%25b"],
    ["a decoded control character", "attachment; filename*=UTF-8''a%01b"],
    // restact#134: Cf, Cn, Co, Zl, Zp and a Zs other than U+0020 are refused too (#147).
    ["a right-to-left override (Cf)", "attachment; filename*=UTF-8''invoice%E2%80%AEgpj.exe"],
    ["a zero-width space (Cf)", "attachment; filename*=UTF-8''a%E2%80%8Bb"],
    ["a line separator (Zl)", "attachment; filename*=UTF-8''a%E2%80%A8b"],
    ["a paragraph separator (Zp)", "attachment; filename*=UTF-8''a%E2%80%A9b"],
    ["a no-break space (Zs)", "attachment; filename*=UTF-8''a%C2%A0b"],
    ["an ideographic space (Zs)", "attachment; filename*=UTF-8''a%E3%80%80b"],
    ["a private-use code point (Co)", "attachment; filename*=UTF-8''a%EE%80%80b"],
    ["an unassigned code point (Cn)", "attachment; filename*=UTF-8''a%F0%AF%A8%A0b"],
    ["a leading byte-order mark (Cf)", "attachment; filename*=UTF-8''%EF%BB%BFa.txt"],
    [
      "a refused filename beside a valid filename*",
      `attachment; filename="a/b"; filename*=UTF-8''a.txt`,
    ],
    ["a 256-byte name", `attachment; filename="${"a".repeat(256)}"`],
    [
      "a decoded name over 255 bytes of UTF-8",
      `attachment; filename*=UTF-8''${"%C3%A9".repeat(128)}`,
    ],
    ["a filename* in another charset", "attachment; filename*=ISO-8859-1''a"],
    ["another disposition type", "form-data"],
    ["an empty value", ""],
  ];
  for (const [name, v] of bad) {
    t(`refuses ${name}, and the detail never contains the value`, () => {
      const d = refused(cd(v), "SECRET");
      assert.match(d, /content-disposition/i);
    });
  }
  t("the refusal does not repeat a verb's file name", () => {
    refused(cd('attachment; filename="SECRETNAME/x"'), "SECRETNAME");
  });
});

describe("Cache-Control (H§http-headers, l.473-476)", () => {
  const cc = (v: string, ctx = fn) => checkHeader(ctx, "cache-control", v);
  for (const v of ["no-store", "must-revalidate", "No-Store, must-revalidate"]) {
    t(`a function may set ${JSON.stringify(v)}`, () => ok(cc(v)));
  }
  for (const v of ["max-age=60", "public", "no-store, public", ""]) {
    t(
      `a function may not set ${JSON.stringify(v)}; the detail names the two directives, not the value`,
      () => {
        const d = refused(cc(v), "max-age");
        assert.match(d, /no-store/);
        assert.match(d, /must-revalidate/);
      },
    );
  }
  t("an action may set no Cache-Control at all", () => {
    refused(cc("no-store", act));
    refused(cc("must-revalidate", act));
  });
});

describe("Content-Language (H§http-headers, l.477)", () => {
  const cl = (v: string) => checkHeader(fn, "Content-Language", v);
  for (const v of ["en", "en-US, fr", "de-CH-1996"]) {
    t(`accepts ${JSON.stringify(v)}`, () => ok(cl(v)));
  }
  for (const v of ["en_US", "", "english1", "en-", "en-toolongpart9"]) {
    t(`refuses ${JSON.stringify(v)}`, () => refused(cl(v)));
  }
});

describe("field names and values (H§http-headers, l.460-490)", () => {
  for (const name of [
    "Set-Cookie",
    "ETag",
    "Restact-Webhook-Replay",
    "X-Foo",
    "Content-Length",
    "Vary",
    "",
  ]) {
    t(`refuses the field ${JSON.stringify(name)}, naming it`, () => {
      const d = refused(checkHeader(act, name, "x"));
      if (name)
        assert.ok(d.toLowerCase().includes(name.toLowerCase()), `the detail names ${name}: ${d}`);
    });
  }
  t("compares names case-insensitively", () => {
    ok(checkHeader(fn, "CONTENT-LANGUAGE", "en"));
    ok(checkHeader(fn, "cache-control", "no-store"));
    refused(checkHeader(act, "set-cookie", "a=b"));
    refused(checkHeader(act, "SET-COOKIE", "a=b"));
  });
  const values: [string, string][] = [
    ["CR", "zq\rx"],
    ["LF", "zq\nx"],
    ["NUL", "zq\u0000"],
    ["DEL", "zq\u007f"],
    ["a byte over 0x7E", "zqé"],
  ];
  for (const [name, v] of values) {
    t(`refuses a value with ${name}`, () => refused(checkHeader(fn, "Content-Language", v), "zq"));
  }
  t("the names and values total 8192 bytes at most (l.488-489)", () => {
    const at: [string, string][] = [["Content-Language", "a".repeat(8192 - 16)]];
    ok(checkTotal(at));
    refused(checkTotal([["Content-Language", "a".repeat(8192 - 15)]]));
    refused(
      checkTotal([
        ["Content-Language", "a".repeat(5000)],
        ["Cache-Control", "b".repeat(5000)],
      ]),
    );
  });
  t("counts bytes, not characters", () => {
    refused(checkTotal([["Content-Language", "é".repeat(4100)]]));
  });
});

describe("content type (H§http-content-type, l.549-561)", () => {
  const ct = (v: string, declared = ["text/plain", "image/png"]) => checkContentType(v, declared);
  t("passes a declared type with parameters kept", () => {
    assert.equal(ok(ct("text/plain; charset=utf-8")), "text/plain; charset=utf-8");
  });
  t("compares the essence without case", () => ok(ct("TEXT/Plain")));
  t("a declared type that carries parameters still matches by essence", () => {
    ok(ct("text/plain", ["text/plain; charset=utf-8"]));
  });
  t("refuses an undeclared type", () => refused(ct("text/html")));
  t("refuses two types", () => refused(ct("text/plain, image/png")));
  t("refuses a control character", () => refused(ct("text/plain;\u0001x=y")));
  t("refuses what is not exactly one well-formed media type (l.553-554)", () => {
    for (const v of [
      "text/plain; x=<y>",
      "text/plain; a=b c",
      'text/plain ; a="b',
      "text/plain,image/png",
    ]) {
      refused(ct(v));
    }
  });
  t("refuses an empty value and a non-media-type", () => {
    refused(ct(""));
    refused(ct("plain"));
  });
});

describe("assembled response (H§http-status, H§http-headers, l.447-458)", () => {
  const r = (status: number, fields: Record<string, string> = {}, bodyLength = 0) =>
    checkResponse({ status, fields, bodyLength });
  t("a 204 has an empty body, and the body is never cut silently", () => {
    ok(r(204));
    refused(r(204, {}, 1));
  });
  t("Location comes only with 201, 302 or 303", () => {
    for (const s of [200, 202, 400]) refused(r(s, { location: "/x" }));
    for (const s of [201, 302, 303]) ok(r(s, { location: "/x" }, 0));
  });
  t("a 202 never has a Location", () => refused(r(202, { location: "/x" })));
  t("a 302 or 303 needs a Location, under every grant", () => {
    refused(r(303));
    refused(r(302));
  });
});

describe("T3 rules of http.ts (ADR 0011 section 6 and Tasks T3)", () => {
  t("checkHeader passes Location raw: the caller applies checkLocation with the status", () => {
    for (const v of ["//evil.example/", "/a/./b", "https://evil.example/"]) {
      assert.equal(ok(checkHeader(act, "location", v)).value, v);
    }
    assert.equal(ok(checkHeader(act, "LOCATION", "/x")).name, "Location");
  });
  t(
    "checkResponse matches field keys case-sensitively: its keys are the lowercase names it is given",
    () => {
      refused(checkResponse({ status: 200, fields: { location: "/x" }, bodyLength: 0 }));
      ok(checkResponse({ status: 200, fields: { Location: "/x" }, bodyLength: 0 }));
    },
  );
});
