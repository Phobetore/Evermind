import { WITH_ACTION_MS } from "@/components/chat/ChatToast";
import { InItsRoom } from "@/components/chat/InItsRoom";
import type { ConversationBackdrop } from "@/components/chat/useConversationBackdrop";
import { SpentLine } from "@/components/spending/SpentLine";
import { Avatar } from "@/components/ui/Avatar";
import { CLEAR_OF_IT, ClearSearch } from "@/components/ui/ClearSearch";
import { LoadFailure } from "@/components/ui/LoadFailure";
import { PlainText } from "@/components/ui/PlainText";
import { data, DataError } from "@/data";
import { fold, speakingName } from "@/engine";
import { useI18n } from "@/i18n/I18nProvider";
import { describeConsolidation, describeExtraction, inListOrder } from "@/lib/consolidation";
import { backdropOf, useDisplay } from "@/lib/display";
import { energyNumber, energyText } from "@/lib/energy";
import { describeError, describeFailure, isUnanswered } from "@/lib/errors";
import { nameRead } from "@/lib/persona";
import { usePlaceholderRoom } from "@/lib/placeholderRoom";
import { cardText, isolated, smallPortrait } from "@/lib/utils";
import type { Backdrop, Conversation, EnergyAhead, Memory, Persona, SpentTotal } from "@/types";
import { clsx } from "clsx";
import { BrainCircuit, Image as ImageIcon, Layers, Loader2, Megaphone, Pin, Plus, RotateCcw, SlidersHorizontal, Type, X } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type SetStateAction } from "react";
import { Link } from "react-router";

type Where = "directive" | "summary" | "memory";
type Operation = NonNullable<Conversation["memory_operation"]>;

/** The operation a read of the conversation says is under way, or null; a server that says one
 *  runs but not which is taken to run the automatic pass. */
const runningOperation = (read: Pick<Conversation, "memory_running" | "memory_operation">): Operation | null =>
  read.memory_running ? (read.memory_operation ?? "pass") : null;

/** Past this many facts one is hard to find by eye, on a phone most of all: a field finds it. */
const FACTS_SEARCHED_PAST = 20;

export function ChatSidePanel({
  conversation,
  backdrop,
  persona,
  personas = null,
  personasFailure = null,
  onReadPersonas = () => {},
  busy = false,
  storyCuts = 0,
  spent = null,
  costUnsaid = 0,
  energy,
  energyBefore = null,
  counting = false,
  agree,
  changing = (change) => change(),
  onPromptChange,
  sentFacts = null,
  takeFocus = false,
  onClose,
  onConversationChange,
  onOpenDisplay,
  onShowCard,
}: {
  conversation: Conversation;
  /** The conversation's backdrop, as the page holds it: a choice made here goes through it. */
  backdrop: ConversationBackdrop;
  /** The persona the conversation is played as, found as the server finds it; null: none;
   *  undefined: not known yet. */
  persona: Persona | null | undefined;
  /** Every persona, to play as another; null until they come. */
  personas?: Persona[] | null;
  /** The last read of them failed. */
  personasFailure?: { error: unknown } | null;
  /** Reads them again: one may have been made or removed elsewhere. */
  onReadPersonas?: () => void;
  /** A reply is being written: the persona it is written for stays until it ends. */
  busy?: boolean;
  /** Changes when the server takes the memory back, with a cut or a reply written over. */
  storyCuts?: number;
  /** What the conversation has cost, as the last turn's end said it: the line follows it while the
   *  panel is open, and reads its own as it opens. */
  spent?: SpentTotal | null;
  /** Changes at each end of a turn that did not say it: the line is read again. */
  costUnsaid?: number;
  /** What each action of the conversation takes of the person's Energy; null until it is known, absent from an
   *  edition that says nothing of it. */
  energy?: EnergyAhead | null;
  /** What was last said of it, whose room is kept while it is worked out again. */
  energyBefore?: EnergyAhead | null;
  /** That is still being worked out: nothing here asks a model meanwhile. */
  counting?: boolean;
  /** Whether the person agrees to what this takes of their Energy, asked before anything is. Absent, nothing is asked. */
  agree?: (to: "remember" | "condense") => Promise<boolean>;
  /** Makes a change of what the next actions read, for the page to know that it is on its way: once it is kept it is told by
   *  `onPromptChange`, or `onConversationChange` for another persona. */
  changing?: <T>(change: () => Promise<T>) => Promise<T>;
  /** What the next actions read, or take, was changed here: by the facts, the summary or the directive, or by what was asked
   *  of the memory, whatever came of it. */
  onPromptChange?: () => void;
  /** The facts the last reply was sent with, by their ids; null when it does not say. */
  sentFacts?: readonly string[] | null;
  /** Opened by hand: the focus starts on its close button. */
  takeFocus?: boolean;
  onClose: () => void;
  onConversationChange: (patch: Partial<Conversation>) => void;
  /** Opens the Display sheet; "strength": with the focus on the strength slider. */
  onOpenDisplay: (focus?: "strength") => void;
  /** Closes the panel and opens the card in short, whose header button a screen under 320px hides. */
  onShowCard: () => void;
}) {
  const { t, locale } = useI18n();
  const character = conversation.character!;
  // null unless typing: the box shows what the conversation holds. `over` is what it was typed over.
  const [summaryDraft, setSummaryDraft] = useState<{ text: string; over: string } | null>(null);
  const [directiveDraft, setDirectiveDraft] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  // A save soon after another says its own note for its whole time: the first one's end is called off.
  const noteEnd = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(noteEnd.current), []);
  const [errors, setErrors] = useState<Partial<Record<Where, string>>>({});
  const [memories, setFacts] = useState<Memory[]>([]);
  // What the person forgot, where the source keeps it to give back: none, where it does not.
  const [forgotten, setForgottenFacts] = useState<Memory[]>([]);
  const keepsForgotten = !!(data.memories.forgotten && data.memories.restore);
  // Each read of the facts, and each change made here, outdates the reads sent before it.
  const listed = useRef(0);
  const setMemories = (change: SetStateAction<Memory[]>) => {
    listed.current++;
    setFacts(change);
    onPromptChange?.();
  };
  const setForgotten = (change: SetStateAction<Memory[]>) => {
    listed.current++;
    setForgottenFacts(change);
  };
  const readFacts = useCallback(() => {
    const sent = ++listed.current;
    data.memories
      .list(conversation.id)
      .then((facts) => sent === listed.current && setFacts(facts))
      .catch(() => {});
    data.memories
      .forgotten?.(conversation.id)
      .then((facts) => sent === listed.current && setForgottenFacts(facts))
      .catch(() => {});
  }, [conversation.id]);
  // The fact being corrected, and what is typed in it.
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  // The fact the memory corrected whose earlier words are shown.
  const [before, setBefore] = useState<string | null>(null);
  // What is said under a fact just made the person's, until another is said or its time is up.
  const [madeTheirs, setMadeTheirs] = useState<string | null>(null);
  // A fact forgotten, with a way back where it was in the list for as long as a line with a button
  // stays over the story; or one added by hand, said under the box it was typed in.
  // `before`: the fact it was shown above, if any; `next`: the one it stood above among them all.
  const [told, setTold] = useState<
    { forgot: Memory; before: string | null; next: string | null } | { added: string } | null
  >(null);
  // A fact added by hand, drawn out for a moment where it went in the list.
  const [justAdded, setJustAdded] = useState<string | null>(null);
  // The line under the box: a browser brings only the box into view, and on a phone the line and
  // its way to the fact would stay under the screen's edge, or the keyboard.
  const toldLine = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (told && "added" in told) toldLine.current?.scrollIntoView({ block: "nearest" });
  }, [told]);
  const [onlySent, setOnlySent] = useState(false);
  const [showForgotten, setShowForgotten] = useState(false);
  const factEnds = useRef<Partial<Record<"theirs" | "told" | "added", ReturnType<typeof setTimeout>>>>({});
  useEffect(() => () => Object.values(factEnds.current).forEach(clearTimeout), []);
  /** Shows a word about the facts for its time, a new one in its place taking all of its own. */
  const sayFor = (which: "theirs" | "told" | "added", ms: number, end: () => void) => {
    clearTimeout(factEnds.current[which]);
    factEnds.current[which] = setTimeout(end, ms);
  };
  const factButtons = useRef(new Map<string, HTMLButtonElement>());
  const factRows = useRef(new Map<string, HTMLDivElement>());
  // The fact the focus goes back to once its box has gone.
  const refocus = useRef<string | null>(null);
  useEffect(() => {
    if (refocus.current === null || editing) return;
    factButtons.current.get(refocus.current)?.focus();
    refocus.current = null;
  });
  // The box a fact is corrected in opens with the caret at the end, where a correction most often adds.
  const editor = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const box = editor.current;
    box?.setSelectionRange(box.value.length, box.value.length);
  }, [editing?.id]);
  const sent = useMemo(() => (sentFacts ? new Set(sentFacts) : null), [sentFacts]);
  const sentCount = sent ? memories.filter((m) => sent.has(m.id)).length : 0;
  // What the field over a long list holds, folded as a search of the cards is: "eloise" finds
  // "Éloïse". Once come, it stays while the panel is open: gone as the facts drop to 20, it would
  // take the focus from the one typing in it, and pull the list up under a finger.
  const [factSearch, setFactSearch] = useState("");
  const [searchCame, setSearchCame] = useState(false);
  const searchable = searchCame || memories.length > FACTS_SEARCHED_PAST;
  if (searchable && !searchCame) setSearchCame(true);
  const sought = fold(factSearch).trim();
  /** Whether the field lets this fact through. */
  const holds = (fact: Memory) => !sought || fold(fact.content).includes(sought);
  const listedFacts = memories.filter((m) => (!sent || !onlySent || sent.has(m.id)) && holds(m));
  // Said only when no fact holds the words: when the choice of the sent hides those that do, its
  // pressed chip is what says so.
  const noneHolds = !!sought && !memories.some(holds);
  // The fact just forgotten keeps its place in the list for its way back: on a phone the end of a
  // long list is screens away from the fact touched.
  const forgotHere = told && "forgot" in told ? told : null;
  const rows: (Memory & { gone?: true })[] = listedFacts.filter((m) => m.id !== forgotHere?.forgot.id);
  if (forgotHere) {
    const at = rows.findIndex((m) => m.id === forgotHere.before);
    rows.splice(at < 0 ? rows.length : at, 0, { ...forgotHere.forgot, gone: true });
  }
  const madeTheirsId = useId();
  const [newFact, setNewFact] = useState("");
  const [memorizing, setMemorizing] = useState(false);
  const [memoryNote, setMemoryNote] = useState<string | null>(null);
  const [consolidating, setConsolidating] = useState(false);
  // An operation on the memory under way that this page did not ask for: asked from a page since
  // left, or from another device. It is shown as if asked from here, and followed to its end.
  const [elsewhere, setElsewhere] = useState<Operation | null>(() => runningOperation(conversation));
  // A Remember or a Condense that got no answer, or met a pass under way, and what was said of it;
  // or, with no line, an operation found running. Read again until none runs.
  const [unsettled, setUnsettled] = useState<{ line: string | null; unanswered: boolean } | null>(() =>
    conversation.memory_running ? { line: null, unanswered: false } : null,
  );
  // Whether this page is asking for one itself, for the reads that would take it for another's.
  const asking = useRef(false);
  const remembering = memorizing || elsewhere === "extract" || elsewhere === "pass";
  const condensing = consolidating || elsewhere === "consolidate";
  // Each end of an operation on the memory the panel shows: it called the AI, and no turn's end
  // says what that cost, so the line of what was spent reads it again.
  const [memoryEnds, setMemoryEnds] = useState(0);
  const memoryBusy = remembering || condensing;
  const wasBusy = useRef(memoryBusy);
  useEffect(() => {
    if (wasBusy.current && !memoryBusy) setMemoryEnds((n) => n + 1);
    wasBusy.current = memoryBusy;
  }, [memoryBusy]);
  const summary = summaryDraft?.text ?? conversation.summary;
  const directive = directiveDraft ?? conversation.author_note ?? "";
  const wallpaperInput = useRef<HTMLInputElement>(null);
  // The boxes are named by their titles: their placeholders are examples, not names.
  const directiveTitle = useId();
  const summaryTitle = useId();
  const summaryHelp = useId();
  // The line of what the two buttons take describes them to who cannot see it, after what each does, which its title says
  // only to a button that nothing else describes.
  const costId = useId();
  const described = (does: "extract" | "consolidate") => (energy === undefined ? undefined : `${costId}-${does} ${costId}`);
  // Under very large text a phone's box cuts what it says it is for, and nothing scrolls that.
  const directiveRoom = usePlaceholderRoom(t("chat.panel.directive.placeholder"));
  const summaryRoom = usePlaceholderRoom(t("chat.panel.summary.placeholder"));
  const addRoom = usePlaceholderRoom(t("chat.panel.facts.addPlaceholder"));
  // The backdrop being asked for, until the server answers: one at a time, so that a second touch
  // while the Wi-Fi wakes up sends nothing.
  const [pending, setPending] = useState<Backdrop | null>(null);
  const [wallpaperError, setWallpaperError] = useState<string | null>(null);
  const display = useDisplay();
  const shown = backdropOf(conversation, character, display);
  const choicesId = useId();
  // Another persona asked for, until the server answers; then what that changed, or why it was
  // refused: one line, so that the two never stand together.
  const [choosingPersona, setChoosingPersona] = useState(false);
  const [personaSaid, setPersonaSaid] = useState<"changed" | { refused: string } | null>(null);

  /** The server's answer, all of it: sending or removing a picture changes the choice and its strength too. */
  const tookBackdrop = (c: Conversation) => onConversationChange({
    wallpaper_url: c.wallpaper_url,
    wallpaper_opacity: c.wallpaper_opacity,
    backdrop: c.backdrop,
    backdrop_strength: c.backdrop_strength,
  });

  async function wallpaperWrite(asked: Backdrop, change: () => Promise<Conversation>) {
    setPending(asked);
    setWallpaperError(null);
    try {
      tookBackdrop(await change());
    } catch (e) {
      setWallpaperError(describeError(e, t, t("chat.wallpaper.failed")));
    }
    setPending(null);
  }

  function pickWallpaper(file: File | undefined) {
    if (file) void wallpaperWrite("image", () => data.conversations.setWallpaper(conversation.id, file));
  }

  function clearWallpaper() {
    void wallpaperWrite("auto", () => data.conversations.clearWallpaper(conversation.id));
  }

  async function chooseBackdrop(choice: Backdrop) {
    if (pending || choice === conversation.backdrop) return;
    // Another picture with none kept: its file is asked for, and sending it makes the choice.
    if (choice === "image" && !conversation.wallpaper_url) {
      wallpaperInput.current?.click();
      return;
    }
    setPending(choice);
    setWallpaperError(null);
    const failed = await backdrop.choose(choice);
    setPending(null);
    if (failed) setWallpaperError(describeError(failed, t, t("chat.wallpaper.failed")));
  }

  useEffect(() => {
    readFacts();
  }, [readFacts, storyCuts]);

  // Read again on opening, after a cut and on return: a pass writes the summary on its own.
  const latest = useRef({ conversation, onConversationChange });
  useEffect(() => {
    latest.current = { conversation, onConversationChange };
  });
  // A field this panel writes keeps the number of the last read sent, whose answer may be older.
  const reads = useRef(0);
  const written = useRef<Partial<Record<keyof Conversation, number>>>({});
  // The read waited for, which one sent after it, or the panel going, gives up on.
  const reading = useRef<AbortController | null>(null);
  function write(patch: Partial<Conversation>) {
    for (const key of Object.keys(patch)) written.current[key as keyof Conversation] = reads.current;
    onConversationChange(patch);
  }
  /** Its answer, or null if none came. */
  const read = useCallback(() => {
    const sent = ++reads.current;
    reading.current?.abort();
    reading.current = new AbortController();
    return data.conversations
      .withoutMessages(conversation.id, { signal: reading.current.signal, within: data.patience })
      .then((answer) => {
        if (sent !== reads.current) return answer; // a later read knows more
        const shown = latest.current.conversation;
        const patch: Partial<Conversation> = {};
        for (const key of ["summary", "author_note", "memory_error"] as const) {
          const value = answer[key] ?? null;
          if ((written.current[key] ?? 0) < sent && JSON.stringify(value) !== JSON.stringify(shown[key] ?? null))
            Object.assign(patch, { [key]: value });
        }
        // A patch re-renders the whole story, so it is made only for a change.
        if (Object.keys(patch).length) latest.current.onConversationChange(patch);
        return answer;
      })
      .catch(() => null);
  }, [conversation.id]);
  /** An operation the server is running that this page did not ask for is followed like its own. */
  const follow = useCallback((answer: Conversation | null) => {
    if (!answer?.memory_running || asking.current) return;
    setElsewhere(runningOperation(answer));
    setUnsettled((now) => now ?? { line: null, unanswered: false });
  }, []);
  useEffect(() => {
    // A phone waking fires both events, and they make one read.
    let waking: ReturnType<typeof setTimeout> | undefined;
    const wake = () => {
      if (document.visibilityState !== "visible") return;
      clearTimeout(waking);
      waking = setTimeout(() => {
        read().then(follow);
        readFacts();
      }, 100);
    };
    read().then(follow);
    window.addEventListener("focus", wake);
    window.addEventListener("online", wake);
    document.addEventListener("visibilitychange", wake);
    return () => {
      clearTimeout(waking);
      reading.current?.abort();
      window.removeEventListener("focus", wake);
      window.removeEventListener("online", wake);
      document.removeEventListener("visibilitychange", wake);
    };
  }, [read, readFacts, follow, storyCuts]);

  // Read until the server answers and runs no pass: what it holds then is shown, and what was said goes.
  useEffect(() => {
    if (!unsettled) return;
    let next: ReturnType<typeof setTimeout> | undefined;
    let gone = false;
    const unsay = () =>
      setErrors((said) => (said.memory === unsettled.line ? { ...said, memory: undefined } : said));
    const look = async () => {
      const answer = await read();
      if (gone) return;
      if (answer) setElsewhere(runningOperation(answer));
      if (answer && unsettled.unanswered) unsay();
      if (answer && !answer.memory_running) {
        unsay();
        readFacts();
        setUnsettled(null);
      } else next = setTimeout(look, 2000);
    };
    void look();
    return () => {
      gone = true;
      clearTimeout(next);
    };
  }, [unsettled, read, readFacts]);

  // A pass of its own that failed is told here until one succeeds.
  const failed = conversation.memory_error;
  // A Condense failed is named, since its retry is a Condense and the line would read as a pass's.
  const failedCondense = failed?.operation === "consolidate";
  const memoryError =
    errors.memory ??
    (failed
      ? (failedCondense ? `${t("chat.panel.facts.consolidateError")}: ` : "") +
        describeFailure({ kind: failed.kind, message: failed.error, reason: failed.reason, resource: "memory" }, t)
      : null);

  // What each button takes, in words; while it is worked out again, those last said, for the room they took.
  const said = energy ?? energyBefore;
  const costs = said && t("anna.cost.panel", {
    remember: energyNumber(said.remember?.likely ?? 0, locale), condense: energyNumber(said.condense?.likely ?? 0, locale),
  });
  // Asking again for what failed: its button may be far under the line of the other two.
  const again = said && t("anna.cost.one", { amount: energyText((failedCondense ? said.condense : said.remember)?.likely ?? 0, locale, t) });

  const fail = (where: Where, text: string | null) =>
    setErrors((prev) => ({ ...prev, [where]: text ?? undefined }));

  async function saveDirective() {
    if (directiveDraft === null) return;
    const value = directiveDraft.trim();
    fail("directive", null);
    if (value !== (conversation.author_note ?? "")) {
      try {
        await changing(() => data.conversations.update(conversation.id, { author_note: value }));
      } catch (e) {
        fail("directive", describeError(e, t));
        return;
      }
      write({ author_note: value });
      onPromptChange?.();
    }
    setDirectiveDraft(null);
  }

  /** A Remember clears a failed pass and a Condense its own failure, but neither the other's: the
   *  server's word is read for what is still failing. */
  function succeeded(operation: Operation) {
    const kept = latest.current.conversation.memory_error;
    if (kept && (kept.operation === "consolidate") === (operation === "consolidate")) write({ memory_error: null });
    void read();
  }

  async function memorizeNow() {
    if (agree && !(await agree("remember"))) return;
    asking.current = true;
    setElsewhere(null);
    setMemorizing(true);
    setMemoryNote(null);
    setUnsettled(null);
    fail("memory", null);
    try {
      const result = await data.memories.extract(conversation.id);
      setMemories(result.memories);
      succeeded("extract");
      // What is being typed stays in the box, still typed over the summary from before.
      if (result.summary) write({ summary: result.summary });
      setMemoryNote(describeExtraction(result, t, conversation.summary));
      setTimeout(() => setMemoryNote(null), 4000);
    } catch (e) {
      failedMemory(e, t("chat.panel.facts.extractError"), true);
      // What its model showed of itself counts for the next.
      onPromptChange?.();
    }
    setMemorizing(false);
    asking.current = false;
  }

  async function consolidateMemory() {
    if (agree && !(await agree("condense"))) return;
    asking.current = true;
    setElsewhere(null);
    setConsolidating(true);
    setMemoryNote(null);
    setUnsettled(null);
    fail("memory", null);
    try {
      const result = await data.memories.consolidate(conversation.id);
      setMemories(result.memories);
      succeeded("consolidate");
      setMemoryNote(describeConsolidation(result, t));
      setTimeout(() => setMemoryNote(null), 5000);
    } catch (e) {
      failedMemory(e, t("chat.panel.facts.consolidateError"), true);
      onPromptChange?.();
    }
    setConsolidating(false);
    asking.current = false;
  }

  async function addFact() {
    const content = newFact.trim();
    if (!content) return;
    fail("memory", null);
    try {
      const saved = await changing(() => data.memories.create(conversation.id, { content, is_pinned: true }));
      // The model's fact of the same words, if it had one, is theirs now. It goes where the server
      // lists it, which may be far up a long list: drawn out there, while the box stays in view for
      // the next, and the line under it offers to go and see it.
      setMemories((prev) => inListOrder([saved, ...prev.filter((m) => m.id !== saved.id)]));
      setForgotten((prev) => prev.filter((m) => m.id !== saved.id));
      setNewFact("");
      setOnlySent(false);
      showing(saved);
      drawOut(saved.id);
      setTold({ added: saved.id });
      sayFor("told", WITH_ACTION_MS, () => setTold(null));
    } catch (e) {
      failedMemory(e, t("chat.panel.facts.addError"));
    }
  }

  function drawOut(id: string) {
    setJustAdded(id);
    sayFor("added", 1600, () => setJustAdded(null));
  }

  /** A fact added, put back or corrected here is seen: the field is emptied if it would hide it. */
  function showing(fact: Memory) {
    if (!holds(fact)) setFactSearch("");
  }

  /** The fact just added, gone to see: brought into view and given the focus. */
  function showAdded(id: string) {
    factRows.current.get(id)?.scrollIntoView({ block: "center" });
    factButtons.current.get(id)?.focus({ preventScroll: true });
    drawOut(id);
  }

  // A pass, a merge or a cut in the story may have changed the facts meanwhile.
  function failedMemory(error: unknown, fallback?: string, aPass = false) {
    const line = describeError(error, t, fallback);
    fail("memory", line);
    readFacts();
    // One that got no answer, or met another, may change the memory yet.
    const unanswered = isUnanswered(error);
    if (aPass && (unanswered || (error instanceof DataError && error.kind === "memory_busy"))) {
      setUnsettled({ line, unanswered });
    }
  }

  async function togglePin(memory: Memory) {
    fail("memory", null);
    try {
      const updated = await changing(() => data.memories.update(memory.id, { is_pinned: !memory.is_pinned }));
      setMemories((prev) => prev.map((m) => (m.id === memory.id ? updated : m)));
    } catch (e) {
      failedMemory(e);
    }
  }

  async function removeFact(memory: Memory) {
    fail("memory", null);
    try {
      await changing(() => data.memories.remove(memory.id));
      setMemories((prev) => prev.filter((m) => m.id !== memory.id));
      if (editing?.id === memory.id) setEditing(null);
      // Where the source keeps it, it can be had back: at once, and from the forgotten after.
      if (!keepsForgotten) return;
      const forgot = { ...memory, forgotten_at: new Date().toISOString() };
      setForgotten((prev) => [forgot, ...prev.filter((m) => m.id !== memory.id)]);
      const after = (list: Memory[]) => list[list.findIndex((m) => m.id === memory.id) + 1]?.id ?? null;
      setTold({ forgot, before: after(listedFacts), next: after(memories) });
      sayFor("told", WITH_ACTION_MS, () => setTold(null));
    } catch (e) {
      failedMemory(e);
    }
  }

  /** A forgotten fact given back: the server may give back another that says it meanwhile. */
  async function restoreFact(memory: Memory) {
    fail("memory", null);
    const undone = forgotHere?.forgot.id === memory.id ? forgotHere : null;
    setTold((now) => (now && "forgot" in now && now.forgot.id === memory.id ? null : now));
    try {
      const back = await changing(() => data.memories.restore!(memory.id));
      // The server tells apart the facts of the same turn and second, which a pass writes several
      // of, by an order the page lacks. Undone where it stood, the fact goes back between the same
      // facts; put back from the forgotten, it goes where the server lists it.
      const inPlace = undone !== null && back.id === memory.id;
      const listedNow = inPlace ? null : await data.memories.list(conversation.id).catch(() => null);
      setMemories((prev) => {
        if (listedNow) return listedNow;
        const others = prev.filter((m) => m.id !== back.id);
        const at = undone && inPlace
          ? (undone.next === null ? others.length : others.findIndex((m) => m.id === undone.next))
          : -1;
        if (at < 0) return inListOrder([back, ...others]);
        return [...others.slice(0, at), back, ...others.slice(at)];
      });
      // Its way back has gone from under the finger: the focus goes to the fact, not the page.
      refocus.current = back.id;
      setForgotten((prev) => prev.filter((m) => m.id !== memory.id));
      setOnlySent(false);
      showing(back);
    } catch (e) {
      failedMemory(e);
    }
  }

  function startEditing(memory: Memory) {
    setEditing({ id: memory.id, text: memory.content });
    setBefore(null);
  }

  function stopEditing() {
    if (!editing) return;
    refocus.current = editing.id;
    setEditing(null);
  }

  /** New words for a fact, the person's or what it said before the memory corrected it: from
   *  then on it is theirs, which no pass changes. */
  async function rewriteFact(memory: Memory, content: string) {
    const text = content.trim();
    if (!text) return;
    if (text === memory.content) return stopEditing();
    fail("memory", null);
    try {
      const updated = await changing(() => data.memories.update(memory.id, { content: text }));
      // Another fact that said these words is one with it now: it goes.
      setMemories((prev) => inListOrder(prev
        .filter((m) => m.id === memory.id || m.content !== updated.content)
        .map((m) => (m.id === memory.id ? updated : m))));
      refocus.current = memory.id;
      setEditing(null);
      setBefore(null);
      showing(updated);
      setMadeTheirs(memory.id);
      sayFor("theirs", 6000, () => setMadeTheirs(null));
    } catch (e) {
      failedMemory(e);
    }
  }

  /** Another persona, or none, from the next reply on. One change at a time: the choice stays enabled
   *  meanwhile, since disabled it would lose the focus of who plays with a keyboard or a screen reader. */
  async function playAs(personaId: string | null) {
    if (choosingPersona) return;
    setChoosingPersona(true);
    // What the last change did stays true until this one is saved; why it was refused does not.
    setPersonaSaid((said) => (said === "changed" ? said : null));
    try {
      const saved = await changing(() => data.conversations.update(conversation.id, { persona_id: personaId }).catch(async (error) => {
        // No answer came: the server may have taken the change all the same, and says what it holds.
        const held = isUnanswered(error) ? await data.conversations.withoutMessages(conversation.id).catch(() => null) : null;
        if (held?.persona_id !== personaId) throw error;
        return held;
      }));
      write({ persona_id: saved.persona_id });
      setPersonaSaid("changed");
    } catch (e) {
      setPersonaSaid({ refused: describeError(e, t) });
      onReadPersonas(); // one that is gone is offered no more
    }
    setChoosingPersona(false);
  }

  async function saveSummary() {
    fail("summary", null);
    try {
      await changing(() => data.conversations.update(conversation.id, { summary, summary_was: summaryDraft?.over }));
    } catch (e) {
      fail("summary", describeError(e, t));
      return;
    }
    write({ summary });
    onPromptChange?.();
    setSummaryDraft(null);
    // An emptied summary keeps nothing of theirs: what stays of their words is said under it.
    setNote(t(summary.trim() ? "chat.panel.summary.saved" : "chat.panel.summary.cleared"));
    clearTimeout(noteEnd.current);
    noteEnd.current = setTimeout(() => setNote(null), 1500);
  }

  return (
    <aside
      // Opaque over the conversation on a phone, where blur is unreliable; a column beside it from md.
      // Side margins that do not grow with very large text: on a small phone they would take the
      // room its words need. What a phone's edges take is a border at the top, which its scrolling
      // does not carry away, and below md added to the sides: from md the page is inside them already.
      className="fixed inset-0 z-40 flex flex-col gap-5 overflow-y-auto border-t-(length:--edge-top) border-ink-700 border-t-ink-900 bg-ink-900 pt-5 pr-[calc(min(1.25rem,20px)+var(--edge-right))] pb-[max(1.25rem,var(--edge-bottom))] pl-[calc(min(1.25rem,20px)+var(--edge-left))] animate-rise md:static md:w-80 md:shrink-0 md:border-l md:bg-ink-900/70 md:px-[min(1.25rem,20px)] md:animate-fade"
      // Not from a box being typed in, whose words would go with the panel.
      onKeyDown={(e) => e.key === "Escape" && !(e.target as Element).matches("input, textarea") && onClose()}
    >
      {/* Under 320px the header has no room for the portrait that opens the card in short. The link
          to the card's page below would leave the conversation: it does not stand in for it. */}
      <button className="btn btn-ghost hidden w-full whitespace-normal max-[320px]:flex" onClick={onShowCard}>
        {t("chat.panel.cardSummary")}
      </button>
      <div className="flex items-start justify-between gap-2">
        {/* min-w-0 down the chain, and the name allowed to break anywhere: a name
            is whatever its owner typed, and a handle is one long word. */}
        <Link to={`/characters/${character.id}`} className="group flex min-w-0 items-center gap-3">
          <Avatar
            name={character.name}
            src={smallPortrait(character)}
            // No larger under very large text: beside it, the name and what it is need the room.
            className="size-[min(3rem,48px)] shrink-0 text-lg"
          />
          <div className="min-w-0">
            <h3 className="break-words font-display font-semibold leading-tight group-hover:text-ember-300">
              {character.name}
            </h3>
            <p className="text-xs text-mist">{character.kind === "scenario" ? t("chat.panel.kindScenario") : t("chat.panel.kindCharacter")}</p>
          </div>
        </Link>
        <button
          onClick={onClose}
          autoFocus={takeFocus}
          className="touch-target shrink-0 rounded-lg p-1.5 text-mist hover:bg-ink-700 hover:text-parchment"
          aria-label={t("chat.panel.closeAriaLabel")}
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {!personas && personasFailure ? (
        <div>
          <span className="ui-label mb-1.5 block break-words">{t("chat.panel.youArePlaying")}</span>
          <LoadFailure error={personasFailure.error} onRetry={onReadPersonas} />
        </div>
      ) : (
        <div>
          <label className="block">
            <span className="ui-label mb-1.5 block break-words">{t("chat.panel.youArePlaying")}</span>
            {/* What the conversation holds, never what was just touched: it changes once the source has
                agreed. The personas are read again as it takes the focus: on a wide screen the panel
                stays open, and its opening reads them once. */}
            <select
              className="field aria-busy:cursor-wait aria-busy:opacity-60"
              value={persona?.id ?? ""}
              disabled={busy || !personas}
              aria-busy={choosingPersona}
              onFocus={onReadPersonas}
              onChange={(e) => void playAs(e.target.value || null)}
            >
              {!personas && <option value="">{t("common.loading")}</option>}
              {personas?.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
              {/* With a persona marked, none would be played as that one all the same. */}
              {personas && !personas.some((p) => p.is_default) && (
                <option value="">{t("cards.startChatModal.noPersonaOption")}</option>
              )}
            </select>
          </label>
          <p
            role="status"
            className={clsx(
              "break-words text-xs leading-relaxed [&:not(:empty)]:mt-1.5",
              personaSaid && personaSaid !== "changed" ? "text-blood" : "text-mist",
            )}
          >
            {personaSaid === "changed"
              ? persona
                ? t("chat.panel.persona.changed", { name: isolated(persona.name) })
                : t("chat.panel.persona.changedToNone")
              : personaSaid?.refused}
          </p>
        </div>
      )}

      {/* What the text box understands: only what this app renders or does. */}
      <div>
        <div className="mb-1.5 flex items-center gap-2">
          <Type className="h-3.5 w-3.5 text-arcane-300" />
          <span className="ui-label">{t("chat.writing.title")}</span>
        </div>
        <dl className="flex flex-col gap-1.5 text-xs leading-relaxed">
          {[
            ["*text*", t("chat.writing.action")],
            ["**text**", t("chat.writing.emphasis")],
            ["> text", t("chat.writing.quote")],
            ["- text", t("chat.writing.list")],
            ["`text`", t("chat.writing.code")],
          ].map(([syntax, meaning]) => (
            <div key={syntax} className="flex items-baseline gap-2">
              <dt className="shrink-0 rounded border border-ink-600 bg-ink-950/60 px-1.5 py-0.5 font-mono text-[0.7rem] text-parchment-dim">
                {syntax}
              </dt>
              <dd className="min-w-0 text-mist">{meaning}</dd>
            </div>
          ))}
        </dl>
        <p className="mt-2 text-xs leading-relaxed text-mist-dim">
          {t("chat.writing.modes")}
        </p>
      </div>

      <div>
        <div className="mb-1.5 flex items-center gap-2">
          <ImageIcon className="h-3.5 w-3.5 text-arcane-300" />
          <span id={`${choicesId}-title`} className="ui-label">{t("chat.wallpaper.title")}</span>
        </div>
        <p id={`${choicesId}-about`} className="mb-2 text-xs leading-relaxed text-mist-dim">
          {t("chat.wallpaper.description")}
        </p>

        {/* Checked is what the conversation holds, never what was just touched: it changes once the
            server has agreed. */}
        <div
          role="radiogroup"
          aria-labelledby={`${choicesId}-title`}
          aria-describedby={`${choicesId}-about`}
          aria-busy={pending !== null}
          className="flex flex-col gap-1.5"
        >
          {([
            ["auto", t("chat.wallpaper.portrait"), t("chat.wallpaper.portraitHint")],
            ["image", t("chat.wallpaper.other"), t("chat.wallpaper.otherHint")],
            ["none", t("chat.wallpaper.none"), t("chat.wallpaper.noneHint")],
          ] as const).map(([value, label, hint]) => (
            <div key={value}>
              <label
                className={clsx(
                  "flex min-h-11 items-start gap-2.5 rounded-lg border px-3 py-2 transition-colors",
                  conversation.backdrop === value ? "border-ember-600 bg-ember-glow" : "border-ink-700",
                  pending === null ? "cursor-pointer hover:border-ink-500" : "cursor-wait",
                )}
              >
                <input
                  type="radio"
                  name={`${choicesId}-backdrop`}
                  value={value}
                  checked={conversation.backdrop === value}
                  disabled={pending !== null}
                  onChange={() => void chooseBackdrop(value)}
                  aria-labelledby={`${choicesId}-${value}`}
                  aria-describedby={`${choicesId}-${value}-hint`}
                  className="mt-1 size-4 shrink-0 accent-[#e29a3e]"
                />
                <span className="min-w-0 flex-1">
                  <span id={`${choicesId}-${value}`} className="block break-words text-sm text-parchment-dim">{label}</span>
                  <span id={`${choicesId}-${value}-hint`} className="block break-words text-xs leading-relaxed text-mist">{hint}</span>
                </span>
                {pending === value && <Loader2 aria-hidden className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-mist" />}
              </label>

              {/* Why the character's picture, chosen, draws nothing here. */}
              {value === "auto" && conversation.backdrop === "auto" && (
                !character.avatar_url ? (
                  <p className="mt-1.5 break-words px-1 text-xs leading-relaxed text-mist">{t("chat.wallpaper.noPicture")}</p>
                ) : !display.portrait && (
                  <p className="mt-1.5 flex flex-wrap items-baseline gap-x-2 px-1 text-xs leading-relaxed text-mist">
                    <span>{t("chat.wallpaper.portraitHidden")}</span>
                    {/* Where the switch is. */}
                    <button
                      type="button"
                      className="touch-target text-left text-ember-300 underline decoration-ember-600/50 underline-offset-2 transition-colors hover:text-parchment"
                      onClick={() => onOpenDisplay()}
                    >
                      {t("chat.wallpaper.portraitHiddenOpen")}
                    </button>
                  </p>
                )
              )}

              {value === "image" && conversation.backdrop === "image" && conversation.wallpaper_url && (
                <div className="mt-2 flex items-start gap-3">
                  <img
                    src={conversation.wallpaper_url}
                    alt=""
                    className="h-16 w-24 shrink-0 rounded-lg border border-ink-600 object-cover"
                    draggable={false}
                  />
                  <div className="flex min-w-0 flex-1 flex-col gap-2">
                    <button
                      type="button"
                      className="btn btn-ghost !py-1.5 text-xs"
                      onClick={() => wallpaperInput.current?.click()}
                      disabled={pending !== null}
                    >
                      {t("chat.wallpaper.replace")}
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger !py-1.5 text-xs"
                      onClick={clearWallpaper}
                      disabled={pending !== null}
                    >
                      {t("chat.wallpaper.remove")}
                    </button>
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>

        {shown.src !== null && (
          <button
            type="button"
            // On two lines rather than past its edge, under very large text.
            className="btn btn-ghost mt-3 w-full whitespace-normal !py-1.5 text-xs"
            onClick={() => onOpenDisplay("strength")}
          >
            <SlidersHorizontal className="h-3.5 w-3.5 shrink-0" />
            {t("chat.wallpaper.adjust")}
          </button>
        )}

        <input
          ref={wallpaperInput}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          className="hidden"
          onChange={(e) => {
            pickWallpaper(e.target.files?.[0]);
            e.target.value = "";
          }}
        />
        {wallpaperError && <p className="mt-2 break-words text-xs text-blood">{wallpaperError}</p>}
      </div>

      <div>
        <div className="mb-1.5 flex items-center gap-2">
          {/* At its full size beside a heading of three words, under very large text. */}
          <Megaphone className="h-3.5 w-3.5 shrink-0 text-ember-400" />
          <span id={directiveTitle} className="ui-label">{t("chat.panel.directive.title")}</span>
        </div>
        <p className="mb-2 text-xs leading-relaxed text-mist-dim">
          {t("chat.panel.directive.description")}
        </p>
        <textarea
          ref={directiveRoom}
          className="field min-h-20 text-sm"
          value={directive}
          onChange={(e) => setDirectiveDraft(e.target.value)}
          onBlur={saveDirective}
          aria-labelledby={directiveTitle}
          placeholder={t("chat.panel.directive.placeholder")}
        />
        {directive.trim() !== (conversation.author_note ?? "") && (
          <button className="btn btn-ghost mt-2 w-full whitespace-normal !py-1.5 text-xs" onClick={saveDirective}>
            {t("chat.panel.directive.applyButton")}
          </button>
        )}
        {errors.directive && <p className="mt-1.5 break-words text-xs text-blood">{errors.directive}</p>}
      </div>

      <div>
        {/* One long word at the largest text ("Zusammenfassung"): broken between its syllables, not
            past the panel. */}
        <span id={summaryTitle} className="ui-label syllables mb-1.5 block">{t("chat.panel.summary.title")}</span>
        <textarea
          ref={summaryRoom}
          className="field min-h-32 text-sm"
          value={summary}
          onChange={(e) => {
            const text = e.target.value;
            setSummaryDraft((draft) => ({ text, over: draft?.over ?? conversation.summary }));
          }}
          onFocus={() => summaryDraft === null && read()}
          aria-labelledby={summaryTitle}
          aria-describedby={summaryHelp}
          placeholder={t("chat.panel.summary.placeholder")}
        />
        {/* Always there: what becomes of their words is said before they type over the memory's. */}
        <p id={summaryHelp} className="mt-1.5 text-xs leading-relaxed text-mist-dim">
          {t("chat.panel.summary.help")}
        </p>
        {summary !== conversation.summary && (
          <button className="btn btn-ghost mt-2 w-full whitespace-normal !py-1.5 text-xs" onClick={saveSummary}>
            {t("chat.panel.summary.saveButton")}
          </button>
        )}
        {errors.summary && <p className="mt-1.5 break-words text-xs text-blood">{errors.summary}</p>}
        {note && <p className="mt-1.5 break-words text-xs text-moss">{note}</p>}
      </div>

      {/* The title counts at its whole width when the row decides to wrap (grow, not flex-1,
          whose basis of 0 counts only its longest word): when title and buttons do not fit one
          line, the buttons drop under it rather than squeeze it to a word a line. Alone and still
          too long, at a very large text size, it wraps. */}
      <div>
        <div className="mb-1.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
          <span className="ui-label grow">{t("chat.panel.facts.title")} {memories.length > 0 && `(${memories.length})`}</span>
          <div className="flex max-w-full flex-wrap gap-1">
            <button
              className="btn btn-ghost !px-2 !py-1 text-xs"
              onClick={consolidateMemory}
              disabled={condensing || remembering || counting}
              title={t("chat.panel.facts.consolidateTitle")}
              aria-describedby={described("consolidate")}
            >
              {condensing ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Layers className="h-3.5 w-3.5" />
              )}
              {t("chat.panel.facts.consolidateButton")}
            </button>
            <button
              className="btn btn-ghost !px-2 !py-1 text-xs"
              onClick={memorizeNow}
              disabled={remembering || condensing || counting}
              title={t("chat.panel.facts.extractTitle")}
              aria-describedby={described("extract")}
            >
              {remembering ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <BrainCircuit className="h-3.5 w-3.5" />
              )}
              {t("chat.panel.facts.extractButton")}
            </button>
          </div>
        </div>
        {/* Nothing to read, or too few facts: the button asks nothing of a model, and takes nothing. */}
        {energy !== undefined && (
          <>
            <span id={`${costId}-extract`} hidden>{t("chat.panel.facts.extractTitle")}</span>
            <span id={`${costId}-consolidate`} hidden>{t("chat.panel.facts.consolidateTitle")}</span>
          </>
        )}
        {energy !== undefined && (
          <InItsRoom
            id={costId}
            data-cost
            said={energy && costs ? costs : t("anna.cost.counting")}
            room={energy ? null : costs}
            className="mb-2 text-xs leading-snug text-mist [overflow-wrap:anywhere]"
          />
        )}
        <p className="mb-2 text-xs leading-relaxed text-mist-dim">
          {t("chat.panel.facts.description")}
        </p>
        {/* Only where the last reply says what it was sent. */}
        {sent && memories.length > 0 && (
          <div data-fact-chips className="mb-2 flex flex-wrap gap-1.5">
            {([
              [false, t("chat.panel.facts.showAll", { count: memories.length })],
              [true, t("chat.panel.facts.showSent", { count: sentCount })],
            ] as const).map(([only, label]) => (
              <button
                key={String(only)}
                type="button"
                aria-pressed={onlySent === only}
                onClick={() => setOnlySent(only)}
                className={clsx(
                  "touch-target max-w-full whitespace-normal rounded-full border px-2.5 py-1 text-left text-xs transition-colors pointer-coarse:min-h-11",
                  onlySent === only ? "border-ember-600 bg-ember-glow text-parchment" : "border-ink-700 text-mist hover:border-ink-500",
                )}
              >
                {label}
              </button>
            ))}
          </div>
        )}
        {searchable && (
          <div data-fact-search className="mb-2">
            <div className="relative">
              <input
                type="search"
                className={clsx("field !py-1.5 text-sm", factSearch && CLEAR_OF_IT)}
                value={factSearch}
                onChange={(e) => setFactSearch(e.target.value)}
                placeholder={t("chat.panel.facts.search")}
                aria-label={t("chat.panel.facts.search")}
                enterKeyHint="search"
                autoComplete="off"
                spellCheck={false}
              />
              <ClearSearch value={factSearch} onClear={() => setFactSearch("")} />
            </div>
            {/* There with the field, so that what comes into it is heard; under it, in view while typing. */}
            <p role="status" className="break-words text-xs text-mist [&:not(:empty)]:mt-1.5">
              {noneHolds && t("chat.panel.facts.noMatch", { text: factSearch.trim() })}
            </p>
          </div>
        )}
        <div className="flex flex-col gap-1.5">
          {rows.map((memory) => {
            if (memory.gone) {
              return (
                <div
                  key={memory.id}
                  data-fact-forgotten
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-dashed border-ink-700 px-2.5 py-1 text-xs text-parchment-dim pointer-coarse:min-h-11"
                >
                  <span className="min-w-0 break-words">{t("chat.panel.facts.forgotten")}</span>
                  <button
                    type="button"
                    className="btn btn-ghost touch-target max-w-full whitespace-normal !py-1 text-xs"
                    onClick={() => void restoreFact(memory)}
                  >
                    {t("chat.panel.facts.undo")}
                  </button>
                </div>
              );
            }
            const corrected = memory.previous_content && memory.corrected_at != null;
            const beforeId = `${madeTheirsId}-before-${memory.id}`;
            return (
              <div
                key={memory.id}
                ref={(row) => {
                  if (row) factRows.current.set(memory.id, row);
                  else factRows.current.delete(memory.id);
                }}
                data-fact
                data-just-added={justAdded === memory.id ? "" : undefined}
                // On a touch screen the row is as tall as the thumb, so that its two small
                // controls, centred, have the room their reachable areas need. A grid, so that
                // what a corrected fact said before can take a line of the box's whole width
                // under them while it comes before ✕ for the keyboard.
                className={clsx(
                  "group/fact grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-1.5 rounded-lg border px-2.5 py-1.5 transition-colors duration-500 pointer-coarse:min-h-11 pointer-coarse:items-center",
                  // Its words take the row's height there themselves.
                  editing?.id !== memory.id && "pointer-coarse:py-0",
                  justAdded === memory.id ? "border-ember-600 bg-ember-glow" : "border-ink-700 bg-ink-900/60",
                )}
              >
                <button
                  onClick={() => togglePin(memory)}
                  title={memory.is_pinned ? t("chat.panel.facts.unpinTitle") : t("chat.panel.facts.pinTitle")}
                  className={clsx(
                    "touch-target mt-0.5 shrink-0 self-start transition-colors pointer-coarse:mt-0 pointer-coarse:self-center",
                    memory.is_pinned ? "text-ember-400" : "text-mist-dim hover:text-parchment",
                  )}
                >
                  <Pin className={clsx("h-3.5 w-3.5", memory.is_pinned && "fill-current")} />
                </button>
                <div className="min-w-0 text-[0.82rem] leading-snug text-parchment-dim">
                  {/* Keyed apart: the box's Save button is never kept as the fact's words, which
                      would hold the focus only by chance; it is given back on purpose. */}
                  {editing?.id === memory.id ? (
                    <div key="editor" data-fact-editor>
                      <textarea
                        ref={editor}
                        className="field min-h-20 text-sm"
                        value={editing.text}
                        autoFocus
                        aria-label={t("chat.panel.facts.editLabel")}
                        onChange={(e) => setEditing({ id: memory.id, text: e.target.value })}
                        onKeyDown={(e) => {
                          if (e.key !== "Escape") return;
                          e.preventDefault();
                          stopEditing();
                        }}
                      />
                      <div className="mt-1.5 flex flex-wrap gap-1.5">
                        <button
                          type="button"
                          className="btn btn-primary !px-2.5 !py-1 text-xs"
                          disabled={!editing.text.trim()}
                          onClick={() => void rewriteFact(memory, editing.text)}
                        >
                          {t("common.save")}
                        </button>
                        <button type="button" className="btn btn-ghost !px-2.5 !py-1 text-xs" onClick={stopEditing}>
                          {t("common.cancel")}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div key="words" data-fact-words className="flex items-start gap-1.5">
                      {sent?.has(memory.id) && (
                        <span
                          id={`${beforeId}-sent`}
                          role="img"
                          aria-label={t("chat.panel.facts.sentMark")}
                          title={t("chat.panel.facts.sentMark")}
                          className="mt-1.5 size-1.5 shrink-0 rounded-full bg-ember-400 pointer-coarse:mt-[1.15rem]"
                        />
                      )}
                      <div className="min-w-0 flex-1">
                        {/* The words are the button: touched, they open in place to be corrected. On a
                            touch screen it is as tall as the row, for a thumb to find it anywhere on it. */}
                        <button
                          type="button"
                          ref={(button) => {
                            if (button) factButtons.current.set(memory.id, button);
                            else factButtons.current.delete(memory.id);
                          }}
                          title={t("chat.panel.facts.editTitle")}
                          // Heard with its words by one going from fact to fact: whether it was
                          // sent, the message it comes from, and that it is theirs now.
                          aria-describedby={[
                            sent?.has(memory.id) ? `${beforeId}-sent` : "",
                            memory.source_position > 0 ? `${beforeId}-turn` : "",
                            madeTheirs === memory.id ? madeTheirsId : "",
                          ].join(" ").trim() || undefined}
                          onClick={() => startEditing(memory)}
                          className="flex w-full items-center text-left transition-colors hover:text-parchment pointer-coarse:min-h-11 pointer-coarse:py-1"
                        >
                          {/* A word as long as a handle breaks where it must rather than push the row wide. */}
                          <span className="min-w-0 [overflow-wrap:anywhere]">
                            {memory.content}
                            {/* Not part of its name, which is its words: said after them, as the message they
                                come from. Its position counts from 0; a person counts the first message as 1. Whole
                                on a line, its number beside its word, after a space that lets it go to the next. */}
                            {memory.source_position > 0 && (
                              <>
                                {" "}
                                <span id={`${beforeId}-turn`} aria-hidden className="whitespace-nowrap text-[0.68rem] text-mist-dim">
                                  {t("chat.panel.facts.messageBadge", { number: memory.source_position + 1 })}
                                </span>
                              </>
                            )}
                          </span>
                        </button>
                        {corrected && (
                          <button
                            type="button"
                            aria-expanded={before === memory.id}
                            aria-controls={beforeId}
                            title={t("chat.panel.facts.correctedTitle")}
                            onClick={() => setBefore((open) => (open === memory.id ? null : memory.id))}
                            className="touch-target mb-1 text-left text-[0.68rem] text-arcane-300 underline decoration-dotted underline-offset-2 hover:text-parchment"
                          >
                            {/* Counted from 1, as the message the fact comes from. */}
                            {t("chat.panel.facts.correctedBadge", { number: memory.corrected_at! + 1 })}
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                  {madeTheirs === memory.id && editing?.id !== memory.id && (
                    <p id={madeTheirsId} className="mt-1 break-words text-xs text-moss">{t("chat.panel.facts.yoursNow")}</p>
                  )}
                </div>
                {/* Under the row, across the whole box: in the words' column, between the pin and
                    ✕, a long word of its button has no room on a small phone with large text. */}
                {corrected && before === memory.id && editing?.id !== memory.id && (
                  <div
                    id={beforeId}
                    data-fact-before
                    className="col-span-full row-start-2 mt-1.5 flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs text-mist pointer-coarse:mb-1.5"
                  >
                    <span className="min-w-0 break-words">{t("chat.panel.facts.before", { text: memory.previous_content! })}</span>
                    <button
                      type="button"
                      className="btn btn-ghost touch-target max-w-full whitespace-normal !px-2 !py-0.5 text-xs"
                      onClick={() => void rewriteFact(memory, memory.previous_content!)}
                    >
                      {t("chat.panel.facts.putBack")}
                    </button>
                  </div>
                )}
                <button
                  onClick={() => removeFact(memory)}
                  // Shown with the row on hover; where there is no hover, always.
                  className="hover-actions touch-target mt-0.5 shrink-0 self-start text-mist-dim hover:text-blood pointer-coarse:mt-0 pointer-coarse:self-center"
                  aria-label={t("chat.panel.facts.forgetAriaLabel")}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            );
          })}
          {memories.length === 0 && (
            <p className="text-xs italic text-mist-dim">
              {t("chat.panel.facts.empty")}
            </p>
          )}
        </div>
        {keepsForgotten && forgotten.length > 0 && (
          // Drawn only once opened: the forgotten of a long story are many, and folded they are no part of the list.
          <details
            className="mt-2 rounded-lg border border-ink-700 px-2.5 py-1"
            open={showForgotten}
            onToggle={(e) => setShowForgotten(e.currentTarget.open)}
          >
            <summary className="cursor-pointer py-2 text-xs text-mist hover:text-parchment pointer-coarse:py-3.5">
              {t("chat.panel.facts.forgottenList", { count: forgotten.length })}
            </summary>
            {showForgotten && <ul className="flex flex-col gap-1.5 pb-1.5">
              {forgotten.map((memory) => (
                <li key={memory.id} className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                  {/* Never narrower than a few words: past that, its button goes under it. */}
                  <span className="min-w-[min(8em,100%)] flex-1 break-words text-[0.82rem] leading-snug text-mist">{memory.content}</span>
                  <button
                    type="button"
                    className="btn btn-ghost touch-target max-w-full shrink-0 whitespace-normal !px-2 !py-0.5 text-xs"
                    onClick={() => void restoreFact(memory)}
                  >
                    {t("chat.panel.facts.putBack")}
                  </button>
                </li>
              ))}
            </ul>}
          </details>
        )}
        {/* A container: under 16rem of its own width, as on a phone under very large text, the box takes
            the row and the button goes under it. A box of one line otherwise, as high as the button, its
            line in its middle as in a box of one line (not a text box's height), that grows to the lines
            its placeholder needs: what a placeholder has no room for is never read. */}
        <div className="@container/add mt-2 flex flex-wrap gap-1.5">
          <textarea
            ref={addRoom}
            rows={1}
            className="field min-h-0 min-w-0 flex-1 resize-none !py-1.5 text-sm pointer-coarse:!py-[calc((2.75rem_-_2px_-_1lh)/2)] @max-[16rem]/add:basis-full"
            value={newFact}
            onChange={(e) => setNewFact(e.target.value)}
            onKeyDown={(e) => {
              // A fact is one line: Enter adds it rather than start another.
              if (e.key !== "Enter") return;
              e.preventDefault();
              void addFact();
            }}
            placeholder={t("chat.panel.facts.addPlaceholder")}
          />
          <button
            className="btn btn-ghost !px-2.5 pointer-coarse:min-w-11"
            onClick={addFact}
            disabled={!newFact.trim()}
            aria-label={t("chat.panel.facts.addAriaLabel")}
          >
            <Plus className="h-4 w-4" />
          </button>
        </div>
        {/* Always there, so that what comes into it is heard; under the box, in view while typing.
            A fact forgotten is heard here and seen where it was, with its way back. */}
        <div ref={toldLine} role="status" data-facts-told className="scroll-mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs [&:not(:empty)]:mt-1.5">
          {forgotHere && <span className="sr-only">{t("chat.panel.facts.forgotten")}</span>}
          {told && "added" in told && (
            <>
              <span className="min-w-0 break-words text-moss">{t("chat.panel.facts.addedPinned")}</span>
              <button
                type="button"
                className="touch-target max-w-full text-left text-ember-300 underline decoration-ember-600/50 underline-offset-2 transition-colors hover:text-parchment"
                onClick={() => showAdded(told.added)}
              >
                {t("chat.panel.facts.showAdded")}
              </button>
            </>
          )}
        </div>
        {memoryError && <p className="mt-1.5 break-words text-xs text-blood">{memoryError}</p>}
        {/* What failed on its own is offered again here, where it is told, not only by Remember above. */}
        {!errors.memory && failed && (
          <>
            {energy !== undefined && again && (
              <InItsRoom
                id={`${costId}-again`}
                data-cost
                said={energy ? again : t("anna.cost.counting")}
                room={energy ? null : again}
                className="mt-1.5 text-xs leading-snug text-mist [overflow-wrap:anywhere]"
              />
            )}
            <button
              className="btn btn-ghost mt-1.5 max-w-full whitespace-normal !px-2 !py-1 text-xs"
              onClick={failedCondense ? consolidateMemory : memorizeNow}
              disabled={remembering || condensing || counting}
              aria-describedby={again ? `${costId}-again` : undefined}
            >
              {(failedCondense ? condensing : remembering) ? <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" /> : <RotateCcw className="h-3.5 w-3.5 shrink-0" />}
              {t("memoryMark.retry")}
            </button>
          </>
        )}
        {memoryNote && <p className="mt-1.5 break-words text-xs text-moss">{memoryNote}</p>}
        {/* Under the memory, whose passes are part of it. Never "free" nor "$0": absent then. */}
        <SpentLine
          query={{ conversation: conversation.id, days: "all" }}
          sentence="conversation"
          to={`#/spending?cut=conversation&key=${encodeURIComponent(conversation.id)}&per=all`}
          known={spent}
          reread={memoryEnds + costUnsaid}
          hideWhenNothing
        />
      </div>

      {character.scenario && (
        <div>
          <span className="ui-label mb-1.5 block">{t("chat.panel.sceneAnchor.title")}</span>
          {/* The API bounds no scenario, and it is drawn on every visit to a conversation. */}
          <PlainText
            text={cardText(
              character.scenario, character.card_rules, speakingName(character),
              nameRead(persona, t("chat.panel.sceneAnchor.youFallback")),
            )}
            className="text-sm leading-relaxed text-mist"
          />
        </div>
      )}
    </aside>
  );
}
