// Signed webhook deliveries (ADR 0032) through the Hono adapter; the scenarios are shared with Express.
import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import { BASE, type OpenStore, webhookHttpSuite } from "../../core/test/webhookHttp.suite.ts";
import { sqliteStore } from "../../store-sql/src/sqlite.ts";
import { restact } from "../src/index.ts";
import { listen } from "./harness.ts";

const open: OpenStore = (file) => {
  const db = new DatabaseSync(file);
  return { store: sqliteStore(db), close: () => db.close() };
};

webhookHttpSuite(
  "hono",
  async (core) => {
    const app = new Hono();
    app.all(`${BASE}/*`, restact(core));
    return listen(app);
  },
  open,
);
