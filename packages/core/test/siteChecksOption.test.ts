// ADR 0049 section 1: the siteChecks option is read once, checked, and frozen. Each refusal is a TypeError from
// createCore that names the entry's index and member, so a registration that would cover nothing never starts.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { composeRig, fn } from "./compose.helpers.ts";
import { rig, snapshot } from "./dataPlane.helpers.ts";
import { BASE, DISCOVERY } from "./helpers.ts";
import { ANSWER, atRoute, checkedRig, PICK, SKIP, SKIP_HTTP, under } from "./siteChecks.helpers.ts";

const yes = () => true;
const nothing = () => null;
const good = () => under("/", yes, SKIP_HTTP);
const NOT_YET = /not (yet )?(available|supported)( yet)?/i;

// The faulty entry is the second one, so a message that names an index names 1 and not a default 0.
function refused(bad: unknown, names: RegExp[], httpVerbs = false) {
  const siteChecks = [good(), bad];
  assert.throws(
    () => (httpVerbs ? composeRig({ siteChecks, httpVerbs: {} }) : rig({ siteChecks })),
    (e: unknown) => {
      assert.ok(e instanceof TypeError, `a TypeError, got ${String(e)}`);
      assert.match(e.message, /\b1\b/, `names the entry's index: ${e.message}`);
      for (const n of names) assert.match(e.message, n);
      return true;
    },
    JSON.stringify(bad) ?? String(bad),
  );
}

describe("siteChecks: construction refusals (ADR 0049 section 1)", () => {
  it("O1: an option that is not an array", () => {
    for (const siteChecks of [{}, "x", null]) {
      assert.throws(
        () => rig({ siteChecks }),
        (e: unknown) => e instanceof TypeError && e.message.includes("siteChecks"),
        String(siteChecks),
      );
    }
  });

  it("O1: an entry that is not a plain object", () => {
    class Row {
      under = "/";
      check = yes;
      skip = SKIP;
    }
    for (const e of [null, [], new Row()]) refused(e, [/siteChecks/]);
  });

  it("O2: an unknown member", () => {
    refused({ ...good(), revision: "1" }, [/revision/]);
    refused({ ...good(), chek: yes }, [/chek/]);
  });

  it("O2: no scope, or both", () => {
    refused({ check: yes, skip: SKIP }, [/route|under|scope/]);
    refused({ route: PICK, under: "club", check: yes, skip: SKIP }, [/route|under|scope/]);
  });

  it("O2: no hook, two hooks, or a hook that is not a function", () => {
    refused({ under: "club", skip: SKIP }, [/check|prepare|hook/]);
    // both hooks or "hook" must be named, since "check" alone would not say what is wrong
    refused({ route: PICK, check: yes, prepare: nothing }, [/hook|check.*prepare|prepare.*check/i]);
    refused({ under: "club", check: true, skip: SKIP }, [/check/]);
    refused({ route: PICK, prepare: {} }, [/prepare/]);
  });

  it("O3: prepare with under, or with skip", () => {
    refused({ under: "club", prepare: nothing }, [/prepare|under/]);
    refused({ route: PICK, prepare: nothing, skip: [] }, [/skip/]);
  });

  it("O3: filter is not available yet", () => {
    refused({ under: "club", filter: yes }, [/filter/, NOT_YET]);
  });

  it("O3: an async check starts", () => {
    rig({ siteChecks: [under("club", async () => true)] });
  });

  it("O4: a route that is no concrete verb route", () => {
    const long = `${"a".repeat(1025)}:x`;
    for (const route of ["club", "club:", "club//x:pick", "a/{id}:pick", "a/*:pick"]) {
      refused({ route, check: yes, skip: SKIP }, [/route/]);
    }
    for (const route of ["@x:pick", "a:onPlay", 5, long]) {
      refused({ route, check: yes, skip: SKIP }, [/route/]);
    }
  });

  it("O5: an under path that is neither / nor an object path", () => {
    for (const path of ["", "club/", "a//b", "a/../b", "a/{id}", "a/*", "@x", "club:pick", 5]) {
      refused({ under: path, check: yes, skip: SKIP }, [/under/]);
    }
  });

  // A request path is decoded before the lookup, so an escaped scope would start and cover nothing.
  it("O4: a route with a percent escape", () => {
    for (const route of ["club%2Frules:pick", "club/rules:pi%63k", "club/%72ules:pick"]) {
      refused({ route, check: yes, skip: SKIP }, [/route/]);
    }
  });

  it("O5: an under path with a percent escape", () => {
    for (const path of ["club%2Frules", "club%2frules", "club/%72ules"]) {
      refused({ under: path, check: yes, skip: SKIP }, [/under/]);
    }
  });

  // None of these can be in a request path, so the registration would start and cover nothing.
  const UNREACHABLE = [
    "club/ru\u{1}les",
    "club/ru\nles",
    "club/ru\u{7f}les",
    "club/ru\u{85}les",
    "club\\rules",
    "club?x",
    "club#x",
    " club/rules",
    "club/rules ",
    "club /rules",
    "club/ rules",
  ];

  it("O5: an under path no request can name", () => {
    for (const path of UNREACHABLE) refused({ under: path, check: yes, skip: SKIP }, [/under/]);
  });

  it("O4: a route no request can name", () => {
    for (const path of UNREACHABLE) {
      refused({ route: `${path}:pick`, check: yes, skip: SKIP }, [/route/]);
    }
  });

  // Pasted text can carry one unseen, and the rule would then cover another address than the one it shows.
  const INVISIBLE: [string, string, string][] = [
    ["a zero-width space inside", "cl\u{200b}ub", "U+200B"],
    ["a zero-width space at the end", "club\u{200b}", "U+200B"],
    ["a byte order mark at the start", "\u{feff}club", "U+FEFF"],
    ["a no-break space at the end", "club\u{a0}", "U+00A0"],
    ["a no-break space inside", "the\u{a0}club", "U+00A0"],
    ["a line separator", "cl\u{2028}ub", "U+2028"],
    ["a right-to-left override", "cl\u{202e}ub", "U+202E"],
    ["a soft hyphen", "cl\u{ad}ub", "U+00AD"],
    ["a tag character", "club\u{e0041}", "U+E0041"],
    ["a tab", "cl\tub", "U+0009"],
    ["a Hangul filler", "cl\u{3164}ub", "U+3164"],
    ["an interlinear annotation mark", "cl\u{fff9}ub", "U+FFF9"],
    ["a combining grapheme joiner", "cl\u{34f}ub", "U+034F"],
  ];
  for (const [label, path, point] of INVISIBLE) {
    it(`${label} is refused in either scope, and the message names it`, () => {
      const says = new RegExp(`invisible character, U.${point.slice(2)}$`);
      refused({ under: path, check: yes }, [/\bunder\b/, says]);
      refused({ under: `x/${path}/y`, check: yes }, [/\bunder\b/, says]);
      refused({ route: `${path}:pick`, check: yes }, [/\broute\b/, says]);
      refused({ route: `${path}:pick`, prepare: nothing }, [/\broute\b/, says]);
    });
  }

  it("control: visible letters outside ASCII, and an emoji with its variation selector, are part of the name", () => {
    for (const path of ["clüb/棋", "club/\u{2764}\u{fe0f}"]) {
      rig({ siteChecks: [under(path, yes), atRoute(`${path}:pick`, yes)] });
    }
  });

  it("control: a space inside a segment is part of the name", () => {
    rig({ siteChecks: [under("club/the rules", yes), atRoute("club/the rules:pick", yes)] });
  });

  it("O6: skip that is not a list of known kinds", () => {
    for (const skip of ["objects", ["functions"], ["object"]]) {
      // the needed names are there too, so only the bad value can refuse it
      const full = Array.isArray(skip) ? [...SKIP, ...skip] : skip;
      refused({ under: "club", check: yes, skip: full }, [/skip/]);
    }
  });

  it("O7: two prepare hooks on one route, however it is spelled", () => {
    const at = (route: string) => ({ route, prepare: nothing });
    assert.throws(
      () => rig({ siteChecks: [at("club/rules:plan"), at("/club/rules/:plan")] }),
      (e: unknown) => e instanceof TypeError && /\b1\b/.test(e.message) && /route/.test(e.message),
    );
  });

  it("O7: two checks on one scope are accepted", () => {
    rig({
      siteChecks: [atRoute(PICK, yes), atRoute(PICK, yes), under("club", yes), under("club", yes)],
    });
  });

  it("O8: prepare on a :get route starts", () => {
    rig({ siteChecks: [{ route: "club:get", prepare: nothing }] });
  });

  describe("O9 (C1): no kind the server serves has to be named in skip", () => {
    const cases: [string, object, boolean][] = [
      ["under /", { under: "/" }, false],
      ["under / with httpVerbs", { under: "/" }, true],
      ["a route", { route: "x:pick" }, false],
      ["a route with httpVerbs", { route: "x:pick" }, true],
      ["a :get route", { route: "x:get" }, false],
    ];
    const KINDS = ["errors", "objects", "listings", "responses", "actions", "events"];
    for (const [label, scope, http] of cases) {
      it(`${label}: starts without skip, with an empty one and with every name`, () => {
        for (const skip of [undefined, [], KINDS]) {
          const siteChecks = [{ ...scope, check: yes, ...(skip ? { skip } : {}) }];
          if (http) composeRig({ siteChecks, httpVerbs: {} });
          else rig({ siteChecks });
        }
      });
    }
  });
});

describe("siteChecks: the option is read once (ADR 0049 section 1)", () => {
  it("O10: each getter is read once, and later changes change nothing", async () => {
    const reads = new Map<string, number>();
    const asked: string[] = [];
    const entry = (name: string, values: Record<string, unknown>) => {
      const o = {};
      for (const k of Object.keys(values)) {
        Object.defineProperty(o, k, {
          enumerable: true,
          get() {
            const key = `${name}.${k}`;
            reads.set(key, (reads.get(key) ?? 0) + 1);
            return values[k];
          },
        });
      }
      return { o, values };
    };
    const skip = [...SKIP];
    const refuse = entry("a", {
      route: PICK,
      check: () => {
        asked.push("refuse");
        return false;
      },
      skip,
    });
    const accept = entry("b", { under: "club", check: yes, skip: [...SKIP] });
    const prep = entry("c", { route: "club/rules:plan", prepare: nothing });
    const list = [refuse.o, accept.o, prep.o];
    const r = await checkedRig(list);

    refuse.values.route = "other:x";
    refuse.values.check = yes;
    accept.values.under = "other";
    skip.length = 0;
    list.length = 0;

    for (let i = 0; i < 2; i++) {
      const res = await r.call("GET", `/${PICK}`, { as: "alice" });
      assert.equal(res.status, 422, "the registration as createCore read it still applies");
    }
    assert.deepEqual(asked, ["refuse", "refuse"]);
    assert.deepEqual(
      Object.fromEntries([...reads].sort()),
      Object.fromEntries(
        [
          "a.check",
          "a.route",
          "a.skip",
          "b.check",
          "b.skip",
          "b.under",
          "c.prepare",
          "c.route",
        ].map((k) => [k, 1]),
      ),
    );
  });

  it("O11: absent and empty leave every answer as it was, header for header", async () => {
    const answers = async (siteChecks?: unknown) => {
      const r = composeRig({ mcp: true, ...(siteChecks === undefined ? {} : { siteChecks }) });
      await fn(r, PICK, [["out", ANSWER]]);
      await fn(r, "club/rules:say", [["out", "plain text"]]);
      const discovery = await r.core.fetch(
        new Request(`http://localhost${DISCOVERY}`, { headers: { "x-as": "alice" } }),
        {},
        DISCOVERY,
      );
      const mcp = await r.core.fetch(
        new Request(`http://localhost${BASE}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-as": "alice" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "call_function", arguments: { route: PICK } },
          }),
        }),
        {},
        null,
      );
      const out = [];
      for (const res of [
        discovery,
        await r.call("GET", `/${PICK}`, { as: "alice" }),
        await r.call("GET", "/club/rules:say", { as: "alice" }),
        await r.call("POST", `/${PICK}`, { as: "alice", body: "x" }),
        mcp,
      ]) {
        out.push(await snapshot(res));
      }
      return out;
    };
    const without = await answers();
    assert.equal(without[1]?.status, 200, "the calls being compared do answer");
    assert.deepEqual(await answers([]), without);
  });
});
