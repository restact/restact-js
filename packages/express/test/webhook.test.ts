// Signed webhook deliveries (ADR 0032) through the Express adapter, both majors; the scenarios are shared with Hono.
import { DatabaseSync } from "node:sqlite";
import { BASE, type OpenStore, webhookHttpSuite } from "../../core/test/webhookHttp.suite.ts";
import { sqliteStore } from "../../store-sql/src/sqlite.ts";
import { restact } from "../src/index.ts";
import { listen, MAJORS } from "./harness.ts";

const open: OpenStore = (file) => {
  const db = new DatabaseSync(file);
  return { store: sqliteStore(db), close: () => db.close() };
};

for (const [name, ex] of MAJORS) {
  webhookHttpSuite(
    name,
    async (core) => {
      const app = ex();
      app.use(BASE, restact(core));
      return listen(app);
    },
    open,
  );
}
