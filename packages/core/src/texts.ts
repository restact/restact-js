// ADR 0023 section 5: what a client reads in the problem detail of a 5xx from an invocation. The detail is the
// cause, then a clause that says whether the verb ran. No driver message reaches a client: two message prefixes a
// driver mints select a fixed text, and nothing else of the message is shown.
import type { Settled } from "./settle.ts";

export const NOTHING_RAN = "nothing ran, so the request can be retried";
export const MAY_HAVE_WRITTEN = "the verb may have written, so check state before retrying";
export const UNAVAILABLE = "the verb runner is unavailable";
export const FAILED = "the verb runner failed during the call";
// ADR 0045: what every caller reads where the text would be the runtime's own.
export const SCRIPT_FAILED = "the verb's script failed";
export const TRAPPED = "the verb's code faulted while it ran";
export const UNSENDABLE = "the verb returned a response the server cannot send";
// Raised before the root frame's driver call: a store read, a rebuild, or the executor itself refusing.
export const NOT_STARTED = "the verb could not be started";
export const INTEGRITY =
  "the verb runner failed its integrity check; the operator must reinstall it";
export const OPERATOR = "the verb runner needs its operator; nothing ran";

// The two messages a driver mints that the core reads: the runner's integrity failure and the pool's
// every-slot-lost refusal. A message that misses a prefix gets the general text.
const INTEGRITY_PREFIX = "the runner failed its integrity check";
const OPERATOR_PREFIX = "operator: ";
export const isIntegrity = (message: string) => message.startsWith(INTEGRITY_PREFIX);
export const isOperator = (message: string) => message.startsWith(OPERATOR_PREFIX);

// Admission's refusals (ADR 0036): fixed causes that name no principal and no figure.
export const CHILD_QUOTA = "the caller's daily child-time quota cannot cover this call";
export const CALLER_FULL = "the caller is holding as many verb calls or bytes as the server allows";
export const WEBHOOK_FULL = "the owner's webhook account has too many deliveries in flight";
export const HOST_FULL = "the server is holding as many bytes for verb calls as it allows";
export const TOO_LARGE = "the call is larger than the server will hold for one call";

// ADR 0038: the fixed details of runs-as-owner's refusals; none repeats a value from a caller or a record.
export const RUNS_AS_HELD = "the stored verb needs runs-as-owner, which this server does not run";
export const RUNS_AS_VALUE = "parameter runs_as must be owner or caller";
export const RUNS_AS_ANON = "an anonymous deployer has no authority to lend";
export const RUNS_AS_OWNER_ONLY = "this verb runs as its owner; only its owner may replace it";
export const RUNS_AS_CLEARS_GATE =
  "state runs_as when clearing verify on a verb that runs as its owner";
export const DELEGATED_CODE =
  "a delegated credential may not replace the code of a verb that runs as its owner";
export const DELEGATED_POLICY =
  "a delegated credential may not change the policy of a verb that runs as its owner";
// ADR 0027 section 7.
export const CASCADE_RUNS_AS =
  "a verb on this object runs as its owner, so it does not go with the object and sending this request again will not work; delete each verb in restact_blocking_verbs first, then the object";
export const CASCADE_REFUSED =
  "the request asks with _cascade=refuse that no verb be removed and this object has verbs, so sending it again will not work; delete each verb in restact_blocking_verbs first, then the object";
// ADR 0038 section 6: a composed child below a switch runs only code its owner wrote with full authority.
export const LENT_CHILD_NOT_OWNER =
  "a composed verb's code was not written by its owner, so it cannot run with lent authority now";
export const LENT_CHILD_DELEGATED =
  "a composed verb's code was not written with its owner's full authority, so it cannot run with lent authority; its owner saving it again ends this";
// ADR 0043: a lent frame reaches only an owner its lender is or the calling verb's owner chose. Fixed, naming no principal.
export const LENT_REACH =
  "a verb in this request would run with lent authority, but the verb it reaches belongs to another principal that neither lends this authority nor was chosen by the calling verb's owner";
// ADR 0038 section 7: fixed, so a refusal says nothing about the owner or the write targets.
export const OWNER_RUN_OUTSIDE_SCOPE =
  "this verb runs as another principal, outside the request's write scope";
export const RUNS_AS_WARNING = "anyone may run this verb as its owner";
export const SHARED_LINK_WARNING =
  "a link to this page that gains a query parameter is refused with 400; * in request_query accepts and drops such parameters";
export const RUNS_AS_CANNOT = "this verb cannot run as its owner now";
// ADR 0052: fixed, so it names no verb and no author.
export const UNTRUSTED_AUTHOR =
  "a verb in this request would run with the authority of someone who did not save its code, and this server allows that only for authors its operator trusts";
// ADR 0052: what a deploy tells the author of a verb that others, or everyone, will be refused.
export const OTHERS_REFUSED =
  "this verb runs with its caller's authority, and this server refuses that for signed-in callers other than you; deploy it without object and compose";
export const DELEGATED_SAVE =
  "this verb runs with its caller's authority, and this server refuses that for signed-in callers other than you, because a delegated credential saved this code; save it again with a full one, or deploy it without object and compose";
export const NO_OWNER_TO_TRUST =
  "this verb runs with its caller's authority, and this server refuses that for every signed-in caller, because it has no owner; deploy it without object and compose";
export const OWNER_DID_NOT_SAVE =
  "this verb runs with its caller's authority, and this server refuses that for every signed-in caller, the verb's owner included, because its owner did not save this code; its owner must save it again";
// ADR 0051: fixed, so it names no verb and no person.
export const OWNER_REFUSED =
  "a verb in this request runs as its owner, and this server runs nothing as that owner now";
export const RUNS_AS_TOKEN = "runs-as-owner";
// ADR 0040: fixed causes for native verbs; a host's own error text never reaches a client.
export const NATIVE_UNAVAILABLE = "a service the verb depends on is unavailable";
export const NOTHING_WRITTEN = "nothing was written, so the request can be retried";
export const NATIVE_FAILED = "the verb failed";
export const NATIVE_TOO_LARGE = "the verb's output is larger than the server allows";
export const NATIVE_KEY = "the verb at this route is provided by the server and cannot be written";
export const NATIVE_SHADOW = "a server-provided verb covers this route";
export const NATIVE_NO_CODE = "the verb has no code representation";
export const REVOKED = "the invocation has ended";
export const NATIVE_NO_QUERY = "object queries are not available here";
export const NATIVE_FULL = "the verb is running as many calls as the server allows";
// ADR 0049: fixed, so a refusal or a failed hook says nothing of the rule or the value.
export const RESULT_REFUSED = "the site's rules refused this result";
export const CHECK_FAILED = "the server could not check this result";
export const VERB_RAISED = "the verb raised an error";
export const RESERVED_CODE = (code: string) =>
  `the verb returned ${code}, a code only the server attests`;

// What a refused PUT that meant to create a verb is told, on the bare verb and on `/code` alike.
export const CREATE_OR_EDIT =
  "create a verb with POST /act/modules, and edit an existing one with PUT on its /code";
export const UPLOAD_PRECONDITION =
  "an upload takes If-None-Match: *, which creates a verb and never replaces one, and no other If-None-Match or If-Match";

export const withClause = (cause: string, clause: string) => `${cause}; ${clause}`;

// Retry-After is at least a second and at most 30 (the failed-start backoff's ceiling).
const MIN_RETRY_S = 1;
const MAX_RETRY_S = 30;
// A driver's `retryAfterMs`: the remaining whole seconds rounded up, or 1 where it gives none that is usable.
export function retryAfterSeconds(ms: unknown): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return String(MIN_RETRY_S);
  return String(Math.min(MAX_RETRY_S, Math.max(MIN_RETRY_S, Math.ceil(ms / 1000))));
}

export type ClientAnswer = { detail: string; headers: Record<string, string> };

export const childQuotaAnswer = (ms: unknown): ClientAnswer => ({
  detail: withClause(CHILD_QUOTA, NOTHING_RAN),
  headers: { "retry-after": retryAfterSeconds(ms) },
});

// The answer a root frame gives for `s`, the settled outcome of its driver call, or undefined where the
// status is outside the cases this section covers. `fresh` is a driver-minted outcome that is not one of the
// root's own recorded refusals, which is the only kind a retry hint or a "nothing ran" may rest on.
export function clientAnswer(
  s: Settled,
  fresh: { retryAfterMs?: unknown } | undefined,
  // The tree's write count (ADR 0040 section 6): a recorded hint is sent only while nothing in the tree wrote, since
  // a 503 releases the Idempotency-Key claim and a retry on the hint would run that write again.
  writes = 0,
): ClientAnswer | undefined {
  if (s.status === 429 && s.code === "quota" && s.detail === CHILD_QUOTA) {
    return fresh === undefined
      ? { detail: withClause(CHILD_QUOTA, MAY_HAVE_WRITTEN), headers: {} }
      : childQuotaAnswer(fresh.retryAfterMs);
  }
  if (s.status === 503 && s.code === "unavailable") {
    if (s.retryAfter !== undefined) {
      return writes === 0
        ? {
            detail: withClause(s.detail, NOTHING_WRITTEN),
            headers: { "retry-after": String(s.retryAfter) },
          }
        : { detail: withClause(s.detail, MAY_HAVE_WRITTEN), headers: {} };
    }
    if (fresh === undefined) {
      // A parent passed a child's refusal up after its own work began.
      const cause = s.detail === OPERATOR ? UNAVAILABLE : s.detail;
      return { detail: withClause(cause, MAY_HAVE_WRITTEN), headers: {} };
    }
    if (s.detail === OPERATOR) return { detail: OPERATOR, headers: {} };
    return {
      detail: withClause(UNAVAILABLE, NOTHING_RAN),
      headers: { "retry-after": retryAfterSeconds(fresh.retryAfterMs) },
    };
  }
  // A child's admission refusal that its parent passed up: the root's run had begun.
  if (
    fresh === undefined &&
    ((s.status === 429 &&
      s.code === "quota" &&
      (s.detail === CALLER_FULL || s.detail === WEBHOOK_FULL)) ||
      (s.status === 413 && s.code === "payload-too-large" && s.detail === TOO_LARGE))
  ) {
    return { detail: withClause(s.detail, MAY_HAVE_WRITTEN), headers: {} };
  }
  if (s.status === 504 && s.code === "timeout") {
    return { detail: withClause(s.detail, MAY_HAVE_WRITTEN), headers: {} };
  }
  if (s.status === 500 && s.code === "internal" && s.detail === FAILED) {
    return { detail: withClause(FAILED, MAY_HAVE_WRITTEN), headers: {} };
  }
  return undefined;
}
