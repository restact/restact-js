# Tests report: ownedByCaller (#396), tests first

Node v22.23.4. The runner had to be transpiled first (`node scripts/transpile.ts` in packages/runner; `gen/` is untracked), or 53 core test files fail on a missing `gen/integrity.js`.

## Files

- packages/core/test/ownedByCaller.test.ts (new)
- packages/core/test/discovery.test.ts: writable list gains `verb-owned-by-caller`; read-only rig asserts its absence
- packages/core/test/invokeResponse.test.ts: same pin in the "feature tokens" tests
- packages/core/src/contract/verbStore.ts: three contract cases (run on memory, sqlite, d1, Postgres)
- packages/store-sql/test/verbWriters.test.ts (new, sqlite)

## ownedByCaller.test.ts

- token: advertised with a writable store and every entry carries a boolean member (FAILS: token missing). Read-only store: no token and no `ownedByCaller` key on any entry (passes now; guards the absent side; asserts the entry exists so the interception is proven).
- creation: POST deploy gives owner true, bob false, anonymous false; PUT code to a new route gives owner true (FAIL: member undefined).
- other writers: grantee code PUT makes owner false and a later owner code PUT true (Focus 1); grantee full deploy makes owner false, owner code PUT stays false, owner POST gives true (Focus 2); policy write keeps true (FAIL: member undefined). Grantee set up as deploy.test.ts does (objectBinding "implicit", policy write sub:bob).
- fail closed: a record put straight into the store with no writers reads false for its owner; owner null reads false for anonymous and alice (Focus 4) (FAIL: member undefined).
- repin: wasm deploy, move the pin, first call repins (asserts the record write happened), owner still true; unit test that `replaced()` keeps codeBy/declBy and lets an override win (FAIL: undefined / true-before-repin).
- MCP list_verbs: member equals discovery for alice true, bob false, anonymous false (FAIL: undefined).

Core: 6253 tests, 13 fail: 11 in this file (member/token missing) and the 2 pins (token missing). Nothing else fails. One unrelated timing failure (objectQueryDescending, 504) appeared in the first full run under load and passes alone and in the later runs.

## Contract cases (verbStore.ts)

"round-trips codeBy and declBy through get and list", "candidates: carries codeBy and declBy" (named for candidates because contractWrappers.test.ts requires a sabotaged candidates to fail only `candidates:` cases), "a record put without writers reads none back" (passes now). The candidates case stores pattern "animals/dogs" (no leading slash: a strict store answers nothing for rec()'s "/animals/dogs"). Writers are read through a local type, so the suite compiles before VerbHeader has the fields; store-sql's `pnpm test` runs a core tsc build first and would otherwise fail on types.

## store-sql

Full suite on sqlite, D1 and Postgres 17 (rootless podman, RESTACT_PG_URL, 0 skipped, container stopped): 2842 tests, 18 fail, all new: 2 writer contract cases x 8 contract suites (sqlite, d1, postgres, postgres.js, each at default page size and pageSize 1) = 16, plus 2 in verbWriters.test.ts. Without Postgres: 1705 tests, 11 fail.
Reason: list and candidates return no codeBy/declBy because the SELECTs omit `extra`.
verbWriters.test.ts: string writers in extra are read by list and candidates (FAIL); extra lacking writers reads none (passes now, regression guard); non-string writers read none, a string one is kept alone (FAIL on the string case; the non-string halves pass now).

## Typecheck

`pnpm --filter @restact/core typecheck` passes now (writers read through casts). The repin and replaced() tests use casts for the same reason.

## Ambiguities

- Brief says "update pins in construction.test.ts": it has no exact feature-list pin (only base vs denied comparisons), so nothing to change there.
- `get` in store-sql spreads `extra` raw, so a non-string writer would surface on a `get` record. The brief only specifies `header()` (list/candidates), so I assert none for get. The core compares with `===` to a string, so it still fails closed.
- Delegated-token subject (p.sub is the grant's subject) is not tested; no rig helper for delegated tokens was found in the time spent, left for a follow-up.
- Hono conformance pins left alone as asked.

The report file is under the git-ignored .superpowers directory, so it is not part of the commit.


## Fix round 1

Tests only; no production code. Node v22.23.4.

| Finding | Where | Result | Why |
| --- | --- | --- | --- |
| I1 anonymous code PUT | core/test/ownedByCaller.test.ts "an anonymous code PUT turns the owner's member false" | FAIL (expected false, actual true) | `replaced()` keeps `cur.codeBy` when the PUT adds none, so alice stays recorded. The test asserts the anonymous PUT returned 200, so the write was admitted. |
| I1 twin, anonymous POST deploy | same file | pass (pin) | The deploy path already fails closed: either refused with an unchanged record, or changed and false. |
| M1 get writers | store-sql/test/verbWriters.test.ts, non-string case now also checks `get` | FAIL (get returns codeBy 5 and declBy {x:1}) | `get` spreads `extra` raw. |
| M2 corrupt extra | same file, new describe: list, candidates | 2 FAIL (SyntaxError from JSON.parse) | `writers()` parses extra without a catch. `get` of a corrupt row is not covered (it already threw before this change). |
| M4 delegated token | core/test/ownedByCaller.test.ts, 2 cases | pass (pin) | `validPrincipal` drops `act`; the subject owns. |
| M7 replace-not-merge | core/src/contract/verbStore.ts, 2 cases | pass (pin) | Split so the candidates half is named `candidates:`; the contract's sabotage checks attribute failures by name. |

Run: `pnpm exec node --test` on ownedByCaller, verbWriters, sqlite and the contract tests: 506 pass in the contract/sqlite set, the 4 intended failures above. Biome check clean on the changed files; `pnpm -r typecheck` passes. Postgres and D1 contract runs of M7 were not run: no Postgres container was running (podman ps empty).
