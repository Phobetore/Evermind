import type { LlmRequest, RunRequest, Runtime } from "../host";
import type { FakeHost } from "./store";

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
    storage: host.storage,
    agent: {
      session: {
        create: noted("create", (a: { system_prompt: string }) => host.agent.create({ system_prompt: a.system_prompt }, null)),
        run: noted("run", (a: RunRequest) => host.agent.run(a, { firstFrameTimeoutMs: 0 })),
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
