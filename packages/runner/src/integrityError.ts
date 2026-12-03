// A leaf so the executor's code path can throw the class without pulling load.ts and the runner into its closure.
export class RunnerIntegrityError extends Error {
  override name = "RunnerIntegrityError";
}
