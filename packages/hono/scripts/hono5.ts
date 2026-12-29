// `node --import` this file and every import of hono and @hono/node-server resolves to the dev aliases for Hono 5, so the
// tests written for Hono 4 run on both majors.
import { registerHooks } from "node:module";

const ALIASES: Record<string, string> = {
  hono: "hono-5",
  "@hono/node-server": "hono-5-node-server",
};

registerHooks({
  resolve(specifier, context, next) {
    const [, name, subpath = ""] = /^(hono|@hono\/node-server)(\/.*)?$/.exec(specifier) ?? [];
    return name === undefined
      ? next(specifier, context)
      : next(`${ALIASES[name]}${subpath}`, { ...context, parentURL: import.meta.url });
  },
});
