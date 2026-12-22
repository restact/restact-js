import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The alarm for a stale restact-conformance pin (ADR 0008, slow.yml). It reports a version release of restactd newer
// than the pinned one. Nightlies and drafts do not count. Anything that keeps the check from being made is a problem
// too, so silence means the pin is current.
type Release = { tagName: string; publishedAt: string; isDraft: boolean };

const isRelease = (value: unknown): value is Release => {
  const r = value as Partial<Release> | null | undefined;
  return (
    typeof r?.tagName === "string" &&
    typeof r.publishedAt === "string" &&
    !Number.isNaN(Date.parse(r.publishedAt)) &&
    typeof r.isDraft === "boolean"
  );
};

export function pinProblems(pin: string, releases: unknown): string[] {
  if (!Array.isArray(releases) || !releases.every(isRelease)) {
    return ["the restactd release list is not a list of { tagName, publishedAt, isDraft }"];
  }
  const published = releases.filter((r) => !r.isDraft);
  const pinned = published.find((r) => r.tagName === pin);
  if (!pinned) {
    return [`the pinned restactd release ${pin} is not in the release list`];
  }
  const after = Date.parse(pinned.publishedAt);
  const newer = published
    .filter((r) => /^v\d/.test(r.tagName) && Date.parse(r.publishedAt) > after)
    .map((r) => r.tagName);
  if (newer.length === 0) return [];
  return [
    `restactd has releases newer than the pin ${pin}: ${newer.join(", ")}. Move RESTACT_CONFORMANCE_TAG, its asset ` +
      "and sha256 in ci.yml together with the expected lists (ADR 0008).",
  ];
}

// ci.yml is the one place that states the pin.
export function readPin(ciYmlText: string): string {
  const tags = [...ciYmlText.matchAll(/^[ \t]*RESTACT_CONFORMANCE_TAG:[ \t]*(\S+)[ \t]*$/gm)];
  const tag = tags[0]?.[1];
  if (tags.length !== 1 || !tag) {
    throw new Error(`expected one RESTACT_CONFORMANCE_TAG line, found ${tags.length}`);
  }
  return tag;
}

// CLI: the JSON of `gh release list` on stdin. Exit 1 on any problem; unparsable input throws, which exits 1 too.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const pin = readPin(
    readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"),
  );
  const problems = pinProblems(pin, JSON.parse(readFileSync(0, "utf8")));
  if (problems.length > 0) {
    console.error(problems.join("\n"));
    process.exitCode = 1;
  } else {
    console.log(`the conformance pin ${pin} is current`);
  }
}
