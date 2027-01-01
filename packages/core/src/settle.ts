// ADR 0009 section 5: what a runner outcome becomes. `minted` is the runner's own attestation that the code
// is its, not a code the verb returned.
import type { Failure } from "./failure.ts";
import {
  CHILD_QUOTA,
  FAILED,
  INTEGRITY,
  isIntegrity,
  isOperator,
  OPERATOR,
  RESERVED_CODE,
  SCRIPT_FAILED,
  TRAPPED,
  UNAVAILABLE,
  UNSENDABLE,
} from "./texts.ts";

export type Settled = {
  status: number;
  code: string;
  detail: string;
  // A refusal that names several causes, one entry each (the owner quota's dimensions).
  errors?: { detail: string }[];
  // A native handler's Retry-After seconds, set by the core only (ADR 0040 section 6); never read from a verb's output.
  retryAfter?: number;
  // The runtime's message (ADR 0045 section 1), never part of the answer by itself.
  raised?: string;
  // That message with the verb that failed, set by the frame and carried up a composed call.
  failure?: Failure;
  // The verb chose the code: its own, unattested, in this frame or a called one (ADR 0049 section 8).
  own?: true;
  // The attested code this frame's verb returned, which `code` replaced.
  replaced?: string;
};

export const TOKEN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
// The codes only the server attests (draft §errors, plus the ones restact-js uses for its own conditions).
const SERVER_ONLY = new Set([
  "timeout",
  "cpu-budget",
  "quota",
  "call-limit",
  "memory-limit",
  "composition-cycle",
  "trap",
  "application-error",
  "disallowed-import",
  "not-declared",
  "forbidden-side-effect",
  "invalid-call-graph",
  "unauthorized",
  "unsupported-feature",
  "unsupported-consistency",
  "precondition-failed",
  "property-final",
  "object-too-large",
  "payload-too-large",
  "method-not-allowed",
  "invalid-component",
  "verb-unlinkable",
  "internal",
  "unavailable",
  "request-in-flight",
  "invalid-source",
  "unsupported-language",
  "cancelled",
  "host-error",
  "script-runtime",
  "script-frame",
  "invalid-verb-response",
  "signature-invalid",
]);
const OWN = { forbidden: 403, "not-found": 404, conflict: 409, "invalid-input": 422 } as const;
const MINTED: Record<string, [number, string?]> = {
  timeout: [504, "the verb exceeded its time limit"],
  quota: [429, CHILD_QUOTA],
  "cpu-budget": [429, "the verb exhausted its compute budget"],
  "memory-limit": [507, "the verb exceeded its memory limit"],
  trap: [500, TRAPPED],
  "invalid-verb-response": [500, UNSENDABLE],
  "unsupported-feature": [501],
  unavailable: [503, UNAVAILABLE],
};

// ADR 0032 section 4: the three deploy refusals of a verify-gated verb, the server's alone while webhook verification is on.
const WEBHOOK_ONLY = new Set(["secret-denied", "secret-not-bound", "secret-too-short"]);

export function settle(
  e: { code: string; message: string; minted: boolean },
  // Whether the frame is a script's: a component's or native handler's `script-error` is its own text.
  script: boolean,
  webhooks = false,
  // True while the host has site checks, whose `result-refused` a verb may then not raise (ADR 0049 section 9).
  checked = false,
): Settled {
  const { code, message } = e;
  const own = e.minted ? {} : { own: true as const };
  // Minted or not, an undeployed verb is the caller's miss (l.1233-1235).
  if (code === "verb-not-deployed") {
    return { status: 404, code: "not-found", detail: message, ...own };
  }
  if (e.minted) {
    const m = Object.hasOwn(MINTED, code) ? MINTED[code] : undefined;
    // A driver's message is never shown: two prefixes it mints select a fixed text (ADR 0023 section 5).
    if (code === "unavailable" && isOperator(message)) {
      return { status: 503, code, detail: OPERATOR };
    }
    if (m) {
      // Both texts come from the run itself; the runner's invalid-verb-response quotes a returned key.
      const quotes = code === "trap" || code === "invalid-verb-response";
      const raised = quotes ? { raised: message } : {};
      return { status: m[0], code, detail: m[1] ?? message, ...raised };
    }
    if (code === "host-error") {
      return { status: 500, code: "internal", detail: isIntegrity(message) ? INTEGRITY : FAILED };
    }
    return { status: 500, code: "internal", detail: "the verb failed" };
  }
  if (!TOKEN.test(code) || code.length > 64) {
    return { status: 422, code: "invalid-input", detail: message, ...own };
  }
  if (Object.hasOwn(OWN, code)) {
    return { status: OWN[code as keyof typeof OWN], code, detail: message, ...own };
  }
  const attested =
    SERVER_ONLY.has(code) ||
    (webhooks && WEBHOOK_ONLY.has(code)) ||
    (checked && code === "result-refused");
  if (attested) {
    return {
      status: 422,
      code: "invalid-input",
      detail: `${RESERVED_CODE(code)}: ${message}`,
      replaced: code,
      ...own,
    };
  }
  if (script && code === "script-error") {
    return { status: 422, code, detail: SCRIPT_FAILED, raised: message, ...own };
  }
  return { status: 422, code, detail: message, ...own };
}
