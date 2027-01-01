// Preloaded with --import: main.ts gets the fake wherever it asks for the process pool.
import { appendFileSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";

const fake = new URL("./fake-process.ts", import.meta.url).href;

registerHooks({
  resolve(specifier, context, next) {
    const found = next(specifier, context);
    return /\/runner\/(src|dist)\/node\/process\/index\.(ts|js)$/.test(found.url)
      ? { url: fake, shortCircuit: true }
      : found;
  },
});

// The leg deploys on the contained server before the pool's, so the first origin deployed to in a pass is the contained
// one. The fake runner cannot see HTTP, so what a scenario does to that server is done here.
const s = JSON.parse(readFileSync(process.env.FAKE_PROCESS_SCENARIO ?? "", "utf8")) as {
  log: string;
  respawnAfterDeployMs?: number;
  driftAfterDeploy?: boolean;
  driftWallAfterDeploy?: boolean;
  driftWallVerb?: string;
  verbCount?: number;
};
const note = (event: string, more = {}) =>
  appendFileSync(s.log, `${JSON.stringify({ event, ...more })}\n`);
const real = globalThis.fetch;
const seen = new Set<string>();
let contained: string | undefined;

type Capabilities = { interfaces?: string[]; maxDurationSeconds?: number };
type Doc = { verbs: { verb: { name: string; capabilities: Capabilities } }[] };

const altered = s.driftAfterDeploy || s.driftWallAfterDeploy || s.verbCount !== undefined;
if (s.respawnAfterDeployMs !== undefined || altered) {
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const deploy = init?.method === "POST" && url.pathname.endsWith("/act/modules");
    // A new pass has new servers: its first deploy is to an origin not seen before, after the last pass's pair.
    if (deploy && !seen.has(url.origin)) {
      if (seen.size % 2 === 0) contained = url.origin;
      seen.add(url.origin);
    }
    const res = await real(input, init);
    const discovery = url.pathname.endsWith("/.well-known/restact");
    // Both servers, so that the two documents stay equal. Only once deployed to: an empty list before that is normal.
    if (s.verbCount !== undefined && discovery && seen.has(url.origin)) {
      const doc = (await res.json()) as Doc;
      // Repeat the list so a scenario can add a duplicate as well as remove entries.
      doc.verbs = doc.verbs.concat(doc.verbs).slice(0, s.verbCount);
      note("resized", { side: url.origin === contained ? "contained" : "reference" });
      return Response.json(doc, { status: res.status });
    }
    if (url.origin !== contained) return res;
    if (deploy) {
      const at = Date.now();
      (globalThis as { fakeDeployedAt?: number }).fakeDeployedAt = at;
      note("deployed", { at });
    }
    const drifts = s.driftAfterDeploy || s.driftWallAfterDeploy;
    if (!drifts || !discovery) return res;
    const doc = (await res.json()) as Doc;
    if (s.driftAfterDeploy) {
      const found = doc.verbs.find((e) => e.verb.capabilities.interfaces?.length);
      if (found) {
        found.verb.capabilities.interfaces?.pop();
        note("drifted");
      }
    } else {
      // By default conf:slow, for which the leg sizes no wall.
      const index = doc.verbs.findIndex((e) => e.verb.name === (s.driftWallVerb ?? "slow"));
      const caps = doc.verbs[index]?.verb.capabilities;
      if (caps?.maxDurationSeconds !== undefined) {
        const from = caps.maxDurationSeconds;
        caps.maxDurationSeconds = from + 1;
        note("drifted", { index, from, to: from + 1 });
      }
    }
    return Response.json(doc, { status: res.status });
  };
}
