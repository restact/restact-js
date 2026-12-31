// The classification of a canary's start (ADR 0024 sections 3 and 8, slice 6a): what the host saw of a first child, as
// one outcome, and the refusals it gives. Pure: no node: import. Everything in an outcome came from a child that is not
// yet trusted (its stderr, its first bytes), so each value goes into a refusal as data and the text escapes it.

import { type BwrapStatus, classifyPresetStart, type HostUserns } from "./bubblewrap.ts";
import type { NotStarted } from "./channel.ts";
import type { Refusal } from "./refusals.ts";
import { parseShellReport, type ShellInput, shellRefusals } from "./shell.ts";
import type { CodecBreach } from "./wire.ts";

// The bytes of a child's stderr the host keeps; src/node/process/spawn.ts reads exactly this many.
export const STDERR_HEAD_BYTES = 4096;
const encoder = new TextEncoder();

// "probe" is the kind of the probe outstanding when a breach or a timeout happened, and "none" before the first.
export type StartOutcome =
  | { k: "ready"; pid: number }
  | { k: "exited"; code: number | null; signal: string | null; stderrHead: string }
  | { k: "not-started"; why: NotStarted }
  | { k: "breach"; why: CodecBreach; probe?: string }
  | { k: "timeout"; step: string; ms: number; probe?: string };

function status(code: number | null, signal: string | null): string {
  if (code !== null) return "exit " + String(code);
  return signal === null ? "no status" : "signal " + signal;
}

export function classifyStart(
  o: StartOutcome,
  // preset: what a bubblewrap launcher's outer wrote and the host's own sysctl readings; it applies to a start that exited.
  c: {
    shell: ShellInput;
    userNamespace: boolean;
    preset?: { status: BwrapStatus; host: HostUserns };
  },
): readonly Refusal[] {
  switch (o.k) {
    case "ready":
      return [];
    case "not-started":
      return [{ code: "canary-hello", values: { reason: o.why } }];
    case "breach":
      return [{ code: "canary-breach", values: { probe: o.probe ?? "none", fault: o.why } }];
    case "timeout":
      return [
        {
          code: "canary-timeout",
          values: { probe: o.probe ?? "none", step: o.step, waitMs: o.ms },
        },
      ];
    case "exited": {
      // Before the shell's lines: a child that never ran cannot have written a report, so the stream decides first, and
      // bubblewrap's own text is carried only as the raw line of bwrap-setup.
      if (Object.hasOwn(c, "preset") && c.preset !== undefined) {
        const r = classifyPresetStart(c.preset.status, c.preset.host, o.stderrHead);
        if (r !== "ran") return [r];
      }
      // The shell's lines mean something only from a child that exited before its hello, which is the only way to land
      // here. A line it did not write, or a lone end line, is no report: it falls through to the plain exit.
      const report = parseShellReport(o.stderrHead, { helloSeen: false });
      if (
        report !== undefined &&
        (report.usage !== undefined || report.refused.length > 0 || report.unknown > 0)
      ) {
        const out = shellRefusals(report, c.shell);
        // The shell ends its report with an end line, so a head that holds the bound and has no end line was cut. A head
        // that ends inside a multi-byte character decodes to at least the bound too. The last partial line is not parsed.
        if (!report.complete && encoder.encode(o.stderrHead).length >= STDERR_HEAD_BYTES) {
          return [
            ...out,
            {
              code: "shell-report-cut",
              values: { listed: out.length, bytes: STDERR_HEAD_BYTES },
            },
          ];
        }
        return out;
      }
      const raw = o.stderrHead === "" ? {} : { raw: o.stderrHead };
      const st = status(o.code, o.signal);
      if (c.shell.taskLimit !== undefined) {
        return [
          {
            code: "task-limit",
            values: {
              taskLimit: c.shell.taskLimit,
              status: st,
              ownUserNamespace: c.userNamespace ? "yes" : "no",
            },
            ...raw,
          },
        ];
      }
      return [{ code: "canary-start", values: { status: st, step: "hello" }, ...raw }];
    }
    default:
      throw new Error("restact: internal error: an unknown start outcome");
  }
}
