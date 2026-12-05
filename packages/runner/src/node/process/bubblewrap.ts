// The host side of the bubblewrap preset (ADR 0024 sections 7 and 8, slice 6b): the system layout, the user-namespace
// sysctls, the launcher binary's kind and the option probe. Node-only, so it lives under src/node/ (ADR 0001).
import { spawn } from "node:child_process";
import { accessSync, constants, lstatSync, readlinkSync, statSync } from "node:fs";
import type { HostUserns } from "../../process/bubblewrap.ts";
import { BWRAP, probeArgv, type SystemLayout } from "../../process/bubblewrap.ts";
import type { Reading } from "../../process/preconditions.ts";
import type { Refusal } from "../../process/refusals.ts";
import { read, readBounded, type StaticIo } from "./readings.ts";

const errnoOf = (e: unknown): string => {
  const c = typeof e === "object" && e !== null ? (e as { code?: unknown }).code : undefined;
  return typeof c === "string" && c.length > 0 ? c : "no-errno";
};

// ---- the system layout --------------------------------------------------------------------------------------------

export type LayoutIo = Readonly<{
  lstat(path: string): { isDirectory(): boolean; isSymbolicLink(): boolean };
  readlink(path: string): string;
}>;

const LAYOUT_PATHS = ["/usr/bin", "/usr/lib", "/usr/lib64", "/bin", "/lib", "/lib64"] as const;
const REAL_LAYOUT_IO: LayoutIo = { lstat: lstatSync, readlink: (p) => readlinkSync(p, "utf8") };

/**
 * The six system paths as lstat and readlink read them, each once. A link is never followed: its target text is what the
 * argv remakes. A read that cannot say what a path is gives "other", which the layout judgement refuses.
 */
export function readSystemLayout(io: LayoutIo = REAL_LAYOUT_IO): SystemLayout {
  return LAYOUT_PATHS.map((path) => {
    let st: ReturnType<LayoutIo["lstat"]>;
    try {
      st = io.lstat(path);
    } catch (e) {
      return { path, kind: errnoOf(e) === "ENOENT" ? ("absent" as const) : ("other" as const) };
    }
    if (st.isSymbolicLink()) {
      try {
        return { path, kind: { link: io.readlink(path) } };
      } catch {
        return { path, kind: "other" as const };
      }
    }
    return { path, kind: st.isDirectory() ? ("dir" as const) : ("other" as const) };
  });
}

// ---- the user-namespace readings ----------------------------------------------------------------------------------

const APPARMOR = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";
const MAX_USERNS = "/proc/sys/user/max_user_namespaces";
const OS_RELEASE = "/etc/os-release";

// A count the kernel writes: digits and a newline. 15 digits stay inside a safe integer.
const count = (s: string): number | undefined =>
  /^\d{1,15}\n?$/.test(s) ? Number(s.trim()) : undefined;

/** The two sysctls and the release, each read once. A restriction that cannot be read counts as present (1). */
export function readHostUserns(io: StaticIo = realStaticIo()): HostUserns {
  const a = read(io, APPARMOR, count);
  const m = read(io, MAX_USERNS, count);
  const o = read(io, OS_RELEASE, (s): string => s);
  const ubuntu2404 =
    o.k === "ok" && /^ID=("?)ubuntu\1$/m.test(o.v) && /^VERSION_ID=("?)24\.04\1$/m.test(o.v);
  return {
    apparmorRestrict: a.k === "absent" ? "absent" : a.k === "ok" && a.v === 0 ? 0 : 1,
    maxUserNamespaces: m.k === "ok" ? m.v : "absent",
    release: ubuntu2404 ? "ubuntu 24.04" : "other",
  };
}

function realStaticIo(): StaticIo {
  // The default reader is readings.ts's own bounded one.
  return { platform: process.platform, hostPid: process.pid, readText: readBounded };
}

// ---- the launcher binary --------------------------------------------------------------------------------------------

/** The kind of /usr/bin/bwrap: stat follows a link, and the execute bit is asked of the kernel for this uid. */
export function readBwrapBinary(): Reading<"executable" | "not-regular" | "not-executable"> {
  try {
    if (!statSync(BWRAP).isFile()) return { k: "ok", v: "not-regular" };
  } catch (e) {
    const errno = errnoOf(e);
    return errno === "ENOENT" ? { k: "absent" } : { k: "unreadable", path: BWRAP, errno };
  }
  try {
    accessSync(BWRAP, constants.X_OK);
    return { k: "ok", v: "executable" };
  } catch (e) {
    const errno = errnoOf(e);
    return errno === "EACCES" || errno === "EPERM"
      ? { k: "ok", v: "not-executable" }
      : { k: "unreadable", path: BWRAP, errno };
  }
}

// ---- the option probe -----------------------------------------------------------------------------------------------

export type ProbeRun = Readonly<{
  status: number | null;
  signal: string | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}>;
export type ProbeIo = Readonly<{
  run(
    argv: readonly string[],
    limits: Readonly<{ env: Record<string, string>; timeoutMs: number; maxBytes: number }>,
  ): Promise<ProbeRun>;
}>;

const PROBE_TIMEOUT_MS = 5000;
const PROBE_MAX_BYTES = 4096;
const VERSION_MAX = 64;

/** One short run: no shell, stdin closed, the given environment, output kept to maxBytes a stream, killed at the timeout. */
const realProbeIo: ProbeIo = {
  run(argv, limits) {
    return new Promise<ProbeRun>((resolve, reject) => {
      const file = argv[0];
      if (file === undefined || !file.startsWith("/")) {
        reject(new TypeError("restact: the probe's program is an absolute path"));
        return;
      }
      const child = spawn(file, argv.slice(1), {
        env: limits.env,
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
      });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let timedOut = false;
      let done = false;
      let exit: { status: number | null; signal: string | null } | undefined;
      const keep = (into: Buffer[]) => {
        let n = 0;
        return (c: Buffer) => {
          // The rest is read and dropped so the child never blocks on a full pipe.
          if (n < limits.maxBytes) {
            const piece = c.subarray(0, limits.maxBytes - n);
            into.push(piece);
            n += piece.length;
          }
        };
      };
      child.stdout.on("data", keep(out));
      child.stderr.on("data", keep(err));
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        child.stdout.destroy();
        child.stderr.destroy();
        resolve({
          status: exit?.status ?? null,
          signal: exit?.signal ?? null,
          timedOut,
          stdout: Buffer.concat(out).toString("utf8"),
          stderr: Buffer.concat(err).toString("utf8"),
        });
      };
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, limits.timeoutMs);
      child.on("error", (e) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        child.stdout.destroy();
        child.stderr.destroy();
        reject(e);
      });
      // The process is reaped at 'exit'; its pipes may stay open in a grandchild, so the result does not wait for them past it.
      child.on("exit", (status, signal) => {
        exit = { status, signal };
        setImmediate(finish);
      });
    });
  },
};

// The first line of bubblewrap's output with control characters dropped, so its text cannot add a line to a message.
function oneLine(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the class is every C0 control character and DEL
  const line = (text.split("\n")[0] ?? "").replace(/[\x00-\x1f\x7f]/g, "").trim();
  return line.slice(0, VERSION_MAX);
}

async function runOnce(
  io: ProbeIo,
  argv: readonly string[],
): Promise<ProbeRun | { threw: string }> {
  try {
    return await io.run(argv, { env: {}, timeoutMs: PROBE_TIMEOUT_MS, maxBytes: PROBE_MAX_BYTES });
  } catch (e) {
    return { threw: errnoOf(e) };
  }
}

/**
 * Runs the prefix with its closing "--" swapped for "--version": bubblewrap parses every option and starts no command.
 * Exit 0 gives the version. Any other end is bwrap-options with the host's own reading of the end, and the version from
 * "--version" alone. Never rejects, except for a prefix that is not one (a TypeError).
 */
export async function probeBubblewrap(
  prefix: readonly string[],
  io: ProbeIo = realProbeIo,
): Promise<{ ok: true; version: string } | Refusal> {
  const argv = probeArgv(prefix);
  const r = await runOnce(io, argv);
  if ("stdout" in r && !r.timedOut && r.signal === null && r.status === 0) {
    return { ok: true, version: oneLine(r.stdout) };
  }
  let status: string;
  if ("threw" in r) status = "spawn failed " + r.threw;
  else if (r.timedOut) status = "timed out";
  else if (r.signal !== null) status = "signal " + r.signal.replace(/[^A-Z0-9]/g, "");
  else status = "exit " + String(r.status);
  const v = await runOnce(io, [prefix[0] as string, "--version"]);
  const version = "stdout" in v && v.status === 0 && !v.timedOut ? oneLine(v.stdout) : "";
  return {
    code: "bwrap-options",
    values: { status, version: version === "" ? "unknown" : version },
  };
}
