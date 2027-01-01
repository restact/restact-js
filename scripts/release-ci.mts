// Refuses a release whose commit CI has not tested on main. The release workflow runs it before it installs anything:
// node scripts/release-ci.mts <commit>, with GITHUB_REPOSITORY and GH_TOKEN (contents: read, actions: read).
import { pathToFileURL } from "node:url";

/** The jobs of ci.yml that test the code. A docs-only change skips them and the run still reports success. */
export const TEST_JOBS = ["ci", "presets-2404", "uid", "test-node24", "conformance"];

export type Run = {
  id: number;
  event: string;
  head_branch: string | null;
  head_sha: string;
  status: string | null;
  conclusion: string | null;
  html_url: string;
};
export type Job = { name: string; conclusion: string | null };
type Get = (path: string) => Promise<unknown>;

/** Null when the commit may be released, else the reason and what to do about it. */
export async function refusal(sha: string, get: Get): Promise<string | null> {
  const { status } = (await get(`compare/main...${sha}`)) as { status: string };
  if (status !== "behind" && status !== "identical")
    return `${sha} is not on main. Merge it, then tag the commit on main.`;
  const { workflow_runs } = (await get(
    `actions/workflows/ci.yml/runs?head_sha=${sha}&branch=main&event=push&per_page=100`,
  )) as { workflow_runs: Run[] };
  // The query asks for this already; a pull request's run must not count if the API ever ignores a filter.
  const runs = workflow_runs.filter(
    (r) => r.head_sha === sha && r.event === "push" && r.head_branch === "main",
  );
  if (runs.length === 0)
    return `${sha} has no CI run from a push to main. Wait for its run to start and pass, then rerun this job. If a later push to main included this commit, tag that push's commit.`;
  const why: string[] = [];
  for (const r of runs) {
    if (r.status !== "completed") {
      why.push(`${r.html_url} is ${r.status}. Wait until it passes, then rerun this job.`);
      continue;
    }
    if (r.conclusion !== "success") {
      why.push(
        `${r.html_url} ended ${r.conclusion}. If the failure is not in the code, rerun it until it passes, then rerun this job. Otherwise fix it on main and tag that commit.`,
      );
      continue;
    }
    const { jobs } = (await get(`actions/runs/${r.id}/jobs?filter=latest&per_page=100`)) as {
      jobs: Job[];
    };
    const off = TEST_JOBS.flatMap((n) => {
      const c = jobs.find((j) => j.name === n)?.conclusion ?? "missing";
      return c === "success" ? [] : [`${n} ${c}`];
    });
    if (off.length === 0) return null;
    why.push(
      `${r.html_url} did not test this commit (${off.join(", ")}). Tag a commit on main whose run passed them all. A docs-only change skips them, and a renamed job must be renamed in TEST_JOBS too.`,
    );
  }
  return `${sha} is not tested on main:\n${why.join("\n")}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const sha = process.argv[2] ?? "";
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("usage: release-ci.mts <full commit sha>");
  const { GITHUB_REPOSITORY: repo, GH_TOKEN: token } = process.env;
  if (!repo || !token) throw new Error("GITHUB_REPOSITORY and GH_TOKEN must be set");
  const why = await refusal(sha, async (path) => {
    const res = await fetch(`https://api.github.com/repos/${repo}/${path}`, {
      headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`GitHub answered ${res.status} to ${path}`);
    return res.json();
  });
  if (why) {
    console.error(why);
    process.exit(1);
  }
  console.log(`${sha} is on main and its CI run there passed: ${TEST_JOBS.join(", ")}`);
}
