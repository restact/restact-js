// The passes of main.ts, in the order it runs them. A module of their own so that a test's preload can stand in for it
// (fixtures/conformance/canned-passes.ts); main.ts itself has no way to leave one out.
import type { CoreOptions } from "../../../core/src/index.ts";
import {
  ACCESSOR_EXPECTED,
  ACCESSOR_ONLY,
  ACCESSOR_PASSES,
  ACCESSOR_REQUIRED_FEATURES,
  ACCESSOR_SKIPS,
  EXPECTED,
  EXPECTED_PASSES,
  EXPECTED_SKIPS,
  type Expected,
  HTTPV_EXPECTED,
  HTTPV_ONLY,
  HTTPV_PASSES,
  HTTPV_REQUIRED_FEATURES,
  HTTPV_SKIPS,
  REQUIRED_FEATURES,
} from "./expected.ts";

export type Pass = {
  name: string;
  args: string[];
  only?: readonly string[];
  requireFeatures: readonly string[];
  httpVerbs?: NonNullable<CoreOptions["httpVerbs"]>;
  accessors?: NonNullable<CoreOptions["accessors"]>;
  webhooks?: boolean;
  names: { passes: string; skips: string };
  expected: readonly Expected[];
  passes: number;
  skips: number;
};

export const PASSES: readonly Pass[] = [
  {
    name: "core",
    args: ["--profile", "core"],
    requireFeatures: REQUIRED_FEATURES,
    expected: EXPECTED,
    passes: EXPECTED_PASSES,
    skips: EXPECTED_SKIPS,
    names: { passes: "EXPECTED_PASSES", skips: "EXPECTED_SKIPS" },
  },
  {
    name: "http-verbs",
    args: [], // no --profile: the full profile is the default
    only: HTTPV_ONLY,
    requireFeatures: HTTPV_REQUIRED_FEATURES,
    httpVerbs: {},
    webhooks: true,
    expected: HTTPV_EXPECTED,
    passes: HTTPV_PASSES,
    skips: HTTPV_SKIPS,
    names: { passes: "HTTPV_PASSES", skips: "HTTPV_SKIPS" },
  },
  {
    name: "accessors",
    args: [], // the OPT/ cells need the full profile
    only: ACCESSOR_ONLY,
    requireFeatures: ACCESSOR_REQUIRED_FEATURES,
    accessors: { implicitBinding: "allow" },
    expected: ACCESSOR_EXPECTED,
    passes: ACCESSOR_PASSES,
    skips: ACCESSOR_SKIPS,
    names: { passes: "ACCESSOR_PASSES", skips: "ACCESSOR_SKIPS" },
  },
];
