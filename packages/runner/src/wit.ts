// The WIT tables the import bridge reads: each function's argument and result type texts (as jco's typings print
// them) and the structure each text names. Both transports derive their decoders from them: dispatch.ts for values a
// thread posts, process/frames.ts for the bytes a child writes. A leaf module: it imports nothing, so the host and the
// child load it alike. Tests compare it with the typings in gen/.

export type WitType =
  | { k: "string" } // jco: string
  | { k: "f64" } // jco: number (any number, as the thread pool takes)
  | { k: "u64" } // jco: bigint
  | { k: "bool" } // jco: boolean
  | { k: "bytes" } // jco: Uint8Array
  | { k: "void" } // a function with no result
  | { k: "option"; of: WitType } // jco: T | undefined
  | { k: "list"; of: WitType } // jco: Array<T>
  | { k: "tuple"; of: readonly WitType[] } // jco: [A, B]
  | { k: "record"; fields: readonly { name: string; type: WitType; optional: boolean }[] }
  | { k: "variant"; cases: readonly { tag: string; type: WitType | null }[] } // jco: { tag, val }
  | { k: "enum"; cases: readonly string[] }; // jco: a string union

export const LOG_STREAMS = ["log", "stderr"] as const;
export const LOG_LEVELS = ["trace", "debug", "info", "warn", "error"] as const;

// jco's type text for each argument of every function a verb can reach. A test compares it with gen/.
export const WIT_ARG_TYPES: {
  readonly [iface: string]: { readonly [fn: string]: readonly string[] };
} = {
  compose: {
    invoke: ["string", "Uint8Array"],
    invokeLimited: ["string", "Uint8Array", "CallLimits"],
  },
  event: {
    publish: ["string", "string", "string"],
  },
  host: {
    apiRoot: [],
  },
  identity: {
    subject: [],
    isAnonymous: [],
    roles: [],
    scopes: [],
    groups: [],
    claim: ["string"],
    invoker: [],
    actor: [],
    subjectKind: [],
  },
  llm: {
    complete: ["CompletionRequest"],
  },
  object: {
    path: [],
    get: ["string"],
    set: ["string", "PropertyValue"],
    getAt: ["string", "string"],
    setAt: ["string", "string", "PropertyValue"],
    setAtIf: ["string", "string", "PropertyValue", "PropertyValue | undefined"],
    updateAt: ["string", "string", "PropertyValue"],
    updateAtIf: [
      "string",
      "string",
      "PropertyValue",
      "PropertyValue | undefined",
      "string | undefined",
    ],
    remove: ["string"],
    removeAt: ["string", "string"],
    delete: [],
    deleteAt: ["string"],
    setSubject: ["string"],
    setSubjectAt: ["string", "string"],
    shape: [],
    shapeAt: ["string"],
    getBytes: [],
    getBytesAt: ["string"],
    query: [
      "string",
      "string | undefined",
      "boolean",
      "[string, string] | undefined",
      "number",
      "QueryCursor | undefined",
    ],
    querySelect: [
      "string",
      "string | undefined",
      "boolean",
      "[string, string] | undefined",
      "number",
      "QueryCursor | undefined",
      "Array<string>",
    ],
    setBytes: ["string", "Uint8Array"],
    setBytesAt: ["string", "string", "Uint8Array"],
    removeBytes: [],
    removeBytesAt: ["string"],
  },
  request: {
    method: [],
    header: ["string"],
    query: ["string"],
    queryAll: ["string"],
  },
  response: {
    setStatus: ["number"],
    setHeader: ["string", "string"],
    setContentType: ["string"],
  },
};

// jco's return type text for each function in WIT_ARG_TYPES.
export const WIT_RESULT_TYPES: { readonly [iface: string]: { readonly [fn: string]: string } } = {
  compose: { invoke: "Uint8Array", invokeLimited: "Uint8Array" },
  event: { publish: "void" },
  host: { apiRoot: "string" },
  identity: {
    subject: "string | undefined",
    isAnonymous: "boolean",
    roles: "Array<string>",
    scopes: "Array<string>",
    groups: "Array<string>",
    claim: "string | undefined",
    invoker: "string | undefined",
    actor: "string | undefined",
    subjectKind: "SubjectForm",
  },
  llm: { complete: "Completion" },
  object: {
    path: "string | undefined",
    get: "PropertyValue | undefined",
    set: "void",
    getAt: "PropertyValue | undefined",
    setAt: "void",
    setAtIf: "void",
    updateAt: "void",
    updateAtIf: "void",
    remove: "void",
    removeAt: "void",
    delete: "void",
    deleteAt: "void",
    setSubject: "void",
    setSubjectAt: "void",
    shape: "ObjectShape",
    shapeAt: "ObjectShape",
    getBytes: "[string, Uint8Array] | undefined",
    getBytesAt: "[string, Uint8Array] | undefined",
    query: "QueryPage",
    querySelect: "QueryPage",
    setBytes: "void",
    setBytesAt: "void",
    removeBytes: "void",
    removeBytesAt: "void",
  },
  request: {
    method: "string",
    header: "string | undefined",
    query: "string | undefined",
    queryAll: "Array<string>",
  },
  response: { setStatus: "void", setHeader: "void", setContentType: "void" },
};

const STRING: WitType = { k: "string" };
const F64: WitType = { k: "f64" };
const U64: WitType = { k: "u64" };
const BOOL: WitType = { k: "bool" };
const BYTES: WitType = { k: "bytes" };
const VOID: WitType = { k: "void" };
const option = (of: WitType): WitType => ({ k: "option", of });
const list = (of: WitType): WitType => ({ k: "list", of });
// An optional record field carries the bare type: the wire writes its presence byte.
const req = (name: string, type: WitType) => ({ name, type, optional: false });
const opt = (name: string, type: WitType) => ({ name, type, optional: true });

const PROPERTY_VALUE: WitType = {
  k: "variant",
  cases: [
    { tag: "text", type: STRING },
    { tag: "json", type: STRING },
  ],
};
const QUERY_CURSOR: WitType = {
  k: "record",
  fields: [req("orderValue", STRING), req("path", STRING)],
};
const QUERY_OBJECT: WitType = {
  k: "record",
  fields: [
    req("path", STRING),
    req("properties", list({ k: "tuple", of: [STRING, PROPERTY_VALUE] })),
    req("orderValue", PROPERTY_VALUE),
  ],
};
const MESSAGE: WitType = { k: "record", fields: [req("role", STRING), req("content", STRING)] };
const USAGE: WitType = {
  k: "record",
  fields: [
    req("inputTokens", U64),
    req("outputTokens", U64),
    req("cacheReadTokens", U64),
    opt("estimatedUsdMicros", U64),
    req("meterTier", F64),
  ],
};

// Every type text either function table uses, and the named types the records nest.
export const WIT_TYPES: { readonly [typeText: string]: WitType } = {
  string: STRING,
  number: F64,
  boolean: BOOL,
  Uint8Array: BYTES,
  void: VOID,
  "string | undefined": option(STRING),
  "Array<string>": list(STRING),
  "[string, string] | undefined": option({ k: "tuple", of: [STRING, STRING] }),
  "[string, Uint8Array] | undefined": option({ k: "tuple", of: [STRING, BYTES] }),
  CallLimits: { k: "record", fields: [opt("fuel", U64), opt("wallMs", F64)] },
  PropertyValue: PROPERTY_VALUE,
  "PropertyValue | undefined": option(PROPERTY_VALUE),
  QueryCursor: QUERY_CURSOR,
  "QueryCursor | undefined": option(QUERY_CURSOR),
  QueryObject: QUERY_OBJECT,
  QueryPage: {
    k: "record",
    fields: [req("objects", list(QUERY_OBJECT)), opt("cursor", QUERY_CURSOR)],
  },
  ObjectShape: {
    k: "record",
    fields: [
      req("properties", list(STRING)),
      req("children", list(STRING)),
      req("verbs", list(STRING)),
    ],
  },
  Message: MESSAGE,
  CompletionRequest: {
    k: "record",
    fields: [
      req("connector", STRING),
      opt("system", STRING),
      req("messages", list(MESSAGE)),
      opt("model", STRING),
      opt("maxOutputTokens", F64),
      opt("temperature", F64),
    ],
  },
  Usage: USAGE,
  Completion: {
    k: "record",
    fields: [
      req("text", STRING),
      req("droppedContent", BOOL),
      req("stopReason", STRING),
      req("model", STRING),
      req("usage", USAGE),
    ],
  },
  LogLevel: { k: "enum", cases: LOG_LEVELS },
  SubjectForm: { k: "enum", cases: ["real", "pairwise"] },
};

// Levels of nesting below a type: a leaf is 0. No byte sequence nests deeper than the table does.
function depthOf(t: WitType): number {
  switch (t.k) {
    case "option":
    case "list":
      return 1 + depthOf(t.of);
    case "tuple":
      return 1 + Math.max(0, ...t.of.map(depthOf));
    case "record":
      return 1 + Math.max(0, ...t.fields.map((f) => depthOf(f.type)));
    case "variant":
      return 1 + Math.max(0, ...t.cases.map((c) => (c.type ? depthOf(c.type) : 0)));
    default:
      return 0;
  }
}

const MAX_DEPTH = 8;

function check(): number {
  const same =
    Object.keys(WIT_ARG_TYPES).sort().join() === Object.keys(WIT_RESULT_TYPES).sort().join();
  if (!same) throw new Error("WIT_ARG_TYPES and WIT_RESULT_TYPES list different interfaces");
  let depth = 0;
  const seen = (text: string) => {
    if (!Object.hasOwn(WIT_TYPES, text)) throw new Error(`no WIT_TYPES entry for the type ${text}`);
    depth = Math.max(depth, depthOf(WIT_TYPES[text] as WitType));
  };
  for (const [iface, fns] of Object.entries(WIT_ARG_TYPES)) {
    const results = WIT_RESULT_TYPES[iface] as { readonly [fn: string]: string };
    if (Object.keys(fns).sort().join() !== Object.keys(results).sort().join())
      throw new Error(`WIT_ARG_TYPES and WIT_RESULT_TYPES list different functions in ${iface}`);
    for (const [fn, types] of Object.entries(fns)) {
      for (const t of types) seen(t);
      seen(results[fn] as string);
    }
  }
  for (const text of Object.keys(WIT_TYPES)) seen(text);
  if (depth > MAX_DEPTH) throw new Error(`WIT types nest ${depth} deep; the limit is ${MAX_DEPTH}`);
  return depth;
}

// The deepest nesting in the tables (QueryPage today). The decoders recurse by type, so this bounds their stack.
export const WIT_MAX_DEPTH: number = check();
