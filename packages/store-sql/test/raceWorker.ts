// One racer: its own connection to the shared file, released by the main thread so both start together.
import { DatabaseSync } from "node:sqlite";
import {
  type MessagePort,
  parentPort,
  receiveMessageOnPort,
  workerData,
} from "node:worker_threads";
import { sqliteStore } from "../src/sqlite.ts";

type Data = {
  file: string;
  id: number;
  kind: "objects" | "verbs";
  n: number;
  flags: Int32Array;
  port: MessagePort;
};
const { file, id, kind, n, flags, port } = workerData as Data;

const db = new DatabaseSync(file, { timeout: 5000 });
db.exec("PRAGMA journal_mode=WAL");
const store = sqliteStore(db);

// Blocks until the main thread sets flags[slot]; that is the only synchronization, so the loops overlap in real time.
const waitFor = (slot: number) => Atomics.wait(flags, slot, 0);

// A two-party barrier on flags[2] (arrivals) and flags[3] (generation): both racers leave it together for every path.
const barrier = () => {
  const gen = Atomics.load(flags, 3);
  if (Atomics.add(flags, 2, 1) === 1) {
    Atomics.store(flags, 2, 0);
    Atomics.add(flags, 3, 1);
    Atomics.notify(flags, 3);
  } else Atomics.wait(flags, 3, gen);
};

const path = (i: number) => `/race/${i}`;
const create = (i: number): string | false =>
  kind === "objects"
    ? (store.objects.putObject?.(path(i), { owner: `w${id}`, members: { by: id } }, null) as never)
    : (store.verbs.put?.(
        {
          pattern: path(i),
          name: "v",
          declarations: {},
          owner: `w${id}`,
          lang: "javascript",
          code: new Uint8Array([id]),
        },
        null,
      ) as never);
const replace = (i: number, version: string): string | false =>
  kind === "objects"
    ? (store.objects.putObject?.(
        path(i),
        { owner: `w${id}r`, members: { by: id } },
        version,
      ) as never)
    : (store.verbs.put?.(
        {
          pattern: path(i),
          name: "v",
          declarations: {},
          owner: `w${id}r`,
          lang: "javascript",
          code: new Uint8Array([id]),
        },
        version,
      ) as never);

parentPort?.postMessage({ ready: true });
waitFor(0);
const created: (string | false)[] = [];
for (let i = 0; i < n; i++) {
  barrier();
  created.push(create(i));
}
parentPort?.postMessage({ created });

waitFor(1);
const msg = receiveMessageOnPort(port)?.message as { versions: string[] } | undefined;
const replaced: (string | false)[] = [];
for (let i = 0; i < n; i++) {
  barrier();
  replaced.push(replace(i, msg?.versions[i] ?? "missing"));
}
parentPort?.postMessage({ replaced });
db.close();
