// ADR 0045: the runtime's message and position of a failed verb, held beside its answer until the root decides
// whether the request's principal may read them.
import { isFullAuthority } from "./binding.ts";
import { routeKey } from "./path.ts";
import type { InvokeResult, Principal, VerbHeader } from "./types.ts";
import type { VerbsCtx } from "./verbs.ts";

export type Failure = {
  message: string;
  // The failed definition's header fields, as it ran; its code bytes are not kept.
  verb: Pick<VerbHeader, "pattern" | "name" | "owner" | "policy" | "declarations">;
  // True when the frame ran on lent authority (ADR 0038 section 6).
  lent: boolean;
};
export type Member = NonNullable<Extract<InvokeResult, { ok: false }>["failure"]>;

// Section 5: the message can quote anything, so no more than its end is read, a line at a time.
const TAIL = 8 * 1024;
const AT = /^\s+at /;
const POSITION = /eval_script:(\d{1,9})(?::(\d{1,9}))?\)?$/;

// The first eval_script frame of the unbroken run of `at` lines that ends the text. With no position, none of the
// three position members is sent.
function positionOf(message: string, name: string): Omit<Member, "message"> {
  const lines = message.slice(-TAIL).split("\n");
  let end = lines.length;
  while (end > 0 && lines[end - 1] === "") end--;
  let start = end;
  while (start > 0 && AT.test(lines[start - 1] as string)) start--;
  for (const l of lines.slice(start, end)) {
    const m = POSITION.exec(l);
    if (m) {
      const column = m[2] === undefined ? {} : { column: Number(m[2]) };
      return { source: { name }, line: Number(m[1]), ...column };
    }
  }
  return {};
}

// The member for `p`, or undefined. Any failure to decide withholds it (section 4).
export async function failureMember(
  ctx: VerbsCtx,
  p: Principal,
  f: Failure,
): Promise<Member | undefined> {
  try {
    if (f.message === "") return undefined;
    // On lent authority only the failed verb's owner with full authority may read it.
    if (f.lent && !(p.sub !== null && p.sub === f.verb.owner && isFullAuthority(p))) {
      return undefined;
    }
    if (!(await ctx.mayReplaceCode(ctx, p, f.verb)) || ctx.dl.expired()) return undefined;
    return { message: f.message, ...positionOf(f.message, routeKey(f.verb)) };
  } catch {
    return undefined;
  }
}
