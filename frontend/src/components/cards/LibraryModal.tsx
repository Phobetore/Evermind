import { LoadFailure } from "@/components/ui/LoadFailure";
import { Modal } from "@/components/ui/Modal";
import { CardTags } from "@/components/cards/CardTags";
import { Tag } from "@/components/ui/Tag";
import { data } from "@/data";
import { speakingName } from "@/engine";
import { useI18n } from "@/i18n/I18nProvider";
import { installCard, readCardJson, type ReadCard } from "@/lib/cards";
import { describeError } from "@/lib/errors";
import { firstCodePoints, previewMacros } from "@/lib/utils";
import { BookMarked, Check, Download, Loader2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

interface Shelved {
  filename: string;
  has_avatar: boolean;
  read: ReadCard;
  installed: boolean;
}

export function LibraryModal({
  onClose,
  onInstalled,
}: {
  onClose: () => void;
  onInstalled: () => void;
}) {
  const { t, locale } = useI18n();
  const [items, setItems] = useState<Shelved[] | null>(null);
  const [installing, setInstalling] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ error: unknown } | null>(null);

  // What cannot be read is no empty library. A card counts as installed when one has its name.
  const load = () =>
    Promise.all([data.library.list(), data.characters.tiles()]).then(([shelf, characters]) => {
      const names = new Set(characters.map((c) => c.name));
      setItems(shelf.flatMap(({ filename, card, has_avatar }) => {
        // Read as a file of its text would be, so that it is installed with its card kept whole.
        const read = readCardJson(card, JSON.stringify(card), "json");
        return read ? [{ filename, has_avatar, read, installed: names.has(read.character.name) }] : [];
      }));
      setFailure(null);
    }, (error) => setFailure({ error }));
  useEffect(() => {
    load();
  }, []);
  // One cut per list received, for every card of it: a tagline has no bound of length.
  const youFallback = t("chat.panel.sceneAnchor.youFallback");
  const taglines = useMemo(
    () => (items ?? []).map(({ read }) =>
      firstCodePoints(previewMacros(read.character.tagline, speakingName(read.character), youFallback), 2_000)),
    [items, youFallback],
  );

  async function install(item: Shelved) {
    setInstalling(item.filename);
    setError(null);
    try {
      // The portrait first: one that cannot be had leaves nothing made.
      const portrait = item.has_avatar ? await data.file(data.library.avatarUrl(item.filename)) : null;
      await installCard(item.read, portrait);
      await load();
      onInstalled();
    } catch (e) {
      setError(describeError(e, t, t("cards.libraryModal.installError")));
    }
    setInstalling(null);
  }

  return (
    <Modal title={t("home.libraryTitle")} onClose={onClose} wide>
      <p className="mb-4 text-sm leading-relaxed text-mist">{t("cards.libraryModal.description")}</p>
      {failure ? (
        <LoadFailure error={failure.error} onRetry={load} />
      ) : items === null ? (
        <div className="py-8 text-center text-mist animate-pulse-soft">{t("common.loading")}</div>
      ) : items.length === 0 ? (
        <p className="py-8 text-center text-sm text-mist-dim">
          {t("cards.libraryModal.emptyState")}
        </p>
      ) : (
        <div className="flex flex-col gap-3">
          {/* The starter cards are not translated: said above them, before one is installed, in any
              other language. */}
          {locale !== "en" && (
            <p className="text-sm leading-relaxed text-parchment-dim">{t("cards.libraryModal.inEnglish")}</p>
          )}
          {items.map((item, at) => (
            // On a phone the button drops to its own line and the artwork shrinks, so the words get the space.
            // Its sides in px: under the largest text, in rem they took a name the room of a word of it.
            <div
              key={item.filename}
              className="flex flex-wrap items-start gap-3 rounded-xl border border-ink-700 bg-ink-900/60 p-[12px] sm:flex-nowrap sm:justify-between sm:gap-4 sm:p-[16px]"
            >
              {item.has_avatar && (
                <img
                  src={data.library.avatarUrl(item.filename)}
                  alt={item.read.character.name}
                  className="h-[4.5rem] w-14 shrink-0 rounded-lg border border-ink-600 object-cover sm:h-24 sm:w-[4.5rem]"
                  draggable={false}
                />
              )}
              {/* Under the artwork where there is not 6rem beside it: under the largest text the room
                  beside it is a sliver, and a name would run out of the window. */}
              <div className="min-w-0 flex-[1_1_6rem]">
                <div className="flex flex-wrap items-center gap-2">
                  {/* A name longer than the line, under the largest text, is cut between its syllables: those
                      of English, which the cards are written in, as are their taglines and tags. */}
                  <h3 lang="en" className="syllables min-w-0 font-display font-semibold [hyphenate-limit-chars:6]">
                    {item.read.character.name}
                  </h3>
                  <Tag tone={item.read.character.kind === "scenario" ? "arcane" : "ember"}>
                    {item.read.character.kind === "scenario" ? t("chat.panel.kindScenario") : t("chat.panel.kindCharacter")}
                  </Tag>
                  {item.read.character.lore_entries.length > 0 && (
                    <Tag tone="arcane">
                      <span className="inline-flex items-center gap-1">
                        <BookMarked className="h-3 w-3" /> {t("cards.libraryModal.lorebookTag")}
                      </span>
                    </Tag>
                  )}
                </div>
                <p lang="en" className="mt-1 line-clamp-3 text-sm italic leading-snug text-parchment-dim [overflow-wrap:anywhere]">
                  {taglines[at]}
                </p>
                <CardTags tags={item.read.character.tags} whole lang="en" />
              </div>
              {item.installed ? (
                <span className="flex w-full shrink-0 items-center justify-center gap-1.5 text-sm text-moss sm:w-auto sm:justify-start">
                  <Check className="h-4 w-4 shrink-0" /> {t("cards.libraryModal.installedLabel")}
                </span>
              ) : (
                // As wide as the row on a phone, its words centred: thinner sides change nothing to
                // see, and they are in px, which the largest text leaves the words. There a word that
                // does not fit beside the icon goes under it, whole if a line holds it ("Installieren"),
                // cut where the language allows if not, rather than run out of the button.
                <button
                  className="btn btn-primary w-full shrink-0 flex-wrap whitespace-normal text-sm hyphens-auto max-sm:!px-[12px] sm:w-auto sm:!py-2"
                  onClick={() => install(item)}
                  disabled={installing !== null}
                >
                  {/* Its icon whole beside words that take the rest. */}
                  {installing === item.filename ? (
                    <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
                  ) : (
                    <Download className="h-4 w-4 shrink-0" />
                  )}
                  {t("cards.libraryModal.installButton")}
                </button>
              )}
            </div>
          ))}
        </div>
      )}
      {error && (
        <p className="mt-3 rounded-lg border border-blood/40 bg-blood/10 px-4 py-2.5 text-sm text-blood">
          {error}
        </p>
      )}
    </Modal>
  );
}
