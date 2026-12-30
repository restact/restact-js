// The conformance leg on the external executor (ADR 0042, slice X6b). No gate: none of these starts a proof.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { build } from "esbuild";

const here = new URL(".", import.meta.url).pathname;

describe("one app and one comparison for every leg", () => {
  test("X6b.01: app.ts bundles with no node: import and is the only place that creates a core", async () => {
    // Neutral and without shims, as the Worker is built: any node: import on the way fails the build.
    const bundle = await build({
      entryPoints: [`${here}conformance/app.ts`],
      bundle: true,
      platform: "neutral",
      format: "esm",
      write: false,
      metafile: true,
      logLevel: "silent",
    });
    const output = Object.values(bundle.metafile.outputs)[0];
    assert.ok(output, "the build gave no output");
    assert.ok(output.exports.includes("conformanceApp"), "app.ts exports no conformanceApp");
    assert.deepEqual(
      output.imports.map((i) => i.path),
      [],
      "the bundle leaves imports to the host",
    );
    const creators = ["conformance", "fixtures/conformance"].flatMap((dir) =>
      readdirSync(`${here}${dir}`)
        .filter((f) => f.endsWith(".ts"))
        .map((f) => `${dir}/${f}`)
        .filter((f) => readFileSync(`${here}${f}`, "utf8").includes("createCore(")),
    );
    assert.deepEqual(creators, ["conformance/app.ts"]);
  });

  test("X6b.02: documentDiff names each difference by its path and both values", async () => {
    // Dynamic, so that a missing export is this row's failure and not the whole file's.
    const harness = (await import("./conformance/harness.ts")) as unknown as {
      documentDiff?: (reference: unknown, contained: unknown) => string[];
    };
    const documentDiff = harness.documentDiff;
    assert.ok(documentDiff, "harness.ts exports no documentDiff");

    const verb = (name: string, seconds: unknown) => ({
      verb: { name, capabilities: { maxDurationSeconds: seconds } },
    });
    const doc = () => ({
      service: { features: ["a", "b"] as unknown },
      verbs: [verb("c0", 2), verb("c1", 2)],
    });
    type Doc = ReturnType<typeof doc>;
    const changed = (change: (d: Doc) => void) => {
      const d = doc();
      change(d);
      return documentDiff(doc(), d);
    };
    const one = (lines: string[], path: string, ...values: string[]) => {
      assert.equal(lines.length, 1, lines.join("\n"));
      const [line = ""] = lines;
      assert.ok(line.startsWith(`${path}: `), line);
      for (const v of values) assert.ok(line.slice(path.length).includes(v), line);
    };
    const WALL = "verbs[1].verb.capabilities.maxDurationSeconds";

    assert.deepEqual(documentDiff(doc(), doc()), []);
    // Members are matched by name, so their order says nothing.
    assert.deepEqual(
      documentDiff({ x: 1, y: [{ p: 1, q: 2 }] }, { y: [{ q: 2, p: 1 }], x: 1 }),
      [],
    );

    // A changed limit: the reference's value first.
    assert.deepEqual(
      changed((d) => {
        d.verbs[1] = verb("c1", 7.49);
      }),
      [`${WALL}: 2, 7.49`],
    );
    // A missing verb.
    one(
      changed((d) => {
        d.verbs.pop();
      }),
      "verbs[1]",
      "c1",
    );
    // An added member, on either side.
    const more = { ...doc(), extra: "added" };
    one(documentDiff(doc(), more), "extra", "added");
    one(documentDiff(more, doc()), "extra", "added");
    // A shorter list.
    one(
      changed((d) => {
        d.service.features = ["a"];
      }),
      "service.features[1]",
      "b",
    );
    // A changed order: lists are matched by position, so a swap is one line for each of the two positions.
    const swapped = changed((d) => {
      d.service.features = ["b", "a"];
    });
    assert.equal(swapped.length, 2, swapped.join("\n"));
    one(swapped.slice(0, 1), "service.features[0]", "a", "b");
    one(swapped.slice(1), "service.features[1]", "b", "a");
    // A changed type, also where both sides have the same keys or print the same.
    one(
      changed((d) => {
        d.verbs[1] = verb("c1", "2");
      }),
      WALL,
      "2",
    );
    one(
      changed((d) => {
        d.service.features = { 0: "a", 1: "b" };
      }),
      "service.features",
    );
    one(
      changed((d) => {
        d.verbs[1] = verb("c1", null);
      }),
      WALL,
      "2",
      "null",
    );
  });
});
