// Stub signatures so the tests fail on behaviour, not on imports. ts-engineer implements these (ADR 0008 "The harness").
import type { Core } from "@restact/core";
import type { Expected } from "./expected.ts";

const todo = (): never => {
  throw new Error("not implemented");
};

export const ISSUER = "restact-conformance";
export const AUDIENCE = "restact-js";

export type Outcome = "PASS" | "FAIL" | "SKIP" | "WARN";
export type Line = { id: string; outcome: Outcome; reason: string };
export type Parsed = {
  results: Line[];
  summary?: { passed: number; failed: number; warned: number; skipped: number };
};
export type Exit = { code: number | null; signal: NodeJS.Signals | null };

export type Tokens = {
  RESTACT_CONFORMANCE_TOKEN: string;
  RESTACT_TOKEN_ALICE: string;
  RESTACT_TOKEN_BOB: string;
  RESTACT_TOKEN_GROUPS: string;
  RESTACT_TOKEN_DELEGATED_AUD: string;
};
export type Fixtures = { demo: string; wc: string; net: string; counter: string };
export type Port = { q: string; source: "demo" | "wc" };

export type Server = {
  baseUrl: string;
  secret: Uint8Array;
  tokens: Tokens;
  core: Core;
  close(): Promise<void>;
};

export const PORTS: Port[] = [];

// Parses the binary's ANSI table; keeps every result line in order, so a repeated id stays visible to the judge.
export const parseOutput = (_text: string): Parsed => todo();
// Every problem in the run, one string each; empty when the run is as expected.
export const judge = (_p: Parsed, _exit: Exit, _expected: readonly Expected[]): string[] => todo();
export const newSecret = (): Uint8Array => todo();
export const mintTokens = (_secret: Uint8Array): Promise<Tokens> => todo();
// The binary's whole environment, built from scratch; `parent` only supplies PATH.
export const binaryEnv = (_a: {
  parent: NodeJS.ProcessEnv;
  baseUrl: string;
  tokens: Tokens;
  fixtures: Fixtures;
}): Record<string, string> => todo();
// Throws with a message on a relative dir, or a missing binary or counter.js.
export const checkInputs = (_dir: string): { bin: string; counter: string } => todo();
export const writePlaceholders = (_dir: string): Promise<Omit<Fixtures, "counter">> => todo();
// Pool, memoryStore, bearerProvider on 127.0.0.1:0 under /restact.
export const startServer = (): Promise<Server> => todo();
// Deploys PORTS under `token`; rejects on any answer but 201.
export const deployPorts = (_baseUrl: string, _token: string): Promise<void> => todo();
