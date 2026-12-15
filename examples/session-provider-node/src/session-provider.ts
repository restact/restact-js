import type { PrincipalProvider } from "@restact/core";

export type Session = { userId: string; roles: string[]; tenant: string };

// No sid cookie is the anonymous caller. An unknown sid, or more than one, is refused.
export function sessionProvider(
  lookup: (id: string) => Promise<Session | undefined>,
): PrincipalProvider {
  return {
    configured: true,
    identityFields: ["Cookie"],
    challenge: 'Session realm="app.example"',
    async authenticate(request) {
      const header = request.headers.get("cookie") ?? "";
      const sids = [...header.matchAll(/(?:^|;\s*)sid=([^;]*)/g)].map((m) => m[1]);
      if (sids.length > 1) return { refuse: "unauthorized" };
      const sid = sids[0];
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
