export type ObjectRoute =
  | { kind: "object"; path: string }
  // `pattern` has no leading slash; `prop` is the one /name after the verb, `extra` any segment after that.
  | { kind: "verb"; pattern: string; name: string; prop?: string; extra: boolean }
  | { kind: "second-verb" }
  | { kind: "invalid" };

// `rest` is the URL pathname after `<base>/v1`, still percent-encoded. §grammar lets a server decode first
// and then split, which is what catches `a%2F..%2Fb`, `%40x` and `..:verb`, all verbatim in the raw target.
export function parseObjectPath(rest: string): ObjectRoute {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rest);
  } catch {
    return { kind: "invalid" };
  }
  const segs = decoded.split("/").slice(1);
  let at = -1;
  let second = false;
  for (const [i, seg] of segs.entries()) {
    const name = seg.split(":", 1)[0] as string;
    if (seg === "" || seg.startsWith("@") || name === "." || name === "..") {
      return { kind: "invalid" };
    }
    if (seg.includes(":")) {
      if (at < 0) at = i;
      else second = true;
    }
  }
  if (at < 0) return { kind: "object", path: `/${segs.join("/")}` };
  if (second) return { kind: "second-verb" };
  const seg = segs[at] as string;
  const c = seg.indexOf(":");
  const own = seg.slice(0, c);
  // `/a/:x` names no object; only the service root takes an empty name.
  if (own === "" && at > 0) return { kind: "invalid" };
  const pattern = own === "" ? [] : [...segs.slice(0, at), own];
  const prop = segs[at + 1];
  return {
    kind: "verb",
    pattern: pattern.join("/"),
    name: seg.slice(c + 1),
    ...(prop === undefined ? {} : { prop }),
    extra: segs.length > at + 2,
  };
}
