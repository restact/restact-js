// A tiny import scanner shared by the child-bundle generator and the tests that pin its closure.

// Walk the source skipping comments and string/template literals. A string counts as a specifier only
// when the code before it ends in `from`, `import` or `import(`; a regex over the text would also match
// words inside error-message strings (jco's glue says "instance import 'path'"). `code` is the source with
// every literal blanked, for the global-read scan. shortcut: `${...}` inside a template is skipped and a
// regex literal holding a quote can derail the walk; upgrade to a real tokenizer if either shows up.
export function scan(src: string): { specs: string[]; code: string } {
  const specs: string[] = [];
  let code = "";
  let before = "";
  for (let i = 0; i < src.length; ) {
    const c = src[i] as string;
    if (c === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i++;
    } else if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? src.length : end + 2;
    } else if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) j += src[j] === "\\" ? 2 : 1;
      const body = src.slice(i + 1, j);
      const isSpec = /(?:\bfrom|\bimport\s*\(?)\s*$/.test(before);
      if (isSpec && (c !== "`" || !body.includes("${"))) specs.push(body);
      code += '""';
      before = "";
      i = j + 1;
    } else {
      code += c;
      before = (before + c).slice(-12);
      i++;
    }
  }
  return { specs, code };
}
