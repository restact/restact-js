// The plugin function names, in a leaf the Dynamic Workers child ships without load.ts and its glue. load.ts re-exports it.

// The rest-act:plugin functions a verb can reach; host.log is the runner's own (src/stubs.ts), never supplied.
export const pluginFunctions = {
  compose: ["invoke"],
  event: ["publish"],
  identity: [
    "actor",
    "claim",
    "groups",
    "invoker",
    "isAnonymous",
    "roles",
    "scopes",
    "subject",
    "subjectKind",
  ],
  llm: ["complete"],
  object: [
    "delete",
    "deleteAt",
    "get",
    "getAt",
    "getBytes",
    "getBytesAt",
    "path",
    "query",
    "remove",
    "removeAt",
    "removeBytes",
    "removeBytesAt",
    "set",
    "setAt",
    "setAtIf",
    "setBytes", // the runtime build's only; the js runner never imports them
    "setBytesAt",
    "setSubject",
    "setSubjectAt",
    "shape",
    "shapeAt",
  ],
  request: ["apiRoot", "header", "method", "query", "queryAll"],
  response: ["setContentType", "setHeader", "setStatus"],
} as const;
