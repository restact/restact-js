// The four approved launchers of the hosted tests (ADR 0024 slice 6d, task 6). This file imports nothing: the lint job
// compares the guide's recipe with them and has no generated files.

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
