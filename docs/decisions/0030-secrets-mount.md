# 0030. Secrets at /secrets

[Decision records](README.md) · [Secrets](../../packages/core/README.md#secrets)

Status: Accepted by Nathan Byrd, 2026-12-27, for [#983](https://github.com/restact/restact-js/issues/983), by the design he approved in
[restact/restact#434](https://github.com/restact/restact/issues/434).

This record had another decision from 2026-11-29 (#339) to 2026-12-27: secrets were objects at operator-configured mount
patterns under `/act`, written by a server verb `seal` (2026-12-22, #696; 2026-12-23, #847). The present decision replaces
all of it. What stands from the earlier one is the backend seam, the random version and owner-only birth.

References: ADR 0005 (stores and the compare-and-set), ADR 0022 (request deadline), ADR 0027 (object binding), ADR 0031
(verb object query), ADR 0032 (webhook verification), ADR 0033 (owner quota).

## Context

A secret in the object tree made one path mean two things. `value` was plain data everywhere but at a mount, so a client that
missed the mount stored a key where everyone could read it. Each feature that walks objects (imports, `query`, MCP, accessors,
site checks, the cascade) needed a rule of its own for mount paths, and a new one that forgot it would leak. A server verb with
a reserved name needed the same in deploy, discovery, composition and MCP.

A separate root removes the shared namespace instead of guarding it.

## Decision

### 1. The option and the backend

`secrets: { backend }` turns the root on and advertises `secrets-management`. `createCore` throws a `TypeError` when the
backend lacks `put`, `resolve` or `delete`, when the object store cannot write or has no `scan` (the listing needs it), and for
`mounts`: ignored, that member would hide that the paths it names are ordinary objects. The other form of the option, a host's
own lookup, is in the amendment of 2026-12-27 below.

```ts
// Illustrative only; the implementation owns the real signatures.
type SecretRef = { path: string; version: string };
interface SecretsBackend {
  put(ref: SecretRef, value: string, opts?: { signal?: AbortSignal }): Promise<void>;
  resolve(ref: SecretRef, opts?: { signal?: AbortSignal }): Promise<string | undefined>;
  // Idempotent: an absent ref counts as deleted.
  delete(ref: SecretRef, opts?: { signal?: AbortSignal }): Promise<void>;
}
```

A value is keyed by the secret's name (`path`, with a leading `/`) and its version together, so two writers never overwrite each
other's value. The core mints the version: 128 random bits, base64url, 22 characters. It carries no order and does not repeat,
for a deleted secret's name either. `memorySecrets()` is for development, and `secretsBackendContract` checks a host's own.

### 2. Names, routes and records

`<base>/secrets` and `<base>/secrets/<name>` stand beside `/act` and `/mcp`. The core routes them itself, so the adapters need
no change. A name is an object path of printable ASCII without `: ? # % \ { }`, a space, or a segment that begins with `@`.

These refusals read the request alone, before authentication and before any store call, so they are alike for every credential
and every stored state: a bad name, a query parameter the route does not take, and `Restact-Write-Scope` (each `400`). Without
a backend every method is `404` with the body unread.

A record is an object under the internal key `/@secrets/<name>`, as shared properties are under `/@shared/`. No object path, verb
import, query prefix or tool can name a segment that begins with `@`. The store interface does not change: `children` and
`foreignBelow` never return the key, `usage` counts it for its owner, and `scan` returns it only under its own prefix or the
root. A `query` over the root steps over the whole `/@` range without counting it, since a caller could otherwise learn from
the bound on examined records how many secrets exist.

### 3. Members

`PUT` takes `value` (a string), `connectors` (object paths), `verifiers` (`{ route, owner }` objects), `$policy` and `$owner`,
and merges. Everything else, `null` and `version` included, is `400` with a fixed text, because a client may have put the
secret in any part of the body. A body over `maxObjectBytes` is `413` `payload-too-large` before authority, and since a value
is never longer than its body, that is the cap on a value too. A `GET` shows `version` once a value was set, and both lists,
`[]` when unset. A declared property, a site check and an accessor have no part in a secret.

### 4. One write path

`get`, `put` and `del` of `objects.ts` serve a secret with a context field that names it. Authority, preconditions, entity tags,
size, quota and the answers to a caller who may not read are therefore the object rules and not a copy of them. The tag covers
what a `GET` shows, the owner and the policy, and is bound to the internal key.

A `PUT` refuses in this order: the request alone; authority, ending with the `400` for a broad creating policy; the precondition;
record size and quota; `403` where `mayCreate` does not admit a create (ADR 0050); `409` `ancestor-claim`; the backend. A refused
write has sent the backend nothing.

### 5. Access

Authority over a secret is what it would be over an object at its name with the same `$policy`, with these differences:

- A create without `$policy` stores `{ "read": ["owner"], "write": ["owner"], "delete": ["owner"] }`. One that admits any matcher
  but `owner` is `400`. The owner shares with a later write.
- Only the secret's owner changes its `$policy` (Nathan Byrd, 2026-12-27). An object or a verb somebody else creates above the
  name later gives them nothing. The core has no governing anchors, so this is the ordinary owner rule here.
- The ancestor-creation guard runs on the objects below the name. Secrets are not looked at, and a secret never blocks or
  claims anything in the object tree.
- A delegated credential cannot send a `value`: `403` `delegation-bound`.

### 6. Writes, deletes and failures

A record holds two members of the server's own, in no answer and no tag. `retired` lists earlier versions whose value is not yet
confirmed removed. `deleting` marks a record whose `DELETE` has begun.

**A `PUT` with a value:**

1. sends the backend the value under a new version; a failure is `503`, the record is unchanged, and the new version is
   removed, since a backend may store a value and then fail;
2. writes the record by compare-and-set, naming the new version and adding the earlier one to `retired` in the same write;
3. removes the values of the retired versions, and drops from `retired` those confirmed removed with a second compare-and-set.

Step 3 is best effort and never changes the answer. A stop after step 2 leaves a record that still knows the old version.

A lost compare-and-set removes the new value and decides again. A record write that fails without a clear answer is `503`. It may
have landed, or may land a moment later over an SQL connection that was lost, so a read that shows the earlier record proves
nothing. The core writes the earlier record again, with the new version on `retired`, by compare-and-set at the version it had
read. If that succeeds, the failed write must lose its own compare-and-set, and the new value goes as any retired one does. If
it is refused or fails, or the deadline has passed, the value stays, and so it does after a create, which has no earlier record
to write. A value no record names is never used. After the `503` a client reads `version` to learn which value is in service.

**A `DELETE`:**

1. sets `deleting` by compare-and-set at the version it was decided on, so one that loses to another write has removed nothing
   (a record that names no version, current or retired, needs no mark: step 3 is the compare-and-set);
2. removes the value of the current version and of every retired one; any failure is `503` and the record stays;
3. deletes the record.

The marked record reads as before, tag included, so a conditional retry completes. Meanwhile:

- a lookup never uses its value, whether or not the backend still has it: the owner asked for its removal;
- a `PUT` without a value is `409` `conflict`, after authority, the precondition, size and quota, so a caller who may not write
  learns nothing. Otherwise the `DELETE` would remove a write that was already answered `200`, or refuse with the value gone;
- a `PUT` with a value retires the old version, clears the mark and is otherwise an ordinary rotation.

So the owner finishes with another `DELETE` or keeps the secret by setting a value. If the last step finds a new value, or a
secret created since, the `DELETE` is decided again from authority on.

A failed read of the record is `503` before any backend call ([#973](https://github.com/restact/restact-js/issues/973)).

A record without a version never resolves, and a lookup asks the backend only for the version the record names. So a value left
behind by a crash, a lost store or a failed clean-up serves no later secret of that name.

### 7. The listing

`GET /secrets` returns the secrets the caller may read, in name order, 1000 to a page at most. It scans in batches until the page
is full and then looks for one more readable record, so a page or a token never says that others exist. Only the request deadline
bounds the scan. A token holds the last name it returned and a keyed tag over the name, the prefix and the caller. One record
whose policy does not parse makes the listing `503`: leaving it out would hide it from its owner.

### 8. Out of reach of code

No verb, tool, query or `core.invoke` reads or writes a secret. `seal` is an ordinary verb name. A request on `/secrets` never
reaches an accessor, a site check or the request ledger, and `Idempotency-Key` and `Prefer` are ignored there. A backend's error
text is dropped everywhere, since a client library may quote the request it could not send.

## Threat model

- **Reading a value.** It is in the backend alone. No answer, tag, log line or stored record is built from it, and no refusal
  quotes the body. Tests search every one of them for a planted value.
- **Learning that a secret exists.** An unreadable secret and an absent one answer alike, for reads, writes and preconditions, and
  the listing and the query bound say nothing.
- **Using another's secret.** A new secret is its owner's alone, a use needs `read` and an entry in the record's own list, and a
  freed name starts without a version.
- **Residuals.** A secret in a query string is refused, but a proxy may have logged it. A crash, a failed clean-up or a write past
  the deadline can leave a value no record names; the host's backend sweeps those. A value is a JavaScript string for the length
  of a request and cannot be zeroized.

## Alternatives considered

- **Keeping the mounts beside the root.** Lost: every rule in the context above would stay.
- **A second write path for `/secrets`.** Lost: it would copy the authorization rules of `put`, and the two would drift.
- **A lock per secret.** Lost: it holds within one process, and hosts run several over one store.
- **Dropping the version when a `DELETE` begins.** Lost: a failed one would then change the tag, and a conditional retry would be
  `412`.
- **Taking a `PUT` without a value while a `DELETE` runs.** Lost: no order of the two requests explains both answers.
- **Deleting without the mark.** Lost: a `DELETE` that then lost to another write could answer `412` with the value already gone.
- **Counting the records a listing passes over against a bound.** Lost: a short page would tell the caller that others exist.

## Amendment, 2026-12-27: a host's own secret lookup (#982)

Nathan Byrd approved the direction in [restact/restact#434](https://github.com/restact/restact/issues/434), which separates
using a secret from managing one. Webhook verification needs only the first, so a host with a vault need not copy each key
into a backend under a name and version the core chose.

`secrets` takes one of two forms:

- `{ backend }`: everything above.
- `{ resolve }`: a function of the host. It receives the secret's name, the principal and the use (for a webhook, the
  verb's route and owner) and answers `{ value }` or `{ refuse: "denied" | "not-bound" }`. The core README has the
  [contract](../../packages/core/README.md#your-own-secret-lookup).

**One internal call.** `secretLookup.ts` defines it, and both forms implement it: the built-in one reads the record, checks
`read` in its policy, then its `verifiers` list, then asks the backend; the host's one asks the function.
`webhookDeploy.ts` and `webhookDelivery.ts` use only this call, so a later feature that uses a secret gets both forms.

**Rules of the host's form.**

- The host decides both questions, who and what for. The core has no record of the secret to check either against.
- The two forms exclude each other, and `createCore` throws a `TypeError` for both. A backend passed as the option itself is
  refused as well: it has a `resolve` of its own that takes another argument.
- Nothing is cached: no value, no refusal and no failure. The built-in form can cache a key because the record's `version`
  names it and the checks still run each time. A secret deleted and created again has another version, which the core
  mints at random, so a key kept for the old one is never used for it, whoever owns it. A host's answer has no such name, and its decision is in the answer.
  Deliveries that arrive together do not share a call either, since one answer would then serve several uses.
- What the function throws is dropped, as a backend's text is: it may quote the key. A malformed answer is a failure
  (`503`), and a refusal in a form the core does not know reads as `denied`.
- The name is checked before the function is called, with the grammar restact/restact#434 gives a secret's name. The same
  deployment is then valid on a server of either form, and a host never receives `..` or an escape to interpret.
- With this form nothing above exists: `/secrets` is `404` and `secrets-management` is not advertised.

**Threat model.** The function is host code and trusted, as the backend is. A deployer controls the name. A sender without
the key can cause one call per request that carries well-formed, timely signature fields, where the built-in form
answers most from its cache; admission (ADR 0036) bounds how many run at once, and a host whose lookup is slow or billed
puts a cache inside it. A value lives in the core's heap for one delivery and cannot be zeroized, as above; the
decoded key bytes are overwritten.

Alternatives considered:

- A `resolve` that returns only the value, with the core checking permission. Lost: the core has no policy to check, so
  every host key would be open to every deployer.
- Asking the host for a version, to cache under. Lost: it leaves the core holding a key after the host withdrew it, for a
  gain a host can have by caching inside the function.
- A thrown error as the refusal. Lost: an outage would then read as a denial.
