import { Folded } from "@/components/ui/Folded";
import { useT } from "@/i18n/useT";
import { DOUBLE_TAP_MS } from "@/lib/backup";
import { nothingFocused } from "@/lib/utils";
import { clsx } from "clsx";
import { useCallback, useId, useLayoutEffect, useRef } from "react";

/** At the largest text the icon goes above, and the words keep whole: only one too long for a line of its
 *  own is cut, which none of so few letters is. */
export const BUTTON = "btn max-w-full flex-wrap whitespace-normal break-words hyphens-auto [hyphenate-limit-chars:10] !px-[min(1.1rem,17.6px)]";

/** How far it is: a share of its bar, and the words of it. */
export interface Figures { done: number; total: number; text: string }

/** What the export and the import of everything share: each is a panel of Settings that goes from step to
 *  step, its controls with it. `next` is the ref of the control that takes the place of the one before;
 *  `keepFocus` is said once a box gave the focus back to a button that is about to go, unheard here;
 *  `panel` is for the panel. */
export function useTransfer(step: string) {
  // The control of each step goes with it, and the focus it had goes to the one that takes its place, or
  // to what is said where there is none: a keyboard or a screen reader would be thrown back to the top of
  // the page. Without scrolling to it: the person may be reading elsewhere in Settings by then.
  const control = useRef<HTMLElement>(null);
  const status = useRef<HTMLParagraphElement>(null);
  const holding = useRef(false);
  const shown = useRef(step);
  const since = useRef(-Infinity);
  useLayoutEffect(() => {
    if (shown.current === step) return;
    shown.current = step;
    since.current = performance.now();
    if (holding.current && (nothingFocused() || document.activeElement === status.current)) {
      (control.current ?? status.current)?.focus({ preventScroll: true });
    }
  }, [step]);
  const next = useCallback((node: HTMLElement | null) => void (control.current = node), []);
  const keepFocus = useCallback(() => void (holding.current = true), []);
  const panel = {
    status,
    heard: {
      onFocus: keepFocus,
      // A window that goes behind another takes the focus from what had it, and it is not given elsewhere.
      onBlur: () => void (holding.current = !document.hasFocus()),
    },
    // Each control comes up about where the one before it was: the second press of a double tap would
    // stop what the first started. Enter held down would press each in its turn.
    pressed: {
      onClickCapture: (event: React.MouseEvent) => {
        if (event.timeStamp - since.current >= DOUBLE_TAP_MS) return;
        event.stopPropagation();
        event.preventDefault();
      },
      onKeyDownCapture: (event: React.KeyboardEvent) => void (event.repeat && event.key === "Enter" && event.preventDefault()),
    },
  };
  return { next, keepFocus, panel };
}

/** `told`: what is said of the step. `bar`: drawn while something is under way, with its figures once it
 *  has some; `full` once all is done but the end; `still` while nothing moves. */
export function TransferPanel({ name, title, told, bar, children, status, heard, pressed }: ReturnType<typeof useTransfer>["panel"] & {
  name: "export" | "import";
  title: string;
  told: string;
  bar?: { figures: Figures | null; full?: boolean; still?: boolean };
  children: React.ReactNode;
}) {
  const heading = useId();
  const said = useId();
  const figures = bar?.figures;
  return (
    <section {...{ [`data-${name}`]: true }} className="mt-10" aria-labelledby={heading} {...heard}>
      <h2 id={heading} className="ui-label mb-2 break-words hyphens-auto">{title}</h2>
      <div className="panel px-[min(1.25rem,20px)] py-4 text-sm leading-relaxed text-mist" {...pressed}>
        <div className="flex flex-wrap items-baseline justify-between gap-x-4">
          {/* There at every step, as a screen reader only hears a change, and never with the figures: the
              bar holds those, and this would read each of them out. */}
          <p ref={status} id={said} role="status" tabIndex={-1} className="min-w-0 text-base text-parchment outline-none">{told}</p>
          {figures && !bar?.still && <span aria-hidden="true" className="tabular-nums">{figures.text}</span>}
        </div>
        {bar && (
          <div
            role="progressbar"
            aria-labelledby={said}
            aria-valuemin={figures ? 0 : undefined}
            aria-valuemax={figures?.total}
            aria-valuenow={figures?.done}
            aria-valuetext={figures?.text}
            className={clsx("mt-2 h-2 overflow-hidden rounded-full bg-ink-700", !figures && !bar.still && "animate-pulse-soft")}
          >
            <div
              className="h-full rounded-full bg-ember-500 transition-[width] duration-300"
              style={{ width: bar.full ? "100%" : `${figures ? Math.round((100 * figures.done) / figures.total) : 0}%` }}
            />
          </div>
        )}
        {children}
      </div>
    </section>
  );
}

/** Why the step before did not go on. */
export function TransferAlert({ className, children }: { className?: string; children: React.ReactNode }) {
  return (
    <div role="alert" className={clsx(className, "space-y-1 rounded-lg border border-blood/40 bg-blood/10 px-[min(1rem,16px)] py-2.5 text-blood [overflow-wrap:anywhere]")}>
      {children}
    </div>
  );
}

/** What a thing is recognised by. `name`: "" for a conversation without a title. */
export interface Named { name: string; character?: string }
/** What is not whole: the sentence that says so, the names of what it is about, and how many more there
 *  are than the names given. */
export interface Shortfall { told: string; names?: readonly Named[]; others?: number }

export function Shortfalls({ told }: { told: Shortfall[] }) {
  return (
    <div data-shortfall className="mt-4 space-y-3 rounded-lg border border-ember-600/40 bg-ink-950 px-[min(1rem,16px)] py-3 text-parchment-dim">
      {told.map(({ told: sentence, names = [], others = 0 }) => (
        <div key={sentence}>
          <p className="text-ember-300">{sentence}</p>
          {names.length > 0 && (names.length > 3 ? <Folded><Names names={names} others={others} /></Folded> : <Names names={names} others={others} />)}
        </div>
      ))}
    </div>
  );
}

/** Written from right to left, in part at the least: cut in two, its pieces would change places. */
const BACKWARDS = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/;

/** A title and the character beside it, who stays with its last word wherever a line holds the two: alone on
 *  a line of its own, it would look like another title. */
function TitleOf({ title, character }: { title: string; character: string }) {
  const [, before, last] = (!BACKWARDS.test(title) && /^(.*\s)(\S+)\s*$/s.exec(title)) || [null, "", title];
  return (
    <>
      {before && <bdi>{before}</bdi>}
      <span className="inline-block max-w-full">
        <bdi>{last}</bdi>
        <span className="text-mist"> ·{"\u00a0"}<bdi>{character}</bdi></span>
      </span>
    </>
  );
}

function Names({ names, others }: { names: readonly Named[]; others: number }) {
  const t = useT();
  return (
    <ul className="mt-1 list-disc pl-[min(1.25rem,20px)] [overflow-wrap:anywhere]">
      {/* Never put in another order while they are shown, and two may have the same name. */}
      {names.map(({ name, character }, index) => {
        const read = name || t("chatList.untitled");
        return <li key={index}>{character ? <TitleOf title={read} character={character} /> : <bdi>{read}</bdi>}</li>;
      })}
      {others > 0 && <li className="list-none text-mist">{t("settings.import.others", { count: others })}</li>}
    </ul>
  );
}
