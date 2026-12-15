// #617 on the real workerd: a timer armed in a request that then ends never fires, so a held security event must
// not mute its kind: the next event after the window goes out carrying the count of those held.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PKG } from "./helpers.ts";
import { withWorkerd } from "./smoke/workerd-serve.ts";

test("workerd: a protocol-breach after the window goes out with the held count, without close()", {
  timeout: 60_000,
}, async () => {
  const code = await withWorkerd(
    PKG,
    [
      ["test/smoke/emitter-worker.js", "esModule"],
      ["src/events.ts", "esModule"],
    ],
    async (port, signal) => {
      const get = async (id: string) =>
        (await (await fetch(`http://127.0.0.1:${port}/?id=${id}`, { signal })).json()) as Array<{
          id: string;
          dropped: number;
        }>;
      await get("a");
      const second = await get("b");
      // The first goes out at once and the second is held: this fails loudly if the emitter stops coalescing.
      assert.deepEqual(
        second.map((e) => e.id),
        ["a"],
        "the second event was not held in the window",
      );
      await new Promise((r) => setTimeout(r, 1600));
      const third = await get("c");
      assert.deepEqual(
        third.map((e) => [e.id, e.dropped]),
        [
          ["a", 0],
          ["c", 1],
        ],
        "b was held and never released: a fired timer would have released b",
      );
      return true;
    },
  );
  assert.equal(code, 0);
});
