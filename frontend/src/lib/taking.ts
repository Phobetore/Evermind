/** What the page is taking away, where that takes it many writes (the browser edition): a conversation or a card
 *  with the name it left in Spending, or the history of Spending. It goes on when the window that asked for it
 *  is left, and whatever is on screen by then was read before it ended. Each page that shows some of it is told
 *  when it ends, to read itself again; and the first that can says what refused it, when its window is no
 *  longer there to. */
import { clearDraft } from "./drafts";

export type Taking = { kind: "conversation" | "card" | "history"; id: string };
type Refusal = Taking & { error: unknown };
/** How one ended. `refused`: what was refused, that one or others before it, and nobody has said: the page told
 *  is the one to. */
export type Taken = Taking & { gone: boolean; refused: Refusal[] };
type Listener = { says: (what: Taking) => boolean; hears: (end: Taken) => void };

const listeners = new Set<Listener>();
/** What refused those whose window was left, until a page says it. */
const unsaid: Refusal[] = [];

/** All that nobody has said yet and this page can. Each is said once. */
function toSay({ says }: Listener): Refusal[] {
  const said = unsaid.filter(says);
  unsaid.splice(0, unsaid.length, ...unsaid.filter((one) => !said.includes(one)));
  return said;
}

function tell(what: Taking, gone: boolean): void {
  for (const listener of [...listeners]) listener.hears({ ...what, gone, refused: toSay(listener) });
}

/** Does `work`, and tells the pages once it is over. `left`: to be called when the window that asked for it
 *  closes, whether or not it is over by then. */
export function taking<T>(what: Taking, work: () => Promise<T>): { work: () => Promise<T>; left: () => void } {
  let heard = true;
  return {
    left: () => {
      heard = false;
    },
    work: async () => {
      try {
        const done = await work();
        if (what.kind === "conversation") clearDraft(what.id);
        tell(what, true);
        return done;
      } catch (error) {
        if (!heard) unsaid.push({ ...what, error });
        tell(what, false);
        throw error;
      }
    },
  };
}

/** Has a page told of each end, for as long as it is shown. `says`: what it has a place to say the refusal of;
 *  one that came while no such page was there is told at once. Returns the way to stop. */
export function onTaken(says: Listener["says"], hears: Listener["hears"]): () => void {
  const listener = { says, hears };
  listeners.add(listener);
  const refused = toSay(listener);
  if (refused.length) hears({ kind: refused[0].kind, id: refused[0].id, gone: false, refused });
  return () => void listeners.delete(listener);
}
