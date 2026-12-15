// The reach oracle's owned-mount rule (the shell's, ADR 0024) under a real mount layout: a directory the uid owns on a
// read-only mount with no writable mount of its device is not refused; the same on a writable mount is. Runs under
// bubblewrap, so it is gated like the other W tests (RESTACT_BWRAP=1; CI sets it and a missing bwrap fails, not skips).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { BWRAP } from "../src/process/bubblewrap.ts";
import { needBwrap, WSKIP } from "./process-bwrap-helpers.ts";

const HELPERS = pathToFileURL(new URL("./process-reach-helpers.ts", import.meta.url).pathname).href;

test("6a.C11 O1 W1: the oracle passes an owned read-only tmpfs and refuses an owned writable one", {
  skip: WSKIP,
  timeout: 15_000,
}, () => {
  needBwrap();
  // Mount points the test owns; bubblewrap cannot create one at /.
  const dir = mkdtempSync(join(tmpdir(), "restact-oracle-"));
  const ro = join(dir, "ro");
  const rw = join(dir, "rw");
  mkdirSync(ro);
  mkdirSync(rw);
  const script = `
    const h = await import(${JSON.stringify(HELPERS)});
    console.log(JSON.stringify([h.ownedMountRefused(${JSON.stringify(ro)}), h.ownedMountRefused(${JSON.stringify(rw)})]));`;
  const r = spawnSync(
    BWRAP,
    [
      "--dev-bind",
      "/",
      "/",
      "--tmpfs",
      ro,
      "--remount-ro",
      ro,
      "--tmpfs",
      rw,
      "--",
      process.execPath,
      "--input-type=module",
      "-e",
      script,
    ],
    { encoding: "utf8", timeout: 10_000 },
  );
  rmSync(dir, { recursive: true, force: true });
  assert.equal(r.status, 0, "bwrap or node failed: " + r.stderr);
  // Both directories are owned by the test's uid, so only the mount rule tells them apart.
  assert.deepEqual(JSON.parse(r.stdout.trim()), [false, true]);
});
