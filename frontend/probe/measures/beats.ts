/** How long a page takes to write its turn's root, at the sizes a root grows to as a reply is
 *  written: alone, then while a large value goes up the same link, as the story does at the end of a
 *  turn. The root has the shape of `t/{id}`, under `probe/t/{id}`; both keys are deleted after. */
import { connect, type AnnaHost } from "@/data/anna/host";
import { id32, sizeOf } from "@/data/anna/kv";
import { DEFAULT_MODEL } from "@/data/anna/model";
import { PAGE, type TurnRoot } from "@/data/anna/turnRoot";
import type { PlainStep } from "../steps";

const KB = 1_024;
export const ROOT_KB = [2, 50, 200];
export const LOAD_BYTES = 250 * KB;
/** Writes of each size alone: one would say little on a phone's link. */
const ALONE = 3;
const LOAD = "probe/load";

/** A turn's root of exactly `bytes`, its words what fills it. */
export function rootOf(bytes: number, id: string): TurnRoot {
  const root: TurnRoot = {
    turn: {
      client_id: id, mode: "send", reply_id: id,
      base: { target: null, at: null, index: 0, answering: null, answering_at: null }, placed: true,
      session: "probe", run_id: id, stream_id: null, model: DEFAULT_MODEL, names: { char: "Probe", user: "You" },
      cut_at: [], partial: "", seconds: 0, thinking: false, beat: 1, page: PAGE, window: PAGE,
    },
    last: null,
  };
  root.turn!.partial = "w".repeat(bytes - sizeOf(root));
  return root;
}

async function timed(host: AnnaHost, work: () => Promise<unknown>): Promise<number> {
  const started = host.mono();
  await work();
  return host.mono() - started;
}

export const beatsStep: PlainStep = {
  name: "beats",
  run: async () => {
    const host = await connect();
    const id = id32();
    const key = `probe/t/${id}`;
    const write = (bytes: number) => () => host.storage.set({ key, value: rootOf(bytes, id) });
    try {
      const alone = [];
      for (const kb of ROOT_KB) {
        const ms: number[] = [];
        for (let n = 0; n < ALONE; n++) ms.push(await timed(host, write(kb * KB)));
        alone.push({ kb, bytes: kb * KB, ms });
      }
      const beside = [];
      const load = { s: "x".repeat(LOAD_BYTES - sizeOf({ s: "" })) };
      for (const kb of ROOT_KB) {
        // The large write leaves first, as the story's does: the root's write goes up behind it.
        const loading = timed(host, () => host.storage.set({ key: LOAD, value: load }));
        const ms = await timed(host, write(kb * KB));
        beside.push({ kb, bytes: kb * KB, ms, loadBytes: sizeOf(load), loadMs: await loading });
      }
      return { alone, beside };
    } finally {
      for (const gone of [key, LOAD]) await host.storage.delete({ key: gone }).catch(() => undefined);
    }
  },
};
