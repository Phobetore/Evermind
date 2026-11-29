import { CharacterForm } from "@/components/editor/CharacterForm";
import { PageWait } from "@/components/ui/PageWait";
import { data } from "@/data";
import { useT } from "@/i18n/useT";
import { describeError } from "@/lib/errors";
import type { CharacterWithLore } from "@/types";
import { useCallback, useEffect, useState } from "react";
import { useLocation, useParams } from "react-router";

/** Keyed by the id: the form takes its fields from the card once, when it
 *  first appears, so another card needs a form of its own. */
export function EditCharacterPage() {
  const { id = "" } = useParams();
  return <EditCharacter key={id} id={id} />;
}

function EditCharacter({ id }: { id: string }) {
  const t = useT();
  const [character, setCharacter] = useState<CharacterWithLore | null>(null);
  // The error, not its sentence: described when drawn, it follows a change of language.
  const [failure, setFailure] = useState<{ error: unknown } | null>(null);
  // Counted up when the form is filled again from the card as saved: a form of its own, from it.
  const [round, setRound] = useState(0);
  // Come here from a new card's form, to be filled again from the card as saved.
  const fromStale = (useLocation().state as { reloaded?: boolean } | null)?.reloaded === true;

  useEffect(() => {
    data.characters
      .get(id)
      .then(setCharacter)
      .catch((error) => setFailure({ error }));
  }, [id]);

  const reload = useCallback(async () => {
    setCharacter(await data.characters.get(id));
    setRound((n) => n + 1);
  }, [id]);

  if (failure) return <p className="p-10 text-blood">{describeError(failure.error, t)}</p>;
  if (!character) return <PageWait words={t("common.loading")} />;
  return <CharacterForm key={`${character.id}:${round}`} initial={character} onReload={reload} reloaded={round > 0 || fromStale} />;
}
