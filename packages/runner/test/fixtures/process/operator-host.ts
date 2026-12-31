// The host of 6d.P03: a pool under the approved podman launcher that stays idle until it is killed. It writes "child <id>"
// for every child as it is spawned, and "idle <id>" once a call was served and the container of a waiting child runs. It runs on a
// GitHub-hosted runner only, under line O1.
import { MIN_MEMORY, ownContainers, recorded } from "../../process-operator-helpers.ts";
import { podmanLauncher } from "../../process-operator-launchers.ts";

if (process.env.RESTACT_OPERATOR !== "podman") {
  console.error("operator-host: RESTACT_OPERATOR is not podman; nothing was run");
  process.exit(1);
}

const { startPool } = await import("../../../src/node/process/pool.ts");
const launcher = podmanLauncher(JSON.parse(process.argv[2] as string));
const r = recorded({ onId: (id) => console.log(`child ${id}`) });
const pool = await startPool(
  {
    trustedLauncher: true,
    memoryLimitBytes: MIN_MEMORY,
    size: 2,
    maxProcesses: 3,
    launcher,
  },
  { extraReachTargets: [] },
  r.deps,
  "plain",
);
const served = await pool.invoke("function invoke(input) { return input }", new Uint8Array([1]), {
  deadlineMs: 20_000,
});
if (!served.ok) throw new Error(`the call failed: ${JSON.stringify(served.error)}`);
const until = Date.now() + 10_000;
// A child that was never written to has no call: only its container is idle.
const waiting = () => r.children.filter((c) => c.writes === 0).map((c) => c.id);
let idle: string | undefined;
while (idle === undefined) {
  if (Date.now() > until) throw new Error("no idle container");
  await new Promise((done) => setTimeout(done, 100));
  idle = ownContainers(launcher, waiting(), "running")[0];
}
console.log(`idle ${idle.slice("restact-".length)}`);
// The idle pool alone may not keep the event loop alive.
setInterval(() => {}, 1_000);
