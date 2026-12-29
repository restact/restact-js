// The executor server of X6g and X6i (ADR 0042) as a process of its own, so a test can kill it, restart it and signal it.
// Its containment proof is canned (startCanned) and no variable of the environment changes that. Only the report "live",
// which a gated row passes, starts the real proof and a contained pool.
// node server-process.ts <socketPath> <size> <maxProcesses> <contained|uncontained|live>
// One JSON line per event on stdout: {"listening":true}, {"child":<pid>}, {"job":<pid>}, {"closing":true}.
import { type CannedServer, startCanned } from "../../external-e2e-helpers.ts";

const [socketPath, size, maxProcesses, report] = process.argv.slice(2);
if (
  socketPath === undefined ||
  (report !== "contained" && report !== "uncontained" && report !== "live")
)
  throw new Error("usage: server-process.ts <socketPath> <size> <maxProcesses> <report>");

const say = (line: object): void => void process.stdout.write(`${JSON.stringify(line)}\n`);
let canned: CannedServer | undefined;

// It ends itself whatever happens, a lost test run included. Each child leads a group of its own, and killGroup signals
// nothing once that child was reaped, so a reused id is left alone. A child of a start that never finished reads the end
// of its input when this process exits.
const limit = setTimeout(() => {
  for (const child of canned?.rec.spawned ?? []) child.killGroup();
  process.exit(124);
}, 120_000);

canned = await startCanned({
  socketPath,
  size: Number(size),
  maxProcesses: Number(maxProcesses),
  ...(report === "live" ? { live: "contained" } : { report }),
  onChild: (pid) => say({ child: pid }),
  onJob: (pid) => say({ job: pid }),
});

process.once("SIGTERM", () => {
  const own = canned as CannedServer;
  const closed = own.server.close();
  say({ closing: true });
  // No process.exit on success: the status 0 the test reads is that of a process with nothing left to do.
  closed
    .then(() => own.end())
    .then(
      () => limit.unref(),
      (e) => {
        console.error(e);
        process.exit(1);
      },
    );
});
say({ listening: true });
