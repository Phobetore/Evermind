import { CardTags } from "@/components/cards/CardTags";
import { CharacterGreetings, type OpeningShown } from "@/components/cards/CharacterGreetings";
import { CharacterNotes } from "@/components/cards/CharacterNotes";
import { StartChatModal } from "@/components/cards/StartChatModal";
import { CardExport } from "@/components/cards/CardExport";
import { SpentLine } from "@/components/spending/SpentLine";
import { WhatTheModelReads } from "@/components/cards/WhatTheModelReads";
import { ConversationTitle } from "@/components/chat/ConversationTitle";
import { Avatar } from "@/components/ui/Avatar";
import { LoadFailure } from "@/components/ui/LoadFailure";
import { PageWait } from "@/components/ui/PageWait";
import { Tag } from "@/components/ui/Tag";
import { data } from "@/data";
import { speakingName } from "@/engine";
import { useT } from "@/i18n/useT";
import { describeError } from "@/lib/errors";
import { NO_PERSONA_NAME } from "@/lib/persona";
import { onTaken } from "@/lib/taking";
import { firstCodePoints, mediumPortrait, previewMacros, timeAgo } from "@/lib/utils";
import type { Character, CharacterWithLore, Conversation } from "@/types";
import { MessageCircle, Pencil, Star } from "lucide-react";
import { clsx } from "clsx";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";

function CharacterDetail({ id }: { id: string }) {
  const navigate = useNavigate();
  const [search] = useSearchParams();
  const t = useT();
  // Replaced whole by the answer to each write, which carries only a Character's fields. What only
  // the read of the card gives (its lorebook here) is kept in a state of its own, set where the
  // page reads the card, and never read from this one.
  const [character, setCharacter] = useState<Character | null>(null);
  // The active entries of the lorebook: one switched off, the model never reads.
  const [lore, setLore] = useState(0);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [showStart, setShowStart] = useState(false);
  // The opening on show, which a conversation started from this page starts on.
  const [opening, setOpening] = useState<OpeningShown | null>(null);
  // The error, not its sentence: described when drawn, it follows a change of language.
  const [failure, setFailure] = useState<{ error: unknown } | null>(null);
  const [conversationsFailure, setConversationsFailure] = useState<{ error: unknown } | null>(null);
  const [favoriteFailure, setFavoriteFailure] = useState<{ error: unknown } | null>(null);
  // The persona marked as the default, the one a new conversation is played as; none until the list
  // arrives, or if it cannot.
  const [marked, setMarked] = useState<string | null>(null);
  // The name the server gives the player in a new conversation, and in every prompt of it: never a
  // word of the interface.
  const player = marked || NO_PERSONA_NAME;

  useEffect(() => {
    let live = true;
    data.personas.list().then(
      (personas) => live && setMarked(personas.find((persona) => persona.is_default)?.name ?? null),
      () => {},
    );
    return () => {
      live = false;
    };
  }, []);

  const readConversations = useCallback(() => {
    data.conversations.list({ character_id: id }).then((list) => {
      setConversations(list);
      setConversationsFailure(null);
    }, (error) => setConversationsFailure({ error }));
  }, [id]);

  const received = useCallback((c: CharacterWithLore) => {
    setCharacter(c);
    setLore(c.lore_entries.filter((entry) => entry.enabled).length);
  }, []);

  useEffect(() => {
    data.characters
      .get(id)
      .then((c) => {
        received(c);
        if (search.get("start")) setShowStart(true);
      })
      .catch((error) => setFailure({ error }));
    readConversations();
  }, [id, search, readConversations, received]);

  // Her deletion, or that of one of her conversations, goes on though its window is left.
  useEffect(() => onTaken((what) => what.kind === "card" && what.id === id, ({ kind, refused }) => {
    if (refused.length) setFavoriteFailure(refused[refused.length - 1]);
    if (kind === "history") return;
    if (kind === "card") data.characters.get(id).then(received, (error) => setFailure({ error }));
    readConversations();
  }), [id, readConversations, received]);

  // For what the author shows the person (the tagline, the presentation): the persona they will
  // play, else the person reading.
  const you = marked || t("chat.panel.sceneAnchor.youFallback");
  const name = character ? speakingName(character) : "";
  const rawTagline = character?.tagline ?? "";
  // From the card, without a bound of length: read once, and only what three lines can show is
  // laid out. The page draws again when the start window opens or the list arrives.
  const tagline = useMemo(() => firstCodePoints(previewMacros(rawTagline, name, you), 2_000), [rawTagline, name, you]);

  if (failure) return <p className="p-10 text-blood">{describeError(failure.error, t)}</p>;
  if (!character) return <PageWait words={t("common.loading")} />;

  const isScenario = character.kind === "scenario";

  const toggleFavorite = async () => {
    setFavoriteFailure(null);
    try {
      setCharacter(await data.characters.update(character.id, { is_favorite: !character.is_favorite }));
    } catch (error) {
      setFavoriteFailure({ error });
      // It may have gone through all the same: the button shows what the server holds.
      data.characters.get(character.id).then(received, () => {});
    }
  };

  return (
    // Margins that do not grow with very large text: on a small phone they would take the room the
    // buttons' words need.
    <div className="mx-auto max-w-4xl px-[min(1.5rem,24px)] py-10">
      <div className="flex flex-col gap-8 lg:flex-row animate-rise">
        <div className="shrink-0">
          <div className="relative mx-auto w-[min(14rem,100%)] overflow-hidden lg:w-56 rounded-2xl border border-ink-700 shadow-card lg:mx-0">
            <Avatar
              name={character.name}
              src={mediumPortrait(character)}
              rounded="rounded-none"
              className="aspect-[3/4] w-full text-7xl"
            />
          </div>
        </div>

        <div className="min-w-0 flex-1">
          <Tag tone={isScenario ? "arcane" : "ember"}>
            {isScenario ? t("chat.panel.kindScenario") : t("chat.panel.kindCharacter")}
          </Tag>
          {/* Clipped: combining marks stacked on one letter of the name would paint over the
              portrait and the page above it. */}
          <h1 className="mt-2 overflow-clip break-words font-display text-4xl font-semibold tracking-tight">
            {character.name}
          </h1>
          {/* From the card, without a bound of length: two lines at most, and only what they can
              show is laid out. */}
          {character.creator && (
            <p className="mt-1 line-clamp-2 text-sm text-mist [overflow-wrap:anywhere]">
              {t("characters.detail.byCreator", { creator: firstCodePoints(character.creator, 2_000) })}
            </p>
          )}
          {character.character_version && (
            <p className="mt-0.5 line-clamp-2 text-sm text-mist [overflow-wrap:anywhere]">
              {t("characters.detail.version", { version: firstCodePoints(character.character_version, 2_000) })}
            </p>
          )}
          {tagline && (
            <p className="mt-1.5 line-clamp-3 text-lg italic text-parchment-dim [overflow-wrap:anywhere]">{tagline}</p>
          )}
          <CardTags tags={character.tags} />

          {/* Under very large text a button's icon goes above its words, whole, rather than squeeze them or vanish. */}
          <div className="mt-5 flex flex-wrap gap-2">
            <button className="btn btn-primary max-w-full flex-wrap whitespace-normal" onClick={() => setShowStart(true)}>
              <MessageCircle className="h-4 w-4 shrink-0" /> {t("characters.detail.startConversationButton")}
            </button>
            <Link to={`/characters/${character.id}/edit`} className="btn btn-ghost max-w-full flex-wrap whitespace-normal">
              <Pencil className="h-4 w-4 shrink-0" /> {t("characters.detail.editButton")}
            </Link>
            <button
              className={clsx(
                "btn max-w-full flex-wrap whitespace-normal",
                character.is_favorite
                  ? "border border-ember-500/60 bg-ember-glow text-ember-300"
                  : "btn-ghost",
              )}
              onClick={toggleFavorite}
            >
              <Star className={clsx("h-4 w-4 shrink-0", character.is_favorite && "fill-current")} />
              {character.is_favorite ? t("characters.favoritedLabel") : t("characters.addFavoriteTitle")}
            </button>
            <CardExport character={character} />
          </div>
          {character.card_rules === 1 && (
            <Link to={`/characters/${character.id}/edit`} className="mt-3 inline-flex min-h-11 items-center text-xs text-mist-dim underline-offset-2 hover:text-parchment hover:underline">
              {t("characters.detail.rereadable")}
            </Link>
          )}
          {character.incomplete && (
            <p role="status" className="mt-3 rounded-lg border border-blood/40 bg-blood/10 px-4 py-2.5 text-sm text-blood">
              {t("errors.incomplete")}
            </p>
          )}
          {favoriteFailure && (
            <p role="alert" className="mt-3 rounded-lg border border-blood/40 bg-blood/10 px-4 py-2.5 text-sm text-blood">
              {describeError(favoriteFailure.error, t)}
            </p>
          )}

          <CharacterNotes character={character} you={you} />
          {/* As the conversation will get them, and as the model reads them: the player's name. */}
          <CharacterGreetings character={character} you={player} onShown={setOpening} />
          <WhatTheModelReads character={character} lore={lore} you={player} />

          {(conversationsFailure || conversations.length > 0) && (
            <section className="mt-8">
              <h2 className="ui-label mb-3">{t("characters.detail.yourConversationsHeading")}</h2>
              {conversationsFailure ? (
                <LoadFailure error={conversationsFailure.error} onRetry={readConversations} />
              ) : (
                <div className="flex flex-col gap-2">
                  {conversations.map((c) => (
                    <button
                      key={c.id}
                      onClick={() => navigate(`/chat/${c.id}`)}
                      // At a very large text, the age goes under the title rather than squeezing it to nothing.
                      className="panel flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-3 text-left transition-colors hover:border-ember-600/40"
                    >
                      {/* Cut as in the list, its number kept: two branches of a long title read the same otherwise. */}
                      <span className="min-w-[min(6rem,100%)] flex-1 basis-0 font-display text-sm font-medium">
                        <ConversationTitle title={c.title || t("chatList.untitled")} />
                      </span>
                      <span className="max-w-full shrink-0 text-xs text-mist-dim">
                        {t("chatList.messageCount", { count: c.message_count ?? 0 })} · {timeAgo(c.active_at, t)}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </section>
          )}
          {/* What playing with it has cost, its conversations deleted since included. */}
          <div className="mt-3">
            <SpentLine
              query={{ card: character.id, days: "all" }}
              sentence="card"
              name={character.name}
              to={`#/spending?cut=card&key=${encodeURIComponent(character.id)}&per=all`}
              hideWhenNothing
            />
          </div>
        </div>
      </div>

      {showStart && (
        <StartChatModal character={character} opening={opening} onClose={() => setShowStart(false)} />
      )}
    </div>
  );
}

/** Keyed by the id, so that going from one card to another starts afresh
 *  instead of showing the previous card until the next one arrives. */
export function CharacterPage() {
  const { id = "" } = useParams();
  return <CharacterDetail key={id} id={id} />;
}
