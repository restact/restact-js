# ownedByCaller discovery marker: design

Issue: https://github.com/stackumi/restact-js/issues/396. Rule: https://github.com/stackumi/restact/pull/242 (merged).

## Intent

A caller listing verbs can tell which entries are wholly its own: it owns the definition, and nobody else has
written its code or declarations since. restact-js reaches parity with restactd on the `verb-owned-by-caller` token.

## Behaviour

- With the token advertised, every discovery entry and every MCP `list_verbs` entry carries `ownedByCaller`, beside
  `route` and `verb` (both come from `verbEntries` in `packages/core/src/verbs.ts`).
- `ownedByCaller` is `true` when `p.sub === owner`, `codeBy === owner` and `declBy === owner`. For a delegated
  token, `p.sub` is the grant's subject. It is `false` for the anonymous principal and whenever a writer is unrecorded.
- The token is advertised with `code-management` (when verbs are writable). Without writes, every entry would read
  `false`.

## Writes

| Write | codeBy | declBy |
|---|---|---|
| Create (POST deploy or PUT code to a new route) | p.sub | p.sub |
| Full deploy (POST) of an existing verb | p.sub | p.sub |
| Code-only replacement (PUT `.../code`), script or wasm | p.sub | kept |
| Policy write | kept | kept |
| Artifact repin (`artifact.ts`) | kept | kept |

A wasm code PUT rewrites the declared imports through `componentOver`, but it counts as a code write only. The imports
come from the code, and restact#242 treats a code-only replacement as setting the code alone.

restact-js has no rollback and no props write on verbs, so the spec's third writer (props) has no setter here. It
is not stored: the create write sets it, and since ownership is fixed, it always equals the owner.

## Storage

- `VerbHeader` gains optional `codeBy` and `declBy` strings. `replaced()` in `verbRecord.ts` carries them through
  unless overridden.
- Memory store: no change beyond the type, because it clones the record.
- SQL store: two new columns, `code_by` and `decl_by`, nullable text, in `schema.ts`, `VERB_COLS` and `VERB_SET`,
  and the header SELECTs used by `list` and `candidates`. Nothing is deployed, so there is no migration. A row without
  writers reads `false`.
- The shared contract suite `packages/core/src/contract/verbStore.ts` gains a round-trip case for both fields, in
  headers and in `get`.

## Approaches considered

1. New SQL columns (chosen by Nathan Byrd, 2026-12-03): explicit, and the header queries already read columns.
2. The `extra` JSON column: no schema change, but discovery would parse `extra` for every header.

## Docs and pins

- README and `packages/core/README.md` list the token and the member.
- The conformance pins (`packages/hono/test/conformance/expected.ts`, `REQUIRED_FEATURES` and test 15 in
  `conformance.test.ts`) take the new token, if the pinned conformance binary accepts it. If it does not, stop and
  escalate.
- A short decision record covers the wasm-imports call and the unstored props writer.

## Left to the builder

The exact SQL column names and how the entry builder reads the writers from the header.
