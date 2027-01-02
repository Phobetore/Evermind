import { RpText } from "@/components/chat/RpText";
import { Avatar } from "@/components/ui/Avatar";
import { useConfirm } from "@/components/ui/Confirm";
import { cutRepeat } from "@/engine";
import { useT } from "@/i18n/useT";
import {
  closeOpenAction, describeCut, isCutAtCeiling, isCutForRepeat, isCutShort, type CutAction,
} from "@/lib/cutShort";
import { copyText, nothingFocused, smallPortrait } from "@/lib/utils";
import type { Character, Message, Persona } from "@/types";
import { clsx } from "clsx";
import {
  Check, ChevronLeft, ChevronRight, Copy, GitBranch, Loader2, Pencil, RefreshCcw, StepForward,
  Trash2, X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

/** A column narrow for the size of the text: in rem, which grows with the system's text, so that at
 *  390px only a very large text (about 150 % and up) gets there. The avatar's gutter would leave
 *  three words to a line: the avatar leaves the flow for the message's top corner, the text takes
 *  the whole width, and the name's line keeps the room beside the avatar and at least its height.
 *  For the message being written too (ChatPage), which the reply then takes the place of. */
export const AVATAR_ABOVE_WHEN_NARROW = "@max-[16rem]/column:absolute";
export const NAME_BESIDE_WHEN_NARROW = "@max-[16rem]/column:min-h-[42px] @max-[16rem]/column:pl-[calc(40px+0.875rem)]";

export function ChatMessage({
  message,
  character,
  persona,
  isLast,
  after,
  busy,
  counting = false,
  replyCost,
  redoCost = replyCost,
  replyRef,
  onSwipe,
  onRegenerate,
  onContinue,
  onEdit,
  onDeleteFrom,
  onBranch,
  onLetEvermind,
  onLetEvermindRetry,
  onLongHere,
  unanswered = false,
  fadeIn = true,
  found = false,
}: {
  message: Message;
  character: Character;
  persona: Persona | null;
  isLast: boolean;
  /** How many messages of the story follow it: what Delete from here takes with it. */
  after: number;
  busy: boolean;
  /** What a reply takes is still being worked out: nothing here asks for one meanwhile. */
  counting?: boolean;
  /** What a reply takes of the person's Energy, where the edition says it: part of the name of each button that asks
   *  for one; and the last one written again (`redoCost`), where that is not as much. */
  replyCost?: string;
  redoCost?: string;
  /** Its Regenerate button, for the focus to come back to once a reply is written. */
  replyRef?: React.Ref<HTMLButtonElement>;
  /** False when the server did not take the change. */
  onSwipe: (index: number) => Promise<boolean> | void;
  onRegenerate: () => void;
  onContinue: () => void;
  /** Whether the server took it: if not, the rewrite stays open. `index` is the version it was opened on. */
  onEdit: (content: string, index: number) => Promise<boolean>;
  onDeleteFrom: () => Promise<unknown>;
  onBranch: () => Promise<unknown>;
  /** Given while the AI answering keeps a ceiling of its own: lifts it, for a reply cut at a figure. */
  onLetEvermind?: () => Promise<unknown>;
  /** Given with it: lifts that ceiling, then asks for the reply again, for one whose thinking took
   *  the room under it. */
  onLetEvermindRetry?: () => Promise<unknown>;
  /** Given where the page can adjust its conversation: long replies here, for a reply that filled
   *  the room its way keeps. */
  onLongHere?: () => Promise<unknown>;
  /** A message of the person's left without its reply, which another of theirs follows. */
  unanswered?: boolean;
  /** False for the reply that takes the place of the one just being written, already on screen:
   *  fading in, it would blink. */
  fadeIn?: boolean;
  /** The message the page was asked to show (an address with ?at=, a search), lit a moment. */
  found?: boolean;
}) {
  const t = useT();
  // The version being rewritten: a swipe that lands meanwhile changes the one shown, not this.
  const [editing, setEditing] = useState<number | null>(null);
  const [draft, setDraft] = useState("");
  const [copied, setCopied] = useState(false);
  // A branch or a cut on its way: seen to be, and not asked for a second time meanwhile.
  const [working, setWorking] = useState<"branch" | "delete" | null>(null);
  // The line's button whose change is on its way: seen to be, and not asked for twice meanwhile.
  const [helping, setHelping] = useState<CutAction | null>(null);

  const confirm = useConfirm();

  /** Asked before the work is marked as under way: while the box is open the button stays enabled,
   *  so that a No hands the focus back to it, and no spinner shows for what nobody has agreed to. */
  async function act(what: "branch" | "delete", action: () => Promise<unknown>) {
    const deleting = after ? t("chat.message.confirmDeleteFrom", { count: after }) : t("chat.message.confirmDeleteLast");
    // Under the question, which names the box alone and is kept short for its title.
    const memory = after ? <p>{t("chat.message.confirmDeleteMemory")}</p> : undefined;
    const asked = what === "delete"
      ? await confirm(deleting, { action: t("common.delete"), danger: true, details: memory })
      : await confirm(t("chat.message.confirmBranch"), { action: t("chat.message.branchAction") });
    if (!asked) return;
    setWorking(what);
    try {
      await action();
    } finally {
      setWorking(null);
    }
  }

  const isUser = message.role === "user";
  const name = isUser ? (persona?.name ?? t("chat.message.youFallback")) : character.name;
  const avatarSrc = isUser ? persona?.avatar_url : smallPortrait(character);
  const variants = message.variants;
  const canSwipe = !isUser && variants.length > 1;
  // From the last version the next one is a new reply, where the arrow may ask for it.
  const pastTheLast = message.active_index === variants.length - 1;
  const interrupted = isCutShort(message);
  // Stopped because it was repeating itself: what came before the repeat is kept, with its first time.
  const stopped = isCutForRepeat(message);
  // Whether the words of the last reply repeat themselves, read once for each text: continued, the
  // reply would go on with its repeat, and the server refuses to.
  const repeats = useMemo(
    () => isLast && !isUser && cutRepeat(message.content) !== null,
    [isLast, isUser, message.content],
  );
  // Why it is cut when no one cut it, with the buttons that help: its AI's ceiling, the room its
  // way keeps, its thinking, or a repeat. Said in full on the last reply, where Continue is; an
  // older one keeps a mark, as "interrupted".
  const cut = isLast ? describeCut(message, t, repeats) : null;
  const cutAtCeiling = !isLast && isCutAtCeiling(message);
  const cutForRepeat = !isLast && stopped;

  // The version the presses not yet answered left the arrows on: on a slow network a second press
  // steps from there, not from the version the server last confirmed.
  const asked = useRef<number | null>(null);
  // A reply asked for here goes first: a press not yet sent is dropped as it is asked, before the
  // page hears that the reply has begun.
  const regenerate = () => {
    asked.current = null;
    onRegenerate();
  };
  const carryOn = () => {
    asked.current = null;
    onContinue();
  };
  // The gesture that was missing the day a reply is cut at 1,024: nobody has to know where the
  // setting is. Each button only where the page can do what it says, and not while a reply is
  // being written.
  const helps: Record<CutAction, (() => unknown) | undefined> = {
    extend: busy ? undefined : carryOn,
    retry: busy ? undefined : regenerate,
    longHere: busy ? undefined : onLongHere,
    letEvermind: onLetEvermind,
    letEvermindRetry: busy ? undefined : onLetEvermindRetry,
  };
  const helpWords: Record<CutAction, string> = {
    extend: t("chat.message.extend"),
    retry: t("chat.message.retry"),
    longHere: t("chat.message.longHere"),
    letEvermind: t("ai.notice.letEvermind"),
    letEvermindRetry: t("chat.unreplied.letEvermindRetry"),
  };
  const offered = cut ? cut.actions.filter((action) => helps[action] !== undefined) : [];
  const costing = (name: string, cost = replyCost) => (cost ? `${name} · ${cost}` : name);

  async function help(action: CutAction) {
    // Each but lifting a ceiling asks for a reply.
    if (action !== "letEvermind") asked.current = null;
    setHelping(action);
    try {
      await helps[action]?.();
    } finally {
      setHelping(null);
    }
  }
  const messageMode = message.meta?.mode as "narrate" | "ooc" | undefined;

  const editButton = useRef<HTMLButtonElement>(null);
  const previous = useRef<HTMLButtonElement>(null);
  const next = useRef<HTMLButtonElement>(null);
  // An arrow that its swipe disables gives the focus to the other, once the swipe has landed.
  const swiping = useRef(false);
  useEffect(() => {
    if (swiping.current && nothingFocused()) (message.active_index === 0 ? next : previous).current?.focus();
    swiping.current = false;
  }, [message.active_index]);

  // One change of version is on its way at a time, and only the last version asked for follows it,
  // so that the server ends on that one.
  const sending = useRef(false);
  const latestSwipe = useRef(onSwipe);
  useEffect(() => {
    latestSwipe.current = onSwipe;
  });
  // A reply started elsewhere (a message sent) goes first too, once the page hears of it.
  useEffect(() => {
    if (busy) asked.current = null;
  }, [busy]);

  async function swipe(index: number) {
    swiping.current = true;
    asked.current = index;
    if (sending.current) return;
    sending.current = true;
    try {
      while (asked.current !== null) {
        const sent: number = asked.current;
        const taken = await latestSwipe.current(sent);
        // Refused or lost, the arrows are back on what the server holds, and so is the next press.
        if (taken === false || asked.current === sent) asked.current = null;
      }
    } finally {
      sending.current = false;
    }
  }

  /** The version the next press steps from. */
  const at = () => asked.current ?? message.active_index;

  async function save() {
    if (editing !== null && (await onEdit(draft, editing))) closeEditor();
  }

  /** Back to Edit, rather than to the page, unless the focus went elsewhere meanwhile. */
  function closeEditor() {
    const here = document.activeElement;
    setEditing(null);
    if (nothingFocused() || here?.closest(`[data-message-id="${message.id}"]`)) editButton.current?.focus();
  }

  function copy() {
    if (!copyText(message.content)) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  }

  return (
    // Named so a test can point at one message rather than at a run of its
    // text, which asterisks turn into several elements.
    <div data-message-id={message.id} data-found={found || undefined} className={clsx("group flex gap-3.5 px-1 py-3", fadeIn && "animate-fade")}>
      <Avatar name={name} src={avatarSrc} className={clsx("mt-0.5 size-[40px] shrink-0 text-lg", AVATAR_ABOVE_WHEN_NARROW)} />
      <div className="msg-body min-w-0 flex-1">
        {/* Wraps, for the sake of a touch screen: six buttons of 44px are wider
            than the name and the column beside it on some phones. */}
        <div className={clsx("flex flex-wrap items-baseline gap-x-2.5 pointer-coarse:items-center", NAME_BESIDE_WHEN_NARROW)}>
          <span
            className={clsx(
              "chat-name font-display font-semibold",
              isUser ? "text-parchment-dim" : "text-ember-300",
            )}
          >
            {name}
          </span>
          {messageMode === "narrate" && (
            <span className="rounded-full border border-arcane-500/40 bg-arcane-glow px-2 py-0.5 font-display text-[0.62rem] font-medium tracking-wide text-arcane-300">
              {t("chat.message.modeBadge.narrate")}
            </span>
          )}
          {messageMode === "ooc" && (
            <span className="rounded-full border border-ember-600/40 bg-ember-glow px-2 py-0.5 font-display text-[0.62rem] font-medium tracking-wide text-ember-300">
              {t("chat.message.modeBadge.ooc")}
            </span>
          )}
          {interrupted && (
            <span className="msg-interrupted text-[0.68rem] uppercase tracking-wide">{t("chat.message.interrupted")}</span>
          )}
          {unanswered && (
            <span data-unanswered-mark className="text-[0.68rem] uppercase tracking-wide text-mist-dim">
              {t("chat.unreplied.mark")}
            </span>
          )}
          {cutAtCeiling && (
            <span data-ceiling-mark className="text-[0.68rem] uppercase tracking-wide text-mist-dim">
              {t("chat.message.cutAtCeilingShort")}
            </span>
          )}
          {cutForRepeat && (
            <span data-repeat-mark className="text-[0.68rem] uppercase tracking-wide text-mist-dim">
              {t("chat.message.cutRepeatShort")}
            </span>
          )}

          {/* Always shown on touch, each button 44px across and the row giving back the height it takes.
              With a pointer too, six that do not fit on a line (a narrow window with very large text)
              break between the reply's two and the message's four, and four that do not fit either
              (a page zoomed to 200 %) break among themselves. */}
          <div className="hover-actions msg-actions ml-auto flex flex-wrap items-center justify-end gap-0.5 pointer-coarse:-my-2.5 pointer-coarse:gap-0">
            {isLast && !busy && (
              <div className="flex flex-wrap items-center justify-end gap-0.5 pointer-coarse:gap-0">
                {/* On a message of the person's, the reply it is waiting for. Never on a greeting: it answers nothing. */}
                {!message.meta?.greeting && (
                  <IconButton ref={replyRef} title={costing(t("chat.message.regenerateTitle"), redoCost)} onClick={regenerate} disabled={counting}>
                    <RefreshCcw className="h-3.5 w-3.5" />
                  </IconButton>
                )}
                {/* Not under a reply that repeats itself, or was stopped for it: it is written again. */}
                {!isUser && !stopped && !repeats && (
                  <IconButton title={costing(t("chat.message.continueTitle"))} onClick={carryOn} disabled={counting}>
                    <StepForward className="h-3.5 w-3.5" />
                  </IconButton>
                )}
              </div>
            )}
            <div className="flex flex-wrap items-center justify-end gap-0.5 pointer-coarse:gap-0">
              <IconButton
                ref={editButton}
                title={t("chat.message.editTitle")}
                onClick={() => {
                  setDraft(message.content);
                  setEditing(message.active_index);
                }}
              >
                <Pencil className="h-3.5 w-3.5" />
              </IconButton>
              <IconButton title={copied ? t("chat.message.copiedTitle") : t("chat.message.copyTitle")} onClick={copy}>
                {copied ? <Check className="h-3.5 w-3.5 text-moss" /> : <Copy className="h-3.5 w-3.5" />}
              </IconButton>
              {!busy && (
                <IconButton
                  title={t("chat.message.branchTitle")}
                  onClick={() => act("branch", onBranch)}
                  disabled={working !== null}
                >
                  {working === "branch"
                    ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    : <GitBranch className="h-3.5 w-3.5" />}
                </IconButton>
              )}
              <IconButton
                title={t("chat.message.deleteFromTitle")}
                onClick={() => act("delete", onDeleteFrom)}
                disabled={working !== null}
                danger
              >
                {working === "delete"
                  ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  : <Trash2 className="h-3.5 w-3.5" />}
              </IconButton>
            </div>
          </div>
        </div>

        {/* What the message says, where the page looks for the words a search found in it. */}
        <div data-message-text className="mt-1">
          {editing !== null ? (
            <div className="flex flex-col gap-2">
              <textarea
                className="chat-editor field min-h-28"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") closeEditor();
                  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                    e.preventDefault();
                    void save();
                  }
                }}
                autoFocus
              />
              {/* One under the other where a narrow phone's column does not hold both. */}
              <div className="flex flex-wrap gap-2">
                <button className="btn btn-primary !py-1.5 text-xs" onClick={save}>
                  <Check className="h-3.5 w-3.5" /> {t("common.save")}
                </button>
                <button className="btn btn-ghost !py-1.5 text-xs" onClick={closeEditor}>
                  <X className="h-3.5 w-3.5" /> {t("common.cancel")}
                </button>
              </div>
            </div>
          ) : messageMode === "narrate" ? (
            <p className="chat-narration whitespace-pre-wrap italic leading-relaxed">
              {message.content}
            </p>
          ) : messageMode === "ooc" ? (
            <p className="chat-ooc whitespace-pre-wrap rounded-lg border border-dashed border-ink-600 px-3 py-2 leading-relaxed text-mist">
              {message.content}
            </p>
          ) : (
            // A version cut in the middle of an action shows it closed, not a bare asterisk.
            <RpText
              text={interrupted || isCutAtCeiling(message) || stopped ? closeOpenAction(message.content) : message.content}
            />
          )}
        </div>

        {/* Not live: the page says it once, as the reply comes in, and a screen reader finds it here.
            The buttons go under one another when they do not fit side by side. */}
        {/* In a column narrower than any phone's (beside the side panel, at the largest text), the
            buttons take a thinner side: their words then stand whole where they can. The line and
            its buttons have the message's whole width there, as its text has. */}
        {cut && editing === null && (
          <div className="mt-1.5 flex flex-col items-start gap-1.5">
            <p data-ceiling className="text-xs leading-snug text-mist-dim">{cut.text}</p>
            {offered.length > 0 && (
              <div data-cut-actions className="flex max-w-full flex-wrap gap-1.5">
                {offered.map((action) => (
                  <button
                    key={action}
                    type="button"
                    // There too, a word wider than the whole button is broken rather than run out of it.
                    className="btn btn-ghost max-w-full whitespace-normal !py-1.5 text-xs @max-[240px]/column:!px-[8px] @max-[240px]/column:[overflow-wrap:anywhere]"
                    disabled={helping !== null || counting}
                    onClick={() => void help(action)}
                  >
                    {helping === action && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    {helpWords[action]}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Swipes. 44px buttons on a touch screen, and the row gives the height back. */}
        {canSwipe && editing === null && (
          <div className="msg-swipes mt-1.5 flex items-center gap-1.5 pointer-coarse:mt-0 pointer-coarse:-mb-2.5 pointer-coarse:gap-0">
            <button
              ref={previous}
              className="rounded p-1.5 transition-colors hover:text-parchment disabled:opacity-30 md:p-0.5 pointer-coarse:p-3.5 md:pointer-coarse:p-3.5"
              disabled={message.active_index === 0 || busy}
              onClick={() => {
                if (at() > 0) void swipe(at() - 1);
              }}
              aria-label={t("chat.message.prevVariantAriaLabel")}
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <span className="font-mono text-[0.7rem]">
              {message.active_index + 1}/{variants.length}
            </span>
            <button
              ref={next}
              className="rounded p-1.5 transition-colors hover:text-parchment disabled:opacity-30 md:p-0.5 pointer-coarse:p-3.5 md:pointer-coarse:p-3.5"
              disabled={busy || (pastTheLast && (!isLast || counting || Boolean(message.meta?.greeting)))}
              onClick={() => {
                if (at() < variants.length - 1) void swipe(at() + 1);
                // A new reply only from the last version the server holds (the button is disabled
                // there on a greeting or an older reply), never past one that a press not yet
                // answered is on its way to: that press would cost a reply nobody saw coming.
                else if (asked.current === null) onRegenerate();
              }}
              aria-label={pastTheLast ? costing(t("chat.message.nextVariantAriaLabel"), redoCost) : t("chat.message.nextVariantAriaLabel")}
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function IconButton({
  children,
  title,
  onClick,
  danger = false,
  disabled = false,
  ref,
}: {
  children: React.ReactNode;
  title: string;
  onClick: () => void;
  danger?: boolean;
  disabled?: boolean;
  ref?: React.Ref<HTMLButtonElement>;
}) {
  return (
    <button
      ref={ref}
      title={title}
      onClick={onClick}
      disabled={disabled}
      className={clsx(
        // No colour of its own: it takes the row's (.msg-actions), and its hover colours go before that.
        "rounded-md p-1.5 transition-colors disabled:cursor-wait pointer-coarse:p-[15px]",
        danger ? "hover:bg-blood/15 hover:text-blood" : "hover:bg-ink-700 hover:text-parchment",
      )}
    >
      {children}
    </button>
  );
}
