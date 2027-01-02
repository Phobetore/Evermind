import { ModelSilent } from "@/components/chat/ModelSilent";
import { DataError, data } from "@/data";
import { useT } from "@/i18n/useT";
import { inputScale, useDisplay } from "@/lib/display";
import { loadDraft, loadSending, openBox, saveDraft, type MessageMode } from "@/lib/drafts";
import { describeError, isAdvice } from "@/lib/errors";
import { oneLine } from "@/lib/oneLine";
import { penned, penStart } from "@/lib/pen";
import { onItsWay } from "@/lib/useTurn";
import { hasKeyboard } from "@/lib/utils";
import { clsx } from "clsx";
import { BookOpenText, Loader2, Megaphone, MessageCircle, PenLine, Plus, Send, Square } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

/** The most lines the box grows to before its text scrolls in it. */
const LINES = 6;
/** Nor more than this share of the visible height: at 200 % of the system's text, six lines would cover the screen. */
const MOST_OF_SCREEN = 0.4;
/** How long a stop waits to be heard before Stop says it is asked. Most are heard sooner, the browser
 *  edition's at once: a state drawn for a moment would only blink. */
const STOPPING_SHOWN_AFTER_MS = 400;

let pen: CanvasRenderingContext2D | null | undefined;
/** A canvas's context, which measures a line of text without laying anything out; none where there is no canvas. */
const measuring = () => (pen === undefined ? (pen = document.createElement("canvas").getContext("2d")) : pen);

const MODES: Record<MessageMode, {
  next: MessageMode;
  icon: typeof MessageCircle;
  labelKey: string;
  /** The mode's short name, on the button of the folded row, which a finger reads rather than hovers. */
  shortKey: string;
  color: string;
  placeholderKey: string;
}> = {
  say: {
    next: "narrate",
    icon: MessageCircle,
    labelKey: "chat.input.modes.say.label",
    shortKey: "chat.input.modes.say.short",
    color: "text-mist",
    placeholderKey: "chat.input.modes.say.placeholder",
  },
  narrate: {
    next: "ooc",
    icon: BookOpenText,
    labelKey: "chat.input.modes.narrate.label",
    shortKey: "chat.input.modes.narrate.short",
    color: "text-arcane-300 border-arcane-500/60 bg-arcane-glow",
    placeholderKey: "chat.input.modes.narrate.placeholder",
  },
  ooc: {
    next: "say",
    icon: Megaphone,
    labelKey: "chat.input.modes.ooc.label",
    shortKey: "chat.input.modes.ooc.short",
    color: "text-ember-300 border-ember-500/60 bg-ember-glow",
    placeholderKey: "chat.input.modes.ooc.placeholder",
  },
};

export function ChatInput({
  conversationId,
  onSend,
  onTyped,
  onStop,
  stopping,
  busy,
  waits = false,
  agree,
  costId,
  characterName,
  stopRef,
  say,
  onPenned,
  above,
  status,
}: {
  conversationId: string;
  /** Settles at the server's answer, which takes the message out of whichever box shows it, or at patience's end. */
  onSend: (content: string, messageMode: MessageMode) => Promise<unknown>;
  /** The person changes what is in the box, by hand. */
  onTyped?: () => void;
  onStop: () => void;
  /** A stop has been asked and the reply has not ended yet. */
  stopping: boolean;
  busy: boolean;
  /** Neither a reply nor the pen is asked for meanwhile: what they take is still being worked out, or a reply asked for
   *  has not been taken yet. */
  waits?: boolean;
  /** Whether the person agrees to what this takes of their Energy, asked before anything is, with what they typed. Absent,
   *  nothing is asked. `waits` is told for as long as it has to be worked out first. */
  agree?: (to: "reply" | "pen", typed: string, waits: (waiting: boolean) => void) => Promise<boolean>;
  /** The line that says what both take, which describes their buttons to who cannot see it. */
  costId?: string;
  characterName: string;
  stopRef?: React.Ref<HTMLButtonElement>;
  /** Says something in passing, over the box: a draft come back, the pen failing. */
  say: (text: string) => void;
  /** A press of the pen is over, whatever came of it: what the conversation has cost may have moved. */
  onPenned?: () => void;
  /** Lines the conversation shows over the box, out of the story that scrolls. */
  above?: React.ReactNode;
  /** The line under the box, given what is typed in it, and when the pen that writes now was pressed. */
  status: (typed: string, penSince: number | null) => React.ReactNode;
}) {
  const t = useT();
  // The page is keyed by conversation: the unsent draft is read once, as the input appears.
  const [value, setValue] = useState(() => loadDraft(conversationId));
  const [mode, setMode] = useState<MessageMode>("say");
  // Sent from this page before it was left and come back to, it may be on its way still.
  const [onTheWay] = useState(() => onItsWay(conversationId));
  const [sending, setSending] = useState(onTheWay !== undefined);
  const [penSince, setPenSince] = useState<number | null>(null);
  const ghostwriting = penSince !== null;
  // What was pressed, while what it takes is worked out: nothing else is asked for. Not while the person is asked about it,
  // after which a no gives the focus back to its button.
  const [weighed, setWeighed] = useState<"reply" | "pen" | null>(null);
  // From the press to what the person answers, whatever that takes: the message stays as it was, which is what was weighed
  // and what is sent.
  const [asked, setAsked] = useState(false);
  // The pen's advice on what to change, which takes reading: it stays under the box until the next
  // try or the next turn, whoever starts it, where anything else is only said in passing.
  const [advice, setAdvice] = useState<string | null>(null);
  if (busy && advice !== null) setAdvice(null);
  // Stays until the next attempt, rather than fading: something has to be
  // switched on before trying again is worth anything.
  const [silent, setSilent] = useState(false);
  // Counts the drafts that came back, each said once: the one read as the box appears, then any given back to it.
  const [restored, setRestored] = useState(value !== "" ? 1 : 0);
  const ref = useRef<HTMLTextAreaElement>(null);
  const held = useRef({ value, mode });
  // The pen's last suggestion, which pressing it again replaces while it is as written.
  const suggested = useRef("");

  useEffect(() => {
    held.current = { value, mode };
  }, [value, mode]);

  useEffect(
    () => openBox(conversationId, {
      read: () => held.current.value,
      write(text, nextMode = held.current.mode) {
        held.current = { value: text, mode: nextMode };
        setValue(text);
        setMode(nextMode);
        if (text.trim() !== "") setRestored((n) => n + 1);
      },
    }),
    [conversationId],
  );

  useEffect(() => {
    let open = true;
    void onTheWay?.then(() => {
      if (open) setSending(false);
    });
    return () => {
      open = false;
    };
  }, [onTheWay]);

  const scale = inputScale(useDisplay().text);
  /** The height of its text, up to six lines and to 40 % of what the screen shows (the keyboard
   *  takes the rest); past that its text scrolls in it. */
  const fit = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    // Empty, it rests at one line: a placeholder that wraps would count in its height.
    if (!el.value) {
      el.style.height = "";
      return;
    }
    const style = getComputedStyle(el);
    const borders = parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth);
    const lines = LINES * parseFloat(style.lineHeight) + parseFloat(style.paddingTop) + parseFloat(style.paddingBottom) + borders;
    const visible = window.visualViewport?.height ?? window.innerHeight;
    el.style.height = "0px";
    el.style.height = `${Math.min(el.scrollHeight + borders, lines, visible * MOST_OF_SCREEN)}px`;
  }, []);
  useLayoutEffect(fit, [value, scale, fit]);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    viewport.addEventListener("resize", fit);
    return () => viewport.removeEventListener("resize", fit);
  }, [fit]);

  // The placeholder on the one line it has, cut short with an ellipsis where it does not fit: the
  // browser would clip it mid-word with no sign that it goes on. Whole, it stays the box's name.
  const fullPlaceholder = t(MODES[mode].placeholderKey, { name: characterName });
  const [placeholder, setPlaceholder] = useState(fullPlaceholder);
  const fitPlaceholder = useCallback(() => {
    const el = ref.current;
    const pen = measuring();
    if (!el || !pen) return setPlaceholder(fullPlaceholder);
    const style = getComputedStyle(el);
    const room = el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    pen.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    pen.letterSpacing = style.letterSpacing === "normal" ? "0px" : style.letterSpacing;
    // A pixel to spare, for the rounding of the two measures.
    setPlaceholder(oneLine(fullPlaceholder, (line) => pen.measureText(line).width <= room - 1));
  }, [fullPlaceholder]);
  useLayoutEffect(fitPlaceholder, [fitPlaceholder, scale]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const resized = new ResizeObserver(fitPlaceholder);
    resized.observe(el);
    // Measured again once the page's own font is in: until then the fallback's widths were used.
    let open = true;
    void document.fonts?.ready.then(() => open && fitPlaceholder());
    return () => {
      open = false;
      resized.disconnect();
    };
  }, [fitPlaceholder]);

  // Said once the stop has waited a moment, and for as long as it is asked.
  const [stopWaited, setStopWaited] = useState(false);
  useEffect(() => {
    if (!stopping) return;
    const waited = setTimeout(() => setStopWaited(true), STOPPING_SHOWN_AFTER_MS);
    return () => {
      clearTimeout(waited);
      setStopWaited(false);
    };
  }, [stopping]);
  const stopSaid = stopping && stopWaited;

  // Under 18rem the mode and the pen fold into one button, which opens a row of the two above the line.
  const [folded, setFolded] = useState(false);
  const plus = useRef<HTMLButtonElement>(null);
  const row = useRef<HTMLDivElement>(null);
  const rowMode = useRef<HTMLButtonElement>(null);
  const opening = useRef(false);
  useEffect(() => {
    if (!folded) return;
    if (opening.current) rowMode.current?.focus();
    opening.current = false;
    // A touch anywhere else closes it, and leaves the focus where it was.
    const away = (e: PointerEvent) => {
      const target = e.target as Node;
      if (!row.current?.contains(target) && !plus.current?.contains(target)) setFolded(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [folded]);

  // That a draft came back, said in passing.
  useEffect(() => {
    if (restored > 0) say(t("chat.input.draftRestored"));
  }, [restored, say, t]);

  /** Kept as it is typed: a phone can drop the page at any moment. */
  function change(text: string) {
    setValue(text);
    saveDraft(conversationId, text);
  }

  const agreed = (to: "reply" | "pen", typed: string) => {
    if (agree === undefined) return true;
    setAsked(true);
    return agree(to, typed, (waiting) => setWeighed(waiting ? to : null)).finally(() => setAsked(false));
  };

  async function submit() {
    const content = value.trim();
    if (!content || busy || sending || waits || weighed) return;
    // After a no, the message is in its box as it was.
    if (!(await agreed("reply", content))) return;
    // The reply about to be asked for reports its own silence, in the conversation: one notice at a time.
    setSilent(false);
    setFolded(false);
    setAdvice(null);
    change(content);
    suggested.current = ""; // sent, it is the person's message, refused or not
    setSending(true);
    await onSend(content, mode);
    setSending(false);
  }

  async function ghostwrite() {
    if (busy || sending || ghostwriting || waits || weighed) return;
    if (!(await agreed("pen", value))) return;
    setPenSince(Date.now());
    setAdvice(null);
    setSilent(false);
    try {
      // What is typed is the start of the message, which the pen goes on from.
      const start = () => penStart(held.current.value, suggested.current, loadSending(conversationId)?.text);
      const result = await data.turns.impersonate(conversationId, start().draft || undefined);
      // Joined to the box as it is now, which may have changed while the pen wrote.
      const written = penned(start(), result.text);
      if (written === null) {
        say(t("chat.input.penAddedNothing"));
      } else {
        suggested.current = written.suggestion;
        change(written.box);
        ref.current?.focus();
      }
    } catch (e) {
      if (e instanceof DataError && e.kind === "unreachable") {
        setSilent(true);
      } else {
        const said = describeError(e, t, t("chat.input.ghostwriteError"));
        if (isAdvice(e)) setAdvice(said);
        else say(said);
      }
    }
    onPenned?.();
    setPenSince(null);
  }

  const ModeIcon = MODES[mode].icon;
  // In px, as the header's: under a root of 32px, sizes in rem would make each button twice as wide.
  const square = "btn btn-ghost size-[44px] min-h-0 shrink-0 !rounded-2xl !p-0 sm:size-[48px]";
  // The two of the folded row, which say their name: a line each where both names do not fit on one, and
  // under that same root no taller than a name needs. A name longer than its line goes on to a second
  // rather than be cut. Not on a page too low for two lines, which would hide the story: there the
  // buttons share a line and the names are cut.
  const named = "btn btn-ghost min-h-[44px] min-w-0 max-w-full flex-1 !rounded-2xl !px-[min(1.1rem,18px)] !py-[6px] [@media(min-height:500px)]:flex-auto";
  const wording = "truncate text-center [@media(min-height:500px)]:whitespace-normal [@media(min-height:500px)]:break-words";
  return (
    // A container: under 18rem of its own width the mode and the pen fold into "+", under 240px the
    // box takes a line of its own. Asked of the box, not of the screen: the side panel narrows it too.
    <div
      data-chat-input
      className={clsx(
        "@container border-t border-ink-700 bg-ink-900 px-4 pt-(--above-below) [--above-below:0.75rem] md:bg-ink-900/80 md:backdrop-blur",
        // As the row under the box, where it says what each action takes: a phone's keyboard leaves the two little room.
        data.energy && "[@media(max-height:500px)]:[--above-below:min(0.75rem,12px)]",
      )}
      style={{ paddingBottom: "max(var(--above-below), var(--edge-bottom))", "--input-scale": scale } as React.CSSProperties}
    >
      {above}
      {/* Right above the box, which is where you were looking when you asked. */}
      {silent && (
        <div className="mb-2.5">
          <ModelSilent onRetry={ghostwrite} />
        </div>
      )}
      {/* Two more buttons, not those of the line moved here: drawn only while open, and with no title,
          their text being their name. Hidden from 18rem with "+", and shown again open if the box narrows. */}
      {folded && (
        <div
          ref={row}
          className="mx-auto mb-2.5 flex max-w-3xl gap-[10px] @min-[18rem]:hidden [@media(min-height:500px)]:flex-wrap"
          onKeyDown={(e) => {
            if (e.key !== "Escape") return;
            setFolded(false);
            plus.current?.focus();
          }}
        >
          {/* Changing mode leaves the row open: the mode wanted may be two touches away. */}
          <button
            ref={rowMode}
            className={clsx(named, MODES[mode].color)}
            onClick={() => setMode(MODES[mode].next)}
            disabled={busy || sending}
          >
            <ModeIcon className="size-[18px] shrink-0" />
            <span className={wording}>{t(MODES[mode].shortKey)}</span>
          </button>
          <button
            className={named}
            onClick={() => {
              setFolded(false);
              // Where the words arrive.
              ref.current?.focus();
              void ghostwrite();
            }}
            disabled={busy || sending || ghostwriting || waits || weighed !== null}
            aria-describedby={costId}
          >
            <PenLine className="size-[18px] shrink-0" />
            <span className={wording}>{t("chat.input.penLabel")}</span>
          </button>
        </div>
      )}
      <div className="mx-auto flex max-w-3xl items-end gap-[10px] @max-[240px]:flex-wrap">
        <button
          className={clsx(square, "@max-[18rem]:hidden", MODES[mode].color)}
          onClick={() => setMode(MODES[mode].next)}
          disabled={busy || sending}
          title={t(MODES[mode].labelKey)}
        >
          <ModeIcon className="size-[18px]" />
        </button>
        <button
          className={clsx(square, "@max-[18rem]:hidden")}
          onClick={ghostwrite}
          disabled={busy || sending || ghostwriting || waits || weighed !== null}
          title={t("chat.input.ghostwriteTitle")}
          aria-describedby={costId}
        >
          {ghostwriting || weighed === "pen" ? (
            <Loader2 className="size-[18px] animate-spin" />
          ) : (
            <PenLine className="size-[18px]" />
          )}
        </button>
        <button
          ref={plus}
          className={clsx(square, "hidden @max-[18rem]:inline-flex")}
          onClick={() => {
            opening.current = !folded;
            setFolded(!folded);
          }}
          onKeyDown={(e) => e.key === "Escape" && setFolded(false)}
          aria-expanded={folded}
          aria-label={t("chat.input.more")}
        >
          {/* The pen is pressed from behind it there, and may write for a while where its waits are said. */}
          {(ghostwriting || weighed === "pen") && data.energy ? <Loader2 className="size-[18px] animate-spin" /> : <Plus className="size-[18px]" />}
        </button>
        <textarea
          ref={ref}
          value={value}
          readOnly={sending || asked}
          onChange={(e) => {
            change(e.target.value);
            onTyped?.();
          }}
          onKeyDown={(e) => {
            // A phone keyboard has no Shift, so there Enter is the only way to a new line.
            if (e.key === "Enter" && !e.shiftKey && hasKeyboard()) {
              e.preventDefault();
              submit();
            }
          }}
          rows={1}
          placeholder={placeholder}
          aria-label={fullPlaceholder}
          className={clsx(
            "chat-input field min-w-0 flex-1 !rounded-2xl @max-[240px]:order-first @max-[240px]:basis-full",
            mode === "narrate" && "!border-arcane-500/50",
            mode === "ooc" && "!border-ember-500/50",
          )}
        />
        {busy ? (
          // Not disabled while the stop is asked, which would take the focus from it: a second tap asks nothing more.
          <button
            ref={stopRef}
            className={clsx(square, "@max-[240px]:ml-auto", stopSaid && "cursor-default")}
            onClick={onStop}
            aria-disabled={stopSaid || undefined}
            title={t(stopSaid ? "chat.input.stoppingTitle" : "chat.input.stopTitle")}
          >
            {stopSaid
              ? <Loader2 className="size-[18px] animate-spin" />
              : <Square className="size-[18px] fill-current" />}
          </button>
        ) : (
          <button
            className="btn btn-primary size-[44px] min-h-0 shrink-0 !rounded-2xl !p-0 sm:size-[48px] @max-[240px]:ml-auto"
            onClick={submit}
            disabled={!value.trim() || sending || waits || weighed !== null}
            title={t("chat.input.sendTitle")}
            aria-describedby={costId}
          >
            {/* Waking on wifi can take a few seconds, and the message waits here for the server. */}
            {sending || weighed === "reply" ? <Loader2 className="size-[20px] animate-spin" /> : <Send className="size-[20px]" />}
          </button>
        )}
      </div>
      {/* A line of its own, between the box and the line under it, while there is advice. */}
      <p data-input-hint className="mx-auto mt-1.5 max-w-3xl text-center text-[0.7rem] text-mist-dim empty:hidden">
        {advice}
      </p>
      {status(value, penSince)}
    </div>
  );
}
