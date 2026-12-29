// Field encodings of the process executor's frames (ADR 0024 section 3): one cursor over a frame body, and the read,
// size and write of each field type. Bytes carry no type tags and no names, so decoding follows a type from the
// frame's row or the WIT table, and a value is built only from that type. Pure ES2022: it runs in the host and in the
// child, so it has no node: import.
export type FrameBreach = "bad-frame" | "bad-frame-type" | "bad-utf8";
export type CodecBreach = FrameBreach | "malformed" | "bad-log-field" | "bad-outcome";

// WitType plus the frame-only integers, written out so nested positions take them too. A WitType is a FieldType.
export type FieldType =
  | { k: "string" }
  | { k: "f64" }
  | { k: "u64" }
  | { k: "bool" }
  | { k: "bytes" }
  | { k: "void" }
  | { k: "u8" }
  | { k: "u32" }
  | { k: "safe" } // a u64 read as a number: over 2^53 - 1 is refused
  | { k: "option"; of: FieldType }
  | { k: "list"; of: FieldType }
  | { k: "tuple"; of: readonly FieldType[] }
  | { k: "record"; fields: readonly { name: string; type: FieldType; optional: boolean }[] }
  | { k: "variant"; cases: readonly { tag: string; type: FieldType | null }[] }
  | { k: "enum"; cases: readonly string[] };

// Thrown between the readers of one decode, and caught by the frame decoder; it never leaves it.
export class WireFault extends Error {
  readonly why: CodecBreach | "over-cap";
  constructor(why: CodecBreach | "over-cap") {
    super(why);
    this.why = why;
  }
}

export type Cursor = {
  readonly body: Uint8Array;
  readonly view: DataView;
  pos: number;
  items: number; // list items read so far, across every list of the frame
  readonly maxItems: number;
};

export function cursor(body: Uint8Array, maxItems: number): Cursor {
  return {
    body,
    view: new DataView(body.buffer, body.byteOffset, body.byteLength),
    pos: 0,
    items: 0,
    maxItems,
  };
}

// Fatal, and the byte order mark kept: the default strips a leading U+FEFF and so changes the string.
const DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const ENCODER = new TextEncoder();
const MAX_U32 = 0xffffffff;
const TWO_32 = 4294967296;

const isBytes = (v: unknown): v is Uint8Array =>
  ArrayBuffer.isView(v) && Object.prototype.toString.call(v) === "[object Uint8Array]";
const isObject = (v: unknown): v is { [k: string]: unknown } =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isInt = (v: unknown, max: number): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= max;

// The fewest bytes one value of the type takes, so a list's count can be checked against the body before any item is read.
function minSize(t: FieldType): number {
  switch (t.k) {
    case "u8":
    case "bool":
    case "enum":
    case "option":
    case "variant":
      return 1;
    case "u32":
    case "string":
    case "bytes":
    case "list":
      return 4;
    case "u64":
    case "f64":
    case "safe":
      return 8;
    case "tuple":
      return t.of.reduce((n, m) => n + minSize(m), 0);
    case "record":
      return t.fields.reduce((n, f) => n + (f.optional ? 1 : minSize(f.type)), 0);
    case "void":
      return 0;
  }
}

function need(c: Cursor, n: number): void {
  if (n > c.body.length - c.pos) throw new WireFault("bad-frame");
}

function u32(c: Cursor): number {
  need(c, 4);
  const v = c.view.getUint32(c.pos, true);
  c.pos += 4;
  return v;
}

function u8(c: Cursor): number {
  need(c, 1);
  return c.body[c.pos++] as number;
}

// Decodes fields from c.body. Throws WireFault. No array or buffer is sized from a count: bytes are taken as a view,
// and lists grow by push once the count is known to fit.
export function readField(c: Cursor, t: FieldType): unknown {
  switch (t.k) {
    case "u8":
      return u8(c);
    case "u32":
      return u32(c);
    case "safe": {
      need(c, 8);
      const lo = c.view.getUint32(c.pos, true);
      const hi = c.view.getUint32(c.pos + 4, true);
      if (hi > 0x1fffff) throw new WireFault("bad-frame");
      c.pos += 8;
      return hi * TWO_32 + lo;
    }
    case "u64": {
      need(c, 8);
      const v = c.view.getBigUint64(c.pos, true);
      c.pos += 8;
      return v;
    }
    case "f64": {
      need(c, 8);
      const v = c.view.getFloat64(c.pos, true);
      c.pos += 8;
      return v;
    }
    case "bool": {
      const b = u8(c);
      if (b > 1) throw new WireFault("bad-frame");
      return b === 1;
    }
    case "string": {
      const n = u32(c);
      need(c, n);
      let s: string;
      try {
        s = DECODER.decode(c.body.subarray(c.pos, c.pos + n));
      } catch {
        throw new WireFault("bad-utf8");
      }
      c.pos += n;
      return s;
    }
    case "bytes": {
      const n = u32(c);
      need(c, n);
      const v = new Uint8Array(c.body.buffer, c.body.byteOffset + c.pos, n);
      c.pos += n;
      return v;
    }
    case "void":
      return undefined;
    case "option": {
      const b = u8(c);
      if (b > 1) throw new WireFault("bad-frame");
      return b === 0 ? undefined : readField(c, t.of);
    }
    case "enum": {
      const i = u8(c);
      if (i >= t.cases.length) throw new WireFault("bad-frame");
      return t.cases[i];
    }
    case "variant": {
      const i = u8(c);
      if (i >= t.cases.length) throw new WireFault("bad-frame");
      const k = t.cases[i] as (typeof t.cases)[number];
      const out = Object.create(null) as Record<string, unknown>;
      out.tag = k.tag;
      if (k.type) out.val = readField(c, k.type);
      return out;
    }
    case "list": {
      const n = u32(c);
      // A count that the rest of the body cannot hold is a lie; no item is read for it and nothing is allocated for it.
      if (n * Math.max(1, minSize(t.of)) > c.body.length - c.pos) throw new WireFault("bad-frame");
      if (n > c.maxItems - c.items) throw new WireFault("over-cap");
      c.items += n;
      const out: unknown[] = [];
      for (let i = 0; i < n; i++) out.push(readField(c, t.of));
      return out;
    }
    case "tuple": {
      const out: unknown[] = [];
      for (const m of t.of) out.push(readField(c, m));
      return out;
    }
    case "record": {
      const out = Object.create(null) as Record<string, unknown>;
      for (const f of t.fields) {
        if (f.optional) {
          const b = u8(c);
          if (b > 1) throw new WireFault("bad-frame");
          if (b === 0) continue;
        }
        out[f.name] = readField(c, f.type.k === "option" && f.optional ? f.type.of : f.type);
      }
      return out;
    }
  }
}

// What TextEncoder would write for s, counted without encoding it: a lone surrogate is U+FFFD, three bytes.
export function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const u = s.charCodeAt(i);
    if (u < 0x80) n += 1;
    else if (u < 0x800) n += 2;
    else if (u >= 0xd800 && u < 0xdc00 && i + 1 < s.length) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next < 0xe000) {
        n += 4;
        i++;
      } else n += 3;
    } else n += 3;
  }
  return n;
}

const absent = (v: unknown): boolean => v === undefined || v === null;
const bare = (t: FieldType & { k: "record" }, i: number): FieldType => {
  const f = t.fields[i] as { type: FieldType; optional: boolean };
  return f.optional && f.type.k === "option" ? f.type.of : f.type;
};

// An optional field as fieldSize and writeField both read it. A plain read, so an import's answer may be a class instance
// or have getters, except that a name only Object.prototype holds is absent: nothing the host built has it.
function optionalField(o: { [k: string]: unknown }, k: string): unknown {
  if (Object.hasOwn(Object.prototype, k)) {
    let p: object | null = o;
    while (p !== null && p !== Object.prototype && !Object.hasOwn(p, k))
      p = Object.getPrototypeOf(p);
    if (p === Object.prototype) return undefined;
  }
  return o[k];
}

// Counts list items while sizing: the first one past `max` ends it with an over-cap WireFault, so what follows is not
// read.
export type ItemCount = { items: number; readonly max: number };

// The bytes writeField writes for v, or undefined when v does not fit t. Values are read as jco's lowering reads them:
// ordinary property reads (for an optional field, see optionalField), null or undefined for an absent option, a tuple
// from an array's first members. A value of another JS type is refused, never coerced.
export function fieldSize(t: FieldType, v: unknown, c?: ItemCount): number | undefined {
  switch (t.k) {
    case "u8":
      return isInt(v, 255) ? 1 : undefined;
    case "u32":
      return isInt(v, MAX_U32) ? 4 : undefined;
    case "safe":
      return isInt(v, Number.MAX_SAFE_INTEGER) ? 8 : undefined;
    case "u64":
      return typeof v === "bigint" ? 8 : undefined;
    case "f64":
      return typeof v === "number" ? 8 : undefined;
    case "bool":
      return typeof v === "boolean" ? 1 : undefined;
    case "string":
      return typeof v === "string" ? 4 + utf8Length(v) : undefined;
    case "bytes":
      return isBytes(v) ? 4 + v.length : undefined;
    case "void":
      return 0;
    case "enum":
      return typeof v === "string" && t.cases.includes(v) ? 1 : undefined;
    case "option": {
      if (absent(v)) return 1;
      const n = fieldSize(t.of, v, c);
      return n === undefined ? undefined : 1 + n;
    }
    case "variant": {
      if (!isObject(v)) return undefined;
      const tag = v.tag;
      const k = t.cases.find((x) => x.tag === tag);
      if (!k) return undefined;
      if (!k.type) return 1;
      const n = fieldSize(k.type, v.val, c);
      return n === undefined ? undefined : 1 + n;
    }
    case "list": {
      if (!Array.isArray(v)) return undefined;
      let total = 4;
      for (let i = 0; i < v.length; i++) {
        if (c && ++c.items > c.max) throw new WireFault("over-cap");
        const n = fieldSize(t.of, v[i], c);
        if (n === undefined) return undefined;
        total += n;
      }
      return total;
    }
    case "tuple": {
      if (!Array.isArray(v) || v.length < t.of.length) return undefined;
      let total = 0;
      for (let i = 0; i < t.of.length; i++) {
        const n = fieldSize(t.of[i] as FieldType, v[i], c);
        if (n === undefined) return undefined;
        total += n;
      }
      return total;
    }
    case "record": {
      if (!isObject(v)) return undefined;
      let total = 0;
      for (let i = 0; i < t.fields.length; i++) {
        const f = t.fields[i] as { name: string; optional: boolean };
        const x = f.optional ? optionalField(v, f.name) : v[f.name];
        if (f.optional) {
          if (absent(x)) {
            total += 1;
            continue;
          }
          const n = fieldSize(bare(t, i), x, c);
          if (n === undefined) return undefined;
          total += 1 + n;
        } else {
          const n = fieldSize((t.fields[i] as { type: FieldType }).type, x, c);
          if (n === undefined) return undefined;
          total += n;
        }
      }
      return total;
    }
  }
}

export type Writer = {
  readonly bytes: Uint8Array;
  readonly view: DataView;
  pos: number;
  items: number; // list items written so far, across every list of the frame
};

export function writer(size: number): Writer {
  const bytes = new Uint8Array(size);
  return { bytes, view: new DataView(bytes.buffer), pos: 0, items: 0 };
}

// Writes v as t. Call it only after fieldSize said v fits t; a value that changed since (a getter) can make it throw
// or write a different length, so callers check the position afterwards.
export function writeField(w: Writer, t: FieldType, v: unknown): void {
  switch (t.k) {
    case "u8":
    case "bool":
      w.bytes[w.pos++] = t.k === "bool" ? (v ? 1 : 0) : (v as number);
      return;
    case "u32":
      w.view.setUint32(w.pos, v as number, true);
      w.pos += 4;
      return;
    case "safe":
      w.view.setUint32(w.pos, (v as number) % TWO_32, true);
      w.view.setUint32(w.pos + 4, Math.floor((v as number) / TWO_32), true);
      w.pos += 8;
      return;
    case "u64":
      w.view.setBigUint64(w.pos, BigInt.asUintN(64, v as bigint), true);
      w.pos += 8;
      return;
    case "f64":
      w.view.setFloat64(w.pos, v as number, true);
      w.pos += 8;
      return;
    case "string": {
      const s = v as string;
      const n = utf8Length(s);
      w.view.setUint32(w.pos, n, true);
      ENCODER.encodeInto(s, w.bytes.subarray(w.pos + 4, w.pos + 4 + n));
      w.pos += 4 + n;
      return;
    }
    case "bytes": {
      const b = v as Uint8Array;
      w.view.setUint32(w.pos, b.length, true);
      w.bytes.set(b, w.pos + 4);
      w.pos += 4 + b.length;
      return;
    }
    case "void":
      return;
    case "enum":
      w.bytes[w.pos++] = t.cases.indexOf(v as string);
      return;
    case "option":
      if (absent(v)) w.bytes[w.pos++] = 0;
      else {
        w.bytes[w.pos++] = 1;
        writeField(w, t.of, v);
      }
      return;
    case "variant": {
      const o = v as { tag: string; val?: unknown };
      const i = t.cases.findIndex((x) => x.tag === o.tag);
      w.bytes[w.pos++] = i;
      const k = t.cases[i] as { type: FieldType | null };
      if (k.type) writeField(w, k.type, o.val);
      return;
    }
    case "list": {
      const a = v as unknown[];
      // One read, as the wire holds it: the count a reader checks is the items written, whatever length answers next.
      const n = a.length >>> 0;
      w.view.setUint32(w.pos, n, true);
      w.pos += 4;
      w.items += n;
      for (let i = 0; i < n; i++) writeField(w, t.of, a[i]);
      return;
    }
    case "tuple": {
      const a = v as unknown[];
      for (let i = 0; i < t.of.length; i++) writeField(w, t.of[i] as FieldType, a[i]);
      return;
    }
    case "record": {
      const o = v as { [k: string]: unknown };
      for (let i = 0; i < t.fields.length; i++) {
        const f = t.fields[i] as { name: string; optional: boolean };
        const x = f.optional ? optionalField(o, f.name) : o[f.name];
        if (f.optional) {
          if (absent(x)) {
            w.bytes[w.pos++] = 0;
            continue;
          }
          w.bytes[w.pos++] = 1;
        }
        writeField(w, bare(t, i), x);
      }
      return;
    }
  }
}
