import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { hostOf, type AnnaHost, type AnnaStorage, type Runtime } from "./host";

/** What the edition asks of the host, and that the manifest asks nothing for it. Since the
 *  platform's manifest schema 4, the host's models, an app's own storage and agent sessions are
 *  open to every installed app without a word in the manifest; it names only what involves
 *  someone else, and the edition needs none of that. So what the door reaches is held here, to a
 *  list: the platform's own check looks for `anna.<space>.<method>(` in the package, which
 *  minified code never holds, and this test does that work on the one file that talks to it. */

type Manifest = {
  ui: Record<string, unknown>;
} & Record<string, unknown>;

const manifest = JSON.parse(
  readFileSync(new URL("../../../../integrations/anna/manifest.json", import.meta.url), "utf8"),
) as Manifest;

test("the manifest is the edition's, at the platform's schema 4", () => {
  expect(Object.keys(manifest).sort()).toEqual(["required_executas", "schema", "ui"]);
  // Schema 4: an older one is folded when the platform takes it, and the tool warns of each field
  // it drops.
  expect(manifest.schema).toBe(4);
  expect(manifest.required_executas).toEqual([]);
  // No `storage`: an app's own storage needs no declaration; only data shared with the person's
  // other apps does, and the edition reads and writes its own only.

  const { ui } = manifest;
  // No browser permission, no `dev` block, no override of the platform's policy, and no
  // `host_api`: it declares a conversation, a share, peers, a preview, a terminal, credentials or
  // the tools of an agent session on the person's own machine, and the edition asks for none.
  expect(Object.keys(ui).sort()).toEqual(["bundle", "csp_overrides", "form_factors", "state_merge", "views"]);
  expect(ui.bundle).toEqual({ format: "static-spa", entry: "index.html", external_origins: [] });
  expect(ui.form_factors).toEqual(["desktop", "mobile"]);
  expect(ui.csp_overrides).toEqual({});
  expect(ui.state_merge).toBe("last_writer_wins");
  expect(ui.views).toEqual([
    {
      name: "main",
      title: "Evermind",
      default: true,
      entry: "index.html",
      // The page holds at 320 px; under 480 px high, the box to write in eats the story.
      min_size: { w: 360, h: 480 },
      // The story and its panel side by side from 1024 px, within the platform's low screens.
      default_size: { w: 1080, h: 760 },
      resizable: true,
      movable: true,
      single_instance: true,
    },
  ]);
});

/** How each method of the door is called once, with what the host would accept. */
const AGENT_CALLS: Record<keyof AnnaHost["agent"], (agent: AnnaHost["agent"]) => Promise<unknown>> = {
  create: (agent) => agent.create({ system_prompt: "You are Juno." }, null),
  run: async (agent) => {
    for await (const frame of agent.run({ app_session_uuid: "s", content: "Hello.", run_id: "r" }, { firstFrameTimeoutMs: 1 })) {
      void frame;
    }
  },
  cancel: (agent) => agent.cancel({ app_session_uuid: "s", run_id: "r" }),
  runStatus: (agent) => agent.runStatus({ app_session_uuid: "s", run_id: "r" }),
  frames: (agent) => agent.frames({ stream_id: "t", after_seq: 0, limit: 1 }),
  history: (agent) => agent.history({ app_session_uuid: "s", limit: 1 }),
  remove: (agent) => agent.remove({ app_session_uuid: "s" }),
};
const LLM_CALLS: Record<keyof AnnaHost["llm"], (llm: AnnaHost["llm"]) => Promise<unknown>> = {
  complete: (llm) => llm.complete({ messages: [{ role: "user", content: "Hello." }] }, null),
  stream: async (llm) => {
    for await (const frame of llm.stream({ messages: [{ role: "user", content: "Hello." }] }, new AbortController().signal, null)) {
      void frame;
    }
  },
  catalog: (llm) => llm.catalog(),
};
// Keyed by the storage's own type: a method added to it fails to compile here until it is called.
const STORAGE_CALLS: Record<keyof AnnaStorage, (storage: AnnaStorage) => Promise<unknown>> = {
  get: (storage) => storage.get({ key: "k" }),
  set: (storage) => storage.set({ key: "k", value: 1 }),
  delete: (storage) => storage.delete({ key: "k" }),
  list: (storage) => storage.list({ prefix: "" }),
};

/** What a recording SDK answers, empty but valid, for each method the door may call. */
const ANSWERS: Record<string, () => unknown> = {
  "storage.get": () => Promise.resolve({ exists: false, value: null }),
  "storage.set": () => Promise.resolve({ etag: "e", size_bytes: 1 }),
  "storage.list": () => Promise.resolve({ items: [], next_cursor: null }),
  "agent.session.create": () => Promise.resolve({ app_session_uuid: "s" }),
  "agent.session.run": () => (async function* () {})(),
  "agent.session.runStatus": () => Promise.resolve({ status: "completed" }),
  "agent.session.frames": () => Promise.resolve({ frames: [] }),
  "agent.session.history": () => Promise.resolve({ messages: [] }),
  "llm.complete": () => Promise.resolve({ content: { type: "text", text: "" } }),
  "llm.stream": () => (async function* () {})(),
  "llm.catalog": () => Promise.resolve({ models: [] }),
};

/** A stand-in of the SDK that notes every `space.method` called on it, whatever its name. */
function recorder(): { runtime: Runtime; reached: string[] } {
  const reached: string[] = [];
  const space = (path: string): object =>
    new Proxy({}, {
      // Every name, `then` too, as the SDK's own spaces do: a space that is awaited never settles.
      get: (_, name) =>
        typeof name !== "string"
          ? undefined
          : () => {
              // The handle of a session, made in the page: only what is then called on it goes out.
              if (name === "attach") return space(path);
              reached.push(`${path}.${name}`);
              return (ANSWERS[`${path}.${name}`] ?? (() => Promise.resolve({})))();
            },
    });
  const known: Record<string, unknown> = {
    locale: "en",
    windowUuid: "w",
    storage: space("storage"),
    agent: { session: space("agent.session") },
    llm: space("llm"),
  };
  // Any other space the door reaches for is a space of the SDK too, noted when called.
  const runtime = new Proxy(known, {
    get: (target, name) =>
      typeof name !== "string" || name === "then" ? undefined : name in target ? target[name] : space(name),
  }) as unknown as Runtime;
  return { runtime, reached };
}

/** Every method of the door called once, and what it reached of the SDK. */
async function reach(): Promise<{ host: AnnaHost; reached: string[] }> {
  const { runtime, reached } = recorder();
  const host = hostOf(runtime);

  // The door's own clocks, which ask nothing of the host.
  expect(typeof host.now()).toBe("number");
  expect(typeof host.mono()).toBe("number");
  void host.locale;
  void host.windowId;
  expect(reached, "the clocks or the door's values reached the host").toEqual([]);

  for (const call of Object.values(STORAGE_CALLS)) await call(host.storage);
  for (const [name, call] of Object.entries(AGENT_CALLS)) {
    if (name in host.agent) await call(host.agent);
  }
  for (const [name, call] of Object.entries(LLM_CALLS)) {
    if (name in host.llm) await call(host.llm);
  }
  return { host, reached };
}

/** Every call the door may make of the SDK: the host's models, the edition's own storage, and
 *  agent sessions, text only (the door gives them no tool, `host.test.ts`). Nothing else. */
const ASKED = [
  "agent.session.cancel",
  "agent.session.create",
  "agent.session.delete",
  "agent.session.frames",
  "agent.session.history",
  "agent.session.run",
  "agent.session.runStatus",
  "llm.catalog",
  "llm.complete",
  "llm.stream",
  "storage.delete",
  "storage.get",
  "storage.list",
  "storage.set",
];

test("the host's door reaches nothing beyond the host's models, its own storage and text sessions", async () => {
  const { host, reached } = await reach();

  const unasked = reached.filter((call) => !ASKED.includes(call));
  expect(unasked, "the door reaches what the edition does not ask of the host").toEqual([]);

  // A door that grows is seen: a method it gains fails here until this test calls it.
  expect(Object.keys(host).sort()).toEqual(["agent", "llm", "locale", "mono", "now", "storage", "windowId"]);
  expect(Object.keys(host.agent).sort()).toEqual(Object.keys(AGENT_CALLS).sort());
  expect(Object.keys(host.llm).sort()).toEqual(Object.keys(LLM_CALLS).sort());

  // And so is a reach for the SDK on a path the calls above never take.
  const door = readFileSync(new URL("./host.ts", import.meta.url), "utf8");
  const spaces = new Set([...door.matchAll(/\banna\s*(?:\?\.|\.|\[)\s*["'`]?(\w+)/g)].map((found) => found[1]));
  expect([...spaces].sort()).toEqual(["agent", "llm", "locale", "storage", "windowUuid"]);
  // The SDK handed on whole, under another name, wrapped or taken apart, would hide every reach
  // above: the bare name stands only where it is received and handed to the door, and before a
  // member the scan above reads. A `-` or `/` next to it is a word of an address, not the SDK.
  const KNOWN = ["hostOf(anna: Runtime)", ".then((anna): AnnaHost =>", "hostOf(anna);"];
  let rest = door;
  for (const place of KNOWN) {
    expect(rest.split(place).length - 1, `host.ts no longer holds ${place} once`).toBe(1);
    rest = rest.replace(place, "");
  }
  const handedOn = [...rest.matchAll(/(?<![-/])\banna\b(?![-])(?!\s*(?:\?\.|\.|\[))/g)].map((found) =>
    rest.slice(Math.max(0, found.index - 20), found.index + 20),
  );
  expect(handedOn, "host.ts uses the SDK out of the scan's sight").toEqual([]);
});

test("the list of what the edition asks holds no call the door no longer makes", async () => {
  const { reached } = await reach();
  expect([...new Set(reached)].sort()).toEqual([...ASKED].sort());
});
