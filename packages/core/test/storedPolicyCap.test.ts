import { rig } from "./dataPlane.helpers.ts";
import { CAP, storedPolicyCap } from "./storedPolicyCap.cases.ts";

storedPolicyCap("memoryStore", () => {
  const r = rig({ maxObjectBytes: CAP });
  return { rig: r, objects: r.inner, verbs: r.innerVerbs };
});
