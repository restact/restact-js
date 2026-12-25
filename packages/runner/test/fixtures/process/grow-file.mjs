// Makes one new file in the directory given and writes one byte to it (ADR 0024 slice 8, 8.F01). The open and the write
// are reported apart: under a file size limit of 0 the file is made and stays empty.
import { closeSync, openSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";

const path = join(process.argv[2], "grown");
const codeOf = (e) => e.code ?? String(e);
const seen = {};
try {
  const fd = openSync(path, "wx");
  seen.open = "made";
  try {
    seen.write = writeSync(fd, "x");
  } catch (e) {
    seen.write = codeOf(e);
  } finally {
    closeSync(fd);
  }
  seen.size = statSync(path).size;
} catch (e) {
  seen.open = codeOf(e);
}
process.stdout.write(`${JSON.stringify(seen)}\n`);
