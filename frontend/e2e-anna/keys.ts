/** Where the fake SDK keeps the store in the page's localStorage, and where a test names the
 *  language the platform says. Apart from sdk.ts, which runs in the page only. */
export const STORE = "evermind-e2e-anna-store";
export const LOCALE = "evermind-e2e-anna-locale";
/** What the stand-in of the host's models answers next: `{ run?, complete?, stream? }`, each a list
 *  of scripts taken in order, and `fallback`. Read once, when the page opens, then taken away. */
export const MODEL = "anna-e2e:model";
/** How long the stand-in keeps a turn's frames and a session:
 *  `{ framesKeptMs?, sessionsKeptMs?, sessionIdleMs?, sessionMaxMs?, cancelLag? }`. */
export const KEEP = "anna-e2e:keep";
/** The list of models the stand-in gives, in place of its own: `{ models, quota? }`. */
export const CATALOG = "anna-e2e:catalog";
/** Ms the server's clock is ahead of the page's. */
export const AHEAD = "anna-e2e:ahead";
/** Before the id of a window whose page went: when it did, by the server's clock, until a tab notes it
 *  in the store. */
export const CLOSED = "anna-e2e:closed:";
/** In the test page's sessionStorage: the id of its window, kept across a reload, new in a new
 *  tab. An imitation of the host's: the edition never reads it. */
export const WINDOW = "anna-e2e:window";
