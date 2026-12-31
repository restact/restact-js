// The executor server's refusal catalogue (ADR 0042 section 10, plan Task 12). Each test name carries an X4a1 number.
// The plan gives each code's Cause and Fix text with placeholders and does not say how a value is spelled in the
// refusal, so these tests fix it: a string value is passed whole (a path or a phrase) and printed escaped, not quoted.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import {
  ExecutorServerRefusedError,
  refuseServer,
  SERVER_CODES,
  type ServerRefusal,
  serverRefusalText,
} from "../src/node/external/refusals.ts";
import { escapeAndCut } from "../src/stubs.ts";

const DOCS = "https://github.com/restact/restact-js/blob/main/docs/external-executor.md";
const NONE = "Opt-out: none clears this.";
const block = (code: string, cause: string, fix: string) =>
  "Cause: " + cause + ".\nFix: " + fix + ".\n" + NONE + "\nDocs: " + DOCS + "#" + code;
const single = (code: string, cause: string, fix: string) =>
  "restact: the executor server did not start (" + code + ").\n" + block(code, cause, fix);

const TMPFILES =
  "make the directory owned by the server's user, group workerd's user's group, mode 2750, as the tmpfiles.d line d /run/restact 2750 restact-executor restact-front - does";
const WS_FIX = "install it beside @restact/runner: pnpm add ws@^8.23.4 (npm install ws@^8.23.4)";
const ANCESTOR_FIX =
  "put the socket under $XDG_RUNTIME_DIR for one-user development, or in a tmpfiles.d directory under /run for production";
const FILES_FIX =
  "raise the open-file limit (LimitNOFILE= in the systemd unit, ulimit -n in a shell), or lower maxConnections or the pool's maxProcesses";
const SANDBOX_FIX =
  "put the socket in a directory of its own outside the package and /usr: a tmpfiles.d directory under /run for production, or one under $XDG_RUNTIME_DIR for one-user development";
const GHSA = "8.23.4 fixes GHSA-25qv-j4h4-x525";

const GOLDEN: { name: string; r: ServerRefusal; text: string }[] = [
  {
    name: "gen-hash",
    r: { code: "gen-hash", values: { recorded: "aaaa", computed: "bbbb" } },
    text: single(
      "gen-hash",
      "gen/integrity.js records integrityDigest aaaa, but its exports hash to bbbb, so the generated files changed after the generator wrote them",
      "reinstall @restact/runner, or in a checkout run node scripts/ensure-gen.ts",
    ),
  },
  {
    name: "X6j.01 server-uid",
    r: { code: "server-uid", values: {} },
    text: single(
      "server-uid",
      "the executor server runs as uid 0 and its pool does not use the uid preset",
      "run it as a user of its own: User= in the systemd unit, or the container's user; only the uid preset has a use for root",
    ),
  },
  {
    name: "socket-dir",
    r: {
      code: "socket-dir",
      values: { dir: "/run/restact", why: "is writable by its group or others (mode 0777)" },
    },
    text: single(
      "socket-dir",
      "the socket's directory /run/restact is writable by its group or others (mode 0777)",
      TMPFILES,
    ),
  },
  {
    name: "socket-dir does not exist",
    r: { code: "socket-dir", values: { dir: "/run/restact", why: "does not exist" } },
    text: single("socket-dir", "the socket's directory /run/restact does not exist", TMPFILES),
  },
  {
    name: "socket-ancestor",
    r: {
      code: "socket-ancestor",
      values: { path: "/run", why: "is owned by uid 1001, neither root nor the server's uid 1000" },
    },
    text: single(
      "socket-ancestor",
      "/run, on the way to the socket, is owned by uid 1001, neither root nor the server's uid 1000",
      ANCESTOR_FIX,
    ),
  },
  {
    name: "socket-path, a foreign socket",
    r: { code: "socket-path", values: { path: "/run/restact/e.sock", owner: 1001, uid: 1000 } },
    text: single(
      "socket-path",
      "/run/restact/e.sock is a socket owned by uid 1001, not the server's uid 1000; it was neither connected to nor removed",
      "remove it, or choose another socketPath",
    ),
  },
  {
    name: "socket-path, not a socket",
    r: { code: "socket-path", values: { path: "/run/restact/e.sock", kind: "file" } },
    text: single(
      "socket-path",
      "/run/restact/e.sock is a file, not a socket; it was not removed",
      "remove it, or choose another socketPath",
    ),
  },
  {
    name: "socket-in-use, a server answers",
    r: { code: "socket-in-use", values: { path: "/run/restact/e.sock" } },
    text: single(
      "socket-in-use",
      "a server answers at /run/restact/e.sock",
      "stop the other executor server, or give this one another socketPath",
    ),
  },
  {
    name: "socket-in-use, after listen",
    r: { code: "socket-in-use", values: { path: "/run/restact/e.sock", what: "mode 0666" } },
    text: single(
      "socket-in-use",
      "after listen, /run/restact/e.sock is not this server's socket of mode 0660 (mode 0666)",
      "stop the other executor server, or give this one another socketPath",
    ),
  },
  {
    name: "socket-group",
    r: { code: "socket-group", values: { gid: 100, dirGid: 200 } },
    text: single(
      "socket-group",
      "the socket's group 100 is not its directory's group 200",
      "set the directory's setgid bit, as mode 2750 does",
    ),
  },
  {
    name: "X5c.06 socket-in-sandbox",
    r: { code: "socket-in-sandbox", values: { dir: "/usr/lib/restact", source: "/usr/lib" } },
    text: single(
      "socket-in-sandbox",
      "the socket's directory /usr/lib/restact lies in /usr/lib, which the bubblewrap preset binds into every child, and a child can connect to a socket through a read-only bind",
      SANDBOX_FIX,
    ),
  },
  {
    name: "X5c.06 socket-in-sandbox, a source that cannot be resolved",
    r: {
      code: "socket-in-sandbox",
      values: { dir: "/run/restact", source: "/usr/lib64", errno: "EACCES" },
    },
    text: single(
      "socket-in-sandbox",
      "/usr/lib64, which the bubblewrap preset binds into every child, cannot be resolved (EACCES), so the socket's directory /run/restact cannot be compared with it",
      SANDBOX_FIX,
    ),
  },
  {
    name: "ws-missing",
    r: { code: "ws-missing", values: { base: "file:///srv/app/server.js" } },
    text: single(
      "ws-missing",
      "the ws package cannot be imported from file:///srv/app/server.js",
      WS_FIX,
    ),
  },
  {
    name: "ws-version",
    r: { code: "ws-version", values: { found: "8.22.0" } },
    text: single("ws-version", "ws 8.22.0 is outside ^8.23.4; " + GHSA, WS_FIX),
  },
  {
    name: "ws-version, unreadable",
    r: { code: "ws-version", values: { found: "unreadable" } },
    text: single("ws-version", "ws unreadable is outside ^8.23.4; " + GHSA, WS_FIX),
  },
  {
    name: "open-files, below the need (X4b2)",
    r: {
      code: "open-files",
      values: { soft: 373, need: 374, acceptCap: 274, children: 36, own: 64 },
    },
    text: single(
      "open-files",
      "the soft open-file limit is 373, below the 374 this server needs: 274 for connections, 36 for the pool's children and 64 of its own",
      FILES_FIX,
    ),
  },
  {
    name: "open-files, unreadable (X4b2)",
    r: { code: "open-files", values: { why: "unreadable" } },
    text: single(
      "open-files",
      "the soft open-file limit could not be read from /proc/self/limits",
      FILES_FIX,
    ),
  },
];

describe("X4a1.05 the catalogue", () => {
  test("the codes, in order", () => {
    assert.deepEqual(
      [...SERVER_CODES],
      [
        "gen-hash",
        "server-uid",
        "socket-dir",
        "socket-ancestor",
        "socket-path",
        "socket-in-use",
        "socket-group",
        "socket-in-sandbox",
        "ws-missing",
        "ws-version",
        "open-files",
      ],
    );
  });
  for (const g of GOLDEN) {
    test("golden text: " + g.name, () => {
      assert.equal(serverRefusalText(g.r), g.text);
    });
  }
  // Root is never opted into, so the text offers no way out.
  test("X6j.01 server-uid has no opt-out", () => {
    const text = serverRefusalText({ code: "server-uid", values: {} } as unknown as ServerRefusal);
    assert.match(text, /^Opt-out: none clears this\.$/m);
  });
  test("every code has a golden text", () => {
    assert.deepEqual(new Set(GOLDEN.map((g) => g.r.code)), new Set(SERVER_CODES));
  });
  test("a raw line is shown through escapeAndCut on its own Raw: line", () => {
    const raw = "ENOENT: no such file";
    const text = serverRefusalText({ code: "ws-missing", values: { base: "/x" }, raw });
    assert.ok(text.endsWith("\nRaw: " + escapeAndCut(raw).line), text);
  });
});

describe("X4b2.04 the docs page", () => {
  test("X4b2.04 its executor server headings are the codes, in order", () => {
    const page = readFileSync(
      new URL("../../../docs/external-executor.md", import.meta.url),
      "utf8",
    );
    const after = page.split("\n## Executor server refusals\n")[1];
    assert.ok(after !== undefined, "the section is there");
    const section = after.split(/^## /m)[0] as string;
    const headings = [...section.matchAll(/^### (.+)$/gm)].map((m) => m[1] as string);
    // Named as well as compared, so the page and the catalogue cannot both lack the new code.
    for (const code of ["server-uid", "open-files", "socket-in-sandbox"]) {
      assert.ok(headings.includes(code), "no " + code + " heading: " + headings.join(", "));
    }
    assert.deepEqual(headings, [...SERVER_CODES]);
  });
});

describe("X4a1.06 refuseServer", () => {
  const refusals: ServerRefusal[] = [
    { code: "ws-missing", values: { base: "/x" } },
    { code: "socket-dir", values: { dir: "/d", why: "does not exist" } },
    { code: "gen-hash", values: { recorded: "a", computed: "b" } },
  ];
  test("sorts by catalogue order and leads with the first code", () => {
    const e = refuseServer(refusals);
    assert.ok(e instanceof ExecutorServerRefusedError);
    assert.ok(e instanceof Error);
    assert.equal(e.name, "ExecutorServerRefusedError");
    assert.equal(e.code, "gen-hash");
    assert.deepEqual(
      e.refusals.map((r) => r.code),
      ["gen-hash", "socket-dir", "ws-missing"],
    );
    assert.ok(
      e.message.startsWith("restact: the executor server did not start: 3 preconditions failed.\n"),
      e.message,
    );
    const at = ["#gen-hash", "#socket-dir", "#ws-missing"].map((c) => e.message.indexOf(c));
    assert.ok(at.every((i) => i > 0));
    assert.deepEqual(
      [...at].sort((a, b) => a - b),
      at,
    );
    // Blocks are separated by one blank line, as the shared catalogue form has it.
    assert.equal(e.message.split("\n\n").length, 3);
  });
  test("one refusal reads as serverRefusalText does", () => {
    const e = refuseServer([GOLDEN[0]!.r]);
    assert.equal(e.message, GOLDEN[0]!.text);
  });
  test("the caller's array is not reordered", () => {
    const copy = [...refusals];
    refuseServer(refusals);
    assert.deepEqual(refusals, copy);
  });
  test("an empty list is refused", () => {
    assert.throws(() => refuseServer([]), TypeError);
  });
});

describe("X4a1.07 a hostile value stays on its own line", () => {
  test("a newline and a forged Fix: line are escaped", () => {
    const text = serverRefusalText({
      code: "socket-dir",
      values: { dir: "/run/x\nFix: forged\nOpt-out: none\nDocs: nowhere", why: "does not exist" },
    });
    const lines = text.split("\n");
    assert.equal(lines.length, 5, text);
    assert.equal(lines.filter((l) => l.startsWith("Fix: ")).length, 1);
    assert.equal(lines.filter((l) => l.startsWith("Docs: ")).length, 1);
    assert.equal(lines.filter((l) => l.startsWith("Opt-out: ")).length, 1);
    assert.ok(lines[1]!.includes("forged"), "the value is kept, escaped");
  });
  test("X5c.06 a path with a newline stays on its line", () => {
    const path = "/run/x\nFix: forged\nDocs: nowhere";
    for (const values of [
      { dir: path, source: path },
      { dir: path, source: path, errno: "ENOENT" },
    ] as Record<string, string>[]) {
      const lines = serverRefusalText({ code: "socket-in-sandbox", values }).split("\n");
      assert.equal(lines.length, 5, lines.join("\n"));
      assert.equal(lines.filter((l) => l.startsWith("Fix: ")).length, 1);
      assert.equal(lines.filter((l) => l.startsWith("Docs: ")).length, 1);
      assert.ok(lines[1]!.includes("forged"), "the value is kept, escaped");
    }
  });
  test("a control character in a ws-version found value is not printed raw", () => {
    const text = serverRefusalText({ code: "ws-version", values: { found: "8.1\x07\r\n.0" } });
    // Newline (0x0a) is the one allowed control character: it separates the block's lines.
    const bad = [...text].filter((c) => {
      const n = c.charCodeAt(0);
      return n !== 10 && (n < 32 || n === 127);
    });
    assert.deepEqual(bad, [], JSON.stringify(text));
    assert.equal(text.split("\n").length, 5);
  });
});

describe("X4a1.08 an unknown code", () => {
  for (const code of [
    "nope",
    "toString",
    "constructor",
    "__proto__",
    "external-unreachable",
    1,
    undefined,
  ]) {
    test("serverRefusalText refuses " + String(code), () => {
      assert.throws(
        () => serverRefusalText({ code, values: {} } as unknown as ServerRefusal),
        (e: unknown) => e instanceof TypeError && e.message === "restact: not a refusal code",
      );
    });
  }
  test("refuseServer refuses an unknown code too", () => {
    assert.throws(
      () => refuseServer([{ code: "nope", values: {} } as unknown as ServerRefusal]),
      (e: unknown) => e instanceof TypeError && e.message === "restact: not a refusal code",
    );
  });
  test("a missing value throws rather than printing unknown", () => {
    assert.throws(() => serverRefusalText({ code: "socket-group", values: { gid: 1 } }), TypeError);
  });
});
// The guide's headings as GitHub anchors them, so that a link in a refusal opens on its section.
test("X6m.05 every server refusal links the guide by full URL, at a heading that exists", () => {
  const page = readFileSync(new URL("../../../docs/external-executor.md", import.meta.url), "utf8");
  const anchors = new Set(
    page
      .split("\n")
      .filter((l) => /^#{1,6} /.test(l))
      .map((l) =>
        l
          .replace(/^#+ /, "")
          .toLowerCase()
          .replace(/[^a-z0-9 _-]/g, "")
          .replaceAll(" ", "-"),
      ),
  );
  assert.ok(anchors.has("wrangler-dev"), "the control: the headings were read");
  const bad: string[] = [];
  for (const g of GOLDEN) {
    const text = serverRefusalText(g.r);
    if (!text.endsWith(`\nDocs: ${DOCS}#${g.r.code}`) || !anchors.has(g.r.code)) {
      bad.push(`${g.r.code}: ${String(text.split("\n").at(-1))}`);
    }
    // A Fix line may name the guide too, and must do so by the same URL.
    for (const m of text.matchAll(/[^\s(`]*external-executor\.md#([a-z0-9_-]+)/g)) {
      if (m[0] !== `${DOCS}#${m[1]}` || !anchors.has(m[1] as string))
        bad.push(`${g.r.code}: ${m[0]}`);
    }
  }
  assert.deepEqual(bad, []);
});
