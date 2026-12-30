// The real workerd front (packages/runner/src/workerd) on Node, over the runner tests' fake executor namespace. The
// probe is memoized per process, so a test file sees either the frozen clock or the real one, never both.
import { mock } from "node:test";
import {
  type Behaviour,
  FakeRpcTarget,
  fakeNamespace,
  loadFront,
  TENANT_KEY,
} from "../../runner/test/workerd-front-helpers.ts";

// The front's own refusal text, not the stub rigs' one of the same name.
export { NOTHING_RAN as FRONT_NOTHING_RAN } from "../../runner/test/workerd-front-helpers.ts";

export const CLOCK_ADVANCED =
  "the clock advanced during 5 ms of synchronous work, so nothing here ends a loop (self-hosted workerd or wrangler dev); for untrusted verbs use createExternalDriver from @restact/runner/workerd/external, or run this driver on hosted Cloudflare";

export const HOSTED = { externallyContained: true, tenantKey: TENANT_KEY };

/** frozen: both clocks stand still while the driver is built, as on hosted Cloudflare, and run again afterwards. */
export async function front(
  statement: Record<string, unknown>,
  o: { frozen: boolean; behave?: Behaviour },
) {
  const create = await loadFront();
  const fake = fakeNamespace(o.behave);
  const build = () =>
    create({
      executor: fake.ns,
      RpcTarget: FakeRpcTarget,
      waitUntil: () => {},
      budget: false,
      ...statement,
    });
  if (!o.frozen) return { driver: build(), fake };
  const perf = mock.method(globalThis.performance, "now", () => 1000);
  const date = mock.method(Date, "now", () => 1_700_000_000_000);
  try {
    return { driver: build(), fake };
  } finally {
    perf.mock.restore();
    date.mock.restore();
  }
}
