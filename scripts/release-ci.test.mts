import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { type Job, type Run, refusal, TEST_JOBS } from "./release-ci.mts";

const SHA = "a".repeat(40);
const run: Run = {
  id: 7,
  event: "push",
  head_branch: "main",
  head_sha: SHA,
  status: "completed",
  conclusion: "success",
  html_url: "https://example.test/runs/7",
};
const green: Job[] = TEST_JOBS.map((name) => ({ name, conclusion: "success" }));
const api =
  ({ status = "behind", runs = [run], jobs = green }) =>
  async (path: string) => {
    // Exact paths: the compare direction, the workflow and the filters decide what is accepted.
    const answers: Record<string, unknown> = {
      [`compare/main...${SHA}`]: { status },
      [`actions/workflows/ci.yml/runs?head_sha=${SHA}&branch=main&event=push&per_page=100`]: {
        workflow_runs: runs,
      },
      "actions/runs/7/jobs?filter=latest&per_page=100": { jobs },
    };
    assert.ok(path in answers, `unexpected request: ${path}`);
    return answers[path];
  };
const ask = (o: Parameters<typeof api>[0]) => refusal(SHA, api(o));

test("a commit on main whose push run passed every test job is accepted", async () => {
  assert.equal(await ask({}), null);
  assert.equal(await ask({ status: "identical" }), null);
});

test("a commit that is not on main is refused, whatever its runs say", async () => {
  for (const status of ["ahead", "diverged"])
    assert.match((await ask({ status })) ?? "", /is not on main\. Merge it/);
});

test("no run, a pull request's run, and a run of another branch or commit are refused", async () => {
  for (const runs of [
    [],
    [{ ...run, event: "pull_request" }],
    [{ ...run, head_branch: "topic" }],
    [{ ...run, head_sha: "b".repeat(40) }],
  ])
    assert.match((await ask({ runs })) ?? "", /has no CI run from a push to main\. Wait/);
});

test("an unfinished or failed run is refused and says what to do", async () => {
  assert.match(
    (await ask({ runs: [{ ...run, status: "in_progress", conclusion: null }] })) ?? "",
    /is in_progress\. Wait until it passes, then rerun this job/,
  );
  for (const conclusion of ["failure", "cancelled"])
    assert.match(
      (await ask({ runs: [{ ...run, conclusion }] })) ?? "",
      new RegExp(
        `ended ${conclusion}\\. If the failure is not in the code, rerun it.* fix it on main`,
      ),
    );
});

test("a test job that was skipped, failed or is missing is refused, in a successful run too", async () => {
  for (const name of TEST_JOBS) {
    const rest = green.filter((j) => j.name !== name);
    for (const conclusion of ["skipped", "failure"])
      assert.match(
        (await ask({ jobs: [...rest, { name, conclusion }] })) ?? "",
        new RegExp(`${name} ${conclusion}`),
      );
    assert.match((await ask({ jobs: rest })) ?? "", new RegExp(`${name} missing`));
  }
});

test("the test jobs are the jobs of ci.yml that a docs-only change skips, less the download", () => {
  const yml = readFileSync(join(import.meta.dirname, "../.github/workflows/ci.yml"), "utf8");
  const jobs = yml
    .slice(yml.indexOf("\njobs:\n"))
    .split(/\n(?= {2}[a-z0-9-]+:\n)/)
    .slice(1);
  const gated = jobs
    .filter((j) => j.includes("\n    if: ${{ !cancelled() && needs.classify.outputs.docs_only"))
    .map((j) => j.trim().split(":")[0]);
  // The API lists a job by its display name, so a test job with a name: would no longer be found by its id.
  for (const j of jobs) assert.doesNotMatch(j, /^ {4}name:/m);
  assert.deepEqual(gated.filter((n) => n !== "restactd-asset").sort(), [...TEST_JOBS].sort());
});

test("npm publish gets an explicit local tarball path", () => {
  const yml = readFileSync(join(import.meta.dirname, "../.github/workflows/release.yml"), "utf8");
  const publish = yml.slice(yml.indexOf("- name: Publish"));
  assert.ok(publish.includes('f="./tarballs/restact-$p-$v.tgz"'));
  assert.ok(publish.includes('npm publish "$f" --provenance --access public'));
});
