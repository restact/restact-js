# 0034. ownedByCaller writers

[Decision records](README.md) · [Writer policies](../../packages/core/README.md#ownedbycaller)

Status: Accepted, 2026-12-03, for #396. The storage choice was Nathan Byrd's, 2026-12-03. Amended 2026-12-04 for #491:
section 2 follows restact/restact#249 as ruled.

## Context

A discovery entry reads `ownedByCaller: true` when the caller owns the verb, the owner made the latest code write, and the
owner made the latest declarations write (restact/restact#242, advertised as `verb-owned-by-caller`). The core therefore
stores who made the latest code write and who made the latest declarations write (one write can be both): `codeBy` and
`declBy` on the verb header. See the [core README](../../packages/core/README.md#ownedbycaller) for the member.

## Decision

### 1. The writers live in the SQL `extra` column

`extra` already takes every record field that has no column, so `codeBy` and `declBy` need no schema step. Header
fetches read `extra` (it is in `HEADER_COLS`) and copy each writer when it is a string. A build that predates the
fields rewrites the row without them, so the member reads `false` after any write by that build. A mixed-build rollout
fails closed. The alternative, new columns, needed a schema 4 step with a non-repeatable `ALTER TABLE ... ADD COLUMN`
on SQLite and a `compat` raise, because an older build replacing code would leave a stale column and read `true`.

### 2. A code-only PUT keeps declBy unless it changes a derived declaration

A PUT to `.../code` sets `codeBy`. For a WebAssembly component the host also rewrites the derived declarations (the
imports, through `componentOver`), and on a language switch it clamps or drops the declared memory limit (`asScript`
and `componentOver`).
The write compares the declarations before and after, by value. When they are equal, `declBy` is kept. When they
differ, `declBy` is kept only if it already names the writer; otherwise it is unset, which counts as another
principal's. Only a write that sets every declaration (a full deploy) names its writer again, so only the owner's full
deploy returns `ownedByCaller` to the owner. Overriding an inherited verb by PUT code sets both writers to the caller. This follows
restact/restact#249.

### 3. The props writer is not stored

The spec names a third writer, for props. Verbs here carry no props and have no props write, and ownership is fixed at
creation, so the create write sets that writer to the owner and it never differs. There is nothing to store.

### 4. An anonymous write leaves the writer unset

A write with no recorded author drops the writer instead of keeping the previous one, so the owner reads `false` until
the owner restores it: a full deploy by the owner restores both writers, and a code PUT restores the code writer only.
The declarations writer survives an anonymous code PUT only when that PUT left the declarations unchanged.
`replaced()` in `verbRecord.ts` keeps `codeBy` only when no code is written, as it does `artifactHashes`. A policy write
and an artifact repin keep both writers.

## Writes

| Write                                            | codeBy | declBy                                                                       |
| ------------------------------------------------ | ------ | ---------------------------------------------------------------------------- |
| Create (POST deploy, or PUT code as an override) | p.sub  | p.sub                                                                        |
| Full deploy (POST) of an existing verb           | p.sub  | p.sub                                                                        |
| Code-only replacement (PUT `.../code`)           | p.sub  | kept, or none when it changes a derived declaration the caller did not write |
| Policy write                                     | kept   | kept                                                                         |
| Artifact repin                                   | kept   | kept                                                                         |

Here `p.sub` is the authenticated principal's subject; for a delegated token it is the grant's subject. An anonymous
write leaves the writer unset instead of writing `p.sub`.
