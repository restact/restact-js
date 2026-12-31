// B0: what spawnChild and the proof's slot reader keep when an event loop held past the drain wakes: the drain's timer is
// due before the ready output is read. No process starts: node:child_process's spawn is replaced by a stand-in of a few
// streams, whose pid is above Linux's largest pid_max, and every signal is blocked.
import assert from "node:assert/strict";
import cp from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";
import { mock, test } from "node:test";
import { parseStatusStream } from "../src/process/bubblewrap.ts";
import { pollutedAsync } from "./pollute.ts";
import { loadProof, loadSpawn, spyKills } from "./process-bwrap-helpers.ts";
import { hostFacts } from "./process-proof-helpers.ts";

const LINUX = process.platform === "linux" ? false : "the process executor runs on Linux only";
const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

// The promise reactions Node runs after a timer's callback, before the loop reads a pipe.
const reactions = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await undefined;
};

const fake = () => {
  const [stdin, stdout, stderr, status] = [0, 1, 2, 3].map(() => new PassThrough()) as [
    PassThrough,
    PassThrough,
    PassThrough,
    PassThrough,
  ];
  return Object.assign(new EventEmitter(), {
    pid: 4_194_305,
    stdin,
    stdout,
    stderr,
    stdio: [stdin, stdout, stderr, null, status],
  });
};

async function withFake(body: (child: ReturnType<typeof fake>) => Promise<void>): Promise<void> {
  const child = fake();
  const m = mock.method(cp, "spawn", () => child);
  syncBuiltinESMExports();
  const kills = spyKills(() => false);
  try {
    await body(child);
    assert.equal(m.mock.callCount(), 1, "the stand-in was the spawn used");
  } finally {
    kills.restore();
    m.mock.restore();
    syncBuiltinESMExports();
  }
}

test("spawnChild keeps stderr and status bytes that are ready when the drain ends late", {
  skip: LINUX,
}, async () => {
  const { spawnChild } = await loadSpawn();
  const host = await hostFacts();
  await withFake(async (child) => {
    const due: (() => void)[] = [];
    const sp = spawnChild(
      {
        launcher: {
          prefix: ["/usr/bin/bwrap", "--"],
          node: "/node",
          root: "/pkg",
          preset: { k: "bubblewrap" },
        },
        host,
        mode: "test",
        dataBytes: "unlimited",
        extraDescriptor: false,
      } as never,
      {
        now: () => 7,
        setTimer: (_ms, fn) => {
          due.push(fn);
          return () => {};
        },
      },
    );
    let head: string | undefined;
    void sp.exited.then(() => {
      head = sp.stderrHead();
    });
    const status = sp.status();
    child.emit("exit", 1, null);
    assert.equal(due.length, 1, "the drain's timer");
    due[0]?.();
    await reactions();
    child.stderr.write("last words");
    const line = '{ "child-pid": 12 }\n';
    child.stdio[4]?.write(line);
    await turn();
    await turn();
    assert.equal(head, "last words");
    assert.deepEqual(await status, parseStatusStream(line));
    assert.notDeepEqual(parseStatusStream(line), parseStatusStream(""), "the line says something");
    assert.deepEqual(await sp.exited, { code: 1, signal: null, atMs: 7 });
  });
});

test("the slot reader's answer is kept when it is ready as the drain ends late", {
  skip: LINUX,
}, async (t) => {
  const { readHostStateAsSlot } = await loadProof();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await withFake(async (child) => {
    const read = readHostStateAsSlot(
      { pid: process.pid, startTime: 0n },
      {
        launcher: {
          preset: { k: "uid", range: { uidBase: 1, slots: 1 }, slotPrefix: () => [] },
        } as never,
        slot: 0,
      },
    );
    child.emit("exit", 0, null);
    t.mock.timers.tick(200);
    await reactions();
    child.stdout.write("extra=closed\nenv=denied\n");
    // EIO is the reader's word for an answer that did not arrive.
    assert.deepEqual((await read).environ, { denied: "EACCES" });
  });
});

test("the slot reader takes no inherited timeout", { skip: LINUX }, async (t) => {
  const { readHostStateAsSlot } = await loadProof();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await withFake(async (child) => {
    const launcher = {
      preset: { k: "uid", range: { uidBase: 1, slots: 1 }, slotPrefix: () => [] },
    } as never;
    const state = await pollutedAsync("timeoutMs", 1, async () => {
      const read = readHostStateAsSlot({ pid: process.pid, startTime: 0n }, { launcher, slot: 0 });
      await reactions();
      t.mock.timers.tick(5);
      await reactions();
      child.stdout.write("extra=closed\nenv=denied\n");
      child.emit("exit", 0, null);
      t.mock.timers.tick(200);
      return await read;
    });
    assert.deepEqual(state.environ, { denied: "EACCES" });
  });
});
