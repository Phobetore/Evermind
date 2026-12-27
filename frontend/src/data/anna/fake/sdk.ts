import type { AnnaStorage, LlmRequest, RunRequest, Runtime } from "../host";
import type { FakeHost } from "./store";

/** The storage as the SDK hands it: an object that answers every name with a call to the host,
 *  `then` among them. Whatever takes it for a promise gives that call a function, which cannot be
 *  sent, and waits for an answer that never comes. */
const anyName = (host: FakeHost): AnnaStorage =>
  new Proxy({} as AnnaStorage, {
    get: (_, name) => {
      if (typeof name !== "string") return undefined;
      return Reflect.get(host.storage, name) ?? (() => new Promise(() => undefined));
    },
  });

/** The platform's SDK as host.ts calls it, over a window of the fake host: what the browser tests
 *  serve at the SDK's address. `calls`: each call as it came, its arguments and options, for a
 *  test to see what host.ts sends. No rule of its own: the fake host decides. */
export function sdkOf(host: FakeHost): Runtime & {
  agent: NonNullable<Runtime["agent"]>; calls: { name: string; args: unknown; options?: unknown }[];
} {
  const calls: { name: string; args: unknown; options?: unknown }[] = [];
  const noted = <A, R>(name: string, call: (a: A, options?: unknown) => R) => (a: A, options?: unknown): R => {
    calls.push({ name, args: a, options });
    return call(a, options);
  };
  return {
    calls,
    get locale() {
      return host.locale;
    },
    windowUuid: host.windowId ?? undefined,
    storage: anyName(host),
    agent: {
      session: {
        create: noted("create", (a: { system_prompt: string }) => host.agent.create({ system_prompt: a.system_prompt }, null)),
        attach: ({ app_session_uuid }) => ({
          run: noted("run", (a: Omit<RunRequest, "app_session_uuid"> & { firstFrameTimeoutMs?: number }) => {
            // The SDK keeps its watch for itself, and sends the rest.
            const { firstFrameTimeoutMs, ...sent } = a;
            return host.agent.run({ app_session_uuid, ...sent }, { firstFrameTimeoutMs: firstFrameTimeoutMs ?? 0 });
          }),
        }),
        cancel: noted("cancel", (a: { app_session_uuid: string; run_id: string }) => host.agent.cancel(a)),
        runStatus: noted("runStatus", (a: { app_session_uuid: string; run_id: string }) => host.agent.runStatus(a)),
        frames: noted("frames", (a: { stream_id: string; after_seq: number; limit: number }) => host.agent.frames(a)),
        history: noted("history", (a: { app_session_uuid: string; limit: number }) => host.agent.history(a)),
        delete: noted("delete", (a: { app_session_uuid: string }) => host.agent.remove(a)),
      },
    },
    llm: {
      complete: noted("complete", (a: LlmRequest) => host.llm.complete(a, null)),
      stream: noted("stream", (a: LlmRequest, options?: unknown) =>
        host.llm.stream(a, (options as { signal?: AbortSignal } | undefined)?.signal ?? new AbortController().signal, null)),
      catalog: noted("catalog", () => host.llm.catalog()),
    },
  };
}
