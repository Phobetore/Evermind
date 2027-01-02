import { CharacterCard } from "@/components/cards/CharacterCard";
import { ImportModal } from "@/components/cards/ImportModal";
import { LibraryModal } from "@/components/cards/LibraryModal";
import { EmptyState } from "@/components/ui/EmptyState";
import { LoadFailure } from "@/components/ui/LoadFailure";
import { TagText } from "@/components/ui/Tag";
import { data } from "@/data";
import { fold, tagFound } from "@/engine";
import { useT } from "@/i18n/useT";
import { describeError } from "@/lib/errors";
import { onTaken } from "@/lib/taking";
import type { Character, CharacterTile, Kind } from "@/types";
import { clsx } from "clsx";
import { FileUp, LibraryBig, Plus, Search, Sparkles, Star } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";

/** On a phone these three show their word, small, under their icon: by the icon alone a newcomer
 *  cannot tell which opens the library. They share a row of their own, Create taking the line under
 *  it, and a button goes whole onto the next line rather than break its word, unless that word alone
 *  is wider than the screen. */
const LABELLED_ON_PHONE =
  "max-sm:max-w-full max-sm:flex-1 max-sm:flex-col max-sm:gap-1 max-sm:whitespace-normal max-sm:!px-2 max-sm:!py-1.5 max-sm:text-xs max-sm:[overflow-wrap:break-word]";

/** How long the search waits after the last letter before asking the server to read the descriptions. */
const SEARCH_AFTER_MS = 300;

/** What the server said of a text: the cards whose description holds it, or that it could not say. */
type Described = { text: string; ids: ReadonlySet<string> } | { text: string; failed: true };

const TABS: { value: Kind | "all"; labelKey: string }[] = [
  { value: "all", labelKey: "home.tabs.all" },
  { value: "character", labelKey: "home.tabs.characters" },
  { value: "scenario", labelKey: "home.tabs.scenarios" },
];

export function HomePage() {
  const t = useT();
  const [characters, setCharacters] = useState<CharacterTile[] | null>(null);
  const [tab, setTab] = useState<Kind | "all">("all");
  const [query, setQuery] = useState("");
  const [described, setDescribed] = useState<Described | null>(null);
  const [activeTag, setActiveTag] = useState<string | null>(null);
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [failure, setFailure] = useState<{ error: unknown } | null>(null);
  // Said on the card whose star did not go through, or whose deletion was refused once its window was left,
  // until the next star.
  const [failures, setFailures] = useState<{ id: string; error: unknown }[]>([]);
  const [showLibrary, setShowLibrary] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const searchField = useRef<HTMLInputElement>(null);

  // The light list: what a tile draws, without the long fields that make the whole one megabytes.
  const load = () =>
    data.characters.tiles().then((list) => {
      setCharacters(list);
      setFailure(null);
    }, (error) => setFailure({ error }));
  useEffect(() => {
    load();
  }, []);

  // A card's deletion goes on though its window is left.
  useEffect(() => onTaken(({ kind }) => kind === "card", ({ kind, id, gone, refused }) => {
    if (refused.length) setFailures((before) => [...refused, ...before]);
    if (kind !== "card") return;
    if (gone) setCharacters((before) => before && before.filter((card) => card.id !== id));
    data.characters.tiles().then(setCharacters, () => {});
  }), []);

  // The star is all a favourite changes on a tile; the card returned is a whole one.
  const replace = (updated: Character) =>
    setCharacters((prev) => (prev
      ? prev.map((c) => (c.id === updated.id ? { ...c, is_favorite: updated.is_favorite } : c))
      : prev));

  async function toggleFavorite(character: CharacterTile) {
    setFailures([]);
    try {
      replace(await data.characters.update(character.id, { is_favorite: !character.is_favorite }));
    } catch (error) {
      setFailures([{ id: character.id, error }]);
      // It may have gone through all the same: the star shows what the server holds.
      data.characters.get(character.id).then(replace, () => {});
    }
  }

  // The names, taglines and tags are searched here, at once; the descriptions, which the light list does
  // not carry, by the server once the typing pauses. The previous question is dropped, and one left
  // unanswered (a phone changing networks) ends as a failure rather than a wait that never ends.
  const typed = query.trim();
  useEffect(() => {
    if (!typed) return;
    const asking = new AbortController();
    const timer = setTimeout(() => {
      data.characters.search(typed, { signal: asking.signal, within: data.patience }).then(
        (ids) => setDescribed({ text: typed, ids: new Set(ids) }),
        () => {
          if (!asking.signal.aborted) setDescribed({ text: typed, failed: true });
        },
      );
    }, SEARCH_AFTER_MS);
    return () => {
      clearTimeout(timer);
      asking.abort();
    };
  }, [typed]);
  const answer = typed !== "" && described?.text === typed ? described : null;
  const searching = typed !== "" && !answer;
  const searchFailed = !!answer && "failed" in answer;

  // Folded as the server folds the descriptions: "frere" finds "Frère Anselme". Typed but folded to
  // nothing, combining marks alone, it finds nothing, as it does there.
  const words = fold(typed);
  const holds = (text: string) => !typed || (!!words && fold(text).includes(words));
  // Found by the server or here, a card is then held to the tab, the tag and the favourites alike.
  const found = (characters ?? []).filter((c) => (tab === "all" || c.kind === tab)
    && ([c.name, c.tagline].some(holds)
      || tagFound(typed, c.tags)
      || (!!answer && "ids" in answer && answer.ids.has(c.id))));
  // A search that finds nothing leaves the tags of the tab in place rather than an empty row, and
  // the chosen tag is always there to be let go of.
  const inTab = (characters ?? []).filter((c) => tab === "all" || c.kind === tab);
  const someTags = [...new Set((found.length ? found : inTab).flatMap((c) => c.tags))].slice(0, 12);
  const allTags = activeTag && !someTags.includes(activeTag) ? [activeTag, ...someTags] : someTags;
  const shown = characters && found.filter((c) =>
    (!activeTag || c.tags.includes(activeTag)) && (!favoritesOnly || c.is_favorite));

  // What left the page empty. The search is named only when it found nothing itself, here on this
  // tab; when it did find cards, the tag or the favourites that hid them are what is true to say.
  // The tag likewise only when no card found carries it: otherwise the favourites hid them.
  const missed = typed && found.length === 0
    ? t(tab === "all" ? "home.noMatch.words" : "home.noMatch.wordsHere", { text: typed })
    : activeTag && !found.some((c) => c.tags.includes(activeTag)) ? t("home.noMatch.tag", { tag: activeTag })
      : favoritesOnly ? t("home.noMatch.favorites")
        : t(tab === "scenario" ? "home.noMatch.scenarios" : "home.noMatch.characters");
  function showAll() {
    setQuery("");
    setActiveTag(null);
    setFavoritesOnly(false);
    setTab("all");
    // The button leaves with the sentence: the focus goes where the next search is typed.
    searchField.current?.focus();
  }

  return (
    <div className="mx-auto max-w-6xl px-4 py-6 sm:px-6 sm:py-10 lg:px-10">
      <header className="mb-6 animate-rise sm:mb-8">
        {/* Under very large text on a phone the title stops growing where its longest word
            ("Geschichte.") still fits the column, so that no word of it is ever cut; breaking
            anywhere is only the last resort, on a screen narrower than any phone. */}
        <h1 className="font-display text-3xl font-semibold tracking-tight max-sm:text-[length:min(1.875rem,15vw)] max-sm:[overflow-wrap:anywhere] sm:text-4xl lg:text-[2.75rem]">
          {t("home.hero.title")}<span className="text-ember-400">.</span>
        </h1>
        {/* Its lines as even as they can be: never a word alone on the last. */}
        <p className="mt-2 max-w-xl text-balance text-mist">{t("home.hero.subtitle")}</p>
      </header>

      {/* One wrapping row where there is room; below sm, three: tabs, search, then the actions. */}
      <div className="mb-5 flex flex-col gap-3 sm:mb-6 sm:flex-row sm:flex-wrap sm:items-center">
        <div className="flex flex-wrap rounded-xl border border-ink-700 bg-ink-900 p-1">
          {TABS.map(({ value, labelKey }) => (
            <button
              key={value}
              onClick={() => setTab(value)}
              className={clsx(
                // Each tab as wide as its label, the spare room shared: equal widths would break the
                // longest label at 320 pixels. Under very large text the row wraps between the tabs,
                // and a word breaks only where it alone is wider than the screen.
                "max-w-full flex-auto rounded-lg px-2 py-3 font-display text-sm font-medium transition-colors [overflow-wrap:break-word] sm:flex-none sm:px-4 sm:not-pointer-coarse:py-1.5",
                tab === value
                  ? "bg-ink-700 text-parchment shadow-sm"
                  : "text-mist hover:text-parchment",
              )}
            >
              {t(labelKey)}
            </button>
          ))}
        </div>

        {/* A floor over 192px pushes Create onto a line of its own at 1280px. */}
        <div role="search" className="relative sm:min-w-48 sm:flex-1">
          {/* The icon and the field's sides in pixels at most, as in the list of conversations: in rem, the
              largest text would leave what it searches a third less room on a phone. */}
          <Search className="pointer-events-none absolute left-[12px] top-1/2 size-[16px] -translate-y-1/2 text-mist-dim" />
          <input
            ref={searchField}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("home.searchPlaceholder")}
            aria-label={t("home.searchLabel")}
            className="field pl-[min(2.25rem,36px)] pr-[min(0.85rem,14px)]"
          />
        </div>

        {/* display:contents from sm up, so the four actions go back to being
            direct children of the wrapping row on wider screens. */}
        <div className="flex flex-wrap gap-3 sm:contents">
          <button
            className={clsx(
              "btn " + LABELLED_ON_PHONE,
              favoritesOnly
                ? "border border-ember-500/60 bg-ember-glow text-ember-300"
                : "btn-ghost",
            )}
            onClick={() => setFavoritesOnly(!favoritesOnly)}
            title={t("home.favoritesOnlyTitle")}
            aria-pressed={favoritesOnly}
          >
            <Star className={clsx("h-4 w-4", favoritesOnly && "fill-current")} />
            <span>{t("home.favorites")}</span>
          </button>
          <button
            className={"btn btn-ghost " + LABELLED_ON_PHONE}
            onClick={() => setShowLibrary(true)}
            title={t("home.libraryTitle")}
          >
            <LibraryBig className="h-4 w-4" />
            <span>{t("home.library")}</span>
          </button>
          <button
            className={"btn btn-ghost " + LABELLED_ON_PHONE}
            onClick={() => setImportOpen(true)}
            title={t("home.importTitle")}
          >
            <FileUp className="h-4 w-4" />
            <span>{t("home.import")}</span>
          </button>
          <Link to="/characters/new" className="btn btn-primary w-full sm:w-auto sm:flex-none">
            <Plus className="h-4 w-4" />
            {t("home.create")}
          </Link>
        </div>
      </div>

      {/* On a touch screen a chip answers 7px beyond what is drawn: the rail has that much padding, which
          its scrolling would clip otherwise, and wrapped rows are far enough apart for those areas not to meet. */}
      {allTags.length > 0 && (
        <div className="-mx-4 mb-5 flex gap-2 overflow-x-auto px-4 pb-1 pointer-coarse:gap-y-5 pointer-coarse:py-2 sm:mx-0 sm:mb-6 sm:flex-wrap sm:overflow-x-visible sm:px-0 sm:pb-0">
          {allTags.map((tag) => (
            <button
              key={tag}
              onClick={() => setActiveTag(activeTag === tag ? null : tag)}
              className={clsx(
                "touch-target max-w-full shrink-0 rounded-full border px-3 py-1.5 font-display text-xs font-medium transition-colors sm:py-1",
                activeTag === tag
                  ? "border-ember-500 bg-ember-glow text-ember-300"
                  : "border-ink-600 text-mist hover:border-ink-500 hover:text-parchment",
              )}
            >
              <TagText tag={tag} />
            </button>
          ))}
        </div>
      )}

      {failure ? (
        <LoadFailure error={failure.error} onRetry={load} />
      ) : shown === null ? (
        <div className="card-grid grid grid-cols-2 gap-3 sm:gap-5 md:grid-cols-3 xl:grid-cols-4">
          {Array.from({ length: 8 }).map((_, i) => (
            <div key={i} className="aspect-[2/3] animate-pulse-soft rounded-2xl bg-ink-850 sm:aspect-[3/4]" />
          ))}
        </div>
      ) : shown.length === 0 && searching ? (
        // Not the empty page yet: the descriptions may still hold the text.
        <p role="status" className="text-sm text-mist-dim">{t("home.searchingDescriptions")}</p>
      ) : shown.length === 0 && !!characters?.length ? (
        // Cards exist: the newcomer's page would tell the person to install one.
        <div className="flex animate-fade flex-col items-center gap-4 py-16 text-center">
          <p role="status" className="max-w-full text-mist [overflow-wrap:anywhere] sm:max-w-sm">{missed}</p>
          {/* Under very large text its label takes two lines rather than run past the screen. */}
          <button className="btn btn-ghost max-w-full whitespace-normal" onClick={showAll}>{t("home.noMatch.showAll")}</button>
        </div>
      ) : shown.length === 0 ? (
        <EmptyState icon={Sparkles} title={t("home.emptyState.title")}>
          <span className="block">
            {t("home.emptyState.before")}{" "}
            <button className="font-semibold text-ember-300 underline-offset-2 hover:underline" onClick={() => setShowLibrary(true)}>
              {t("home.emptyState.libraryLink")}
            </button>
            {t("home.emptyState.after")}
          </span>
        </EmptyState>
      ) : (
        <div className="stagger card-grid grid grid-cols-2 gap-3 sm:gap-5 md:grid-cols-3 xl:grid-cols-4">
          {shown.map((character) => (
            <CharacterCard
              key={character.id}
              character={character}
              onToggleFavorite={toggleFavorite}
              error={failures.filter(({ id }) => id === character.id).map(({ error }) => describeError(error, t))[0]}
            />
          ))}
        </div>
      )}
      {shown && shown.length > 0 && searching && (
        <p role="status" className="mt-4 text-sm text-mist-dim">{t("home.searchingDescriptions")}</p>
      )}
      {searchFailed && !failure && (
        <p role="status" className="mt-4 text-sm text-mist">{t("home.searchFailed")}</p>
      )}

      {showLibrary && (
        <LibraryModal
          onClose={() => setShowLibrary(false)}
          onInstalled={load}
        />
      )}

      {importOpen && (
        <ImportModal
          onClose={() => setImportOpen(false)}
          onImported={load}
        />
      )}
    </div>
  );
}
