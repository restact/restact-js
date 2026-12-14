// The wire between the pool and a child-process slot (ADR 0023 section 7): one JSON object per line, with the values JSON
// lacks written as tagged objects. A line never holds a raw newline, so a child's own diagnostics cannot split a frame, and
// the host re-checks every decoded message in dispatch.ts as it does for a thread.
import { Buffer } from "node:buffer";

// The most bytes one line may reach before the host stops reading it: a child that never ends a line must not fill the
// host's memory.
export const MAX_LINE_BYTES = 128 * 1024 * 1024;

// Splits the child's stdin into lines. A line is joined once, when its newline arrives: a scan of the whole buffer per chunk
// would make a 12 MiB job cost seconds.
export function lineReader(onLine: (line: string) => void): (chunk: string) => void {
  let parts: string[] = [];
  return (d) => {
    let from = 0;
    for (let i = d.indexOf("\n"); i >= 0; i = d.indexOf("\n", from)) {
      parts.push(d.slice(from, i));
      const line = parts.length === 1 ? (parts[0] as string) : parts.join("");
      parts = [];
      from = i + 1;
      onLine(line);
    }
    if (from < d.length) parts.push(d.slice(from));
  };
}

type Holder = Record<string, unknown>;

function replacer(this: Holder, key: string, value: unknown): unknown {
  // The holder's own value: Buffer.toJSON has already run on `value`.
  const raw = this[key];
  if (raw instanceof Uint8Array)
    return { $u8: Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString("base64") };
  if (typeof raw === "bigint") return { $big: raw.toString() };
  if (raw === undefined) return { $undef: 1 };
  if (typeof raw === "number" && (!Number.isFinite(raw) || Object.is(raw, -0)))
    return { $num: Object.is(raw, -0) ? "-0" : String(raw) };
  return value;
}

export const encode = (message: unknown): string => JSON.stringify(message, replacer);

const tag = (v: object): [string, unknown] | undefined => {
  const keys = Object.keys(v);
  const k = keys[0];
  return keys.length === 1 && k !== undefined && k.startsWith("$")
    ? [k, (v as Holder)[k]]
    : undefined;
};

function reviver(_key: string, value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  const t = tag(value);
  if (!t) return value;
  const [name, v] = t;
  if (name === "$u8" && typeof v === "string") return new Uint8Array(Buffer.from(v, "base64"));
  if (name === "$big" && typeof v === "string") return BigInt(v);
  if (name === "$undef") return undefined;
  if (name === "$num" && typeof v === "string") return Number(v);
  return value;
}

// Throws on a line that is not JSON or holds a bad tagged value; the caller treats that as a malformed message.
export const decode = (line: string): unknown => JSON.parse(line, reviver);
