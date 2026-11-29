import { useConfirm } from "@/components/ui/Confirm";
import { useT } from "@/i18n/useT";
import { useCallback, useEffect, useRef } from "react";
import { useBlocker } from "react-router";

/** While `changed`, leaving the page asks first: the page's own box for Back and the links, the
 *  browser's warning for closing or reloading the tab. Answers what the page calls just before a
 *  move of its own that loses nothing, such as going to the card it has just saved. */
export function useAskBeforeLeaving(changed: boolean): () => void {
  const t = useT();
  const confirm = useConfirm();
  const free = useRef(false);

  // A replace is never asked about: it is how the lock sends the person to the login, and the lock
  // takes the page away whatever the answer, leaving nothing on screen if the move were held.
  const blocker = useBlocker(({ currentLocation, nextLocation, historyAction }) =>
    changed && !free.current && historyAction !== "REPLACE" && currentLocation.pathname !== nextLocation.pathname);

  useEffect(() => {
    if (blocker.state !== "blocked") return;
    const asked = { action: t("characters.form.leave"), cancel: t("characters.form.stay"), danger: true };
    void confirm(t("characters.form.leaveQuestion"), asked).then((yes) => (yes ? blocker.proceed() : blocker.reset()));
  }, [blocker, confirm, t]);

  useEffect(() => {
    if (!changed) return;
    const warn = (event: BeforeUnloadEvent) => {
      if (!free.current) event.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [changed]);

  return useCallback(() => {
    free.current = true;
  }, []);
}
