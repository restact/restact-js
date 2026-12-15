import { createCore, memoryStore } from "@restact/core";
import { createPool } from "@restact/runner/node";
import { type Session, sessionProvider } from "./session-provider.ts";

// Stands in for the app's session store.
export const sessions = new Map<string, Session>();

export const runner = createPool({ size: 4 }); // each caller runs at most size - 1 calls at once

export const core = createCore({
  basePath: "/restact",
  principal: sessionProvider(async (id) => sessions.get(id)),
  runner,
  ...memoryStore(),
  etagKey: process.env.ETAG_KEY,
  hosts: ["app.example"], // hostnames the mount is served on
  origins: ["https://app.example"], // cross-origin writes are refused except from these
  operator: (principal) => principal.sub === "user-1", // who may deploy a verb at root scope
  identity: { pairwiseKey: Buffer.from(process.env.PAIRWISE_KEY ?? "", "base64") }, // verbs may ask who called
});
