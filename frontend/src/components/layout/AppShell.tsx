import { MobileNav } from "@/components/layout/MobileNav";
import { Sidebar } from "@/components/layout/Sidebar";
import { data } from "@/data";
import { useT } from "@/i18n/useT";
import { clsx } from "clsx";
import { useEffect, useRef, useState } from "react";
import { useLocation } from "react-router";

/** That the storage is slow to answer, where the edition tells it: one sign for a title, a version, a message or a
 *  setting on its way, which shows nothing of itself. Against the top of the screen, no higher than what the headers
 *  leave free there at any size of the text: it moves nothing, and a touch goes through it. */
function SlowStorage() {
  const t = useT();
  const [slow, setSlow] = useState(false);
  useEffect(() => data.onSlow?.(setSlow), []);
  return (
    <p data-slow role="status" className="pointer-events-none fixed inset-x-0 top-(--edge-top) z-50 flex justify-center">
      {slow && (
        <span className="animate-fade rounded-b-lg border border-t-0 border-ink-600 bg-ink-800 px-2.5 text-[11px] leading-[12px] text-parchment-dim">
          {t("anna.slow")}
        </span>
      )}
    </p>
  );
}

/** Desktop: fixed sidebar. Mobile: bottom tab bar, except inside a
    conversation (immersion + keyboard) and on the login gate. */
export function AppShell({ children }: { children: React.ReactNode }) {
  const { pathname } = useLocation();
  const t = useT();
  const mainRef = useRef<HTMLElement>(null);
  const inConversation = /^\/chat\/[^/]+/.test(pathname);
  const inGate = pathname === "/login";
  const showMobileNav = !inConversation && !inGate;

  // The page scrolls inside <main>, not the window, and <main> stays in place
  // from one page to the next: without this, a page opened from far down a
  // long list would open just as far down.
  useEffect(() => {
    mainRef.current?.scrollTo(0, 0);
  }, [pathname]);

  return (
    // Clear of a phone's sides, turned: what stands on either is drawn inside them.
    <div className="flex h-dvh overflow-hidden pr-(--edge-right) pl-(--edge-left)">
      {/* Off-screen until focused, so the keyboard need not cross the sidebar. The route is after "#",
          so following the link would leave the page: it moves the focus itself. */}
      <a
        href="#main"
        onClick={(event) => {
          event.preventDefault();
          document.getElementById("main")?.focus();
        }}
        className="sr-only focus:not-sr-only focus:fixed focus:left-[calc(1rem+var(--edge-left))] focus:top-[calc(1rem+var(--edge-top))] focus:z-50
                   focus:rounded-lg focus:bg-ink-900 focus:px-4 focus:py-2 focus:text-parchment"
      >
        {t("nav.skipToContent")}
      </a>
      {data.onSlow && <SlowStorage />}
      <Sidebar />
      <main
        id="main"
        ref={mainRef}
        // Focusable from the skip link only, not a stop of its own when tabbing.
        tabIndex={-1}
        className={clsx(
          "min-w-0 flex-1 overflow-y-auto outline-none",
          // Below the status bar, under which nothing scrolls. A conversation's header goes up behind it.
          !inConversation && "mt-(--edge-top)",
          // Clear of the bar at its end; and a field brought in sight stops above it.
          showMobileNav && "pb-[calc(4rem+var(--edge-bottom))] scroll-pb-[calc(4rem+var(--edge-bottom))] md:pb-(--edge-bottom) md:scroll-pb-0",
        )}
      >
        {children}
      </main>
      {showMobileNav && <MobileNav />}
    </div>
  );
}
