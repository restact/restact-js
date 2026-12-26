// What the hosted tests of an operator's launcher share with their host fixture (ADR 0024 slice 6d, task 6): the four
// approved launchers, the pool's seams that record each child, and the reads and ends by the exact names of those
// children. Nothing here starts a process when it is loaded.
import { spawnSync } from "node:child_process";
import { createProcessFactory } from "../src/node/process/executor.ts";
import type { PoolDeps } from "../src/node/process/pool.ts";
import { type ProveIo, prove } from "../src/node/process/proof.ts";
import { spawnChild } from "../src/node/process/spawn.ts";
import type { ContainmentProof } from "../src/process/proof.ts";

export const MIN_MEMORY = 939_524_096; // 896 MiB

export type Launch = {
  argv: string[];
  end?: string[];
  env?: Record<string, string>;
  node?: string;
  root?: string;
};

// The approved launchers. A changed word needs a new approval; 6d.D06 holds their texts.
export function podmanLauncher(o: {
  image: string;
  nodeDir: string;
  packageDir: string;
  home: string;
  user: string;
  runtimeDir: string;
}): Launch {
  const podman = ["/usr/bin/podman", "--cgroup-manager=cgroupfs"];
  return {
    argv: [
      ...podman,
      "run",
      "--rm",
      "-i",
      "--name=restact-{id}",
      "--cgroups=disabled",
      "--pull=never",
      "--log-driver=none",
      "--network=none",
      "--read-only",
      "--cap-drop=all",
      "--security-opt=no-new-privileges",
      `--volume=${o.nodeDir}:/opt/node:ro`,
      `--volume=${o.packageDir}:/opt/restact:ro`,
      o.image,
    ],
    end: [...podman, "rm", "-f", "-i", "-t", "0", "restact-{id}"],
    env: { PATH: "/usr/bin:/bin", HOME: o.home, USER: o.user, XDG_RUNTIME_DIR: o.runtimeDir },
    node: "/opt/node/bin/node",
    root: "/opt/restact",
  };
}

export function serviceLauncher(): Launch {
  return {
    argv: [
      "/usr/bin/sudo",
      "-n",
      "/usr/bin/systemd-run",
      "--pipe",
      "--wait",
      "--collect",
      "-q",
      "--expand-environment=no",
      "--unit=restact-{id}",
      "-p",
      "TasksMax=64",
      "-p",
      "MemoryMax=512M",
      "-p",
      "MemorySwapMax=0",
      "-p",
      "RuntimeMaxSec=30",
      "--",
    ],
    end: ["/usr/bin/sudo", "-n", "/usr/bin/systemctl", "stop", "restact-{id}*.service"],
  };
}

export function addedLauncher(o: { uid: number; gid: number; packageDir: string }): Launch {
  return {
    argv: [
      "/usr/bin/sudo",
      "-n",
      "/usr/bin/setpriv",
      `--reuid=${o.uid}`,
      `--regid=${o.gid}`,
      "--init-groups",
      "--inh-caps=+net_raw",
      "--ambient-caps=+net_raw",
      "--",
    ],
    end: [
      "/usr/bin/sudo",
      "-n",
      "/bin/sh",
      `${o.packageDir}/test/fixtures/process/launchers/end-by-id.sh`,
      "{id}",
    ],
  };
}

export function scopeLauncher(o: { runtimeDir: string }): Launch {
  return {
    argv: [
      "/usr/bin/systemd-run",
      "--user",
      "--scope",
      "-q",
      "--collect",
      "--expand-environment=no",
      "--unit=restact-{id}",
      "-p",
      "TasksMax=64",
      "-p",
      "MemoryMax=2G",
      "-p",
      "MemorySwapMax=0",
      "-p",
      "RuntimeMaxSec=240",
      "--",
    ],
    env: { XDG_RUNTIME_DIR: o.runtimeDir },
  };
}

export type Child = { id: string; writes: number };

// The pool's real proof and real spawns, with each child's id kept from the spawn itself. proofs counts the calls of the
// proof seam, so that a test can show it was used.
export function recorded(o: { io?: Partial<ProveIo>; onId?: (id: string) => void } = {}) {
  const ids: string[] = [];
  const children: Child[] = [];
  const proofs: { calls: number; passed?: ContainmentProof } = { calls: 0 };
  const note = (id: string): void => {
    ids.push(id);
    o.onId?.(id);
  };
  const deps: PoolDeps = {
    prove: async (i) => {
      proofs.calls++;
      proofs.passed = await prove({
        ...i,
        ...(o.io === undefined ? {} : { io: o.io }),
        onSpawn: (s) => note(s.id),
      });
      return proofs.passed;
    },
    createProcessFactory: (i) =>
      createProcessFactory({
        ...i,
        spawn: (spec) => {
          const real = spawnChild(spec);
          const child = { id: real.id, writes: 0 };
          children.push(child);
          note(real.id);
          return {
            ...real,
            write: (b: Uint8Array) => {
              child.writes++;
              real.write(b);
            },
          };
        },
      }),
  };
  return { deps, ids, children, proofs };
}

export type Ran = { status: number | null; stdout: string; stderr: string };

// Every command of a test's own reads and cleanup has a time limit of its own.
export function run(argv: readonly string[], env: Record<string, string> = {}): Ran {
  const [file, ...args] = argv;
  const r = spawnSync(file as string, args, { cwd: "/", env, encoding: "utf8", timeout: 15_000 });
  const why = r.error === undefined ? "" : String(r.error);
  return { status: r.status, stdout: r.stdout ?? "", stderr: (r.stderr ?? "") + why };
}

// podman as the launcher names it: its own program and cgroup manager, under its own environment.
export function podman(launcher: Launch, args: readonly string[]): Ran {
  return run([...launcher.argv.slice(0, 2), ...args], launcher.env);
}

// The containers there are, by name. A failed listing throws: it never reads as "none".
export function containers(launcher: Launch, which: "all" | "running" = "all"): string[] {
  const all = which === "all" ? ["--all"] : [];
  const r = podman(launcher, ["ps", ...all, "--format", "{{.Names}}"]);
  if (r.status !== 0) throw new Error(`podman ps failed (${r.status}): ${r.stderr}`);
  return r.stdout.split("\n").filter(Boolean);
}

export const ownContainers = (
  launcher: Launch,
  ids: readonly string[],
  which: "all" | "running" = "all",
): string[] => {
  const names = new Set(ids.map((id) => `restact-${id}`));
  return containers(launcher, which).filter((n) => names.has(n));
};

// Reads what is left before removing it, so a removal cannot hide it. Only this test's own names are removed.
export function removeOwnContainers(launcher: Launch, ids: readonly string[]) {
  const left = ownContainers(launcher, ids);
  const removed =
    left.length === 0 ? undefined : podman(launcher, ["rm", "-f", "-i", "-t", "0", ...left]);
  return { left, stderr: removed?.stderr ?? "", after: ownContainers(launcher, ids) };
}
