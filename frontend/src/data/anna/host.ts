/** Everything Evermind asks of Anna, typed once. This is the one file that knows the platform's
 *  SDK: the rest of the edition talks to an `AnnaHost`, which the tests replace with a fake. */

export type Meta = Record<string, unknown>;

export interface AnnaStorage {
  get(a: { key: string }): Promise<{ exists: boolean; value: unknown; etag?: string }>;
  set(a: { key: string; value: unknown; if_match?: string; metadata?: Meta }): Promise<{ etag: string; size_bytes: number }>;
  delete(a: { key: string; if_match?: string }): Promise<unknown>;
  list(a: { prefix: string; cursor?: string; limit?: number }): Promise<{
    items: { key: string; etag: string; size_bytes: number; updated_at: string | null; metadata: Meta | null }[];
    next_cursor: string | null;
  }>;
}

export interface AnnaHost {
  readonly locale: string | undefined;
  readonly storage: AnnaStorage;
}

/** What the page carries once this edition is loaded, for the build checks and the browser tests. */
export const EDITION_MARK = "evermind-anna-edition";

/** Served by the platform next to every app. Fetched at run time, never bundled: a constant the
 *  bundler is told to leave alone. */
const SDK = "/static/anna-apps/_sdk/latest/index.js";

interface Runtime {
  readonly locale?: string;
  readonly storage: AnnaStorage;
}

let host: Promise<AnnaHost> | null = null;

/** The connection to the platform, made once for the page. */
export function connect(): Promise<AnnaHost> {
  if (host) return host;
  const connecting: Promise<AnnaHost> = import(/* @vite-ignore */ SDK)
    .then((sdk: { AnnaAppRuntime: { connect(): Promise<Runtime> } }) => sdk.AnnaAppRuntime.connect())
    .then((anna): AnnaHost => ({
      // Read each time: the platform changes it when the person picks another language.
      get locale() {
        return anna.locale;
      },
      storage: anna.storage,
    }))
    .catch((e: unknown) => {
      // A failure is not kept: the next call tries again, rather than the page staying cut off
      // until it is reloaded.
      if (host === connecting) host = null;
      throw e;
    });
  host = connecting;
  return connecting;
}

/** For the tests: the host this page talks to instead of the platform. */
export function useHost(fake: AnnaHost): void {
  host = Promise.resolve(fake);
}
