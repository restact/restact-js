// The external front's construction wrapper (ADR 0042 section 1). A workerd isolate cannot open the executor socket in
// global scope, so the driver is built on the first request and shared. The wrapper arms no timer: workerd drops the
// timers of an ended request, so the clock decides when a failed construction may be retried.
import { createEmitter } from "../events.ts";
import { escapeAndCut } from "../stubs.ts";
import { createExternalDriver, type ExternalDriver } from "./driver.ts";
import type { ExternalDriverOptions } from "./options.ts";

export const HANDLER_STEPS_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000] as const; // the last repeats

// The core's 503 for an unavailable runner. The refusal text goes to onEvent only, never into a response.
export const UNAVAILABLE_BODY =
  '{"type":"about:blank","title":"Service unavailable","status":503,"restact_code":"unavailable","detail":"the verb runner is unavailable; nothing ran, so the request can be retried"}';

// The members of workerd's context that an app typed for it (Hono's ExecutionContext) needs.
export type HandlerContext = {
  waitUntil(p: Promise<unknown>): void;
  passThroughOnException(): void;
  readonly props: unknown;
};
export type AppHandler<Env> = {
  fetch(request: Request, env: Env, ctx: HandlerContext): Response | Promise<Response>;
};
export type ExternalHandlerSpec<Env> = (env: Env) => {
  driver: ExternalDriverOptions;
  app: (runner: ExternalDriver) => AppHandler<Env>;
};
export type ExternalHandler<Env> = {
  fetch(request: Request, env: Env, ctx: HandlerContext): Promise<Response>;
};
export type HandlerDeps = {
  create(options: unknown): Promise<ExternalDriver>;
  now(): number;
  print(line: string): void;
};

export function handlerWith<Env>(
  spec: ExternalHandlerSpec<Env>,
  deps: HandlerDeps,
): ExternalHandler<Env> {
  let app: AppHandler<Env> | undefined;
  let cache: Promise<ExternalDriver> | undefined;
  let failUntil = Number.NEGATIVE_INFINITY;
  let step = 0;

  const unavailable = (): Response => {
    const seconds = Math.max(1, Math.ceil((failUntil - deps.now()) / 1000));
    return new Response(UNAVAILABLE_BODY, {
      status: 503,
      headers: { "Content-Type": "application/problem+json", "Retry-After": String(seconds) },
    });
  };

  const failed = (env: Env, error: unknown): void => {
    const ms = HANDLER_STEPS_MS[Math.min(step, HANDLER_STEPS_MS.length - 1)] as number;
    step++;
    failUntil = deps.now() + ms;
    let classification = "host";
    if (error instanceof TypeError || error instanceof RangeError) classification = "options";
    const code = (error as { code?: unknown } | null)?.code;
    if (error instanceof Error && typeof code === "string") classification = code;
    const message = error instanceof Error ? error.message : String(error);
    // A subscriber or a spec that throws must not turn a 503 into a 500.
    try {
      const { driver } = spec(env);
      const onEvent = Object.hasOwn(driver, "onEvent") ? driver.onEvent : undefined;
      createEmitter({ onEvent, now: deps.now }).emit({
        kind: "start-failed",
        slot: null,
        correlationId: null,
        classification,
        security: false,
        fix: escapeAndCut(message).line,
      });
    } catch {
      // nothing to report to
    }
  };

  return {
    async fetch(request, env, ctx) {
      if (app) return app.fetch(request, env, ctx);
      if (deps.now() < failUntil) return unavailable();
      let attempt = cache;
      if (!attempt) {
        try {
          attempt = deps.create(spec(env).driver);
        } catch (e) {
          failed(env, e);
          return unavailable();
        }
        cache = attempt;
        ctx.waitUntil(attempt);
      }
      let driver: ExternalDriver;
      try {
        driver = await attempt;
      } catch (e) {
        // A request that sees a newer construction in the cache must not drop it or move the backoff twice.
        if (cache === attempt) {
          cache = undefined;
          failed(env, e);
        }
        return unavailable();
      }
      if (!app) {
        app = spec(env).app(driver);
        step = 0;
        deps.print(`restact: external executor containment: ${JSON.stringify(driver.containment)}`);
      }
      return app.fetch(request, env, ctx);
    },
  };
}

export function createExternalHandler<Env>(spec: ExternalHandlerSpec<Env>): ExternalHandler<Env> {
  return handlerWith(spec, {
    create: (options) => createExternalDriver(options as ExternalDriverOptions),
    now: () => performance.now(),
    print: (line) => console.log(line),
  });
}
