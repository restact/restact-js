// ADR 0011 section 6: the pure response rules of the HTTP Verbs draft. Signatures only until T1 lands.
export type Kind = "function" | "action";
export type Grant = "none" | "same-origin" | "listed-origins";
export type Checked<T> = { ok: true; value: T } | { ok: false; detail: string };
// What a rule needs to know of the verb: its kind, its redirect grant and the operator's listed origins.
export type Ctx = { kind: Kind; grant: Grant; origins: readonly string[] };

const todo = (): never => {
  throw new Error("not implemented");
};

// H§http-status: the status a verb may set, per kind and grant.
export function checkStatus(_kind: Kind, _grant: Grant, _status: number): Checked<number> {
  return todo();
}
// H§http-headers: one response field a verb sets; the value is what the server sends, rebuilt where the draft says.
export function checkHeader(
  _ctx: Ctx,
  _name: string,
  _value: string,
): Checked<{ name: string; value: string }> {
  return todo();
}
// H§http-headers: the names and values set total at most 8192 bytes.
export function checkTotal(_entries: readonly (readonly [string, string])[]): Checked<true> {
  return todo();
}
// H§http-location: `status` decides which forms the grant admits (201, 302, 303).
export function checkLocation(
  _value: string,
  _o: { grant: Grant; origins: readonly string[]; status: number },
): Checked<string> {
  return todo();
}
// H§http-content-type: one media type whose essence is the essence of a declared type.
export function checkContentType(_value: string, _declared: readonly string[]): Checked<string> {
  return todo();
}
// H§http-status and H§http-headers: the rules that need more than one part. `fields` is keyed by lowercase name.
export function checkResponse(_r: {
  status: number;
  fields: Readonly<Record<string, string>>;
  bodyLength: number;
}): Checked<true> {
  return todo();
}
