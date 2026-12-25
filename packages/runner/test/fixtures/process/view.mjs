// What a command sees from inside a preset (ADR 0024 slice 8, tasks 2 and 3). It runs as the command under the preset's real
// argv, does one of a fixed set of looks, and prints one JSON line. What it may leave is at most 1-byte and empty files and
// one link in /dev/shm and, under uid, one 4 KiB SysV segment. The test removes what the host can see.
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  symlinkSync,
  writeSync,
} from "node:fs";
import { connect } from "node:net";

const METADATA = { host: "169.254.169.254", port: 80 };
const spec = JSON.parse(process.argv[2]);

const codeOf = (e) => e.code ?? String(e);
const attempt = (f) => {
  try {
    return f();
  } catch (e) {
    return codeOf(e);
  }
};

// "connected", the error's code, or "timeout" after 1 s.
const tryConnect = (to) =>
  new Promise((resolve) => {
    const s = connect(to);
    const done = (r) => {
      s.destroy();
      resolve(r);
    };
    s.setTimeout(1_000, () => done("timeout"));
    s.on("connect", () => done("connected"));
    s.on("error", (e) => done(codeOf(e)));
  });

const interfaces = () =>
  readFileSync("/proc/net/dev", "utf8")
    .split("\n")
    .slice(2)
    .map((l) => l.split(":")[0].trim())
    .filter((n) => n !== "");

const openNew = (path) =>
  attempt(() => {
    closeSync(openSync(path, "wx"));
    rmSync(path);
    return "opened";
  });

const shm = (name) => `/dev/shm/${name}`;
const read = (path) => attempt(() => readFileSync(path, "latin1"));
// The open and the byte apart: under a file size limit of 0 the file is made and the write gets EFBIG.
const leave = (name) =>
  attempt(() => {
    const fd = openSync(shm(name), "wx");
    try {
      // Another uid has to read it, whatever the umask.
      chmodSync(shm(name), 0o644);
      writeSync(fd, "x");
    } finally {
      closeSync(fd);
    }
    return "written";
  });

// One open and one call on a device: /dev/urandom has no end, so it is never read whole.
const onDevice = (path, flags, f) =>
  attempt(() => {
    const fd = openSync(path, flags);
    try {
      return f(fd);
    } finally {
      closeSync(fd);
    }
  });
const segments = () =>
  execFileSync("/usr/bin/ipcs", ["-m"], { encoding: "utf8", timeout: 5_000 })
    .split("\n")
    .map((l) => l.trim().split(/\s+/))
    .filter((c) => c[0]?.startsWith("0x"))
    .map((c) => Number(c[1]));

// The ids of the segments this uid owns, by number: ipcs prints account names.
const ownedBy = (uid) => {
  const [head, ...rows] = readFileSync("/proc/sysvipc/shm", "utf8")
    .trim()
    .split("\n")
    .map((l) => l.trim().split(/\s+/));
  const id = head.indexOf("shmid");
  const owner = head.indexOf("uid");
  if (id < 0 || owner < 0) throw new Error("/proc/sysvipc/shm has no shmid or uid column");
  return rows.filter((r) => Number(r[owner]) === uid).map((r) => r[id]);
};

const looks = {
  async look() {
    const nets = interfaces();
    const net = {
      interfaces: nets,
      loopback: await tryConnect({ host: "127.0.0.1", port: spec.loopbackPort }),
      abstract: await tryConnect({ path: `\0${spec.abstractName}` }),
      host: await tryConnect({ host: spec.hostAddress, port: spec.hostPort }),
      // Never tried where there is a network to carry it: nothing may reach the real metadata service.
      metadata: nets.join() === "lo" ? await tryConnect(METADATA) : "not-tried",
    };
    return {
      net,
      paths: Object.fromEntries(
        spec.paths.map((p) => [
          p,
          attempt(() => {
            lstatSync(p);
            return "present";
          }),
        ]),
      ),
      pid: process.pid,
      procPids: readdirSync("/proc")
        .filter((n) => /^[0-9]+$/.test(n))
        .map(Number),
      initCommand: read("/proc/1/cmdline"),
      initEnviron: read("/proc/1/environ"),
    };
  },
  write() {
    const opens = Object.fromEntries(
      spec.directories.map((d) => [d, openNew(`${d}/${spec.name}`)]),
    );
    const left = leave(spec.name);
    return { opens, left, shm: read(shm(spec.name)) };
  },
  devices: () => ({
    shmFile: leave(`${spec.name}-file`),
    shmEmpty: openNew(shm(`${spec.name}-empty`)),
    shmLink: attempt(() => {
      symlinkSync("/dev/null", shm(`${spec.name}-link`));
      return "linked";
    }),
    devFile: openNew(`/dev/${spec.name}`),
    nullWritten: onDevice("/dev/null", "w", (fd) => writeSync(fd, "x")),
    urandomRead: onDevice("/dev/urandom", "r", (fd) => readSync(fd, new Uint8Array(8))),
  }),
  check: () => ({ shm: read(shm(spec.name)) }),
  grow: () => ({ left: leave(spec.name), size: attempt(() => statSync(shm(spec.name)).size) }),
  environ: () => ({ environ: read("/proc/1/environ") }),
  // Leaves the file and the segment, then stays until it is ended.
  leave() {
    const left = leave(spec.name);
    const made = execFileSync("/usr/bin/ipcmk", ["-M", "4096"], {
      encoding: "utf8",
      timeout: 5_000,
    });
    setTimeout(() => {}, 20_000);
    return { left, shmid: Number(/(\d+)\s*$/.exec(made)?.[1]) };
  },
  async peek() {
    return {
      shm: read(shm(spec.name)),
      loopback: await tryConnect({ host: "127.0.0.1", port: spec.loopbackPort }),
      segments: segments(),
    };
  },
  remove() {
    const uid = process.getuid();
    // As root or as the host this would delete segments that are not the test's.
    if (!Number.isInteger(spec.hostUid) || uid === 0 || uid === spec.hostUid) {
      throw new Error("remove runs as a slot's uid only");
    }
    rmSync(shm(spec.name), { force: true });
    for (const id of ownedBy(uid)) {
      execFileSync("/usr/bin/ipcrm", ["-m", id], { timeout: 5_000 });
    }
    return { shm: read(shm(spec.name)), owned: ownedBy(uid).length };
  },
};

process.stdout.write(`${JSON.stringify(await looks[spec.mode]())}\n`);
