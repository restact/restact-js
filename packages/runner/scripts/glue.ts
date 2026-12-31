// The one rewrite of jco's generated glue, made at generation time so the integrity hashes cover its result. It only
// removes per-instance work, and refuses any glue or module pair that does not have exactly the expected pieces.

import { createHash } from "node:crypto";

// The SHA-256 of what each build's rewrite reads: jco's glue, then the shim and the fixup module. jco and the components are
// pinned, so its output is one known text, and an edit is only known to be safe for the text someone read it against.
const READ: Record<string, string> = {
  js_runner: "3e038fb49e7c2a2a7b3f4e5aab8e266fc227315a9cffeb190d63333b6e7efa50",
  js_runner_jspi: "46cb1fdb6255359096f72328bd02bb6a598125d9dc76d134f01984e638fe13cb",
  wasm_runner: "818f1af659622c18e72a45f0dbee384426abdeadecf25d6f0183bbefbfc9af74",
  wasm_runner_jspi: "ed2a195e805f5371eb8866cfc8670ec57896ef7d8a000241402e6a027fd7fa62",
};

// The guard for a changed jco. The checks in leanGlue say which piece moved, and cannot see everything a rewrite drops.
export function checkRead(name: string, glue: string, shim: Uint8Array, fixup: Uint8Array): void {
  const got = createHash("sha256").update(glue).update(shim).update(fixup).digest("hex");
  if (got !== READ[name])
    throw new Error(
      `${name}: jco's output is not the one scripts/glue.ts was written for; read it against the edits, then record ${got}`,
    );
}

const CONDITIONAL =
  "const $cm$conditionalSuspendingHostImport = (context, module, componentIdx, fn) => ";
// The helper's whole body as it is replaced: a check that jco adds to it must stop the build.
const CONDITIONAL_BODY = `new context.WebAssembly.Instance(module, { "": {
	mayBlock: () => {
		const saved = context.threads.registers[$cm$registerSlot(componentIdx)];
		return (saved ? $cm$getCurrentThread(context.threads, saved.componentIdx, saved.threadID) : null)?.task.mayBlock() ?? false;
	},
	fast: fn,
	slow: new context.WebAssembly.Suspending(fn)
} }).exports.run;`;

// What follows the trampolines in the fixup's imports. Each binding is dropped, so each must be the one checkPair stands in for.
const FIXUP_REST = `
				["main"]: {
					__proto__: null,
					["_initialize"]: Object.assign(exports1._initialize, { _jcoMaySuspend: false })
				},
				["shim"]: {
					__proto__: null,
					["$imports"]: exports0.$imports
				}`;

export function leanGlue(
  glue: string,
  build: { name: string; jspi: boolean; shim: Uint8Array; fixup: Uint8Array },
): string {
  const refuse = (what: string): never => {
    throw new Error(`${build.name}: ${what}`);
  };
  let text = glue;
  const replace = (re: RegExp, times: number, what: string, to: (...m: string[]) => string) => {
    let n = 0;
    text = text.replace(re, (...m: string[]) => {
      n++;
      return to(...m);
    });
    if (n !== times) refuse(`expected ${times} of ${what}, found ${n}`);
  };

  // Unlink. jco's shim (a table of trampolines) and fixup (which fills it) only break an import cycle, and the
  // functions behind it already exist, so the runner's core can import them directly.
  let trampolines = 0;
  try {
    trampolines = checkPair(build.shim, build.fixup);
  } catch (e) {
    refuse(`the shim and fixup modules are not the expected pair: ${(e as Error).message}`);
  }
  // The pair that was checked must be the pair the glue instantiates.
  for (const [variable, core] of [
    ["module1", "core2"],
    ["module2", "core3"],
  ])
    if (!text.includes(`\tconst ${variable} = getCoreModule("${build.name}.${core}.wasm");\n`))
      refuse(`${variable} is not ${core}`);
  const actual = new Map<string, string>();
  replace(
    /^\t+\(\{exports: exports0\} = yield instantiateCore\(yield module1\)\);\n/gm,
    1,
    "the shim",
    () => "",
  );
  replace(
    /^\t+\(\{exports: exports2\} = yield instantiateCore\(yield module2, \((_setGlobalCurrentThreadMeta\(CURRENT_TASK_META, \{[^}]*\}\)), \{([\s\S]*?)\n\t+\}\)\)\);\n/gm,
    1,
    "the fixup",
    (_, meta = "", imports = "") => {
      const block =
        /^\n\t+__proto__: null,\n\t+\["actual"\]: \{\n\t+__proto__: null,\n([\s\S]*?)\n\t+\},(\n[\s\S]*)$/.exec(
          imports,
        );
      if (block?.[2] !== FIXUP_REST)
        refuse("the fixup is not given exactly _initialize and the table");
      const lines = block?.[1]?.split("\n") ?? [];
      for (const line of lines) {
        const [, n, value = ""] = /^\t+\["(\d+)"\]: (.*?),?$/.exec(line) ?? [];
        const bare = value.replace(/^Object\.assign\((.*), \{ _jcoMaySuspend: false \}\)$/, "$1");
        // An expression over an instance's exports could not move above the core's instantiation.
        if (n === undefined || actual.has(n) || /\bexports\d/.test(bare))
          refuse(`trampoline line ${line.trim()}`);
        actual.set(n as string, bare);
      }
      if (actual.size !== trampolines)
        refuse(`expected ${trampolines} trampolines, found ${actual.size}`);
      return `\t\t\t${meta};\n\t\t\texports1._initialize();\n`;
    },
  );
  const used = new Set<string>();
  replace(/exports0\["(\d+)"\]/g, trampolines, "trampoline imports", (_, n = "") => {
    const value = actual.get(n);
    if (value === undefined || used.has(n)) refuse(`trampoline import ${n}`);
    used.add(n);
    return value as string;
  });
  replace(/^\t+let exports[02];\n/gm, 2, "the pair's variables", () => "");
  if (/\bexports[02]\b/.test(text)) refuse("the shim or fixup is still referenced");
  // Read only from a callback function, never from an import.
  text = text.replace(
    /(\["[^"]+"\]: )Object\.assign\((.*), \{ _jcoMaySuspend: false \}\)/g,
    "$1$2",
  );
  if (text.includes("_jcoMaySuspend: false")) refuse("an import is still wrapped");

  // Shared shapes. A subclass made per instance gives V8 new hidden classes each time; a function returning the shared
  // class does not. A static of the shared class must then be one the initializer sets again.
  replace(
    /class (Context\w+) extends (\w+) \{\n\t\tconstructor\(options\) \{\n\t\t\tsuper\((.*)\);\n\t\t\}\n\t\}/g,
    5,
    "per-instance classes",
    (_, sub = "", base = "", args = "") => {
      const bodies = [
        ...glue.matchAll(new RegExp(`^\\treturn class ${base} \\{\\n([\\s\\S]*?)^\\t\\}`, "gm")),
      ];
      const set = [
        ...glue.matchAll(new RegExp(`withConstructorStatics\\(${sub}, \\{([\\s\\S]*?)^\\}`, "gm")),
      ];
      if (bodies.length !== 1 || set.length !== 1) refuse(`the statics of ${base}`);
      for (const [, member = ""] of (bodies[0]?.[1] ?? "").matchAll(
        /^\t\tstatic (?:(?:async|get|set) )?\*?([#\w$]+|\{)/gm,
      )) {
        const key = new RegExp(`(?:^|\\n)\\s*${member.replace(/[^\w]/g, "\\$&")}: \\{`);
        if (!key.test(set[0]?.[1] ?? ""))
          refuse(`${base} has a static ${member} that is not set again`);
      }
      return `function ${sub}(options) {\n\t\treturn new ${base}(${args});\n\t}\n\t${sub}.prototype = ${base}.prototype;`;
    },
  );

  // jco instantiates a module per suspending import to skip suspension when the task may not block. The plain import
  // already returns or throws there, and the runner calls none outside its promising invoke.
  const helpers = text.split(CONDITIONAL).length - 1;
  if (
    helpers !== (build.jspi ? 1 : 0) ||
    (build.jspi && !text.includes(CONDITIONAL + CONDITIONAL_BODY))
  )
    refuse("the conditional helper is not the expected one");
  text = text.replace(
    CONDITIONAL + CONDITIONAL_BODY,
    () => `${CONDITIONAL}new context.WebAssembly.Suspending(fn);`,
  );
  return text;
}

// Runs the two modules on sentinels: shim export N must hand its arguments to actual N in order and hand back the result,
// and _initialize must start once.
function checkPair(shim: Uint8Array, fixup: Uint8Array): number {
  const exports = new WebAssembly.Instance(new WebAssembly.Module(shim as BufferSource)).exports;
  const names = Object.keys(exports).filter((n) => n !== "$imports");
  const calls: string[] = [];
  let initialized = 0;
  // A string of digits converts to every core value type, as an argument and as a result.
  const actual = Object.fromEntries(
    names.map((_, i) => [
      `${i}`,
      (...args: unknown[]) => {
        calls.push([i, ...args].join());
        return "99";
      },
    ]),
  );
  new WebAssembly.Instance(new WebAssembly.Module(fixup as BufferSource), {
    actual,
    main: {
      _initialize: () => {
        initialized++;
      },
    },
    shim: { $imports: exports.$imports as WebAssembly.Table },
  });
  if (initialized !== 1) throw new Error(`_initialize ran ${initialized} times`);
  for (let i = 0; i < names.length; i++) {
    const f = exports[`${i}`] as ((...a: string[]) => unknown) | undefined;
    if (!f) throw new Error(`no shim export ${i}`);
    calls.length = 0;
    const args = Array.from({ length: f.length }, (_, k) => `${k + 1}`);
    const result = f(...args);
    if (calls.length !== 1 || calls[0] !== [i, ...args].join())
      throw new Error(`shim export ${i} calls ${calls.join(" then ") || "nothing"}`);
    if (result !== undefined && String(result) !== "99")
      throw new Error(`shim export ${i} changes the result`);
  }
  return names.length;
}
