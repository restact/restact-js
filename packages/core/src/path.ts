export type ObjectRoute = { kind: "object"; path: string } | { kind: "verb" } | { kind: "invalid" };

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
  let verb = false;
  for (const seg of segs) {
    const name = seg.split(":", 1)[0] as string;
    if (seg === "" || seg.startsWith("@") || name === "." || name === "..") {
      return { kind: "invalid" };
    }
    if (seg.includes(":")) verb = true;
  }
  return verb ? { kind: "verb" } : { kind: "object", path: `/${segs.join("/")}` };
}
