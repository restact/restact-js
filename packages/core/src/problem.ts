const TITLES: Record<string, string> = {
  forbidden: "Forbidden",
  "invalid-input": "Invalid input",
  "not-found": "Not found",
  unauthorized: "Unauthorized",
  internal: "Internal error",
  unavailable: "Service unavailable",
  "method-not-allowed": "Method not allowed",
  conflict: "Conflict",
  "precondition-failed": "Precondition failed",
  "object-too-large": "Object too large",
};

export function problem(
  status: number,
  code: string,
  headers: Record<string, string> = {},
): Response {
  const body = { type: "about:blank", title: TITLES[code] ?? code, status, restact_code: code };
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/problem+json", ...headers },
  });
}
