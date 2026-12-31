// Lints the root scripts, the limit shell and the shell fixtures of its tests with the pinned
// ShellCheck. The pin is mise.toml's, so the local run, CI and the version that measured the
// shell's directives are one number.
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const runner = join(root, "packages", "runner");

const pin = /^shellcheck\s*=\s*"([^"]+)"/m.exec(readFileSync(join(root, "mise.toml"), "utf8"))?.[1];
if (pin === undefined) {
  console.error("lint-sh: mise.toml has no [tools] shellcheck pin");
  process.exit(1);
}

const version = spawnSync("shellcheck", ["--version"], { encoding: "utf8" });
if (version.error) {
  console.error(
    `lint-sh: shellcheck ${pin} is needed and was not found (mise install fetches it): ${version.error.message}`,
  );
  process.exit(1);
}
const have = /^version:\s*(\S+)/m.exec(version.stdout)?.[1];
if (have !== pin) {
  console.error(`lint-sh: shellcheck ${String(have)} is installed, mise.toml pins ${pin}`);
  process.exit(1);
}

// Every .sh under a directory, sorted.
function shellFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...shellFiles(p));
    else if (e.name.endsWith(".sh")) out.push(p);
  }
  return out.sort();
}

const files = [
  ...shellFiles(join(root, "scripts")),
  join(runner, "src", "node", "process", "limit.sh"),
  ...shellFiles(join(runner, "test", "fixtures", "process")),
];
// The phase script of the hosted run is bash, so it is checked as bash.
const bashFiles = shellFiles(join(runner, "test", "hosted"));
// require-double-brackets is for bash only, and require-variable-braces is noise.
const optional = [
  "add-default-case",
  "avoid-nullary-conditions",
  "check-extra-masked-returns",
  "check-unassigned-uppercase",
  "quote-safe-variables",
  "deprecate-which",
];
const check = (shell: string, extra: string[], list: string[]) =>
  spawnSync(
    "shellcheck",
    [
      "-s",
      shell,
      "-S",
      "style",
      "--norc",
      "--enable=" + [...optional, ...extra].join(","),
      ...list,
    ],
    { encoding: "utf8", stdio: ["ignore", "inherit", "inherit"] },
  ).status ?? 1;
const failed = check("sh", [], files) + check("bash", ["require-double-brackets"], bashFiles);
process.exit(failed === 0 ? 0 : 1);
