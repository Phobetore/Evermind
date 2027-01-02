import { data } from "@/data";
import { useCallback, useEffect, useRef, useState } from "react";

/** What is left is read again once it pays for fewer replies than this. */
const FEW_REPLIES = 10;
/** The host is asked what is left once a minute at most: a refusal it gives sooner is looked into past that minute. */
const AGAIN_AFTER_MS = 61_000;

/** What is left of the person's Energy, as the host last said it, in an edition that says it; null when it does not.
 *  Read as a conversation opens, and, while it pays for few replies, each time some was taken (`took`) and as the page is
 *  come back to, when it may have been renewed. Nothing ever waits for it: it may be old, and the host is who refuses.
 *  `reply`: what a reply takes now, undefined until it is known. */
export function useEnergyLeft(reply: number | undefined): {
  left: number | null; read: () => void; took: (amount: number, reply: number) => void;
} {
  const [left, setLeft] = useState<number | null>(null);
  // With about what was taken since it was said, which it does not count.
  const said = useRef({ left: null as number | null, since: 0 });
  const read = useCallback(() => {
    data.energy?.left({ fresh: true }).then(
      (now) => {
        if (now !== said.current.left) said.current = { left: now, since: 0 };
        setLeft(now);
      },
      () => {},
    );
  }, []);
  const took = useCallback((amount: number, reply: number) => {
    said.current.since += amount;
    const { left, since } = said.current;
    if (left !== null && left - since < FEW_REPLIES * reply) read();
  }, [read]);

  useEffect(read, [read]);
  useEffect(() => {
    if (!data.energy || reply === undefined) return;
    const back = () => {
      if (document.visibilityState === "visible") took(0, reply);
    };
    document.addEventListener("visibilitychange", back);
    return () => document.removeEventListener("visibilitychange", back);
  }, [reply, took]);
  return { left, read, took };
}

/** What is left, read again after a refusal for want of it, for as long as it stands. */
export function useReadAfterRefusal(refused: boolean, read: () => void): void {
  useEffect(() => {
    if (!refused) return;
    read();
    const again = setTimeout(read, AGAIN_AFTER_MS);
    return () => clearTimeout(again);
  }, [refused, read]);
}
