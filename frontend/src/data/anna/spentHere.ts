/** What this page's own calls add to Spending while the storage does not say it yet. */
import * as kv from "./kv";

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

/** Settled once what this page was writing of its calls is kept, or WRITING_MS later: an end refused, or not
 *  answered, waits in the page for its next write, and no reading waits with it. */
export async function written(): Promise<void> {
  await kv.asked(() => Promise.allSettled(writing), { within: WRITING_MS }).catch(() => {});
}
