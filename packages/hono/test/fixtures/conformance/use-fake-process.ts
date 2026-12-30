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
};
const note = (event: string, more = {}) =>
  appendFileSync(s.log, `${JSON.stringify({ event, ...more })}\n`);
const real = globalThis.fetch;
const seen = new Set<string>();
let contained: string | undefined;

type Doc = { verbs: { verb: { capabilities: { interfaces?: string[] } } }[] };

if (s.respawnAfterDeployMs !== undefined || s.driftAfterDeploy) {
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const deploy = init?.method === "POST" && url.pathname.endsWith("/act/modules");
    // A new pass has new servers: its first deploy is to an origin not seen before, after the last pass's pair.
    if (deploy && !seen.has(url.origin)) {
      if (seen.size % 2 === 0) contained = url.origin;
      seen.add(url.origin);
    }
    const res = await real(input, init);
    if (url.origin !== contained) return res;
    if (deploy) {
      const at = Date.now();
      (globalThis as { fakeDeployedAt?: number }).fakeDeployedAt = at;
      note("deployed", { at });
    }
    if (!s.driftAfterDeploy || !url.pathname.endsWith("/.well-known/restact")) return res;
    const doc = (await res.json()) as Doc;
    const found = doc.verbs.find((e) => e.verb.capabilities.interfaces?.length);
    if (found) {
      found.verb.capabilities.interfaces?.pop();
      note("drifted");
    }
    return Response.json(doc, { status: res.status });
  };
}
