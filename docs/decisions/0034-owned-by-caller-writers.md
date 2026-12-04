# 0034. ownedByCaller writers

Status: Accepted, 2026-12-04, for #396. The storage choice was Nathan Byrd's, 2026-12-03. The language-switch case in
section 2 is open as a spec question for stackumi/restact.

## Context

A discovery entry reads `ownedByCaller: true` when the caller owns the verb, the owner made the latest code write, and the
owner made the latest declarations write (stackumi/restact#242, advertised as `verb-owned-by-caller`). The core therefore
stores who made each of the last two writes: `codeBy` and `declBy` on the verb header. See the
[core README](../../packages/core/README.md#ownedbycaller) for the member and
[the design](../superpowers/specs/2026-12-03-owned-by-caller-design.md) for the write table.

## Decision

### 1. The writers live in the SQL `extra` column

`extra` already takes every record field that has no column, so `codeBy` and `declBy` need no schema step. Header
fetches read `extra` (it is in `HEADER_COLS`) and copy each writer when it is a string. A build that predates the
fields rewrites the row without them, so the member reads `false` after any write by that build. A mixed-build rollout
fails closed. The alternative, new columns, needed a schema 4 step with a non-repeatable `ALTER TABLE ... ADD COLUMN`
on SQLite and a `compat` raise, because an older build replacing code would leave a stale column and read `true`.

### 2. A code-only PUT counts as a code write only

A PUT to `.../code` sets `codeBy` and keeps `declBy`. For a WebAssembly component the host also rewrites the derived
declarations (the imports, through `componentOver`). On a language switch it clamps or drops the declared memory limit
(`asScript` and `componentOver`). Neither changes `declBy`. This follows stackumi/restact#242: a code-only
replacement sets the code alone.

Open question for stackumi/restact: a grantee with write access PUTs a component over the owner's script, which drops
the owner's declared memory limit. The owner then PUTs the script back and reads `true` with the limit gone. The effect
is a resource bound, not authority. The rule's reason for counting declarations is "higher limits", so the draft may
want a language-changing code PUT to set `declBy`. Until the spec rules, this core follows the text as written.

### 3. The props writer is not stored

The spec names a third writer, for props. Verbs here carry no props and have no props write, and ownership is fixed at
creation, so the create write sets that writer to the owner and it never differs. There is nothing to store.

### 4. An anonymous write leaves the writer unset

A write with no recorded author drops the writer instead of keeping the previous one, so the owner reads `false` until the
owner rewrites the verb. A policy write and an artifact repin keep both writers.
