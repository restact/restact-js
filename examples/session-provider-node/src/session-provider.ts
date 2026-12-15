import type { PrincipalProvider } from "@restact/core";

export type Session = { userId: string; roles: string[]; tenant: string };

// No cookie is the anonymous caller. A cookie the app does not know is refused.
export function sessionProvider(
  lookup: (id: string) => Promise<Session | undefined>,
): PrincipalProvider {
  return {
    configured: true,
    identityFields: ["Cookie"],
    challenge: 'Session realm="app.example"',
    async authenticate(request) {
      const sid = /(?:^|;\s*)sid=([^;]*)/.exec(request.headers.get("cookie") ?? "")?.[1];
      if (sid === undefined) {
        return { principal: { sub: null, roles: [], groups: [], scopes: [], claims: new Map() } };
      }
      const session = await lookup(sid);
      if (!session) return { refuse: "unauthorized" };
      return {
        principal: {
          sub: session.userId,
          roles: session.roles,
          groups: [],
          scopes: [],
          claims: new Map([["tenant", session.tenant]]), // claims must be a Map
        },
      };
    },
  };
}
