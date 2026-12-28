/** What this page's own calls add to Spending while the storage does not say it yet: those whose end it is
 *  writing, which whoever reads Spending waits for; and what each conversation it was asked about has cost, as
 *  it was read and with each of its calls that ended since, for the end of a turn to say it with nothing read.
 *
 *  That total is let go as soon as this page hears that another made a call for the conversation, which it does
 *  when it next looks at the root of its turns or at its memory, or that one cleared the calls it keeps. Six
 *  things it never hears, and the total is off by them until it is read again: what a pen of another window
 *  took, as it writes to neither; the end of a pass of another window that found the memory taken by then, and
 *  so writes to neither, when its call was counted as left under way for too long; a clear by another window,
 *  where it took none of the keys this page writes; a call of another window whose line had not reached the
 *  storage when the total was read; that the line of a call of its own, counted as it ended, was never kept, the
 *  storage refusing it; and the end of a reply whose page let its turn go and then slept for more than an hour, its
 *  call being counted as left under way meanwhile. One that is old by this device's clock alone, which may be ahead,
 *  is no such thing: no total that counts it is held (`holding`). */
import type { SpentTotal } from "@/types";
import * as kv from "./kv";
import { addLine } from "./spendingRules";
import type { Line } from "./spendLines";
import { onHeldWrong, owes, settleOwed } from "./spendStore";

/** What this page is writing of its calls. */
const writing = new Set<Promise<unknown>>();
/** How long a reader of Spending waits for it: no longer than for the host's time. */
const WRITING_MS = 10_000;

/** Something this page writes of its calls: whoever reads Spending next waits for it. */
export function onItsWay(work: Promise<unknown>): void {
  writing.add(work);
  const over = () => void writing.delete(work);
  work.then(over, over);
}

/** Settled once all this page is writing of its calls is kept, what comes meanwhile with the rest, and each end the
 *  storage refused was tried once more; or WRITING_MS later: an end refused again, or not answered, waits in the page
 *  for its next try, and no reading waits with it. */
export async function written(): Promise<void> {
  const all = async (gone: () => boolean) => {
    if (owes()) await settleOwed(true);
    while (writing.size && !gone()) await Promise.allSettled(writing);
  };
  await kv.asked(all, { within: WRITING_MS }).catch(() => {});
}

/** A total read. `elsewhere`: the calls another page had under way as it was, which it does not count; `counted`:
 *  those of this page it may count already, though they are not over here: left under way for too long, or ended by
 *  another page as this one slept. `coming`: calls that ended since, while what they cost is worked out. */
type Held = { total: SpentTotal; elsewhere: Set<string>; counted: ReadonlySet<string>; coming: Set<Promise<void>> };

const held = new Map<string, Held>();
/** The calls this page made, and those of them that it has not ended. */
const here = new Set<string>();
const notEnded = new Set<string>();
/** Counts what can make a total wrong: one read while it moved may count it or not. */
let moves = 0;

/** Holds no total of a conversation any more, or of any. */
export function letGo(conversation?: string): void {
  moves++;
  if (conversation === undefined) held.clear();
  else held.delete(conversation);
}

// Whoever replies in a conversation writes the root of its turns, and whoever remembers it, its memory. A key of
// this page's calls is written by another that cleared them, or took one over.
kv.onWrittenElsewhere((key) => {
  const conversation = /^[tf]\/([^/]+)$/.exec(key)?.[1];
  if (conversation !== undefined) letGo(conversation);
  else if (key.startsWith("spend/")) letGo();
});
// Nor does it hear of one once it writes under the key of another day, and a line it takes away itself was counted.
onHeldWrong(() => letGo());

/** A call of this page leaves. */
export function callBegins(id: string): void {
  here.add(id);
  notEnded.add(id);
}

/** A call is over. `taken`: another page made it. `asking`: the host is still to say what it took, for longer than the
 *  end of a turn waits: the total is let go, and read again by whoever shows it. `ending`: its line, once worked out,
 *  and whether the host was heard to its end. `kept`: the line as it stands once that is written, or null when nobody
 *  can tell. */
export function callEnds(
  { id, conversation, taken, asking }: { id: string; conversation: string | null; taken: boolean; asking?: boolean },
  ending: Promise<{ line: Line; heard: boolean }>, kept: Promise<Line | null>,
): void {
  onItsWay(kept);
  notEnded.delete(id);
  if (conversation === null) return;
  if (asking) return letGo(conversation);
  moves++;
  const its = held.get(conversation);
  if (!its) return;
  // One taken over is known not to be counted only when the total was read while it was under way.
  if (its.counted.has(id) || (taken && !its.elsewhere.delete(id))) return letGo(conversation);
  const added: Promise<void> = ending.then(async ({ line, heard }) => {
    // An estimate leaves the end its own page may have written, and the price its line began with stands where
    // this page has none.
    const standing = taken && (!heard || line.cost_source === "none") ? await kept : line;
    if (standing) its.total = addLine(its.total, standing);
    else letGo(conversation);
  }).finally(() => its.coming.delete(added));
  its.coming.add(added);
}

/** The total of a conversation as `read` gives it, held from then on when it is sure to count each call of this
 *  page that is over, and no other; when it is not, the one held before goes too, as this one may say more.
 *  `guessed`: it counts a call as left under way by this device's clock alone, whose end may come once this page
 *  has looked at all it hears by. Read once more when a call ended meanwhile. */
export async function holding(
  conversation: string, read: () => Promise<{ total: SpentTotal; running: string[]; guessed?: boolean }>,
): Promise<SpentTotal> {
  for (let again = true; ; again = false) {
    await written();
    const before = moves;
    const ours = [...notEnded];
    const { total, running, guessed } = await read();
    const still = moves === before;
    if (!still && again) continue;
    if (still && writing.size === 0 && !owes() && !guessed) {
      const counted = new Set(ours.filter((id) => !running.includes(id)));
      held.set(conversation, { total, elsewhere: new Set(running.filter((id) => !here.has(id))), counted, coming: new Set() });
    } else held.delete(conversation);
    return total;
  }
}

/** How long the end of a turn waits for what its calls cost. */
const SAYING_MS = 2_000;

/** What a conversation has cost, when this page can say so with nothing read; null when it cannot, or not in
 *  time. */
export async function spentOn(conversation: string): Promise<SpentTotal | null> {
  const its = held.get(conversation);
  if (!its) return null;
  await kv.asked(() => Promise.all(its.coming), { within: SAYING_MS }).catch(() => {});
  const now = held.get(conversation);
  return now && now.coming.size === 0 && now.elsewhere.size === 0 ? now.total : null;
}
