// ADR 0032 section 5: the owner's read at step 5 is decided for a principal holding the owner's subject alone.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { admits, type Matcher, parseStored, subjectOnly } from "../src/policy.ts";

const admitsSubjectOnly = (rules: Matcher[], subject: string | null, owner: string | null) =>
  admits(rules, subjectOnly(subject), owner);
const read = (policy: Record<string, unknown>) => {
  const rules = parseStored(policy, null);
  assert.ok(rules, "the policy parses");
  return rules.read;
};
const reads = (
  policy: Record<string, unknown>,
  subject: string | null,
  owner: string | null = "alice",
) => admitsSubjectOnly(read(policy), subject, owner);

describe("a read admitted for a principal with the subject alone", () => {
  const cases: [string, Record<string, unknown>, string | null, boolean][] = [
    ["owner admits the owner's subject", { read: ["owner"] }, "alice", true],
    ["owner refuses another subject", { read: ["owner"] }, "bob", false],
    ["sub: admits that subject", { read: ["sub:alice"] }, "alice", true],
    ["sub: refuses another subject", { read: ["sub:bob"] }, "alice", false],
    ["public admits", { read: ["public"] }, "alice", true],
    ["a role grant alone is refused", { read: ["role:admin"] }, "alice", false],
    ["a group grant alone is refused", { read: ["group:staff"] }, "alice", false],
    ["a scope grant alone is refused", { read: ["scope:s1"] }, "alice", false],
    ["a claim grant alone is refused", { read: ["claim:k=v"] }, "alice", false],
    [
      "every attribute grant together are refused",
      { read: ["role:a", "group:g", "scope:s", "claim:k=v"] },
      "alice",
      false,
    ],
    [
      "a role grant beside owner still admits through owner",
      { read: ["role:admin", "owner"] },
      "alice",
      true,
    ],
    ["a stored readers: matcher admits no one", { read: ["readers:x"] }, "alice", false],
    ["an empty list admits the owner", { read: [] }, "alice", true],
    ["an empty list refuses another subject", { read: [] }, "bob", false],
  ];
  for (const [name, policy, subject, want] of cases) {
    it(name, () => assert.equal(reads(policy, subject), want));
  }

  it("a role the subject might hold elsewhere is not consulted: the same rule, two subjects, differs only by subject", () => {
    const rule = read({ read: ["role:admin", "sub:alice"] });
    assert.equal(admitsSubjectOnly(rule, "alice", "carol"), true);
    assert.equal(admitsSubjectOnly(rule, "dave", "carol"), false);
  });

  it("evaluates the rule it is given and mutates nothing", () => {
    const rule = read({ read: ["owner"] });
    const n = rule.length;
    admitsSubjectOnly(rule, "alice", "alice");
    assert.equal(rule.length, n);
  });
});
