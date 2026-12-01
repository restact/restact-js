// The stored-policy cap (#308) over the SQL store, so the row that is written is shown bounded.
import { DatabaseSync } from "node:sqlite";
import { rig } from "../../core/test/dataPlane.helpers.ts";
import { CAP, storedPolicyCap } from "../../core/test/storedPolicyCap.cases.ts";
import { sqliteStore } from "../src/sqlite.ts";

storedPolicyCap("sqliteStore", () => {
  const s = sqliteStore(new DatabaseSync(":memory:"));
  const r = rig({ maxObjectBytes: CAP, objects: () => s.objects, verbs: () => s.verbs });
  return { rig: r, objects: s.objects, verbs: s.verbs };
});
