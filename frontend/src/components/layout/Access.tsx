import { data, onLocked } from "@/data";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { parsePath, useLocation, useNavigate } from "react-router";

type AccessStatus = { enabled: boolean; authenticated: boolean };
type Ctx = {
  status: AccessStatus | null;
  /** Whether this device's session, known in this tab as open, was found closed: ended from
   *  another device, or by a new password. Never for a sign-out asked for here. */
  ended: boolean;
  /** Asks the server again, keeps the answer, and returns it. */
  refresh(): Promise<AccessStatus>;
  /** Signs this device out, or every device. Rejects if the server did not. */
  signOut(everywhere: boolean): Promise<void>;
};

/** What the login is told, in the router's state and not in the address, by the way it is reached. */
export type LoginState = { ended?: boolean } | null;

/** What an edition without an access password always answers. */
const OPEN: AccessStatus = { enabled: false, authenticated: true };
/** What the server says, by refusing a call, once this device's session has
 *  ended: signed out from another device, or the password changed. */
const LOCKED: AccessStatus = { enabled: true, authenticated: false };

const AccessContext = createContext<Ctx | null>(null);

/** Set while this tab knows its session open. Kept with the tab, not in its memory: a tab loaded
 *  again, as a phone does with one it had put away, still knows, and a new tab starts without it. */
const OPEN_MARK = "evermind:session-open";

function knownOpen(): boolean {
  try {
    return globalThis.sessionStorage.getItem(OPEN_MARK) !== null;
  } catch {
    return false; // storage this page may not use: nothing is said, which is no harm
  }
}

function markOpen(open: boolean): void {
  try {
    if (open) globalThis.sessionStorage.setItem(OPEN_MARK, "1");
    else globalThis.sessionStorage.removeItem(OPEN_MARK);
  } catch {
    /* not kept: the tab says nothing of an end it cannot know of */
  }
}

/** Whether the access password is set, and whether this device is past it.
 *  `status` is null until the server has said. */
export function AccessProvider({ children }: { children: React.ReactNode }) {
  const [status, setStatus] = useState<AccessStatus | null>(data.access ? null : OPEN);
  const [ended, setEnded] = useState(false);
  // Whether a sign-out asked for here is on its way: only the end of a session this tab knew open,
  // and did not end itself, is worth a word.
  const leaving = useRef(false);

  const keep = useCallback((fresh: AccessStatus) => {
    if (fresh.enabled && fresh.authenticated) {
      markOpen(true);
      setEnded(false);
    } else if (fresh.enabled && knownOpen()) {
      // Open when this tab last knew, closed now that it asks again: it ended in between.
      markOpen(false);
      setEnded(true);
    }
    setStatus(fresh);
  }, []);

  const refresh = useCallback(async () => {
    const fresh = data.access ? await data.access.status() : OPEN;
    keep(fresh);
    return fresh;
  }, [keep]);

  const signOut = useCallback(async (everywhere: boolean) => {
    const access = data.access;
    if (!access) return;
    // A call refused while the server ends the session is this sign-out, not another device's.
    leaving.current = true;
    try {
      await (everywhere ? access.logoutEverywhere() : access.logout());
      markOpen(false);
    } finally {
      leaving.current = false;
    }
    setStatus(LOCKED);
  }, []);

  useEffect(() => {
    // A server that cannot be asked opens onto the pages, which say so themselves, not a blank
    // screen; a password in the way still brings the login up at the first refused call.
    data.access?.status().then(keep, () => setStatus(OPEN));
  }, [keep]);

  useEffect(() => onLocked(() => {
    if (knownOpen() && !leaving.current) setEnded(true);
    markOpen(false);
    setStatus(LOCKED);
  }), []);

  const value = useMemo(() => ({ status, ended, refresh, signOut }), [status, ended, refresh, signOut]);
  return <AccessContext.Provider value={value}>{children}</AccessContext.Provider>;
}

export function useAccess(): Ctx {
  const ctx = useContext(AccessContext);
  if (!ctx) throw new Error("useAccess must be used within AccessProvider");
  return ctx;
}

/** Shows the pages only once this device may see them, and sends it to the
 *  login otherwise, remembering where it was going. A session that ends while
 *  a page is open, signed out here or elsewhere, lands here too; one ended
 *  elsewhere tells the login so, in the router's state.
 *
 *  Where it was going is read from the address at the moment it is sent, not
 *  from the page last drawn: a link followed as the session ends changes the
 *  address before the router has drawn the new page, and the page left behind
 *  would otherwise be remembered in its place. That address is the hash, so
 *  this holds only as long as router.tsx uses createHashRouter. */
export function AccessGate({ children }: { children: React.ReactNode }) {
  const { status, ended } = useAccess();
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  const locked = status !== null && status.enabled && !status.authenticated;

  useEffect(() => {
    if (!locked) return;
    const asked = parsePath(window.location.hash.slice(1));
    // Read as the hash router reads it: "#settings" is /settings.
    const p = asked.pathname || "/";
    const where = p.startsWith("/") ? p : "/" + p;
    if (where === "/login") return;
    const path = where + (asked.search ?? "");
    const state: LoginState = ended ? { ended: true } : null;
    navigate("/login?from=" + encodeURIComponent(path), { replace: true, state });
  }, [locked, ended, pathname, search, navigate]);

  if (status === null) return null;
  if (locked && pathname !== "/login") return null;
  return <>{children}</>;
}
