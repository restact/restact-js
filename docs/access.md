# Who may do what

[Documentation](README.md) · [Core reference](../packages/core/README.md)

This page explains how the core decides whether a request may read, change or run something. Two recipes share an object
with [one person](#share-with-one-person) and with [a group](#share-with-a-group), and a third
[changes a rule safely](#change-a-rule-safely).

## The model in short

- An access rule is a list of who is allowed. If one entry matches the caller, the caller is in. Everybody else is refused.
- A new object and a new verb belong to whoever creates them. Nobody else can use them until the owner says so.
- No entry keeps a person out. To keep somebody out, leave them off the list.
- Every request is checked when it arrives, so a changed rule counts from the next request.

These rules need to know who is calling. Where the [principal provider](mounting.md) identifies nobody
(`configured: false`), every caller is the same anonymous person. That person owns whatever is created that way, so
everyone can read and change it. An object with a recorded owner keeps its rule.

An object made that way has no recorded owner. If you add a sign-in later, `owner` in its rule matches every caller who is
not signed in, so `"read": ["owner"]` leaves it open to read without a token. Move such data to new objects that a
signed-in person creates.

## Who can be named

| Entry                                | Who it lets in                                                 |
| ------------------------------------ | -------------------------------------------------------------- |
| `owner`                              | the owner of the object or verb                                |
| `public`                             | everyone; changing or deleting an object still needs a sign-in |
| `sub:<id>`                           | one person or service, by the subject the provider gives       |
| `group:<g>`, `role:<r>`, `scope:<s>` | whoever the provider says has it                               |
| `claim:<k>=<v>`                      | whoever has that claim with that value                         |

A list is exact. `"read": ["sub:bob"]` on an object lets Bob in and leaves the owner out. Name `owner` in both `read` and
`write`: an owner outside an object's `write` can't change the verbs on it either.

A `$policy` must name `read`. A `write` or `delete` that you leave out is the owner's. A list can't be empty: to keep
something to yourself, write `["owner"]`. The
[policy profile](../packages/core/README.md#the-policy-profile) has the details.

## Which list decides

The rows for reading, changing and deleting an object hold where no accessor verb answers. If the host turns on
[`accessors`](../packages/core/README.md#accessor-names), a verb named `get`, `list`, `update` or `delete` can answer the
plain request instead. Its `execute` list then decides who gets in, and its code what they get.

| Request                      | What decides                                                                   | If you set nothing |
| ---------------------------- | ------------------------------------------------------------------------------ | ------------------ |
| Read an object               | `read` in its `$policy`                                                        | its owner          |
| Change an object             | `write` in its `$policy`                                                       | its owner          |
| Delete an object             | `delete` in its `$policy`, and [its verbs](#deleting-an-object-that-has-verbs) | its owner          |
| Change a `$policy`           | no list, only the owner                                                        | its owner          |
| Create an object             | `mayCreate`, set by the host                                                   | whoever signed in  |
| Call a verb                  | `execute` in the verb's policy                                                 | the verb's owner   |
| Read a verb's code or policy | `read` in the verb's policy; its owner always can                              | the verb's owner   |
| Add a verb to an object      | owning the object, and `write` in its `$policy`                                | the object's owner |
| Replace a verb's code        | `write` in the verb's policy, and what adding a verb needs                     | the verb's owner   |
| Change a verb's policy       | owning the verb, and what adding a verb needs                                  | the verb's owner   |
| Remove a verb                | owning the verb, and `write` in the object's `$policy`                         | the verb's owner   |

A verb's policy names people, and whoever may read the verb can read the names. Whoever may read or call a verb also finds
it in discovery, with its description.

An object that has no recorded owner and no `$policy` can be read by everyone.

A caller who may not read an object gets `404`, as if it were not there. A `PUT` can still show that the path is taken,
because a free path would give `201`, so keep secrets out of paths. One who may read it and not change it gets
`403`. A verb the caller may not call answers `403`, or `401` without a sign-in.

Only its owner can replace the code of a verb that runs as its owner or that verifies webhooks, whatever its `write` list
says.

### Deleting an object that has verbs

Deleting an object deletes the verbs on it. So the caller also needs `write` on the object and must own every one of those
verbs. A verb with `runs_as=owner` stops the delete with `409` until you delete that verb first.

With `objectBinding: "implicit"` the object's owner and rule don't count for its verbs, and deleting the object leaves
them in place. [The cascade](../packages/core/README.md#the-cascade) has the details.

## How the rules work together

- **Each object has its own rule.** `team/agenda` doesn't take the rule of `team`. Send a `$policy` with every object
  that others should reach. Owning an object doesn't reserve the paths below it: anyone who may create objects can create
  `team/x` below your `team`, and owns it.
- **A property can be stricter than its object.** The host can [declare a property](../packages/core/README.md#declared-data-properties)
  with an access list of its own. The object's rule is asked first, then the property's, and the caller needs both.
  A `shared` property is different: when a verb writes it, the property's own `write` list decides alone.
- **A verb's rule and an object's rule are separate.** `execute` lets somebody run the code. It gives them nothing on
  the objects the code touches, unless the verb acts for its owner.
- **A verb acts for its caller.** If Bob may not read an object, a verb that Bob calls can't read it for him. So Ann's
  verb can touch whatever Bob may touch when Bob runs it. A verb on `team` also answers at `team/minutes`, where it acts
  for its caller too.
- **A verb can act for its owner instead.** One deployed with `runs_as=owner` acts as its owner, where the host
  allows it. It has the owner's name and none of their groups, roles, scopes or claims, so what the owner reaches only
  through `group:team` is closed to it. Its `execute` list decides who may call it, and its code decides what they get.
  See [Runs as owner](../packages/core/README.md#runs-as-owner).
- **A caller can narrow one call.** [`Restact-Write-Scope`](../packages/core/README.md#write-scope) limits what a verb may
  write during that request.

## What the host decides

Owners set the rules above. Whoever mounts the core sets these through `createCore`. `principal`,
`operator`, `objectBinding`, `runsAsOwner` and `accessors` can widen access. The others can only take it away.

| Option          | What it decides                                                                                                                                                                                            |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `principal`     | [who the caller is](mounting.md), with their roles, groups, scopes and claims                                                                                                                              |
| `operator`      | who may deploy or remove a verb [at root scope](../packages/core/README.md#root-scope-and-the-operator), where it reaches every path                                                                       |
| `objectBinding` | whether a verb needs an object that [its deployer owns](../packages/core/README.md#object-binding), the default with sign-in; `"implicit"` lets anyone who may deploy put a verb on somebody else's object |
| `grants`        | whether verbs may [reach objects or call each other](../packages/core/README.md#grant-ceiling) at all                                                                                                      |
| `runsAsOwner`   | whether a verb may [run as its owner](../packages/core/README.md#runs-as-owner); off by default                                                                                                            |
| `accessors`     | whether a verb may [answer the plain requests](../packages/core/README.md#accessor-names) to an object; off by default                                                                                     |
| `mayCreate`     | who may [create an object](../packages/core/README.md#who-may-create-an-object), and where                                                                                                                 |
| `trustedAuthor` | [whose verbs may act for others](../packages/core/README.md#whose-verbs-may-run-for-others)                                                                                                                |
| `refuseSubject` | [who is refused when they sign in](../packages/core/README.md#refusing-a-person), whatever the lists say; what is public stays open to them without a sign-in                                              |

## The recipes

The commands need a core with a [principal provider](mounting.md). `BASE` is the mount's URL, such as
`http://localhost:3000/restact`. `ANN`, `BOB` and `CARL` each hold that person's token, and the names in the rules are
the subjects in those tokens.

### Share with one person

Ann writes a note. Only she can read it.

```sh
curl -sS -i -X PUT "$BASE/act/notes/plan" -H "Authorization: Bearer $ANN" \
  -H 'Content-Type: application/json' --data '{"text":"Launch in May"}'
```

She lets Bob read it, and Bob does.

```sh
curl -sS -i -X PUT "$BASE/act/notes/plan" -H "Authorization: Bearer $ANN" \
  -H 'Content-Type: application/json' --data '{"$policy":{"read":["owner","sub:bob"]}}'
curl -sS -i "$BASE/act/notes/plan" -H "Authorization: Bearer $BOB"
```

The text stays, because a `PUT` changes only the members it names. Carl still gets `404`. Bob can read and not write.
To let him write, add `"write": ["owner","sub:bob"]`.

Ann takes the note back with a rule that names only her. What Bob has already read stays with him.

```sh
curl -sS -i -X PUT "$BASE/act/notes/plan" -H "Authorization: Bearer $ANN" \
  -H 'Content-Type: application/json' --data '{"$policy":{"read":["owner"]}}'
```

### Share with a group

The members of a group come from the provider. With `bearerProvider` they are the token's `groups` claim, or the claim
you [map to it](../packages/core/README.md#mapping-claims). Here Ann and Bob are in `team`, and Carl is not.

Ann shares an agenda. The team reads and changes it, and only she can delete it.

```sh
curl -sS -i -X PUT "$BASE/act/team/agenda" -H "Authorization: Bearer $ANN" \
  -H 'Content-Type: application/json' \
  --data '{"items":["Budget"],"$policy":{"read":["owner","group:team"],"write":["owner","group:team"]}}'
```

Bob adds an item. He saves the list and its tag from one read, adds his item to that list and sends both. If somebody
changed the agenda after he read it, he gets `412` and starts again, so nobody's item is lost.

```sh
ETAG=$(curl -fsS -o agenda.json -w '%header{etag}' -H "Authorization: Bearer $BOB" "$BASE/act/team/agenda")
curl -sS -i -X PUT "$BASE/act/team/agenda" -H "Authorization: Bearer $BOB" \
  -H 'Content-Type: application/json' -H "If-Match: ${ETAG:?no tag}" --data '{"items":["Budget","Hiring"]}'
```

Then he writes the minutes. He owns what he creates, so he names the group too.

```sh
curl -sS -i -X PUT "$BASE/act/team/minutes" -H "Authorization: Bearer $BOB" \
  -H 'Content-Type: application/json' \
  --data '{"text":"Agreed","$policy":{"read":["owner","group:team"]}}'
```

- Manage the members where the provider gets them. Someone who leaves the group is refused as soon as the provider stops
  naming it. A token keeps its groups until it expires, so keep tokens short. They keep what they own, as Bob keeps
  his minutes.
- `prop:`, which takes the members from a property of the object, is not supported. A `$policy` that uses it is `400`.

### Change a rule safely

A `$policy` is replaced as a whole. If you send only the entry you want to add, the entries you had are gone. The core
doesn't send a policy back, so keep your own copy of what you set.

Read the object's `ETag` before you change the rule, and send it back with `If-Match`. The tag covers the policy too. Here
Ann lets Bob and Carl read her note.

```sh
ETAG=$(curl -fsS -o /dev/null -w '%header{etag}' -H "Authorization: Bearer $ANN" "$BASE/act/notes/plan")
curl -sS -i -X PUT "$BASE/act/notes/plan" -H "Authorization: Bearer $ANN" \
  -H 'Content-Type: application/json' -H "If-Match: ${ETAG:?no tag}" \
  --data '{"$policy":{"read":["owner","sub:bob","sub:carl"]}}'
```

`204` means the new rule holds. `412` means somebody changed the object in the meantime: read it again and decide again.
`no tag` means the first command failed, and nothing was sent. Without that check `curl` would drop the empty field and
change the rule unguarded.

The tag guards only the time between the two commands. It can't tell you that your copy of the rule is old. If you also
set rules from another program or device, keep one copy that they share, or an old copy can let somebody back in.

Keep `owner` in `read`. An owner who can't read the object gets no tag. To repair that, send the `$policy` alone,
without `If-Match`.

A verb's policy works differently. `PUT …:verb/policy` keeps the actions you leave out, and `GET` shows it to
whoever may read the verb.

## Next steps

- [One verb, two callers](../examples/two-principal-node/README.md) shows a query that returns only what each caller may
  read.
- [Object data and policy](../packages/core/README.md#object-data-and-policy) lists every answer.
- [Mount the core](mounting.md) sets up the provider and the options.
