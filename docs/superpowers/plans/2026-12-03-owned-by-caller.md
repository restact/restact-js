# ownedByCaller discovery marker Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Advertise `verb-owned-by-caller` and put `ownedByCaller` on every discovery and MCP `list_verbs` entry.

**Architecture:** Each verb record carries two writer principals, `codeBy` and `declBy`, set by the deploy and
code-PUT paths in `packages/core/src/verbs.ts` and carried through `replaced()`. `verbEntries` compares them with
the owner and the caller. The memory store needs nothing; the SQL store reads them from its `extra` column in headers.

**Tech Stack:** TypeScript, node:test, pnpm workspace (core, hono, express, store-sql).

**Spec:** `docs/superpowers/specs/2026-12-03-owned-by-caller-design.md`; the rule is stackumi/restact#242.

## Global Constraints

- Token `verb-owned-by-caller`; member `ownedByCaller` (boolean), on each entry beside `route` and `verb`.
- Advertised exactly when `verbsWritable` (with `code-management`). Without the token, entries have no member.
- `ownedByCaller = p.sub !== null && p.sub === h.owner && h.codeBy === h.owner && h.declBy === h.owner`.
- `VerbHeader` gains `codeBy?: string` and `declBy?: string`. A missing writer reads `false`.
- No SQL schema change; `SCHEMA` stays 3.
- Docs move with the code; prose rules from the org list (no stock words, no hype).
- Run Node via `pnpm exec node` (v22); store-sql Postgres tests via rootless podman.

## Review Focus

1. A write-grantee's code PUT on someone else's verb turns the owner's member `false`; the owner's own code PUT
   turns it back `true` (declarations untouched by the grantee). Tested in Task 1.
2. A write-grantee's full deploy (POST) sets both writers; the owner needs a full deploy to read `true` again,
   a code PUT alone leaves it `false`. Tested in Task 1.
3. Policy write and wasm artifact repin keep both writers. Tested in Task 1 (policy) and Task 1 (repin, in
   `wasmRepin.test.ts` style).
4. The anonymous caller reads `false`, including on a verb whose owner is `null`. Tested in Task 1.
5. A SQL row written without writers (as an older build would) reads `false`; a row with writers round-trips
   through `list`, `candidates` and `get`. Tested in Task 2.

---

### Task 1: Core: writers, member, token

**Files:**

- Modify: `packages/core/src/types.ts` (`VerbHeader`), `packages/core/src/verbRecord.ts` (`replaced`),
  `packages/core/src/verbs.ts` (POST deploy rec ~l.995, PUT code rec ~l.1138, `verbEntries` ~l.327),
  `packages/core/src/core.ts` (features ~l.406), `packages/core/src/contract/verbStore.ts` (round-trip case).
- Test: new `packages/core/test/ownedByCaller.test.ts`; feature lists in `discovery.test.ts`,
  `construction.test.ts`; MCP `list_verbs` in `packages/core/test/mcp.test.ts`.

**Interfaces:**

- Produces: `VerbHeader.codeBy?: string`, `VerbHeader.declBy?: string`; the contract case Task 2 runs against SQL.

- [ ] Step 1 (test-engineer): failing tests in `ownedByCaller.test.ts`, one per row:
  - token present iff verbs writable; absent token means no `ownedByCaller` key on any entry.
  - owner deploys (POST): owner sees `true`; another listed caller sees `false`; anonymous sees `false`.
  - create through PUT code: owner `true`.
  - Review Focus 1, 2, 4, and policy write keeps `true`.
  - a stored record with no writers (put straight into the memory store) reads `false` for its owner.
  - MCP `list_verbs` entries carry the same member as discovery.
  - contract case: `put` a record with `codeBy`/`declBy`; `get`, `list` and `candidates` return them.
- [ ] Step 2: run `pnpm --filter @restact/core test`; the new tests fail, nothing else does.
- [ ] Step 3 (ts-engineer): POST deploy sets `codeBy: p.sub, declBy: p.sub` (omit when `p.sub` is null); PUT code
  sets `codeBy` via `replaced(cur, {..., codeBy})`, or both on create; `replaced` copies `cur.codeBy`/`cur.declBy`
  when defined; `verbEntries` adds the member when `ctx.features` has the token; `core.ts` adds the token after
  `source-languages`.
- [ ] Step 4: `pnpm --filter @restact/core test` and `pnpm typecheck` pass.
- [ ] Step 5: commit.

### Task 2: store-sql headers read the writers

**Files:**

- Modify: `packages/store-sql/src/store.ts` (`header()` ~l.440, the `list` and `candidates` SELECTs).
- Test: `packages/store-sql/test/unit.test.ts` or `candidatesCore.test.ts`, plus the contract suites already wired
  for sqlite, Postgres and D1.

**Interfaces:**

- Consumes: Task 1's `VerbHeader` fields and contract case.

- [ ] Step 1 (test-engineer): Review Focus 5: a row whose `extra` lacks writers reads no `codeBy`/`declBy`; a row
  whose `extra` holds non-string writers reads none; the Task 1 contract case runs on sqlite and Postgres.
- [ ] Step 2: run `pnpm --filter @restact/store-sql test`; the new cases fail.
- [ ] Step 3 (ts-engineer): add `extra` to the header SELECTs; `header()` copies each writer only when it is a string.
- [ ] Step 4: store-sql tests pass on sqlite and on Postgres (podman).
- [ ] Step 5: commit.

### Task 3: Conformance pins and docs

**Files:**

- Modify: `packages/hono/test/conformance.test.ts` (`REQUIRED_FEATURES`, test 8 name),
  `packages/hono/test/conformance/expected.ts` (`FEATURES`), `README.md`, `packages/core/README.md` (token list
  and discovery entry shape), `packages/store-sql/README.md` (what `extra` holds, if it says).
- Create: `docs/decisions/NNNN-owned-by-caller-writers.md` (wasm code PUT counts as a code write only; the props
  writer is not stored; writers live in `extra` so a mixed-build rollout fails closed).

- [ ] Step 1: add the token to both pins; run `pnpm conformance`. If the pinned binary reports the token as a FAIL
  or the pinned-run files no longer match, stop and escalate.
- [ ] Step 2: docs and decision record.
- [ ] Step 3: `pnpm lint && pnpm typecheck && pnpm test` pass.
- [ ] Step 4: commit.
