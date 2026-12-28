import { CardSummary } from "@/components/chat/CardSummary";
import { ConversationTitle } from "@/components/chat/ConversationTitle";
import { Avatar } from "@/components/ui/Avatar";
import { CLEAR_OF_IT, ClearSearch } from "@/components/ui/ClearSearch";
import { useConfirm } from "@/components/ui/Confirm";
import { keptOnDelete } from "@/components/spending/keptOnDelete";
import { EmptyState } from "@/components/ui/EmptyState";
import { Found } from "@/components/ui/Found";
import { LoadFailure } from "@/components/ui/LoadFailure";
import { data } from "@/data";
import { fold } from "@/engine";
import { useT } from "@/i18n/useT";
import { clearDraft, pruneDrafts } from "@/lib/drafts";
import { describeError } from "@/lib/errors";
import { TITLE_MAX } from "@/lib/oneLineText";
import { personaPlayed } from "@/lib/persona";
import { keptByThePage } from "@/lib/spending";
import { onTaken, taking } from "@/lib/taking";
import { isolated, smallPortrait, timeAgo } from "@/lib/utils";
import type { Conversation, ConversationFound, Persona } from "@/types";
import { clsx } from "clsx";
import { BookOpenText, GitBranch, MessagesSquare, Pencil, PenLine, Search, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { Link } from "react-router";

/** How long the search waits after the last letter before asking the server to read the messages. */
const SEARCH_AFTER_MS = 300;

/** What the server said of some words: the conversations a message of which holds them, or that it
 *  could not say. */
type Searched = { text: string; found: ReadonlyMap<string, ConversationFound> } | { text: string; failed: true };

export function ChatListPage() {
  const t = useT();
  const confirm = useConfirm();
  // The conversation whose card is shown in short, and the personas, for the {{user}} of its card.
  const [summaryOf, setSummaryOf] = useState<Conversation | null>(null);
  const [personas, setPersonas] = useState<Persona[] | null>(null);
  const [conversations, setConversations] = useState<Conversation[] | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [withDraft, setWithDraft] = useState<Set<string>>(new Set());
  const [failure, setFailure] = useState<{ error: unknown } | null>(null);
  // Each said on the conversation it was asked of, until the next change.
  const [writeErrors, setWriteErrors] = useState<{ id: string; error: unknown }[]>([]);

  const failedOn = ({ id }: Conversation) => writeErrors.find((one) => one.id === id);

  /** A change asked of one conversation, and whether the server took it. */
  async function write(id: string, change: () => Promise<unknown>) {
    setWriteErrors([]);
    try {
      await change();
      return true;
    } catch (error) {
      setWriteErrors([{ id, error }]);
      // It may have gone through all the same; a list that cannot be read either stays as it is.
      data.conversations.list().then(setConversations, () => {});
      return false;
    }
  }

  async function saveRename(convo: Conversation) {
    const title = renameDraft.trim();
    setRenamingId(null);
    if (!title || title === convo.title) return;
    // The title as it was stored, which the answer gives: a tab pasted in is a space there.
    let stored = title;
    const renamed = () => data.conversations.update(convo.id, { title }).then((c) => { stored = c.title; });
    if (await write(convo.id, renamed)) {
      setConversations((prev) =>
        prev ? prev.map((c) => (c.id === convo.id ? { ...c, title: stored } : c)) : prev,
      );
    }
  }

  const load = () => {
    // Without them a card says "you" for {{user}}: no reason to fail the list over it. Read again
    // with the list, so that Retry after a failed first load brings them back too.
    data.personas.list().then(setPersonas, () => {});
    return data.conversations
      .list()
      .then((list) => {
        setConversations(list);
        setFailure(null);
        // also drops drafts left behind by conversations deleted elsewhere
        setWithDraft(pruneDrafts(list.map((c) => c.id)));
      })
      .catch((error) => setFailure({ error }));
  };
  useEffect(() => {
    load();
  }, []);
  // A deletion begun here goes on though the list is left, and may end once it is back.
  useEffect(() => onTaken(({ kind }) => kind === "conversation", ({ kind, id, gone, refused }) => {
    if (refused.length) setWriteErrors((before) => [...refused, ...before]);
    if (kind === "history") return;
    if (kind === "conversation" && gone) setConversations((before) => before && before.filter((convo) => convo.id !== id));
    // Refused, it may have gone through all the same.
    data.conversations.list().then(setConversations, () => {});
  }), []);

  // The titles and the characters' names are searched here, at once; the messages by the server, which
  // searches two characters or more, once the typing pauses. The previous question is dropped, and one
  // left unanswered ends as a failure rather than a wait that never ends.
  const [query, setQuery] = useState("");
  const [searched, setSearched] = useState<Searched | null>(null);
  const typed = query.trim();
  const asksServer = Array.from(typed).length >= 2;
  useEffect(() => {
    if (!asksServer) return;
    const asking = new AbortController();
    const timer = setTimeout(() => {
      data.conversations.search(typed, { signal: asking.signal, within: data.patience }).then(
        (found) => setSearched({ text: typed, found: new Map(found.map((one) => [one.id, one])) }),
        () => {
          if (!asking.signal.aborted) setSearched({ text: typed, failed: true });
        },
      );
    }, SEARCH_AFTER_MS);
    return () => {
      clearTimeout(timer);
      asking.abort();
    };
  }, [typed, asksServer]);
  // Taken only for the words in the field now: an answer to earlier ones is not.
  const answer = asksServer && searched?.text === typed ? searched : null;
  const searching = asksServer && !answer;
  const searchFailed = !!answer && "failed" in answer;
  const byMessage = answer && "found" in answer ? answer.found : null;

  // What the row shows, folded as the server folds the messages: "eloise" finds "Éloïse".
  const words = fold(typed);
  const byTitle = (convo: Conversation) => !!words && [
    convo.title || t("chatList.newConversationFallback"),
    convo.character?.name ?? t("chatList.deletedCharacter"),
  ].some((text) => fold(text).includes(words));
  const shown = !conversations || !typed
    ? conversations
    : conversations.filter((convo) => byTitle(convo) || byMessage?.has(convo.id));
  // A conversation found by its title or its name opens at its end; found by a message alone, at it,
  // with the words, which a long reply may hold far below its top.
  const foundIn = (convo: Conversation) => (typed && !byTitle(convo) ? byMessage?.get(convo.id) : undefined);
  const opening = (convo: Conversation) => {
    const found = foundIn(convo);
    return found
      ? `/chat/${convo.id}?${new URLSearchParams({ at: String(found.position), q: typed })}`
      : `/chat/${convo.id}`;
  };
  const missed = searching
    ? t("chatList.searchingMessages")
    : searchFailed
      ? t("chatList.searchFailed")
      : t(asksServer ? "chatList.noMatch" : "chatList.noTitleMatch");

  async function remove(e: React.MouseEvent, convo: Conversation) {
    e.preventDefault();
    e.stopPropagation();
    const question = t("chatList.confirmDelete", { title: isolated(convo.title || t("chatList.untitled")) });
    const kept = keptOnDelete(t);
    // What goes with it, from the counts the list already has: no read of its own on a bad link.
    const facts = convo.fact_count === undefined ? null : t("chatList.factCount", { count: convo.fact_count });
    const count = convo.message_count ?? 0;
    const goes = facts === null
      ? null
      : count
        ? t("chatList.confirmDeleteWhat", { count, facts })
        : t("chatList.confirmDeleteMemory", { facts });
    const details = goes === null ? kept?.details : <><p>{goes}</p>{kept?.details}</>;
    const asked = { action: t("common.delete"), danger: true, details };
    const gone = () => data.conversations.remove(convo.id, { forgetName: kept?.forgetName() ?? false });
    if (keptByThePage()) {
      // Its name is on a key for each day it was called on: the question stays while they are written,
      // and says itself what fails, with nothing deleted then.
      setWriteErrors([]);
      const deletion = taking({ kind: "conversation", id: convo.id }, gone);
      await confirm(question, { ...asked, work: deletion.work });
      return deletion.left();
    }
    if (await confirm(question, asked) && await write(convo.id, gone)) {
      clearDraft(convo.id);
      load();
    }
  }

  return (
    // Gutters of 24px at most: layout, not text, so that a very large text keeps its room.
    <div className="mx-auto max-w-3xl px-[min(1.5rem,24px)] py-10">
      <header className="mb-8 animate-rise">
        {/* One long word at the largest text ("Unterhaltungen", "Conversaciones"): broken, not past the screen. */}
        <h1 className="font-display text-3xl font-semibold break-words hyphens-auto">{t("nav.conversations")}</h1>
        <p className="mt-1 text-mist">{t("chatList.subtitle")}</p>
      </header>

      {!failure && !!conversations?.length && (
        <div role="search" className="relative mb-5">
          {/* The icon and the field's sides in pixels at most: layout, not text, which stays at 16px on a
              phone. In rem, the largest text would leave its words a third less room. */}
          <Search className="pointer-events-none absolute left-[12px] top-1/2 size-[16px] -translate-y-1/2 text-mist-dim" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("chatList.searchPlaceholder")}
            aria-label={t("chatList.searchPlaceholder")}
            className={clsx("field pl-[min(2.25rem,36px)] pr-[min(0.85rem,14px)]", query && CLEAR_OF_IT)}
            enterKeyHint="search"
            autoComplete="off"
            spellCheck={false}
          />
          <ClearSearch value={query} onClear={() => setQuery("")} />
        </div>
      )}
      {failure ? (
        <LoadFailure error={failure.error} onRetry={load} />
      ) : shown === null ? (
        <div className="text-mist animate-pulse-soft">{t("common.loading")}</div>
      ) : conversations?.length === 0 ? (
        <EmptyState icon={MessagesSquare} title={t("chatList.emptyState.title")}>
          {t("chatList.emptyState.body")}
        </EmptyState>
      ) : shown.length === 0 ? (
        <p role="status" className="text-sm text-mist [overflow-wrap:anywhere]">{missed}</p>
      ) : (
        <div className="stagger flex flex-col gap-3">
          {shown.map((convo) => (
            // A container: under 16rem of its own width, as on a phone of 320px or under very large text,
            // the name and the title go under the avatar and its buttons, as a message's do in a
            // conversation, and are read whole there: beside them, the name kept a letter or two. Its
            // sides and gaps in px, which the largest text leaves the words.
            <Link
              key={convo.id}
              to={opening(convo)}
              className="group panel @container/row flex flex-wrap items-center gap-[16px] px-[20px] py-[16px] transition-all hover:-translate-y-0.5 hover:border-ember-600/40"
            >
              {convo.character ? (
                // The card in short, as from the conversation's own header; the rest of the row opens the conversation.
                <button
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setSummaryOf(convo);
                  }}
                  className="shrink-0 rounded-xl transition-opacity hover:opacity-80"
                  aria-label={t("chat.cardSummary.aboutAriaLabel", { name: convo.character.name })}
                  title={t("chat.cardSummary.aboutAriaLabel", { name: convo.character.name })}
                  aria-haspopup="dialog"
                >
                  <Avatar name={convo.character.name} src={smallPortrait(convo.character)} className="h-12 w-12 text-lg" />
                </button>
              ) : (
                <Avatar name="?" className="h-12 w-12 shrink-0 text-lg" />
              )}
              <div className="min-w-0 flex-1 @max-[16rem]/row:order-last @max-[16rem]/row:basis-full">
                {/* Below sm a badge is its icon, its word kept for a screen reader: on a phone the line has
                    about 140px, and the words would push the name out of it. */}
                <div className="flex items-baseline gap-2">
                  <h2 className="truncate font-display font-semibold @max-[16rem]/row:whitespace-normal @max-[16rem]/row:break-words">
                    {convo.character?.name ?? t("chatList.deletedCharacter")}
                  </h2>
                  {convo.character?.kind === "scenario" && (
                    <span
                      className="flex shrink-0 items-center gap-1 rounded-full border border-arcane-500/40 bg-arcane-glow px-1.5 py-0.5 font-display text-[0.65rem] text-arcane-300 sm:px-2"
                      title={t("chat.panel.kindScenario")}
                    >
                      <BookOpenText className="h-2.5 w-2.5" />
                      <span className="sr-only sm:not-sr-only">{t("chat.panel.kindScenario")}</span>
                    </span>
                  )}
                  {convo.forked_from && (
                    <span
                      className="flex shrink-0 items-center gap-1 rounded-full border border-arcane-500/40 bg-arcane-glow px-1.5 py-0.5 font-display text-[0.65rem] text-arcane-300 sm:px-2"
                      title={t("chatList.forkedBadge")}
                    >
                      <GitBranch className="h-2.5 w-2.5" />
                      <span className="sr-only sm:not-sr-only">{t("chatList.forkedBadge")}</span>
                    </span>
                  )}
                  {withDraft.has(convo.id) && (
                    <span
                      className="flex shrink-0 items-center gap-1 rounded-full border border-ember-600/40 bg-ember-glow px-1.5 py-0.5 font-display text-[0.65rem] text-ember-300 sm:px-2"
                      title={t("chatList.draftTooltip")}
                    >
                      <PenLine className="h-2.5 w-2.5" />
                      <span className="sr-only sm:not-sr-only">{t("chatList.draftBadge")}</span>
                    </span>
                  )}
                  {/* Below sm on the second line, where the title gives way to it, not the name. */}
                  <span className="hidden shrink-0 text-xs text-mist-dim sm:inline">
                    {timeAgo(convo.active_at, t)}
                  </span>
                </div>
                {renamingId === convo.id ? (
                  <input
                    // As high as a finger needs on a touch screen, its text at the size where an iPhone does
                    // not zoom into it.
                    className="field mt-0.5 !w-full !rounded-md !px-1.5 !py-0.5 text-sm not-pointer-coarse:!min-h-0 pointer-coarse:text-[max(16px,0.875rem)]"
                    value={renameDraft}
                    maxLength={TITLE_MAX}
                    autoFocus
                    onClick={(e) => e.preventDefault()}
                    onChange={(e) => setRenameDraft(e.target.value)}
                    onBlur={() => saveRename(convo)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") saveRename(convo);
                      if (e.key === "Escape") setRenamingId(null);
                    }}
                  />
                ) : (
                  // Narrow, the time, the title and the count are one text that goes on to as many lines
                  // as it needs: on one, the title took them all, and the count had none.
                  <p className="text-sm text-mist @max-[16rem]/row:break-words @max-[16rem]/row:[&_span]:whitespace-normal @max-[16rem]/row:[&>span]:block">
                    <ConversationTitle
                      title={convo.title || t("chatList.newConversationFallback")}
                      lead={<span className="sm:hidden">{timeAgo(convo.active_at, t)} · </span>}
                      tail={` · ${t("chatList.messageCount", { count: convo.message_count ?? 0 })}`}
                    />
                  </p>
                )}
              </div>
              {/* Together, at the end of the avatar's line where the row is narrow, and there as wide as a
                  finger's reach whatever the text's size: apart, each alone on its line under the largest
                  text, they came a screen before the name of the conversation they go with. */}
              <div className="flex shrink-0 gap-[16px] @max-[16rem]/row:ml-auto">
                <button
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setRenameDraft(convo.title || "");
                    setRenamingId(convo.id);
                  }}
                  className={`hover-actions rounded-lg p-2 text-mist-dim hover:bg-ink-700 hover:text-parchment pointer-coarse:p-3.5 ${NARROW_ACTION}`}
                  aria-label={t("chatList.renameLabel")}
                >
                  <Pencil className="h-4 w-4" />
                </button>
                <button
                  onClick={(e) => remove(e, convo)}
                  className={`hover-actions rounded-lg p-2 text-mist-dim hover:bg-blood/15 hover:text-blood pointer-coarse:p-3.5 ${NARROW_ACTION}`}
                  aria-label={t("common.delete")}
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
              <FoundLine found={foundIn(convo)} words={typed} />
              {failedOn(convo) && (
                <p
                  role="alert"
                  className="basis-full rounded-lg border border-blood/40 bg-blood/10 px-3 py-2 text-sm text-blood @max-[16rem]/row:order-last"
                >
                  {describeError(failedOn(convo)!.error, t)}
                </p>
              )}
            </Link>
          ))}
        </div>
      )}
      {!!shown?.length && (searching || searchFailed) && (
        <p role="status" className="mt-4 text-sm text-mist-dim">
          {t(searching ? "chatList.searchingMessages" : "chatList.searchFailed")}
        </p>
      )}
      {summaryOf?.character && (
        <CardSummary
          character={summaryOf.character}
          persona={personaPlayed(personas, summaryOf.persona_id)}
          onClose={() => setSummaryOf(null)}
        />
      )}
    </div>
  );
}

/** A button of a narrow row: a finger's reach, 44px each way at the least, its icon in the middle and
 *  its sides in px, which the largest text does not grow. */
const NARROW_ACTION = "@max-[16rem]/row:grid @max-[16rem]/row:place-items-center @max-[16rem]/row:!p-[6px] @max-[16rem]/row:min-h-[44px] @max-[16rem]/row:min-w-[44px]";

/** The words around those found in a message, under the row and its whole width: beside the
 *  buttons, a phone would give them a few words a line. */
function FoundLine({ found, words }: { found: ConversationFound | undefined; words: string }) {
  if (!found) return null;
  return (
    // After the name and the title wherever they are, under the avatar too.
    <p className="min-w-0 basis-full text-sm text-mist [overflow-wrap:anywhere] @max-[16rem]/row:order-last">
      <Found text={found.excerpt} words={words} />
    </p>
  );
}
