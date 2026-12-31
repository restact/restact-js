// tap-check <status> <tap file> <line> <summary>: the check behind each approved CI line
// (.github/workflows/ci.yml and slow.yml).
// It prints the TAP file and fails unless the line exited 0, each of its test runs ended with the summary line
// ("# fail 0"), no result is "not ok", the line's named tests passed and no test skipped that the line does not list.
import { readFileSync } from "node:fs";

const PROOF = "6c.R17 K4: the whole proof ";
const devNull = [
  "a regular file",
  "a symbolic link to a regular file",
  "a symbolic link to the null device",
];

interface Line {
  // How many test commands the line runs; each writes one summary.
  runs: number;
  // The starts of the names of tests that must have passed.
  pass: string[];
  // Full names. Each may skip once, so a later run of the same line cannot skip it again.
  skip?: string[];
}

export const LINES: Record<string, Line> = {
  A1: { runs: 1, pass: ["8.H01 "] },
  C2: { runs: 1, pass: ["9f.L01 "] },
  A2: {
    runs: 1,
    pass: [
      "7j.L01 ",
      "6b.L14 ",
      "6b.L15 ",
      "6b.L16 ",
      "6b.L17 ",
      "7h.L03 ",
      "X4b6.L01 ",
      "X4b6.L02 ",
      "X4b6.L03 ",
    ],
    skip: [
      "6b.L10 U1: a pid namespace whose pid 1 is a keeper and a limit shell outside it: host-signal fires, host-environ and pidns-read do not",
      "6b.L12 a [ -w /dev/null that is false in skip mode: the child still starts",
      ...devNull.flatMap((what) =>
        ["skip", "reach"].map(
          (mode) => `6b.L13 a /dev/null that is ${what} in ${mode} mode: dev-null-write refuses`,
        ),
      ),
    ],
  },
  A3: {
    runs: 3,
    pass: [PROOF, "7j.K01 ", "6c.L10 ", "6c.L11 "],
    // The first command's: a root host, no passwd fixture, and no live proof, which the second command runs.
    skip: [
      "6c.R03 B1: prove with the uid launcher as this machine's own user rejects once with uid-capabilities, starts no helper and calls onSpawn never",
      "6c.N17 K1 an account named base whose uid is base + 1: the real slotArgv(base) runs the shell as base + 1 and it refuses",
      "6c.R15 K4: the control with no data limit reaches its stop of 1120 MiB, is granted the 64 MiB request and reports refused false",
      "6c.R16 K4: two growers at once under 896 MiB are refused at the stop the host planned and both answer pong holding it",
      `${PROOF}at 896 MiB, size 2, maxProcesses 3 resolves tested with the preset named, and leaves no process of the range and no helper`,
      "6c.R17 K4 (R2-S3): a proof whose steps all pass but whose final kill throws rejects with that error, not a proof",
    ],
  },
  "A4-24.04": {
    runs: 1,
    pass: ["7g.K01 ", "7h.K01 ", "7h.K02 ", "8.K01 ", "8.K02 ", "8.K03 ", "8.K04 "],
  },
  "A4-26.04": {
    runs: 1,
    pass: ["7g.K01 ", "7h.K01 ", "7h.K02 ", "8.K01 ", "8.K02 ", "8.K03 ", "8.K04 ", "8.H02 "],
  },
  A5: { runs: 1, pass: [PROOF, "7h.K01 "] },
  A6: { runs: 1, pass: [PROOF, "7h.K01 "] },
  A8: { runs: 1, pass: ["7h.K01 ", "8.K02 "] },
  A8b: { runs: 1, pass: ["7h.K01 ", "8.K02 "] },
  O1: { runs: 1, pass: ["6d.P01 ", "6d.P02 ", "6d.P03 "] },
  O2: { runs: 1, pass: ["6d.P04 ", "6d.P05 ", "6d.P06 ", "6d.P07 "] },
  A7: { runs: 2, pass: ["8.H01 ", PROOF, "7h.K01 "] },
  D1: { runs: 1, pass: ["8.X01 "] },
  D2: { runs: 1, pass: ["8.X02 ", "8.X06 ", "8.X07 "] },
  D3: { runs: 1, pass: ["8.X02 ", "8.X03 ", "8.X04 "] },
  D4: { runs: 1, pass: ["8.X05 ", "8.X08 "] },
  D5: { runs: 1, pass: ["8.X06 ", "8.X07 "] },
  D6: { runs: 1, pass: ["6b.C03 ", "6b.C04 ", "6b.E03 ", "6b.R17 "] },
};

export function faults(tap: string, line: Line, summary: string): string[] {
  const out: string[] = [];
  const passed: string[] = [];
  const allowed = [...(line.skip ?? [])];
  const rows = tap.split("\n");
  const failLines = rows.filter((r) => /^# fail \d+$/.test(r));
  if (failLines.length !== line.runs || failLines.some((r) => r !== summary))
    out.push(
      `expected ${line.runs} run(s) ending "${summary}", got: ${failLines.join(", ") || "none"}`,
    );
  for (const row of rows) {
    const found = /^ *(not )?ok \d+ - (.*)$/.exec(row);
    if (!found) continue;
    // A "#" of a test's own name is written "\#", so this is the runner's directive.
    const [, not, rest = ""] = found;
    const directive = / # (SKIP|TODO)(?= |$)/.exec(rest);
    const name = (directive ? rest.slice(0, directive.index) : rest).replace(/\\([\\#])/g, "$1");
    if (not) out.push(`not ok: ${name}`);
    else if (directive?.[1] === "SKIP") {
      const at = allowed.indexOf(name);
      if (at < 0) out.push(`a skip this line does not list: ${name}`);
      else allowed.splice(at, 1);
    } else if (!directive) passed.push(name);
  }
  for (const want of line.pass)
    if (!passed.some((name) => name.startsWith(want)))
      out.push(`no passing test named "${want.trim()}"`);
  return out;
}

function main([status, file, id, summary]: string[]): number {
  const line = id === undefined ? undefined : LINES[id];
  if (status === undefined || file === undefined || line === undefined || summary === undefined) {
    console.error("usage: tap-check <status> <tap file> <line> <summary>");
    return 2;
  }
  let tap: string;
  try {
    tap = readFileSync(file, "utf8");
  } catch (e) {
    console.error(`tap-check ${id}: no TAP file: ${String(e)}`);
    return 1;
  }
  process.stdout.write(tap);
  const found = faults(tap, line, summary);
  if (status !== "0") found.unshift(`the line exited ${status}`);
  for (const f of found) console.error(`tap-check ${id}: ${f}`);
  return found.length === 0 ? 0 : 1;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
