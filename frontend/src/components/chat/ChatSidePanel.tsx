import type { ConversationBackdrop } from "@/components/chat/useConversationBackdrop";
import { SpentLine } from "@/components/spending/SpentLine";
import { Avatar } from "@/components/ui/Avatar";
import { PlainText } from "@/components/ui/PlainText";
import { data, DataError } from "@/data";
import { speakingName } from "@/engine";
import { useT } from "@/i18n/useT";
import { describeConsolidation, describeExtraction } from "@/lib/consolidation";
import { backdropOf, useDisplay } from "@/lib/display";
import { describeError, describeFailure, isUnanswered } from "@/lib/errors";
import { PATIENCE_MS } from "@/lib/useTurn";
import { cardText, smallPortrait } from "@/lib/utils";
import type { Backdrop, Conversation, Memory, Persona, SpentTotal } from "@/types";
import { clsx } from "clsx";
import { BrainCircuit, Image as ImageIcon, Layers, Loader2, Megaphone, Pin, Plus, RotateCcw, SlidersHorizontal, Type, X } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState, type SetStateAction } from "react";
import { Link } from "react-router";

type Where = "directive" | "summary" | "memory";
type Operation = NonNullable<Conversation["memory_operation"]>;

/** The operation a read of the conversation says is under way, or null; a server that says one
 *  runs but not which is taken to run the automatic pass. */
const runningOperation = (read: Pick<Conversation, "memory_running" | "memory_operation">): Operation | null =>
  read.memory_running ? (read.memory_operation ?? "pass") : null;

export function ChatSidePanel({
  conversation,
  backdrop,
  persona,
  storyCuts = 0,
  spent = null,
  takeFocus = false,
  onClose,
  onConversationChange,
  onOpenDisplay,
  onShowCard,
}: {
  conversation: Conversation;
  /** The conversation's backdrop, as the page holds it: a choice made here goes through it. */
  backdrop: ConversationBackdrop;
  persona: Persona | null;
  /** Changes when the server takes the memory back, with a cut or a reply written over. */
  storyCuts?: number;
  /** What the conversation has cost, as the last turn's end said it: the line follows it while the
   *  panel is open, and reads its own as it opens. */
  spent?: SpentTotal | null;
  /** Opened by hand: the focus starts on its close button. */
  takeFocus?: boolean;
  onClose: () => void;
  onConversationChange: (patch: Partial<Conversation>) => void;
  /** Opens the Display sheet; "strength": with the focus on the strength slider. */
  onOpenDisplay: (focus?: "strength") => void;
  /** Closes the panel and opens the card in short, whose header button a screen under 320px hides. */
  onShowCard: () => void;
}) {
  const t = useT();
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
  // Each read of the facts, and each change made here, outdates the reads sent before it.
  const listed = useRef(0);
  const setMemories = (change: SetStateAction<Memory[]>) => {
    listed.current++;
    setFacts(change);
  };
  const readFacts = useCallback(() => {
    const sent = ++listed.current;
    data.memories
      .list(conversation.id)
      .then((facts) => sent === listed.current && setFacts(facts))
      .catch(() => {});
  }, [conversation.id]);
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
  // The backdrop being asked for, until the server answers: one at a time, so that a second touch
  // while the Wi-Fi wakes up sends nothing.
  const [pending, setPending] = useState<Backdrop | null>(null);
  const [wallpaperError, setWallpaperError] = useState<string | null>(null);
  const display = useDisplay();
  const shown = backdropOf(conversation, character, display);
  const choicesId = useId();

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
      .withoutMessages(conversation.id, { signal: reading.current.signal, within: PATIENCE_MS })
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
        describeFailure({ kind: failed.kind, message: failed.error, reason: failed.reason }, t)
      : null);

  const fail = (where: Where, text: string | null) =>
    setErrors((prev) => ({ ...prev, [where]: text ?? undefined }));

  async function saveDirective() {
    if (directiveDraft === null) return;
    const value = directiveDraft.trim();
    fail("directive", null);
    if (value !== (conversation.author_note ?? "")) {
      try {
        await data.conversations.update(conversation.id, { author_note: value });
      } catch (e) {
        fail("directive", describeError(e, t));
        return;
      }
      write({ author_note: value });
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
    }
    setMemorizing(false);
    asking.current = false;
  }

  async function consolidateMemory() {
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
    }
    setConsolidating(false);
    asking.current = false;
  }

  async function addFact() {
    const content = newFact.trim();
    if (!content) return;
    fail("memory", null);
    try {
      const saved = await data.memories.create(conversation.id, { content, is_pinned: true });
      // The model's fact of the same words, if it had one, is theirs now.
      setMemories((prev) => [saved, ...prev.filter((m) => m.id !== saved.id)]);
      setNewFact("");
    } catch (e) {
      failedMemory(e, t("chat.panel.facts.addError"));
    }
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
      const updated = await data.memories.update(memory.id, { is_pinned: !memory.is_pinned });
      setMemories((prev) => prev.map((m) => (m.id === memory.id ? updated : m)));
    } catch (e) {
      failedMemory(e);
    }
  }

  async function removeFact(memory: Memory) {
    fail("memory", null);
    try {
      await data.memories.remove(memory.id);
      setMemories((prev) => prev.filter((m) => m.id !== memory.id));
    } catch (e) {
      failedMemory(e);
    }
  }

  async function saveSummary() {
    fail("summary", null);
    try {
      await data.conversations.update(conversation.id, { summary, summary_was: summaryDraft?.over });
    } catch (e) {
      fail("summary", describeError(e, t));
      return;
    }
    write({ summary });
    setSummaryDraft(null);
    // An emptied summary keeps nothing of theirs: what stays of their words is said under it.
    setNote(t(summary.trim() ? "chat.panel.summary.saved" : "chat.panel.summary.cleared"));
    clearTimeout(noteEnd.current);
    noteEnd.current = setTimeout(() => setNote(null), 1500);
  }

  return (
    <aside
      // Opaque over the conversation on a phone, where blur is unreliable; a column beside it from md.
      className="fixed inset-0 z-40 flex flex-col gap-5 overflow-y-auto border-ink-700 bg-ink-900 p-5 animate-rise md:static md:w-80 md:shrink-0 md:border-l md:bg-ink-900/70 md:animate-fade"
      style={{ paddingBottom: "max(1.25rem, env(safe-area-inset-bottom))" }}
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
            className="h-12 w-12 shrink-0 text-lg"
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

      {persona && (
        <div className="break-words text-sm text-mist">
          {t("chat.panel.youArePlaying")} <span className="font-display font-semibold text-parchment-dim">{persona.name}</span>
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
            className="btn btn-ghost mt-3 w-full !py-1.5 text-xs"
            onClick={() => onOpenDisplay("strength")}
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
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
          <Megaphone className="h-3.5 w-3.5 text-ember-400" />
          <span id={directiveTitle} className="ui-label">{t("chat.panel.directive.title")}</span>
        </div>
        <p className="mb-2 text-xs leading-relaxed text-mist-dim">
          {t("chat.panel.directive.description")}
        </p>
        <textarea
          className="field min-h-20 text-sm"
          value={directive}
          onChange={(e) => setDirectiveDraft(e.target.value)}
          onBlur={saveDirective}
          aria-labelledby={directiveTitle}
          placeholder={t("chat.panel.directive.placeholder")}
        />
        {directive.trim() !== (conversation.author_note ?? "") && (
          <button className="btn btn-ghost mt-2 w-full !py-1.5 text-xs" onClick={saveDirective}>
            {t("chat.panel.directive.applyButton")}
          </button>
        )}
        {errors.directive && <p className="mt-1.5 break-words text-xs text-blood">{errors.directive}</p>}
      </div>

      <div>
        <span id={summaryTitle} className="ui-label mb-1.5 block">{t("chat.panel.summary.title")}</span>
        <textarea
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
          <button className="btn btn-ghost mt-2 w-full !py-1.5 text-xs" onClick={saveSummary}>
            {t("chat.panel.summary.saveButton")}
          </button>
        )}
        {errors.summary && <p className="mt-1.5 break-words text-xs text-blood">{errors.summary}</p>}
        {note && <p className="mt-1.5 break-words text-xs text-moss">{note}</p>}
      </div>

      {/* The title gives way first (no min-w-0: that tells the row when to wrap); a button
          that still does not fit drops to its own line. */}
      <div>
        <div className="mb-1.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
          <span className="ui-label flex-1">{t("chat.panel.facts.title")} {memories.length > 0 && `(${memories.length})`}</span>
          <div className="flex max-w-full flex-wrap gap-1">
            <button
              className="btn btn-ghost !px-2 !py-1 text-xs"
              onClick={consolidateMemory}
              disabled={condensing || remembering}
              title={t("chat.panel.facts.consolidateTitle")}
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
              disabled={remembering || condensing}
              title={t("chat.panel.facts.extractTitle")}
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
        <p className="mb-2 text-xs leading-relaxed text-mist-dim">
          {t("chat.panel.facts.description")}
        </p>
        <div className="flex flex-col gap-1.5">
          {memories.map((memory) => (
            <div
              key={memory.id}
              // On a touch screen the row is as tall as the thumb, so that its two small
              // controls, centred, have the room their reachable areas need.
              className="group/fact flex items-start gap-1.5 rounded-lg border border-ink-700 bg-ink-900/60 px-2.5 py-1.5 pointer-coarse:min-h-11 pointer-coarse:items-center"
            >
              <button
                onClick={() => togglePin(memory)}
                title={memory.is_pinned ? t("chat.panel.facts.unpinTitle") : t("chat.panel.facts.pinTitle")}
                className={clsx(
                  "touch-target mt-0.5 shrink-0 transition-colors pointer-coarse:mt-0",
                  memory.is_pinned ? "text-ember-400" : "text-mist-dim hover:text-parchment",
                )}
              >
                <Pin className={clsx("h-3.5 w-3.5", memory.is_pinned && "fill-current")} />
              </button>
              <span className="min-w-0 flex-1 break-words text-[0.82rem] leading-snug text-parchment-dim">
                {memory.content}
                {memory.source_position > 0 && (
                  <span className="ml-1 text-[0.68rem] text-mist-dim">{t("chat.panel.facts.turnBadge", { turn: memory.source_position })}</span>
                )}
              </span>
              <button
                onClick={() => removeFact(memory)}
                // Shown with the row on hover; where there is no hover, always.
                className="hover-actions touch-target mt-0.5 shrink-0 text-mist-dim hover:text-blood pointer-coarse:mt-0"
                aria-label={t("chat.panel.facts.forgetAriaLabel")}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
          {memories.length === 0 && (
            <p className="text-xs italic text-mist-dim">
              {t("chat.panel.facts.empty")}
            </p>
          )}
        </div>
        <div className="mt-2 flex gap-1.5">
          <input
            className="field flex-1 !py-1.5 text-sm"
            value={newFact}
            onChange={(e) => setNewFact(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && addFact()}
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
        {memoryError && <p className="mt-1.5 break-words text-xs text-blood">{memoryError}</p>}
        {/* What failed on its own is offered again here, where it is told, not only by Remember above. */}
        {!errors.memory && failed && (
          <button
            className="btn btn-ghost mt-1.5 !px-2 !py-1 text-xs"
            onClick={failedCondense ? consolidateMemory : memorizeNow}
            disabled={remembering || condensing}
          >
            {(failedCondense ? condensing : remembering) ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RotateCcw className="h-3.5 w-3.5" />}
            {t("memoryMark.retry")}
          </button>
        )}
        {memoryNote && <p className="mt-1.5 break-words text-xs text-moss">{memoryNote}</p>}
        {/* Under the memory, whose passes are part of it. Never "free" nor "$0": absent then. */}
        <SpentLine
          query={{ conversation: conversation.id, days: "all" }}
          sentence="conversation"
          to={`#/spending?cut=conversation&key=${encodeURIComponent(conversation.id)}&per=all`}
          known={spent}
          reread={memoryEnds}
          hideWhenNothing
        />
      </div>

      {character.scenario && (
        <div>
          <span className="ui-label mb-1.5 block">{t("chat.panel.sceneAnchor.title")}</span>
          {/* The API bounds no scenario, and it is drawn on every visit to a conversation. */}
          <PlainText
            text={cardText(character.scenario, character.card_rules, speakingName(character), persona?.name ?? t("chat.panel.sceneAnchor.youFallback"))}
            className="text-sm leading-relaxed text-mist"
          />
        </div>
      )}
    </aside>
  );
}
