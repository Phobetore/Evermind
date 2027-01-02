import { AddAiFlow } from "@/components/ai/AddAiFlow";
import { AiChip, AiSheet, AiUnread } from "@/components/chat/AiSheet";
import { Backdrop } from "@/components/chat/Backdrop";
import { CardSummary } from "@/components/chat/CardSummary";
import { ChatInput } from "@/components/chat/ChatInput";
import { AVATAR_ABOVE_WHEN_NARROW, ChatMessage, NAME_BESIDE_WHEN_NARROW } from "@/components/chat/ChatMessage";
import { ModelSilent } from "@/components/chat/ModelSilent";
import { ChatSidePanel } from "@/components/chat/ChatSidePanel";
import { ChatStatusRow } from "@/components/chat/ChatStatusRow";
import { useChatToast } from "@/components/chat/ChatToast";
import { ConversationTitle } from "@/components/chat/ConversationTitle";
import { EnergyLine } from "@/components/chat/EnergyLine";
import { WayChip } from "@/components/chat/WayChip";
import { WaySheet } from "@/components/chat/WaySheet";
import { RpText } from "@/components/chat/RpText";
import { DISPLAY_IN_HEADER, StoryMenu } from "@/components/chat/StoryMenu";
import { StorySearch } from "@/components/chat/StorySearch";
import { DRAWN, around, fromStart, lastDrawn, rangeOf, withEarlier, withLater, type Span } from "@/components/chat/storyWindow";
import { useConversationBackdrop } from "@/components/chat/useConversationBackdrop";
import { DisplayControls } from "@/components/display/DisplayControls";
import { Avatar } from "@/components/ui/Avatar";
import { foundSpan } from "@/components/ui/Found";
import { PageWait } from "@/components/ui/PageWait";
import { Sheet } from "@/components/ui/Sheet";
import { DataError, data, type AiSaved, type Asking, type TurnRequest } from "@/data";
import { useI18n } from "@/i18n/I18nProvider";
import { useT } from "@/i18n/useT";
import { answering, sizeTold } from "@/lib/ai";
import { backdropOf, plateAlpha, useDisplay } from "@/lib/display";
import { beginSending, type MessageMode } from "@/lib/drafts";
import { factsSent } from "@/lib/consolidation";
import { closedWindowSpeaksOf, closeOpenAction, cutAtCeilingOf, describeCut, thoughtUnderCeilingOf, unansweredMarks, whyUnanswered } from "@/lib/cutShort";
import { energyText, penWith } from "@/lib/energy";
import { energyNow } from "@/lib/energyNow";
import { redoInAll, replyInAll, updateSaid, type MemoryUpdate } from "@/lib/energySaid";
import { describeError, describeFailure, isUnanswered } from "@/lib/errors";
import { memoryFailed } from "@/lib/memoryMark";
import { TITLE_MAX } from "@/lib/oneLineText";
import { personaPlayed } from "@/lib/persona";
import { holdSizes, wantSizes } from "@/lib/portraitSizes";
import { HELD_MOST_MS, useCounting, WEIGHED_LEAST_MS } from "@/lib/useCounting";
import { agreedAsItLeaves, useEnergyAsk, type Takes } from "@/lib/useEnergyAsk";
import { useEnergyLeft, useReadAfterRefusal } from "@/lib/useEnergyLeft";
import { useHolding } from "@/lib/useHolding";
import { useTurn, waitingLine, type Ended, type LiveText } from "@/lib/useTurn";
import { hasKeyboard, newId, nothingFocused, smallPortrait } from "@/lib/utils";
import { clsx } from "clsx";
import type { Ai, Character, Conversation, Energy, EnergyAhead, Message, Outlook, Persona, SpentTotal, TurnFailure } from "@/types";
import { ArrowLeft, Loader2, SlidersHorizontal } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { Link, useBlocker, useNavigate, useParams, useSearchParams } from "react-router";

/** Tailwind's `md`, from which the side panel sits beside the conversation rather than over it. */
const WIDE = "(min-width: 48rem)";
/** From which it opens there by default: narrower, beside the sidebar, it leaves the story a sliver. */
const ROOMY = "(min-width: 64rem)";

/** The header's icon buttons: 44px squares at any width and any size of the system's text. */
const headerSquare =
  "inline-flex size-[44px] shrink-0 items-center justify-center rounded-lg text-mist transition-colors hover:bg-ink-800 hover:text-parchment pointer-coarse:-my-1";

/** Where the view goes once the window is drawn: to the story's end or start, to a message's top (and
 *  to words in it that a search found), or as far from the bottom as it was, earlier messages coming
 *  in above. */
type Place =
  | { to: "end" }
  | { to: "start" }
  | { to: "message"; id: string; words?: string }
  | { to: "kept"; fromBottom: number };
/** The window over the story (storyWindow.ts) and where the view goes once it is drawn, applied once. */
type View = Span & { place: Place | null };

/** How long a message the page was asked to show stays lit. */
const LIT_MS = 2_500;
/** What a message shown is given above it: its top in sight, under the story's edge. */
const ABOVE_FOUND = 16;

/** How many times in a row what the next actions take is read again after a read that failed, and how long after. */
const COUNTED_AGAIN = 3;
const COUNTED_AGAIN_AFTER_MS = 3_000;
/** How long what an update of the memory took is said, once it is over. */
const UPDATE_SAID_MS = 6_000;

/** Where the message being read stands against the top of the story: the share of its height above
 *  that top, or, its top below it (the story's start, a message the page was asked to show), how far
 *  below. */
type Reading = { id: string; share: number; gap: number };

function standing(message: HTMLElement, top: number): Reading {
  const box = message.getBoundingClientRect();
  const id = message.dataset.messageId!;
  return box.top < top
    ? { id, share: box.height ? (top - box.top) / box.height : 0, gap: 0 }
    : { id, share: 0, gap: box.top - top };
}

/** The name of the mark over the words a message was opened at (styles.css). */
const FOUND_WORDS = "found-words";

/** Where a message's text first shows `words`, as the search of the list found them, across the runs
 *  of text its actions and quotes are drawn in. */
function wordsIn(message: HTMLElement, words: string): Range | null {
  const shown = message.querySelector("[data-message-text]");
  if (!shown) return null;
  const runs: Text[] = [];
  const walker = document.createTreeWalker(shown, NodeFilter.SHOW_TEXT);
  for (let run = walker.nextNode(); run; run = walker.nextNode()) runs.push(run as Text);
  const span = foundSpan(runs.map((run) => run.data).join(""), words);
  if (!span) return null;
  const range = document.createRange();
  let at = 0;
  for (const run of runs) {
    if (span[0] >= at && span[0] < at + run.length) range.setStart(run, span[0] - at);
    if (span[1] <= at + run.length) {
      range.setEnd(run, span[1] - at);
      break;
    }
    at += run.length;
  }
  return range;
}

/** The words a message was opened at, marked while it is lit, where the browser can (Chrome, Safari
 *  from 17.2); none, the mark goes. */
function markWords(range: Range | null) {
  if (!("highlights" in CSS)) return;
  if (range) CSS.highlights.set(FOUND_WORDS, new Highlight(range));
  else CSS.highlights.delete(FOUND_WORDS);
}

/** Keyed by the id, so that a branch starts from its own messages, not from those it was cut from. */
export function ChatPage() {
  const { id = "" } = useParams();
  return <ChatView key={id} id={id} />;
}

/** What the server counted `ai` read of a reply, when it read only the end of the story
 *  (`meta.truncated`): only for the version on screen, read by that AI under the model it runs now,
 *  as the mark names them. Null for any other reply, and for a mark that names none of them. */
function readOnlyTheEnd(message: Message, ai: Ai | null): { read: number; window: number } | null {
  const said = message.meta?.truncated as
    { read?: unknown; window?: unknown; version?: unknown; model_id?: unknown; model?: unknown } | undefined;
  if (!said || !ai || typeof said.read !== "number" || typeof said.window !== "number") return null;
  if (said.version !== message.active_index || said.model_id !== ai.id || said.model !== ai.model) return null;
  return { read: said.read, window: said.window };
}

/** Until the first word: whether the model reasons, and from the third second how long it has. The
 *  clock is its own, so that a tick draws nothing else; it is not live, the status line is. */
function Waiting({ name, thinking, since }: { name: string; thinking: boolean; since: number | null }) {
  const t = useT();
  const [mounted] = useState(() => Date.now());
  const [now, setNow] = useState(mounted);
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, []);
  return (
    <span className="text-mist animate-pulse-soft italic">
      {waitingLine(thinking, Math.max(0, now - (since ?? mounted)), name, t)}
    </span>
  );
}

/** The reply being written: the only thing on screen that follows its words. */
function StreamBubble({ text, base, character, arriving, thinking, since, onGrow }: {
  text: LiveText;
  /** The reply being continued, as it was before: until something is added to it, the bubble
   *  still waits, under its words. Empty for a reply written anew. */
  base: string;
  character: Character;
  arriving: boolean;
  /** Its model reasons, whether it said so apart or writes it into the reply. */
  thinking: boolean;
  /** When the turn began, by this page's clock. */
  since: number | null;
  onGrow: () => void;
}) {
  const words = useSyncExternalStore(text.subscribe, text.get);
  useEffect(onGrow, [words, onGrow]);
  return (
    <div className="flex gap-3.5 px-1 py-3">
      <Avatar
        name={character.name}
        src={smallPortrait(character)}
        className={clsx("mt-0.5 size-[40px] shrink-0 text-lg", AVATAR_ABOVE_WHEN_NARROW)}
      />
      <div className="msg-body min-w-0 flex-1">
        <div className={NAME_BESIDE_WHEN_NARROW}>
          <span className="chat-name font-display font-semibold text-ember-300">{character.name}</span>
        </div>
        <div className="mt-1">
          {words ? (
            <>
              {/* An action still being written shows closed, not as a bare asterisk. */}
              <RpText text={closeOpenAction(words)} streaming={arriving} />
              {words === base && (
                <p className="mt-1">
                  <Waiting name={character.name} thinking={thinking} since={since} />
                </p>
              )}
            </>
          ) : (
            <Waiting name={character.name} thinking={thinking} since={since} />
          )}
        </div>
      </div>
    </div>
  );
}

function ChatView({ id }: { id: string }) {
  const { t, locale } = useI18n();
  const navigate = useNavigate();
  const [conversation, setConversation] = useState<Conversation | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  // Every persona: the one the conversation is played as, found as the server finds it, and the
  // others the panel offers.
  const [personas, setPersonas] = useState<Persona[] | null>(null);
  const [personasFailure, setPersonasFailure] = useState<{ error: unknown } | null>(null);
  // Undefined until they come: not the same as none.
  const persona = conversation ? personaPlayed(personas, conversation.persona_id) : undefined;
  const [showCard, setShowCard] = useState(false);
  // Over the conversation on a phone, so open there only once asked for, and closed if the screen narrows.
  const [wide, setWide] = useState(() => window.matchMedia(WIDE).matches);
  const [panelOpen, setPanelOpen] = useState(() => window.matchMedia(ROOMY).matches);
  // Opened or closed by hand, the panel takes the focus, and gives it back to what opens it.
  const [panelByHand, setPanelByHand] = useState(false);
  useEffect(() => {
    const query = window.matchMedia(WIDE);
    const changed = () => {
      setWide(query.matches);
      if (query.matches) return;
      setPanelOpen(false);
      setPanelByHand(false); // not by hand: the focus stays where it is, in a sentence being typed say
    };
    query.addEventListener("change", changed);
    return () => query.removeEventListener("change", changed);
  }, []);
  function showPanel(open: boolean) {
    setPanelByHand(true);
    setPanelOpen(open);
  }
  // Over the story, the panel is what Back closes, as a phone's Back closes what covers a page; the
  // next Back leaves. The move is held rather than an entry added to the history for the panel,
  // which would fill the history with one for each time it opened.
  const back = useBlocker(({ historyAction }) => historyAction === "POP" && panelOpen && !wide);
  if (back.state === "blocked" && panelOpen) {
    setPanelByHand(true);
    setPanelOpen(false);
  }
  useEffect(() => {
    if (back.state === "blocked") back.reset();
  }, [back]);
  const panelButton = useRef<HTMLButtonElement>(null);
  // The Display sheet, over the conversation it changes: where the focus goes back to once it
  // closes, if what opened it has gone (the panel closes under it on a phone).
  const [displaySheet, setDisplaySheet] = useState<{ focusStrength: boolean; returnTo: () => HTMLElement | null } | null>(null);
  const displayButton = useRef<HTMLButtonElement>(null);
  const display = useDisplay();
  // Counts the times the server took the memory back, for the side panel to read it again.
  const [storyCuts, setStoryCuts] = useState(0);
  const [titleDraft, setTitleDraft] = useState<string | null>(null);
  // Renamed or not, the keyboard is left on the title rather than on the page.
  const titleButton = useRef<HTMLButtonElement>(null);
  const renaming = useRef(false);
  useEffect(() => {
    if (renaming.current && titleDraft === null && nothingFocused()) titleButton.current?.focus();
    renaming.current = titleDraft !== null;
  }, [titleDraft]);
  // Until the next thing is asked for. Not the reply's banner: its Retry asks for a reply.
  const [writeError, setWriteError] = useState<{ error: unknown } | null>(null);
  // Counts what the person has done to the messages, so that a read sent before one of those
  // does not undo it.
  const changesByHand = useRef(0);
  // The AIs, where the edition keeps its own: read with the page, and again when the sheet that
  // changes them opens or the conversation names one the page does not hold (changed on another
  // device). Null until read; `aisUnread` once a read failed with nothing read before it.
  const [ais, setAis] = useState<Ai[] | null>(null);
  const [aisUnread, setAisUnread] = useState(false);
  const aisHeld = useRef<Ai[] | null>(null);
  useEffect(() => {
    aisHeld.current = ais;
  }, [ais]);
  // The last read sent is the one that counts: an earlier one answering late does not undo it.
  const aisAsked = useRef(0);
  const readAis = useCallback(() => {
    const models = data.connections?.models;
    if (!models) return;
    const sent = ++aisAsked.current;
    models.list().then(
      (listed) => {
        if (sent !== aisAsked.current) return;
        setAis(listed);
        setAisUnread(false);
      },
      // Caught: offline it rejects, and an unhandled rejection is noise in the console.
      () => {
        if (sent === aisAsked.current) setAisUnread(true);
      },
    );
  }, []);
  /** A change the page makes to its own list (a ceiling lifted, an AI added, a row dropped): a read
   *  sent before it, answering late, would put back the list from before. */
  const changeAis = useCallback((change: (now: Ai[] | null) => Ai[] | null) => {
    aisAsked.current += 1;
    setAis(change);
  }, []);
  const [aiSheet, setAiSheet] = useState(false);
  const aiSheetShown = useRef(false);
  const [addingAi, setAddingAi] = useState(false);

  // What the conversation's AI reads of it under its way, for the way's chip: read as the story is
  // first shown, at each turn's end, and when the AI or the way changes. The last sent counts.
  const [glance, setGlance] = useState<Outlook["current"] | null>(null);
  // Whether what each action takes is said to be worked out again: from a change of the way, or a press made before what
  // it takes is known. After any other change, what was said stays drawn for the moment that takes.
  const [outdated, setOutdated] = useState(false);
  const [figures] = useState(energyNow);
  /** As it was worked out from what was read `asOf` then. Left where something was changed by hand since, or is being: it is
   *  read again once that is kept. */
  const takeGlance = useCallback((now: Outlook["current"], asOf: number) => {
    if (!figures.take(now.energy ?? null, asOf) && data.energy) return;
    setGlance(now);
    setOutdated(false);
  }, [figures]);
  const glanceAsked = useRef(0);
  const glanceFailed = useRef(0);
  // Since when the last read sent has had no answer; null once it has one.
  const glanceSince = useRef<number | null>(null);
  /** A read about to be sent: whether it is still the last once it is answered, and as of what. */
  const glanceSent = useCallback(() => {
    const sent = ++glanceAsked.current;
    glanceSince.current = performance.now();
    return {
      asOf: figures.asOf(),
      isLast: () => sent === glanceAsked.current,
      answered: () => {
        if (sent === glanceAsked.current) glanceSince.current = null;
      },
    };
  }, [figures]);
  const readGlance = useCallback(function read() {
    const { asOf, isLast, answered } = glanceSent();
    data.conversations.outlook(id, { only: "current" }).then(
      (got) => {
        answered();
        glanceFailed.current = 0;
        if (isLast()) takeGlance(got.current, asOf);
      },
      // The chip keeps what it said, or the way's name: nothing to tell. But what each action takes comes with it
      // where the edition says it, and is said before anything is asked for: it is read again.
      () => {
        answered();
        if (!data.energy || ++glanceFailed.current > COUNTED_AGAIN) return;
        setTimeout(() => {
          if (isLast()) read();
        }, COUNTED_AGAIN_AFTER_MS);
      },
    );
  }, [id, glanceSent, takeGlance]);
  // No read follows a page that has gone.
  useEffect(() => () => void (glanceAsked.current += 1), []);
  /** What each action takes is needed: where it is not known it is read, unless it is being, or will be once a change is kept.
   *  The page stops reading it by itself after a few failures, and a read sent as the link went may never be answered. */
  const readUnknown = useCallback(() => {
    const since = glanceSince.current;
    if (!data.energy || glanceAsked.current === 0 || figures.known() || figures.changing()) return;
    if (since !== null && performance.now() - since < HELD_MOST_MS) return;
    glanceFailed.current = 0;
    readGlance();
  }, [figures, readGlance]);
  useEffect(() => {
    const back = () => {
      if (document.visibilityState === "visible") readUnknown();
    };
    window.addEventListener("online", back);
    document.addEventListener("visibilitychange", back);
    return () => {
      window.removeEventListener("online", back);
      document.removeEventListener("visibilitychange", back);
    };
  }, [readUnknown]);
  // What each action of the conversation takes of the person's Energy, in an edition that says it; null until it does, and
  // from a change of the way until it is worked out under the new one. What was said before keeps its room meanwhile. Some of
  // it may be so for a few minutes only: it is worked out again before they are past, and said no more after.
  const lastSaid = glance?.energy ?? null;
  const { over, holds } = useHolding(lastSaid, readGlance, figures.moved);
  const energy = outdated || over ? null : lastSaid;
  // A reply, as the line under the box says it with nothing typed; and the last one written again.
  const replyCost = energy ? energyText(replyInAll(energy).likely, locale, t) : undefined;
  const redoCost = energy ? energyText(redoInAll(energy).likely, locale, t) : undefined;
  const { left, read: readLeft, took } = useEnergyLeft(energy?.reply.likely);
  // While a press waits for it too, were the buttons given back before it was known.
  const [weighed, setWeighed] = useState(false);
  const counting = useCounting(conversation === null || energy !== null) || weighed;
  const agreed = useEnergyAsk();
  const costLine = useId();
  const costId = data.energy ? costLine : undefined;
  // Left, the page asks nothing any more.
  const gone = useRef(false);
  useEffect(() => {
    gone.current = false;
    return () => void (gone.current = true);
  }, []);
  // The whole of it, every AI and every way, for the two sheets: read as either opens, kept until
  // the next turn ends.
  const [whole, setWhole] = useState<Outlook | null>(null);
  const wholeAsked = useRef(0);
  // From a read of the whole until the last one sent settles, either way: the AIs' sheet draws its
  // rows once, with their figures or without, rather than growing under a touch as they come.
  const [wholeReading, setWholeReading] = useState(false);
  const [waySheet, setWaySheet] = useState(false);
  const waySheetShown = useRef(false);
  // The read of the whole, for what runs outside a render (a turn's end, a read of the story).
  const rereadWhole = useRef<() => void>(() => {});
  /** What the next turn would read may have changed: an open sheet reads the whole again, keeping
   *  its figures meanwhile, as nothing else reads them while it stays open; otherwise the chip's
   *  pair is read, and the whole waits for a sheet to open. */
  const outlookChanged = useCallback(() => {
    figures.moved();
    if (waySheetShown.current || aiSheetShown.current) return rereadWhole.current();
    setWhole(null);
    readGlance();
  }, [readGlance, figures]);
  /** What the next actions read was changed by hand, here: what each takes, where the edition says it, is worked out
   *  again. The chip's pair alone moves too little for an edition with nothing else to say of it. */
  const promptChanged = useCallback(() => {
    if (data.energy) outlookChanged();
  }, [outlookChanged]);
  /** Makes such a change. From when it leaves, as it may take seconds to be kept, no press goes by what was said before it.
   *  Whoever makes it says once it is kept (`promptChanged`). Refused, or never answered, it has what each action takes worked
   *  out again. */
  const changing = useCallback(<T,>(change: () => Promise<T>): Promise<T> => (
    data.energy
      ? figures.during(change, () => {
          if (!gone.current) outlookChanged();
        })
      : change()
  ), [figures, outlookChanged]);
  /** The way it is played was changed, here or elsewhere: what was said under the other is said no more. */
  const wayChanged = useCallback(() => {
    setOutdated(true);
    outlookChanged();
  }, [outlookChanged]);
  useEffect(() => {
    if (!data.connections) return;
    readAis();
  }, [readAis]);
  /** Every AI under the way and every way with the AI, for a sheet opening: what was held shows
   *  meanwhile. It says the chip's pair too, newer than a short read sent before it. */
  function readWhole() {
    const sent = ++wholeAsked.current;
    const { asOf, isLast, answered } = glanceSent();
    setWholeReading(true);
    data.conversations.outlook(id).then(
      (read) => {
        answered();
        if (isLast()) takeGlance(read.current, asOf);
        if (sent !== wholeAsked.current) return;
        setWhole(read);
        setWholeReading(false);
      },
      (error) => {
        answered();
        if (sent !== wholeAsked.current) return;
        setWholeReading(false);
        // What each action takes was to come with it, where the edition says it: it is read by itself.
        if (data.energy && isLast()) readGlance();
        // The sheet of the ways has nothing to show without it: it closes, and the line over the
        // input says why. The AIs' sheet does without its figures.
        if (!waySheetShown.current) return;
        closeWaySheet();
        setWriteError({ error });
      },
    );
  }
  useEffect(() => {
    rereadWhole.current = readWhole;
  });

  function openAiSheet() {
    // What the page holds at once, and the list as it is now once it comes.
    aiSheetShown.current = true;
    setAiSheet(true);
    readAis();
    readWhole();
  }

  function closeAiSheet() {
    aiSheetShown.current = false;
    setAiSheet(false);
  }

  function openWaySheet() {
    waySheetShown.current = true;
    setWaySheet(true);
    readWhole();
  }

  function closeWaySheet() {
    waySheetShown.current = false;
    setWaySheet(false);
  }

  /** The conversation as the sheet of the ways saved it: another way, or an adjustment. */
  function playing(saved: Conversation) {
    setConversation((c) => (c ? { ...c, play_style: saved.play_style, play_overrides: saved.play_overrides } : c));
    // The sheet still open after an adjustment shows the figures it changed; closed, the chip does.
    wayChanged();
  }

  /** Whether the server took a change; given `landed`, a lost answer or a message gone shows what it holds. */
  async function write(change: () => Promise<unknown>, landed?: (messages: Message[]) => void) {
    setWriteError(null);
    try {
      await change();
      return true;
    } catch (error) {
      if (landed && (isUnanswered(error) || (error instanceof DataError && error.kind === "not_found"))) {
        changesByHand.current += 1; // a read sent before this one does not undo it
        const now = await read({ within: data.patience }).then(
          ({ conversation, show }) => (show() ? conversation.messages ?? [] : null),
          () => null,
        );
        if (now) {
          landed(now);
          promptChanged();
          return false;
        }
      }
      setWriteError({ error });
      return false;
    }
  }

  async function saveTitle() {
    if (titleDraft === null || !conversation) return;
    const title = titleDraft.trim();
    setTitleDraft(null);
    if (!title || title === conversation.title) return;
    // The title as it was stored, which the answer gives: a tab pasted in is a space there, a long
    // one is cut.
    let stored = title;
    const renamed = () => data.conversations.update(conversation.id, { title }).then((c) => { stored = c.title; });
    if (await write(renamed)) {
      setConversation((c) => (c ? { ...c, title: stored } : c));
    }
  }

  const backdrop = useConversationBackdrop(conversation, setConversation);
  function openDisplay(focusStrength: boolean, returnTo: () => HTMLElement | null) {
    // Only what the sheet itself writes is said in it, and only from now on.
    backdrop.forget();
    setDisplaySheet({ focusStrength, returnTo });
  }

  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  // Whether the window drawn reaches the story's end, as last drawn: the bottom of a window that
  // stops short of it is no end to stick to.
  const followsEnd = useRef(true);
  // Whether the view, as last scrolled, does not follow the story's end: away from the bottom of what
  // is drawn, or at the foot of a window that stopped short of the end then. For the pill that takes
  // it back, and the window, which keeps to the last messages only for a view that follows the end.
  const [away, setAway] = useState(false);

  // Counts the reads of the summary a closed panel opens on, and the summaries the panel shows.
  const summaries = useRef(0);
  const panelShown = useRef(panelOpen);
  useEffect(() => {
    panelShown.current = panelOpen;
  }, [panelOpen]);
  /** For a read about to be sent: what takes its summary, and whether the last pass of the memory
   *  failed, which the header marks, unless another read came since. */
  const summaryTaker = useCallback(() => {
    // Sent with the panel open, it is left to the panel, whose own reads it knows nothing of.
    const sent = panelShown.current ? null : ++summaries.current;
    return ({ summary, memory_error = null }: Pick<Conversation, "summary" | "memory_error">) => {
      if (sent === summaries.current) setConversation((c) => (c ? { ...c, summary, memory_error } : c));
    };
  }, []);

  // What the page shows of the conversation, for a read to compare with what it brings.
  const shownConversation = useRef<Conversation | null>(null);
  useEffect(() => {
    shownConversation.current = conversation;
  }, [conversation]);

  // The messages, the title, which the server gives a new conversation, the summary for a closed
  // panel, and the AI that answers it, which another device may have changed or removed.
  const read = useCallback(async (asking: Asking) => {
    const changes = changesByHand.current;
    const takeSummary = summaryTaker();
    const conversation = await data.conversations.get(id, asking);
    const show = () => {
      if (changesByHand.current !== changes) return false;
      takeSummary(conversation);
      const before = shownConversation.current;
      const held = aisHeld.current;
      // An AI the page does not hold, or one just said removed: the list changed elsewhere. None
      // named: the default answers, which another device may have changed. No list held: the read
      // as the page opened failed. Not as the page opens, whose own read of the list is on its way.
      if (before && (
        held === null
        || !conversation.model_id
        || !held.some((ai) => ai.id === conversation.model_id)
        || (conversation.model_lost && conversation.model_lost !== before.model_lost)
      )) readAis();
      // Another AI or another way, chosen on another device: what it reads is read again.
      if (before && (
        conversation.model_id !== before.model_id
        || conversation.play_style !== before.play_style
        || JSON.stringify(conversation.play_overrides) !== JSON.stringify(before.play_overrides)
      )) wayChanged();
      setConversation((shown) => (shown
        ? {
            ...shown,
            title: conversation.title,
            model_id: conversation.model_id,
            model_lost: conversation.model_lost,
            play_style: conversation.play_style,
            play_overrides: conversation.play_overrides,
          }
        : conversation));
      setMessages(conversation.messages ?? []);
      return true;
    };
    return { conversation, show };
  }, [id, summaryTaker, readAis, wayChanged]);

  // The person's message as the server saved it, before the conversation is read again.
  const add = useCallback((sent: Message) => {
    setMessages((now) => [...now.filter((m) => m.id !== sent.id), sent].sort((a, b) => a.position - b.position));
  }, []);

  // A reply asked for again or carried on takes back a memory that read it: an open panel reads it at
  // the turn's end, once the page shows the story with nothing being written. That is also when the
  // request's answer was lost and the page found the turn already over, never having seen it run.
  // The same moment reads what the next turn would read: the story has moved, and the way or the AI
  // may have changed elsewhere. As the page opens, that is its first read of it.
  // The end of a turn the page saw run carries the chip's pair and what the conversation has cost:
  // nothing is asked for them then, unless a sheet is open, which reads the whole as before.
  const rewriting = useRef(false);
  // What the conversation has cost, as the last turn's end said it, for the panel's line.
  const [spent, setSpent] = useState<SpentTotal | null>(null);
  // Counts the ends seen that did not say it, and the presses of the pen, which never do: the line of an open
  // panel is then read again, or it would stay at what it was.
  const [costUnsaid, setCostUnsaid] = useState(0);
  // What the turn under way was seen to run as of: what its end says was read after that, and nobody knows when.
  const turnAsOf = useRef(0);
  const settled = useCallback((ended: Ended) => {
    if (ended.spent) setSpent(ended.spent);
    else if (ended.seen) setCostUnsaid((n) => n + 1);
    // Where something was changed by hand while it ran, its end may say what the next takes without that.
    const isOfNow = !data.energy || turnAsOf.current === figures.asOf();
    if (ended.glance && isOfNow && !(waySheetShown.current || aiSheetShown.current)) {
      glanceAsked.current += 1; // a short read sent before does not overwrite it
      glanceSince.current = null;
      setWhole(null);
      takeGlance(ended.glance, figures.asOf());
    } else outlookChanged();
    // What the next one takes is about what this one took.
    const reply = ended.glance?.energy?.reply.likely;
    if (reply !== undefined) took(reply, reply);
    if (!rewriting.current) return;
    rewriting.current = false;
    setStoryCuts((n) => n + 1);
  }, [figures, outlookChanged, takeGlance, took]);

  const turn = useTurn(id, read, add, settled);
  // The facts the last reply went with, for the panel to mark.
  const sentFacts = useMemo(() => factsSent(messages), [messages]);
  const { writing, preparing, text, since, lost, outcome, refused, stop, stopping, forget, typed } = turn;
  // A model that writes its thinking into the reply reasons too, for the bubble and the screen reader
  // alike. Only a change of it draws this view again, not each word.
  const reasoning = useSyncExternalStore(text.subscribe, text.reasoning);
  const thinking = turn.thinking || reasoning;
  const busy = writing !== null;
  useEffect(() => {
    if (busy) turnAsOf.current = figures.asOf();
  }, [busy, figures]);
  // The same from the press of what asks for a reply, where the edition says so, rather than from when it was taken:
  // nothing else is asked of the story meanwhile.
  const underWay = busy || preparing !== null;
  // The message last written here: it comes back in place of the bubble that showed it written,
  // and is not faded in again.
  const [written, setWritten] = useState<string | null>(null);
  if (writing && writing !== written) setWritten(writing);
  const { toast, node: toastNode, heard: toastHeard } = useChatToast(underWay);

  // A reply redone by the AI just chosen, said once it is in: not when it failed or was refused.
  const redoing = useRef<string | null>(null);
  const wasBusy = useRef(false);
  useEffect(() => {
    if (busy) {
      wasBusy.current = true;
      return;
    }
    if (refused) redoing.current = null;
    if (!wasBusy.current) return;
    wasBusy.current = false;
    const name = redoing.current;
    redoing.current = null;
    if (name !== null && !outcome && !lost) toast(t("chat.ai.redone", { name }));
  }, [busy, outcome, lost, refused, toast, t]);

  // The home's link belongs to the reply while it is written: a portrait's copies wait for its end.
  useEffect(() => holdSizes(busy), [busy]);
  useEffect(() => () => holdSizes(false), []);
  // A portrait from before its copies existed, or whose copies no device has made yet.
  const pictured = conversation?.character ?? null;
  useEffect(() => {
    if (pictured) wantSizes(pictured);
  }, [pictured]);

  // A screen reader hears nothing of the words arriving: it is told a reply is being prepared, once
  // that the model reasons, never the seconds, then that the reply is in. A reply the connection's max
  // tokens cut is told so with it, once: the line under it is not live.
  const [heard, setHeard] = useState<{
    writing: string | null; thinking: boolean; said: "" | "preparing" | "thinking" | "replied"; cut: string | null;
  }>({ writing, thinking, said: "", cut: null });
  if (heard.writing !== writing || heard.thinking !== thinking) {
    const said = writing === null
      ? (heard.said && !outcome ? "replied" : "")
      : thinking ? "thinking" : heard.writing === writing ? heard.said : "preparing";
    const newest = messages.at(-1);
    const cut = said === "replied" && newest?.role === "assistant" ? (describeCut(newest, t)?.text ?? null) : null;
    setHeard({ writing, thinking, said, cut });
  }

  // The focus a reply's button lost goes to Stop, then to the reply, leaving the story where it is read.
  const stopButton = useRef<HTMLButtonElement>(null);
  const replyButton = useRef<HTMLButtonElement>(null);
  const keepFocus = useRef(false);
  useEffect(() => {
    // Neither is there yet: one will be once the reply is taken, the other once it is refused.
    if (preparing !== null) return;
    if (keepFocus.current && nothingFocused()) {
      (busy ? stopButton : replyButton).current?.focus({ preventScroll: true });
    }
    if (!busy) keepFocus.current = false;
  }, [busy, preparing]);

  // A closed panel reads nothing, and no read follows a cut or a swipe: the summary is read here then.
  const summaryRead = useRef<AbortController | null>(null);
  useEffect(() => () => summaryRead.current?.abort(), []);
  /** The server took the memory back: an open panel reads it again. */
  const memoryTakenBack = useCallback(() => {
    setStoryCuts((n) => n + 1);
    if (panelShown.current) return;
    summaryRead.current?.abort();
    const reading = (summaryRead.current = new AbortController());
    const takeSummary = summaryTaker();
    data.conversations.withoutMessages(id, { signal: reading.signal }).then(takeSummary, () => {});
  }, [id, summaryTaker]);

  // An automatic update of the memory, which asks a model with nobody having pressed anything: an edition that says what
  // is taken says it as it runs, then what it took, whether or not anything came of it. What it learnt, or why it failed,
  // is read then, for the header to mark it at once, and with it what comes next takes.
  const [update, setUpdate] = useState<MemoryUpdate | null>(null);
  useEffect(() => data.energy?.onUpdate((said) => {
    if (said.conversation_id !== id) return;
    if (!said.over) return setUpdate({ amount: said.energy.likely, state: "running" });
    const { took, kept } = said;
    // Nothing to tell of one whose amount nobody knows, nor of one that took nothing and brought nothing.
    setUpdate(took === null || (took === 0 && !kept) ? null : { amount: took, state: kept ? "done" : "unkept" });
    setCostUnsaid((n) => n + 1);
    setStoryCuts((n) => n + 1);
    promptChanged();
    data.conversations.withoutMessages(id).then(summaryTaker(), () => {});
  }), [id, summaryTaker, promptChanged]);
  useEffect(() => {
    if (!update || update.state === "running") return;
    const said = setTimeout(() => setUpdate(null), UPDATE_SAID_MS);
    return () => clearTimeout(said);
  }, [update]);

  // Each read that answers is taken, over a slow link the first to come too, unless one sent after it
  // has answered already: late, it would take back what that one brought.
  const personasAsked = useRef(0);
  const personasTaken = useRef(0);
  const readPersonas = useCallback(() => {
    const sent = ++personasAsked.current;
    data.personas.list().then(
      (listed) => {
        if (sent < personasTaken.current) return;
        personasTaken.current = sent;
        setPersonas(listed);
        setPersonasFailure(null);
      },
      (error) => {
        if (sent === personasAsked.current) setPersonasFailure({ error });
      },
    );
  }, []);
  // Read again as the panel opens or closes: a persona made or renamed meanwhile is offered there.
  useEffect(readPersonas, [panelOpen, readPersonas]);

  const followBottom = useCallback(() => {
    const el = scrollRef.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, []);
  useEffect(followBottom, [messages, writing, preparing, followBottom]);

  // The part of the story drawn: the last messages as the page opens, around the message an address
  // names (?at=<position>), from the start, around a find. A message being written is drawn from its
  // words as they arrive, not here.
  const [view, setView] = useState<View>({ first: null, last: null, place: null });
  const visibleMessages = useMemo(() => messages.filter((m) => m.id !== writing), [messages, writing]);
  const [lit, setLit] = useState<{ id: string; times: number } | null>(null);
  useEffect(() => {
    if (!lit) {
      markWords(null);
      return;
    }
    const off = setTimeout(() => setLit(null), LIT_MS);
    return () => clearTimeout(off);
  }, [lit]);
  useEffect(() => () => markWords(null), []);
  const [address, setAddress] = useSearchParams();
  const at = address.get("at");
  // The words the search of the list found in that message (?q=).
  const sought = address.get("q") ?? undefined;
  /** The address stops naming a message once the page takes the view elsewhere (to the end, where what
   *  is asked for here is written, to the start, to a find): a reload, or a phone reopening a tab it
   *  dropped, then opens the story as it does with nothing. The same link followed again names the
   *  message anew, and puts the window around it again. */
  function forgetAt() {
    if (at === null) return;
    setAddress((now) => {
      const next = new URLSearchParams(now);
      next.delete("at");
      next.delete("q");
      return next;
    }, { replace: true });
  }
  // The ?at= the window was last put around, once there are messages to put it around.
  const [placedAt, setPlacedAt] = useState<string | null>(null);
  let wanted = view;
  if (at !== placedAt && visibleMessages.length > 0) {
    setPlacedAt(at);
    if (at !== null) {
      const index = /^\d+$/.test(at) ? visibleMessages.findIndex((m) => m.position === Number(at)) : -1;
      // A position the story does not have gives its end.
      if (index < 0) wanted = { first: null, last: null, place: { to: "end" } };
      else {
        const found = visibleMessages[index].id;
        wanted = { ...around(visibleMessages, index), place: { to: "message", id: found, words: sought } };
        setLit({ id: found, times: (lit?.times ?? 0) + 1 });
      }
    }
  }
  const range = rangeOf(visibleMessages, wanted);
  // Held by its first message from its first drawing: a message that comes then grows the window at
  // its end rather than push one out at its top, from under someone reading it. A window that reaches
  // the end follows it, whatever cut the story under it.
  if (visibleMessages.length > 0 && (!range.held || (range.atEnd && wanted.last !== null))) {
    wanted = { ...wanted, first: visibleMessages[range.from].position, last: range.atEnd ? null : wanted.last };
  }
  // Followed at the story's foot, where nothing drawn above is read, it keeps to the last messages as
  // turns come, rather than draw more of them all evening.
  if (!away && range.atEnd && range.to - range.from > DRAWN) {
    wanted = { ...lastDrawn(visibleMessages, wanted), place: { to: "end" } };
  }
  if (wanted !== view) setView(wanted);
  const atEnd = range.atEnd;

  // The message being read: the first whose bottom is below the top of the story, and where it stands
  // against that top. Measured as the person scrolls, and where the page puts the view itself.
  const reading = useRef<Reading | null>(null);
  const note = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const top = el.getBoundingClientRect().top;
    for (const message of el.querySelectorAll<HTMLElement>("[data-message-id]")) {
      if (message.getBoundingClientRect().bottom <= top) continue;
      reading.current = standing(message, top);
      return;
    }
    reading.current = null;
  }, []);
  // Where the page last put the view itself: the scroll event of that move is not the person's, and
  // the fonts may come in before it does, moving the story under a place already noted.
  const ownTop = useRef<number | null>(null);

  // Each view is placed once, after layout and before paint, once the story is there to place.
  const placed = useRef<View | null>(null);
  useLayoutEffect(() => {
    followsEnd.current = atEnd;
    const el = scrollRef.current;
    if (!el || placed.current === view) return;
    placed.current = view;
    const place = view.place;
    if (!place) return;
    let target: HTMLElement | null = null;
    if (place.to === "kept") el.scrollTop = el.scrollHeight - place.fromBottom;
    else if (place.to === "end") {
      stickToBottom.current = true;
      el.scrollTop = el.scrollHeight;
    } else {
      // Before the effect that follows the bottom, which the same messages may run.
      stickToBottom.current = false;
      if (place.to === "start") el.scrollTop = 0;
      else {
        target = el.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(place.id)}"]`);
        if (target) el.scrollTop += target.getBoundingClientRect().top - el.getBoundingClientRect().top - ABOVE_FOUND;
        const words = target && place.words ? wordsIn(target, place.words) : null;
        // Below the story's foot, as at the end of a long reply: brought up to a third of its height,
        // the message's top going out of sight above.
        const below = words && words.getBoundingClientRect().bottom > el.getBoundingClientRect().bottom - ABOVE_FOUND;
        if (words && below) el.scrollTop += words.getBoundingClientRect().top - el.getBoundingClientRect().top - el.clientHeight / 3;
        markWords(words);
      }
    }
    ownTop.current = el.scrollTop;
    // The message shown is what stays in place as the story changes height above it.
    if (target) reading.current = standing(target, el.getBoundingClientRect().top);
    else note();
  });

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const following = followsEnd.current && el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    stickToBottom.current = following;
    setAway(!following);
    const own = ownTop.current !== null && Math.abs(el.scrollTop - ownTop.current) < 1;
    ownTop.current = null;
    if (!own) note();
  }, [note]);

  /** Puts the place being read back where it was once the text has flowed again, before it is
   *  painted. The browser's own anchoring is off on the story: Chrome's would move the view, and its
   *  scroll event would unstick the bottom while a reply is being written; Safari has none at all. */
  const keepPlace = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (stickToBottom.current) {
      el.scrollTop = el.scrollHeight;
      return;
    }
    const place = reading.current;
    const message = place && el.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(place.id)}"]`);
    if (!place || !message) return;
    const box = message.getBoundingClientRect();
    const shift = box.top + place.share * box.height - place.gap - el.getBoundingClientRect().top;
    // Less than a pixel is left alone: a write would stop a finger's fling for nothing.
    if (Math.abs(shift) < 1) return;
    el.scrollTop += shift;
    ownTop.current = el.scrollTop;
  }, []);
  useLayoutEffect(keepPlace, [display.text, keepPlace]);
  const [storyNode, setStoryNode] = useState<HTMLDivElement | null>(null);
  const storyRef = useCallback((node: HTMLDivElement | null) => {
    scrollRef.current = node;
    setStoryNode(node);
  }, []);
  // The story's text changing height under the view: the fonts coming in after its first drawing,
  // the buttons a turn hides on each message, its width changing (the panel opened or closed beside
  // it, a phone turned). Not the story's box alone, which moves nothing at the top. Called after
  // layout, before paint.
  const [storyText, setStoryText] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!storyText) return;
    const watch = new ResizeObserver(() => keepPlace());
    watch.observe(storyText);
    return () => watch.disconnect();
  }, [storyText, keepPlace]);
  // The box getting lower, as a phone's keyboard opens or as the message typed grows: at the story's
  // end its last words stay in view, over the box. Read further up, nothing moves.
  useEffect(() => {
    if (!storyNode) return;
    const watch = new ResizeObserver(followBottom);
    watch.observe(storyNode);
    return () => watch.disconnect();
  }, [storyNode, followBottom]);

  // The keyboard's sentence under the input steps aside while the line over the input is said, only
  // where the three do not fit: the line's sentence whole, a line of the story over its padding (the
  // flex-basis of the story's box), and the keyboard's sentence. Aside, it is measured at no height in
  // its place, and comes back only where the story keeps that line with it: the two answers never
  // undo each other. Decided before the frame is painted.
  const [sentenceNode, setSentenceNode] = useState<HTMLParagraphElement | null>(null);
  const [hintAside, setHintAside] = useState(false);
  // Watched from before the line's first frame: the observer's first word comes before it is painted.
  useLayoutEffect(() => {
    if (!storyNode || !sentenceNode || !hasKeyboard()) return;
    const check = () => {
      const hint = document.querySelector<HTMLElement>("[data-status-row] [data-keyboard-hint]");
      if (!hint) return;
      const line = parseFloat(getComputedStyle(storyNode.parentElement!).flexBasis) || 0;
      const whole = sentenceNode.scrollHeight <= sentenceNode.clientHeight + 1;
      const room = storyNode.clientHeight + 1 - (hint.dataset.aside !== undefined ? hint.scrollHeight : 0);
      flushSync(() => setHintAside(!(whole && room >= line)));
    };
    const watch = new ResizeObserver(check);
    watch.observe(storyNode);
    watch.observe(sentenceNode);
    return () => watch.disconnect();
  }, [storyNode, sentenceNode]);

  /** Whether the person agrees to what an action takes of their Energy, by what it takes as it leaves: what it reads may have
   *  changed since it was last worked out, before it is pressed or as the question is read, which is then waited for
   *  (`waits`), and said. Yes at once in an edition that says nothing of it. */
  const allowed = useCallback(async (takes: (now: EnergyAhead) => Energy | null, waits: (waiting: boolean) => void = () => {}) => {
    if (!data.energy) return true;
    const known = async (): Promise<Takes> => {
      // A phone that slept may not have told yet that what it says is so no more: that is looked at now.
      holds();
      if (!figures.known()) {
        setOutdated(true);
        setWeighed(true);
        waits(true);
        readUnknown();
      }
      const now = await figures.now(WEIGHED_LEAST_MS);
      setWeighed(false);
      waits(false);
      return now ? takes(now) : "unknown";
    };
    // Nothing is asked of who has gone to another page meanwhile, nor by it.
    return (await agreedAsItLeaves(known, async (its) => !gone.current && agreed(its))) && !gone.current;
  }, [agreed, figures, holds, readUnknown]);

  /** A reply asked for with no message of the person's: written again, or gone on with. In an edition that says what it
   *  takes of their Energy, once they agree to it; in the other, at once. */
  async function askAgain(mode: "regenerate" | "continue") {
    if (data.energy && !(await allowed((now) => (mode === "regenerate" ? redoInAll : replyInAll)(now)))) return;
    await ask({ mode });
  }

  /** Settles at the server's answer or at patience's end; either way the page then finds out how things stand. */
  function ask(request: Omit<TurnRequest, "conversation_id">) {
    keepFocus.current = true;
    setWriteError(null);
    stickToBottom.current = true;
    // What is asked for here is written at the end: the page goes there.
    if (!followsEnd.current) setView({ first: null, last: null, place: { to: "end" } });
    forgetAt();
    if (request.mode !== "send") rewriting.current = true;
    return turn.ask(request);
  }

  function sendMessage(content: string, messageMode: MessageMode) {
    const clientId = beginSending(id, content, messageMode);
    return ask({ mode: "send", content, message_mode: messageMode, client_id: clientId });
  }

  const last = messages.at(-1);
  const unanswered = underWay ? null : whyUnanswered(last);
  // A closed window's end is said on every page that opens the story, until a newer turn ends: not
  // once the story was cut back past what it speaks of.
  const endSaid = outcome?.kind === "window_closed" && !closedWindowSpeaksOf(outcome.unwritten, last) ? null : outcome;
  const failure: TurnFailure | null = underWay
    ? null
    : (endSaid ?? (unanswered === true ? null : unanswered));

  const spentOut = data.energy !== undefined && failure?.kind === "model_no_credit";
  useReadAfterRefusal(spentOut, readLeft);
  // Its model thought through the most room it can ever be given: asked for again, it would take as much and end the same.
  // Not in a story brought home to an edition with AIs of its own, where another may answer.
  const neverEnds = data.energy !== undefined && failure?.kind === "model_thinks_too_long";

  /** The reply that failed, asked for again: a message that did not go is sent again with Send. */
  function retry() {
    return askAgain(outcome?.mode === "continue" ? "continue" : "regenerate");
  }

  async function swipe(message: Message, index: number) {
    const updated = await changing(() => data.messages.update(message.id, { active_index: index }));
    changesByHand.current += 1;
    setMessages((prev) => prev.map((m) => (m.id === message.id ? updated : m)));
    swiped(message, updated);
    promptChanged();
  }

  /** Other words for the newest reply take back a memory that read it. */
  function swiped(message: Message, now: Message | undefined) {
    if (message.id === last?.id && now && now.active_index !== message.active_index) memoryTakenBack();
  }

  async function edit(message: Message, content: string, index: number) {
    // The reply under the person's last message was written to the words it had: said, with the
    // way to redo it (the reply before kept beside it), once its words really changed.
    const answered = message.role === "user" && messages.at(-2)?.id === message.id
      && messages.at(-1)?.role === "assistant" && !underWay;
    const updated = await changing(() => data.messages.update(message.id, { content, active_index: index }));
    changesByHand.current += 1;
    setMessages((prev) => prev.map((m) => (m.id === message.id ? updated : m)));
    promptChanged();
    if (answered && updated.content !== message.content) {
      toast(t("chat.message.editedAbove"), { label: t("chat.message.redoReply"), run: () => void askAgain("regenerate") });
    }
  }

  /** The server ends a reply being written before it cuts the story. */
  async function deleteFrom(message: Message) {
    await changing(() => data.messages.removeFrom(message.id));
    changesByHand.current += 1;
    setMessages((prev) => prev.filter((m) => m.position < message.position));
    cut();
  }

  function cut() {
    // The server takes the memory back with the story.
    memoryTakenBack();
    // Whatever was being reported was about what has just gone.
    forget();
    promptChanged();
  }

  // Each message's branch keeps its id, so that one asked for again after its answer was lost is the one made.
  const branchIds = useRef(new Map<string, string>());
  async function branchFrom(message: Message) {
    const clientId = branchIds.current.get(message.id) ?? newId();
    branchIds.current.set(message.id, clientId);
    const branch = await data.messages.branch(message.id, clientId);
    navigate(`/chat/${branch.id}`);
  }

  // Earlier messages come in above: the place being read stays where it was.
  function showEarlier() {
    const el = scrollRef.current;
    setView({ ...withEarlier(visibleMessages, view), place: el ? { to: "kept", fromBottom: el.scrollHeight - el.scrollTop } : null });
  }

  // Later ones come in below, which moves nothing.
  function showLater() {
    setView({ ...withLater(visibleMessages, view), place: null });
  }

  function toStart() {
    if (!visibleMessages.length) return;
    setView({ ...fromStart(visibleMessages), place: { to: "start" } });
    forgetAt();
  }

  /** The end of the story: its last messages, as the page opens on, unless the window reaches it already. */
  function toEnd() {
    setView(atEnd ? { ...view, place: { to: "end" } } : { first: null, last: null, place: { to: "end" } });
    forgetAt();
  }

  /** A find of the search: the window put around it unless it is drawn already, its top in sight, lit. */
  function showFound(message: Message) {
    const index = visibleMessages.findIndex((m) => m.id === message.id);
    if (index < 0) return;
    const drawnAlready = index >= range.from && index < range.to;
    setView({ ...(drawnAlready ? view : around(visibleMessages, index)), place: { to: "message", id: message.id } });
    setLit((before) => ({ id: message.id, times: (before?.times ?? 0) + 1 }));
    forgetAt();
  }

  // The search over the story, opened from the header's menu, and the menu's button it gives the focus back to.
  const [searching, setSearching] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  function closeSearch() {
    setSearching(false);
    menuButton.current?.focus();
  }

  /** The AI answering from now on, as the server took it; the last reply can be redone by it while
   *  nothing is being written, the reply before kept beside it. */
  function switched(ai: Ai) {
    closeAiSheet();
    // Another AI chosen: the line saying one was removed goes with it, as on the server.
    setConversation((c) => (c ? { ...c, model_id: ai.id, model_lost: null } : c));
    outlookChanged();
    const newest = messages.at(-1);
    const redoable = !busy && newest?.role === "assistant" && !newest.meta?.greeting;
    toast(t("chat.ai.switched", { name: ai.name }), redoable
      ? {
          label: t("chat.ai.redo"),
          run: () => {
            redoing.current = ai.name;
            void ask({ mode: "regenerate" });
          },
        }
      : undefined);
  }

  /** An AI as the server saved it, in the list the page holds; what it reads may change with it. */
  function tookAi(saved: AiSaved) {
    changeAis((now) => now && now.map((ai) => (ai.id === saved.id ? saved : ai)));
    outlookChanged();
  }

  /** An AI the server no longer has, picked in the sheet: its row goes, and the list is read again. */
  function aiGone(gone: Ai) {
    changeAis((now) => now && now.filter((ai) => ai.id !== gone.id));
    readAis();
  }

  /** The ceiling of its own the AI answering keeps, lifted: a setting of the AI's. */
  async function letEvermind(ai: Ai) {
    try {
      const saved = await data.connections!.models.update(ai.id, { reply_cap: { mode: "auto" } });
      tookAi(saved);
      toast(t("ai.notice.capLifted", { name: saved.name }));
    } catch (error) {
      toast(describeError(error, t));
    }
  }

  // The ceiling being lifted before a reply is asked for again: seen to be, and not asked for twice.
  const [lifting, setLifting] = useState(false);
  /** The ceiling of its own the AI answering keeps, lifted, then `again` asks for the reply that
   *  thinking took the room of; if the ceiling stays, why, and nothing is asked. */
  async function liftAndRetry(ai: Ai, again: () => unknown) {
    setLifting(true);
    try {
      tookAi(await data.connections!.models.update(ai.id, { reply_cap: { mode: "auto" } }));
    } catch (error) {
      toast(describeError(error, t));
      return;
    } finally {
      setLifting(false);
    }
    await again();
  }

  /** Long replies in this conversation alone, for a reply that filled the room its way keeps: the
   *  conversation as the server saved it, what the next turn reads read again, then said. */
  async function longHere() {
    try {
      const saved = await changing(() => data.conversations.update(id, {
        play_overrides: { ...(conversation?.play_overrides ?? {}), reply_length: "long" },
      }));
      playing(saved);
      toast(t("chat.message.longHereDone"));
    } catch (error) {
      toast(describeError(error, t));
    }
  }

  // What the server counted that the AI read of the last reply, when it read only the end of the
  // story: it reads less than it is counted to.
  const [shrinking, setShrinking] = useState(false);
  /** The size the server showed, kept on the AI, then the reply written again within it. */
  async function shrink(ai: Ai, read: number) {
    setShrinking(true);
    try {
      tookAi(await data.connections!.models.observed(ai.id, read));
    } catch (error) {
      toast(describeError(error, t));
      return;
    } finally {
      setShrinking(false);
    }
    void ask({ mode: "regenerate" });
  }

  async function seeLost() {
    if (await write(() => data.conversations.update(id, { model_lost_seen: true }))) {
      setConversation((c) => (c ? { ...c, model_lost: null } : c));
    }
  }

  if (lost && !conversation) {
    return (
      <div className="p-10 pt-[calc(2.5rem+var(--edge-top))]">
        <p className="text-blood">{describeError(lost, t)}</p>
        <Link to="/chat" className="btn btn-ghost mt-4">
          <ArrowLeft className="h-4 w-4" /> {t("nav.conversations")}
        </Link>
      </div>
    );
  }
  if (!conversation?.character) {
    return <div className="pt-(--edge-top)"><PageWait words={t("chat.openingScene")} /></div>;
  }

  const character = conversation.character;
  // What answers it, where the edition keeps AIs of its own; drawn once they are read.
  const chipShown = data.connections !== undefined && ais !== null;
  const answeringAi = ais ? answering(conversation.model_id, ais) : null;
  const silent = failure?.kind === "unreachable";
  // A reply that only thought, under a ceiling typed by hand that still holds: lifting it is what
  // helps, and Retry alone would fail the same way. Said without the advice on that ceiling where
  // it was Evermind's, or lifted since; as before where the source did not say which ceiling it
  // was, as the browser edition never does: its sentence names no other AI to take.
  const thought = !lost && !refused && failure?.kind === "model_only_thought" ? failure : null;
  const liftable = thought && answeringAi && thoughtUnderCeilingOf(thought, answeringAi) ? answeringAi : null;
  const handSet = thought?.ceiling?.mode === "fixed" && typeof thought.ceiling.tokens === "number";
  const thoughtLine = !thought
    ? null
    // Until the AIs are read, the figure the server said, without the button.
    : data.connections && handSet && (liftable || ais === null)
      ? t("chat.unreplied.thoughtFixed", { tokens: thought.ceiling!.tokens! })
      : thought.ceiling
        ? t("chat.unreplied.thought")
        : null;
  // Refused as too long twice: said with the AI's name where the page knows it, and asked again,
  // which sends less now that the server has said how much it reads.
  const tooLong = !lost && !refused && failure?.kind === "model_too_long";
  // A branch that ends on the person's message, whose reply waits for them to ask: a note, as
  // nothing failed, with what asks for it as Retry does.
  const branchEnd = failure?.kind === "branch_end";
  const problem = lost || refused
    ? describeError(lost || refused, t, t("chat.errors.connectionFailed"))
    : tooLong && answeringAi
      ? t("chat.tooLong", { name: answeringAi.name })
      : failure?.kind === "nothing_added"
        ? t("chat.errors.nothingAdded")
        : thoughtLine
          ? thoughtLine
          : failure && !silent && !branchEnd
          ? describeFailure(failure, t)
          : unanswered === true
            ? t("chat.errors.noReply")
            : null;
  const adjusted = Object.keys(conversation.play_overrides ?? {}).length > 0;
  const shown = backdropOf(conversation, character, display);
  // The plate under the text, only where a picture is drawn: with none, nothing changes.
  const veiled = shown.src !== null && shown.strength > 0;
  const drawnMessages = visibleMessages.slice(range.from, range.to);
  // Back to the end, while the window stops short of it, or a reply is being written under the view.
  // Not while the search is open: going from find to find, the person has its own way out, and on a
  // small screen the pill would cover the little of the story left under it, the find with it.
  const pill = !searching && (!atEnd || (underWay && away));
  // Where each message stands in the story, for Delete from here to say how many follow it.
  const placeOf = new Map(messages.map((m, at) => [m.id, at]));
  const leftUnanswered = unansweredMarks(messages);
  const lostLine = chipShown && conversation.model_lost && (
    <div
      data-model-lost
      className="mx-auto mb-2.5 flex max-w-3xl flex-wrap items-center justify-center gap-x-3 gap-y-1 text-center text-xs text-parchment-dim"
    >
      <span className="min-w-0 [overflow-wrap:anywhere]">
        {answeringAi
          ? t("chat.ai.lost", { lost: conversation.model_lost, name: answeringAi.name })
          : t("chat.ai.lostNone", { lost: conversation.model_lost })}
      </span>
      <button type="button" className="btn btn-ghost touch-target !py-1 text-xs" onClick={seeLost}>
        {t("chat.ai.seen")}
      </button>
    </div>
  );
  // The last reply was read by an AI that saw only the end of the story: said over the input, where
  // it is seen, until the next reply. Only for the version shown, and the AI that answers now under
  // the model it was counted for: what another read says nothing of what this one reads.
  // On a short screen with large text, what gives way, in this order: the keyboard's sentence under
  // the input; the line's sentence, down to one whole line of its text, scrolling in its own part
  // with its shade at the foot; then the story's own line (see the story's box). Its button never
  // gives way, the only thing to do about it. Both parts sit in the column itself, so the story
  // yields before the button.
  const truncated = !busy && last?.role === "assistant" ? readOnlyTheEnd(last, answeringAi) : null;
  const truncatedAi = truncated ? answeringAi : null;
  const truncatedLine = truncated && truncatedAi && data.connections && (
    <div data-truncated className="contents">
      <p
        ref={setSentenceNode}
        data-truncated-text
        // At least one line of its text (text-xs: 1rem) under its padding and its border.
        className="scroll-cue min-h-[calc(1.5rem+1px)] shrink-[1000] overflow-y-auto border-t border-ink-700 px-4 pt-2 text-center text-xs text-parchment-dim [overflow-wrap:anywhere]"
      >
        <span className="mx-auto block max-w-3xl">
          {t("chat.truncated.text", { name: truncatedAi.name, read: truncated.read, window: truncated.window })}
        </span>
      </p>
      {/* In a column narrower than any phone's, thinner sides, so that its words stand whole. */}
      <div className="flex shrink-0 justify-center bg-ink-900 px-4 pb-2 pt-1 @max-[240px]/column:px-[8px]">
        <button
          type="button"
          className="btn btn-ghost touch-target max-w-full whitespace-normal !py-1 text-xs @max-[240px]/column:!px-[8px]"
          disabled={shrinking}
          onClick={() => void shrink(truncatedAi, truncated.read)}
        >
          {t("chat.truncated.button")}
        </button>
      </div>
    </div>
  );

  return (
    <div className="flex h-full">
      {/* Under the panel, which covers it below md, out of the keyboard's reach. */}
      {/* The scale of the story's text, here only: the panel and the card beside it keep theirs. A
          container, for the header to make room under 320px, in px like its buttons. */}
      <div
        className="@container/column flex min-w-0 flex-1 flex-col"
        inert={panelOpen && !wide}
        style={{ "--chat-scale": display.text } as React.CSSProperties}
      >
        {/* Its widths in px, which the system's text size leaves alone: under a root of 32px, buttons in
            rem would leave the name nothing. Only the name and the title follow that size. On a phone the
            gaps narrow, for the name to keep its room beside five buttons; under 22rem the display goes
            into the story's menu, and under 320px the portrait goes too (the panel opens the card in
            short then) and the sides narrow. Narrower than the buttons
            alone (a page zoomed to 200 %), those on the right go to a line of their own. Over the story,
            for its menu to open over it, and up behind a phone's status bar. */}
        <header className="relative z-20 flex flex-wrap items-center gap-[12px] border-b border-ink-700 bg-ink-900 px-[16px] pt-[calc(0.75rem+var(--edge-top))] pb-3 pointer-coarse:pt-[calc(13px+var(--edge-top))] pointer-coarse:pb-[13px] md:bg-ink-900/80 md:backdrop-blur @max-[480px]/column:gap-[4px] @max-[480px]/column:px-[12px] @max-[320px]/column:px-[8px]">
          <Link
            to="/chat"
            // Over the header's padding on a touch screen; the title below the name needs 14px beyond it, hence 13px there.
            className={headerSquare}
            aria-label={t("chat.header.backAriaLabel")}
          >
            <ArrowLeft className="size-[20px]" />
          </Link>
          {/* The avatar opens the card in short, as in a messaging app. Not the name too: stacked over
              the title, a second 44px area would take the title's touches. */}
          <button
            onClick={() => setShowCard(true)}
            className="inline-flex size-[44px] shrink-0 items-center justify-center rounded-lg transition-opacity hover:opacity-80 pointer-coarse:-my-1 @max-[320px]/column:hidden"
            aria-label={t("chat.cardSummary.aboutAriaLabel", { name: character.name })}
            title={t("chat.cardSummary.aboutAriaLabel", { name: character.name })}
            aria-haspopup="dialog"
          >
            <Avatar name={character.name} src={smallPortrait(character)} className="size-[36px] text-base" />
          </button>
          {/* Whatever room the buttons leave, and none asked for: a long name never sends them to another line. */}
          <div className="min-w-0 flex-[1_1_0%]">
            {/* While the title is typed on a touch screen, the name leaves it its line: the box is as high
                as a finger needs, and the header no higher for it. */}
            <h1 className={clsx("truncate font-display font-semibold leading-tight", titleDraft !== null && "pointer-coarse:sr-only")}>
              {character.name}
            </h1>
            {titleDraft !== null ? (
              <input
                className="field !w-64 !max-w-full !rounded-md !px-1.5 !py-0 text-xs not-pointer-coarse:!min-h-0 pointer-coarse:-my-1 pointer-coarse:text-[16px]"
                value={titleDraft}
                maxLength={TITLE_MAX}
                autoFocus
                onChange={(e) => setTitleDraft(e.target.value)}
                onBlur={saveTitle}
                onKeyDown={(e) => {
                  // Or the same press would open the title again, focused once it is back.
                  if (e.key === "Enter") {
                    e.preventDefault();
                    saveTitle();
                  }
                  if (e.key === "Escape") setTitleDraft(null);
                }}
              />
            ) : (
              <button
                ref={titleButton}
                className="touch-target block w-full max-w-64 text-left text-xs text-mist transition-colors hover:text-parchment"
                onClick={() => setTitleDraft(conversation.title || "")}
                title={t("chat.header.renameTitle")}
              >
                {/* No wider than its box (w-full above), with the text cut inside: a wider button spreads its
                    area over what is next to it, and one that clips its text clips its touch area too. */}
                <ConversationTitle title={conversation.title || t("chatList.newConversationFallback")} />
              </button>
            )}
          </div>
          <div className="ml-auto flex items-center gap-[12px] @max-[480px]/column:gap-[4px]">
            <button
              ref={displayButton}
              onClick={() => openDisplay(false, () => displayButton.current)}
              className={clsx(headerSquare, DISPLAY_IN_HEADER)}
              aria-label={t("chat.header.displayAriaLabel")}
              title={t("chat.header.displayAriaLabel")}
              aria-haspopup="dialog"
            >
              {/* As wide and tall as the icon of the button beside it. */}
              <span aria-hidden className="block h-[20px] min-w-[20px] font-display text-[16px] leading-[20px]">Aa</span>
            </button>
            {!panelOpen && (
              <button
                ref={panelButton}
                autoFocus={panelByHand}
                onClick={() => {
                  showPanel(true);
                  // Its facts may have been changed on another device since this page counted them.
                  promptChanged();
                }}
                className={clsx(headerSquare, "relative")}
                aria-label={t("chat.header.memorySettingsAriaLabel")}
                // Heard with the button: a button's name is its label alone, and its content is not read.
                aria-describedby={memoryFailed(conversation) ? "memory-mark" : undefined}
                title={memoryFailed(conversation) ? t("memoryMark.label") : undefined}
              >
                <SlidersHorizontal className="size-[20px]" />
                {/* Over the icon's corner, taking no room: the header neither grows nor wraps for it. */}
                {memoryFailed(conversation) && (
                  <span
                    id="memory-mark"
                    role="img"
                    aria-label={t("memoryMark.label")}
                    className="absolute right-[8px] top-[8px] size-[8px] rounded-full bg-blood"
                  />
                )}
              </button>
            )}
            <StoryMenu
              className={headerSquare}
              buttonRef={menuButton}
              onStart={toStart}
              onSearch={() => setSearching(true)}
              onDisplay={() => openDisplay(false, () => menuButton.current)}
            />
          </div>
        </header>
        {searching && (
          <StorySearch messages={visibleMessages} square={headerSquare} onFind={showFound} onClose={closeSearch} />
        )}

        {/* The picture takes the story's box exactly, under the part that scrolls: it stays put while
            the text moves, and follows the column as the keyboard opens or the panel takes a share.
            It starts from a line of its text over its bottom padding: the line over the input, which
            gives way a thousand times faster, leaves it that much until its sentence is down to a
            line of its own; then the story yields. */}
        <div className="relative min-h-0 flex-[1_1_calc(1.8rem*var(--chat-scale,1)+1.5rem)]">
          <Backdrop shown={shown} />
          <div
            ref={storyRef}
            data-story
            onScroll={onScroll}
            className={clsx("absolute inset-0 overflow-y-auto [overflow-anchor:none]", veiled && "over-backdrop")}
            style={veiled ? ({ "--plate": plateAlpha(shown.strength) } as React.CSSProperties) : undefined}
          >
            {/* Room under the last message for the pill, which never covers it. */}
            <div ref={setStoryText} className={clsx("mx-auto max-w-3xl px-4 py-6", pill && "pb-20")}>
              {/* A banner, as a failure below is: readable over a backdrop. */}
              {conversation.incomplete && (
                <p role="status" className="chat-banner mx-1 mb-3 rounded-xl border border-blood/40 px-4 py-3 text-sm text-blood">
                  {t("errors.incomplete")}
                </p>
              )}
              {/* Its words go to a second line rather than past a phone's edge under very large text. */}
              {range.from > 0 && (
                <div className="chat-surface mx-auto mb-2 w-fit max-w-full">
                  <button className="btn btn-ghost block max-w-full whitespace-normal text-xs" onClick={showEarlier}>
                    {t("chat.showEarlier")}
                  </button>
                </div>
              )}
              {drawnMessages.map((message) => (
                <ChatMessage
                  key={message.id}
                  message={message}
                  character={character}
                  persona={persona ?? null}
                  isLast={message.id === last?.id}
                  after={messages.length - 1 - placeOf.get(message.id)!}
                  busy={underWay}
                  counting={counting}
                  replyCost={message.id === last?.id ? replyCost : undefined}
                  redoCost={message.id === last?.id ? redoCost : undefined}
                  replyRef={message.id === last?.id ? replyButton : undefined}
                  onSwipe={(index) => write(() => swipe(message, index),
                    (now) => swiped(message, now.find((m) => m.id === message.id)))}
                  onRegenerate={() => askAgain("regenerate")}
                  onContinue={() => askAgain("continue")}
                  onEdit={(content, index) => write(() => edit(message, content, index))}
                  onDeleteFrom={() => write(() => deleteFrom(message), (now) => {
                    if (!now.some((m) => m.id === message.id)) cut();
                  })}
                  onBranch={() => write(() => branchFrom(message))}
                  // Only the ceiling that cut this version: of the AI that wrote it, as it was then.
                  onLetEvermind={message.id === last?.id && answeringAi && cutAtCeilingOf(message, answeringAi)
                    ? () => letEvermind(answeringAi)
                    : undefined}
                  onLetEvermindRetry={message.id === last?.id && answeringAi && cutAtCeilingOf(message, answeringAi)
                    ? () => liftAndRetry(answeringAi, () => ask({ mode: "regenerate" }))
                    : undefined}
                  unanswered={leftUnanswered.has(message.id)}
                  fadeIn={message.id !== written}
                  found={message.id === lit?.id}
                  // Not once this conversation already asks for long replies.
                  onLongHere={message.id === last?.id && conversation.play_overrides?.reply_length !== "long"
                    ? longHere
                    : undefined}
                />
              ))}

              {/* A window that stops short of the end: what follows it, a hundred at a time. What is at the
                  story's end (the reply being written, why one failed) is drawn only with the end. */}
              {!atEnd && (
                <div className="chat-surface mx-auto mt-2 w-fit max-w-full">
                  <button className="btn btn-ghost block max-w-full whitespace-normal text-xs" onClick={showLater}>
                    {t("chat.showLater")}
                  </button>
                </div>
              )}

              {underWay && atEnd && (
                <StreamBubble
                  text={text} base={messages.find((m) => m.id === writing)?.content ?? ""} character={character}
                  arriving={!lost} thinking={thinking} since={since ?? preparing} onGrow={followBottom}
                />
              )}

              {silent && atEnd && (
                <div className="chat-surface mx-1 my-3">
                  <ModelSilent onRetry={retry} hosted={failure?.local === false} />
                </div>
              )}

              {/* The sentence takes the width; the button goes under it when both do not fit side by side. Its sides are layout,
                  not text: in pixels at most, they leave its words the room they need at the largest text. */}
              {problem && atEnd && (
                <div className="chat-banner mx-1 my-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-xl border border-blood/40 px-4 py-3">
                  <p role="alert" className="min-w-0 flex-[1_1_12rem] text-sm text-blood">{problem}</p>
                  {!busy && !lost && !refused && liftable && (
                    <button
                      className="btn btn-ghost max-w-full shrink-0 whitespace-normal !px-[min(1.1rem,17.6px)] !py-1.5 text-xs"
                      disabled={lifting || counting}
                      onClick={() => void liftAndRetry(liftable, retry)}
                    >
                      {lifting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                      {t("chat.unreplied.letEvermindRetry")}
                    </button>
                  )}
                  {/* What can be done until the person has more, or for a model that thinks for too long. Not where
                      nothing is lighter. */}
                  {(spentOut || neverEnds) && !lost && !refused && !(conversation.play_style === "light" && !adjusted) && (
                    <button className="btn btn-ghost max-w-full shrink-0 whitespace-normal !px-[min(1.1rem,17.6px)] !py-1.5 text-xs" onClick={openWaySheet}>
                      {t("anna.lighter")}
                    </button>
                  )}
                  {/* Under a ceiling typed by hand that still holds, Retry would fail the same way. */}
                  {!busy && !lost && !refused && !liftable && !neverEnds && (
                    <button className="btn btn-ghost max-w-full shrink-0 whitespace-normal !px-[min(1.1rem,17.6px)] !py-1.5 text-xs" disabled={lifting || counting} onClick={retry}>
                      {t(tooLong ? "chat.truncated.button" : "chat.errors.retryButton")}
                    </button>
                  )}
                </div>
              )}
              {branchEnd && !problem && atEnd && (
                <div
                  data-branch-end
                  className="chat-surface mx-1 my-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-xl border border-ink-700 px-4 py-3"
                >
                  <p role="status" className="min-w-0 flex-[1_1_12rem] text-sm text-parchment-dim">{describeFailure(failure, t)}</p>
                  <button className="btn btn-ghost max-w-full shrink-0 whitespace-normal !py-1.5 text-xs" disabled={counting} onClick={retry}>
                    {t("chat.branchEnd.ask")}
                  </button>
                </div>
              )}
            </div>
          </div>
          {/* Over the story's foot, out of its scrolling. A reply being written below where the person
              reads, asked for on another device say, moves nothing: the pill says it with its wheel.
              Centred by its margins, not by a shift from the middle, which would leave it half the
              story's width and fold its words over three lines under very large text. */}
          {pill && (
            <button
              className="btn btn-ghost absolute inset-x-0 bottom-3 z-10 mx-auto w-fit max-w-[calc(100%-2rem)] whitespace-normal rounded-full bg-ink-900 !px-3 !py-1.5 text-xs shadow-card hover:bg-ink-800"
              onClick={toEnd}
            >
              {underWay && <Loader2 className="size-[14px] shrink-0 animate-spin" aria-hidden />}
              {t("chat.toEnd")}
            </button>
          )}
        </div>

        {/* The page's one status line, which says the toasts too: each part is heard as it changes. */}
        <p role="status" aria-atomic="false" className="sr-only">
          {(heard.said || preparing !== null) && t(`chat.stream.${heard.said && preparing === null ? heard.said : "preparing"}`, { name: character.name })}
          {heard.cut && ` ${heard.cut}`}
          {busy && stopping && ` ${t("chat.input.stoppingTitle")}`}
          {update && ` ${updateSaid(update, locale, t)}`}
          {toastHeard}
        </p>
        {/* Out of the scrolling: what failed may be far above, or in the header. */}
        {writeError && (
          <p role="alert" className="border-t border-ink-700 bg-ink-900 px-4 py-2 text-center text-sm text-blood">
            {describeError(writeError.error, t)}
          </p>
        )}
        {truncatedLine}
        <ChatInput
          conversationId={conversation.id}
          onSend={sendMessage}
          onTyped={typed}
          onStop={stop}
          stopping={stopping}
          busy={busy && !lost}
          waits={counting || preparing !== null}
          agree={data.energy && ((to, typed, waits) => allowed((now) => (to === "pen" ? penWith : replyInAll)(now, typed), waits))}
          costId={costId}
          characterName={character.name}
          stopRef={stopButton}
          say={toast}
          onPenned={() => {
            setCostUnsaid((n) => n + 1);
            // It may have taught what its model takes, even where it wrote nothing.
            promptChanged();
          }}
          above={<>{toastNode}{lostLine}</>}
          status={(typed, penSince) => (
            // On a touch screen the chips take the place of the keyboard's sentence. It steps aside while
            // the line over the input is said, where there is no room for both and a line of the story.
            <ChatStatusRow
              keyboardHint={hasKeyboard() ? t("chat.input.hintDefault") : null}
              hintAside={Boolean(truncatedLine) && hintAside}
              full={data.energy !== undefined}
            >
              {data.connections && (chipShown
                ? <AiChip ai={answeringAi} onOpen={() => (answeringAi ? openAiSheet() : setAddingAi(true))} />
                : aisUnread && <AiUnread onRetry={readAis} />)}
              <WayChip
                current={glance}
                playStyle={conversation.play_style}
                playOverrides={conversation.play_overrides}
                // The platform of the browser edition does not say how much its model reads at once.
                capacityTold={answeringAi ? sizeTold(answeringAi) : data.connections !== undefined}
                onOpen={openWaySheet}
              />
              {data.energy && <EnergyLine id={costId} ahead={energy} before={lastSaid} text={typed} update={update} penSince={penSince} left={left} />}
            </ChatStatusRow>
          )}
        />
      </div>

      {panelOpen && (
        <ChatSidePanel
          conversation={conversation}
          backdrop={backdrop}
          persona={persona}
          personas={personas}
          personasFailure={personasFailure}
          onReadPersonas={readPersonas}
          busy={underWay}
          storyCuts={storyCuts}
          spent={spent}
          costUnsaid={costUnsaid}
          energy={data.energy && energy}
          energyBefore={lastSaid}
          counting={counting}
          agree={data.energy && ((to) => allowed((now) => now[to]))}
          changing={changing}
          onPromptChange={promptChanged}
          sentFacts={sentFacts}
          takeFocus={panelByHand}
          onClose={() => showPanel(false)}
          onConversationChange={(patch) => {
            if ("summary" in patch) summaries.current += 1;
            setConversation((c) => (c ? { ...c, ...patch } : c));
            // What the AI reads changes with the persona: its description is in it.
            if ("persona_id" in patch) outlookChanged();
          }}
          onShowCard={() => {
            setPanelByHand(false);
            setPanelOpen(false);
            setShowCard(true);
          }}
          onOpenDisplay={(focus) => {
            // Over the conversation, it would hide what is being judged.
            if (!wide) {
              setPanelByHand(false);
              setPanelOpen(false);
            }
            // Beside the conversation the panel stays, and the focus goes back to it by itself.
            openDisplay(focus === "strength", () => panelButton.current);
          }}
        />
      )}
      {displaySheet && (
        <Sheet
          title={t("display.title")}
          hint={t("display.sheetHint")}
          seeThrough
          alert={backdrop.failed !== null ? describeError(backdrop.failed, t) : null}
          returnTo={displaySheet.returnTo}
          onClose={() => setDisplaySheet(null)}
        >
          <DisplayControls
            where="conversation"
            conversation={conversation}
            backdrop={backdrop}
            focusStrength={displaySheet.focusStrength}
          />
        </Sheet>
      )}
      {aiSheet && ais && (
        <AiSheet
          conversation={conversation}
          ais={ais}
          outlook={whole}
          // Read again after a turn, the figures it holds stay drawn meanwhile.
          waiting={wholeReading && whole === null}
          onPick={switched}
          onGone={aiGone}
          onAddOther={() => {
            closeAiSheet();
            setAddingAi(true);
          }}
          onClose={closeAiSheet}
          onCapLifted={(saved) => {
            tookAi(saved);
            // Closed, so that the line saying it is read: on a phone the sheet covers it.
            closeAiSheet();
            toast(t("ai.notice.capLifted", { name: saved.name }));
          }}
        />
      )}
      {waySheet && (
        <WaySheet
          conversation={conversation}
          // Until the whole outlook comes, the reading the chip holds, the rows on their way; with
          // neither, the sheet opens all the same, as the touch asked.
          outlook={whole ?? (glance && { current: glance, models: [], ways: [] })}
          ais={data.connections ? ais : null}
          changing={changing}
          onPicked={playing}
          onClose={closeWaySheet}
          onLetEvermind={(ai) => {
            // Closed, so that the line saying it is read: on a phone the sheet covers it.
            closeWaySheet();
            void letEvermind(ai);
          }}
        />
      )}
      {addingAi && (
        <AddAiFlow
          origin={{ from: "conversation", conversationId: conversation.id }}
          onAdded={(result) => {
            changeAis((now) => [...(now ?? []).filter((ai) => !result.models.some((made) => made.id === ai.id)), ...result.models]);
            setAddingAi(false);
            const chosen = result.models.find((ai) => ai.id === result.conversation?.model_id) ?? result.models.at(-1);
            if (chosen) switched(chosen);
          }}
          onClose={() => setAddingAi(false)}
        />
      )}
      {showCard && (
        <CardSummary character={character} persona={persona} onClose={() => setShowCard(false)} />
      )}
    </div>
  );
}
