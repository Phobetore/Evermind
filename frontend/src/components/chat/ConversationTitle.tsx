import { TITLE_NUMBER } from "@/engine";
import { clsx } from "clsx";

/** A conversation's title on one line, cut by an ellipsis where the line runs out, but for the
 *  number a branch is told apart by, "(2)", which stays drawn: on a phone, two branches of a long
 *  title would read the same otherwise. `lead` comes before the title and is cut with it; `tail`
 *  comes after the number and gives up its room first. */
export function ConversationTitle({ title, lead, tail, className }: {
  title: string;
  lead?: React.ReactNode;
  tail?: React.ReactNode;
  className?: string;
}) {
  const numbered = TITLE_NUMBER.exec(title);
  const words = numbered ? numbered[1] : title;
  return (
    <span className={clsx("flex min-w-0", className)}>
      <span className="truncate">{lead}{words}</span>
      {/* Its space kept: a flex item's text loses the spaces at its edges otherwise. */}
      {numbered && <span className="shrink-0 whitespace-pre">{title.slice(words.length)}</span>}
      {tail && <span className="min-w-0 shrink-[1000] overflow-hidden text-ellipsis whitespace-pre">{tail}</span>}
    </span>
  );
}
