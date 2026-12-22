const TITLES: Record<string, string> = {
  forbidden: "Forbidden",
  "delegation-bound": "Delegation bound",
  "invalid-input": "Invalid input",
  "invalid-source": "Invalid source",
  "not-found": "Not found",
  unauthorized: "Unauthorized",
  internal: "Internal error",
  unavailable: "Service unavailable",
  "method-not-allowed": "Method not allowed",
  conflict: "Conflict",
  "request-in-flight": "Request in flight",
  quota: "Quota exceeded",
  "precondition-failed": "Precondition failed",
  "object-too-large": "Object too large",
  "payload-too-large": "Payload too large",
  "unsupported-feature": "Unsupported feature",
  "unsupported-consistency": "Unsupported consistency",
  "unsupported-language": "Unsupported language",
};

export function problem(
  status: number,
  code: string,
  headers: Record<string, string> = {},
  extra: { detail?: string; errors?: unknown[]; restact_blocking_verbs?: string[] } = {},
): Response {
  const body = {
    type: "about:blank",
    title: TITLES[code] ?? code,
    status,
    restact_code: code,
    ...extra,
  };
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/problem+json", ...headers },
  });
}
