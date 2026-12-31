// Runs the walkthrough and prints one line per step: who asked, what, the status, and the part of the answer that matters.
import { createExample, type Step, walkthrough } from "./example.ts";

function gist(s: Step): string {
  const b = s.body as {
    restact_code?: string;
    detail?: string;
    route?: string;
    verbs?: { route: string; verb: { capabilities: { interfaces: string[] } } }[];
  };
  if (s.name === "grants") {
    return (b.verbs ?? [])
      .map(
        (v) =>
          `${v.route} has ${v.verb.capabilities.interfaces.map((i) => i.replace("rest-act:plugin/", "")).join(", ")}`,
      )
      .join("; ");
  }
  if (b.restact_code) return `${b.restact_code}: ${b.detail ?? ""}`;
  if (b.route !== undefined) return `deployed ${b.route}`;
  // A list is the verb's own answer; other JSON bodies add nothing to the line.
  if (Array.isArray(s.body)) return JSON.stringify(s.body);
  return typeof s.body === "string" ? s.body : "";
}

const ex = await createExample();
try {
  for (const s of await walkthrough(ex)) {
    console.log(`${s.who.padEnd(5)} ${s.method.padEnd(4)} ${s.path}`);
    const g = gist(s);
    console.log(`      ${s.status}${g ? `  ${g}` : ""}`);
  }
} finally {
  await ex.close();
}
