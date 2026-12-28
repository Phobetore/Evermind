import { useT } from "@/i18n/useT";
import { clsx } from "clsx";

const BOX = "mt-2 break-words rounded-lg border border-blood/40 bg-blood/10 px-3 py-2 text-sm";

/** Why the assistant gave no card, or not all of one. When the AI answered in words instead
 *  (`words`), they are set apart under the sentence, then what to do. `choice`: the assistant
 *  shows the list of the AIs, where another can be asked. */
export function AssistFailure({ text, words, choice }: { text: string; words?: string; choice: boolean }) {
  const t = useT();
  if (!words) return <p role="alert" className={clsx(BOX, "text-blood")}>{text}</p>;
  return (
    <div className={BOX}>
      {/* Announced alone by a screen reader: the words may be long, and come next in the page. */}
      <p role="alert" className="text-blood">{text}</p>
      {/* Someone else's words: text and nothing more, in the direction they are written in. */}
      <blockquote dir="auto" className="my-2 whitespace-pre-wrap border-s-2 border-ink-500 ps-[min(0.75rem,12px)] text-parchment-dim">{words}</blockquote>
      <p className="text-parchment">{t(choice ? "characters.assist.otherWayOrAi" : "characters.assist.otherWay")}</p>
    </div>
  );
}
