import type { OpeningShown } from "@/components/cards/CharacterGreetings";
import { Field } from "@/components/editor/Field";
import { LoadFailure } from "@/components/ui/LoadFailure";
import { Modal } from "@/components/ui/Modal";
import { data } from "@/data";
import { speakingName } from "@/engine";
import { useT } from "@/i18n/useT";
import { describeError } from "@/lib/errors";
import { newId } from "@/lib/utils";
import { wayName } from "@/lib/ways";
import type { Ai, Character, Persona, Ways } from "@/types";
import { useEffect, useId, useRef, useState } from "react";
import { useNavigate } from "react-router";

/** Said once the lists have come with no AI in them. Only where AIs are added here: where the
 *  host provides the model, there is none to add. */
export function NoAiWarning({ loaded, ais }: { loaded: boolean; ais: Ai[] }) {
  const t = useT();
  if (!loaded || !data.connections || ais.length > 0) return null;
  return (
    <p className="rounded-lg border border-ember-600/40 bg-ember-glow px-4 py-2.5 text-sm text-ember-300">
      {t("cards.startChatModal.noConnectionWarning")}
    </p>
  );
}

export function StartChatModal({
  character,
  opening = null,
  onClose,
}: {
  character: Character;
  /** The opening shown on the card's page, which the conversation starts on; none, the first. */
  opening?: OpeningShown | null;
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const t = useT();
  // Null until the list has come, which is when the choice can be made.
  const [personas, setPersonas] = useState<Persona[] | null>(null);
  const [ais, setAis] = useState<Ai[]>([]);
  const [personaId, setPersonaId] = useState<string>("");
  const [aiId, setAiId] = useState<string>("");
  const [ways, setWays] = useState<Ways | null>(null);
  const [wayId, setWayId] = useState<string>("");
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadFailure, setLoadFailure] = useState<{ error: unknown } | null>(null);
  const [attempt, setAttempt] = useState(0);
  // Entered again after its answer was lost, it is the conversation made; another choice, another.
  const [clientId, setClientId] = useState(newId);
  // With no persona yet, the name the story is to call the person, which becomes one.
  const [name, setName] = useState("");
  // The last name sent to be made a persona without its making being confirmed: it may be there all the same.
  const unconfirmed = useRef<string | null>(null);
  const nameHint = useId();
  const nameKept = useId();
  const enterButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    Promise.all([
      data.personas.list(),
      data.connections ? data.connections.models.list() : Promise.resolve<Ai[]>([]),
      data.ways.list(),
    ])
      .then(([p, c, w]) => {
        setPersonas(p);
        setAis(c);
        setWays(w);
        setPersonaId(p.find((x) => x.is_default)?.id ?? "");
        setAiId(c.find((x) => x.is_default)?.id ?? "");
        setWayId(w.default);
      })
      // An empty list would say there is no persona to play, when there may be one
      // that a conversation started now would be played as.
      .catch((error) => setLoadFailure({ error }));
  }, [attempt]);

  function tryAgain() {
    setLoadFailure(null);
    setAttempt((n) => n + 1);
  }

  /** The persona of the name typed, made the default; entered again after its answer was lost, the
   *  one made then rather than a second of the same name. */
  async function personaNamed(typed: string): Promise<Persona> {
    if (unconfirmed.current === typed) {
      const there = (await data.personas.list()).find((persona) => persona.name === typed);
      if (there) return there;
    }
    unconfirmed.current = typed;
    const made = await data.personas.create({ name: typed, description: "", is_default: true });
    unconfirmed.current = null;
    return made;
  }

  async function start() {
    setStarting(true);
    setError(null);
    try {
      let chosen = personaId;
      const typed = name.trim();
      if (personas?.length === 0 && typed) {
        const made = await personaNamed(typed);
        // Held as any persona from here: entering again starts with it, and makes no other.
        setPersonas([made]);
        setPersonaId(made.id);
        chosen = made.id;
      }
      const convo = await data.conversations.create({
        character_id: character.id,
        persona_id: chosen || null,
        model_id: aiId || null,
        // Not given: the server's own way offered, as it was before the list came.
        play_style: wayId || undefined,
        client_id: clientId,
        opening: opening?.rank,
      });
      navigate(`/chat/${convo.id}`);
    } catch (e) {
      setError(describeError(e, t, t("cards.startChatModal.startError")));
      setStarting(false);
    }
  }

  return (
    <Modal title={t("cards.startChatModal.title", { name: character.name })} onClose={onClose}>
      <div className="flex flex-col gap-4">
        {loadFailure ? (
          <LoadFailure error={loadFailure.error} onRetry={tryAgain} />
        ) : (
          <>
            {personas?.length === 0 ? (
              // No persona yet: the name the story will use, asked once, never required.
              <div>
                <label className="block">
                  <span className="ui-label mb-1.5 block break-words">{t("cards.startChatModal.nameLabel")}</span>
                  <input
                    className="field"
                    value={name}
                    maxLength={200}
                    autoCapitalize="words"
                    autoComplete="off"
                    aria-describedby={`${nameHint} ${nameKept}`}
                    enterKeyHint="done"
                    onChange={(e) => {
                      setName(e.target.value);
                      setClientId(newId());
                    }}
                    // To the button, which closes a phone's keyboard and brings the button out from
                    // under it: the choices between them are seen before the story starts.
                    onKeyDown={(e) => {
                      if (e.key !== "Enter") return;
                      e.preventDefault(); // or the same key presses the button it goes to
                      enterButton.current?.focus();
                    }}
                  />
                </label>
                {/* The card's name is in it, whatever its author typed: a long word is cut rather
                    than run past the screen. */}
                <p id={nameHint} className="mt-1 text-xs leading-relaxed text-mist-dim [overflow-wrap:anywhere]">
                  {t("cards.startChatModal.nameHint", { name: speakingName(character) })}
                </p>
                <p id={nameKept} className="mt-1 text-xs leading-relaxed text-mist-dim">
                  {t("cards.startChatModal.nameKept")}
                </p>
              </div>
            ) : (
              <Field label={t("chat.panel.youArePlaying")} hint={t("cards.startChatModal.personaHint")}>
                <select
                  className="field"
                  disabled={personas === null}
                  value={personaId}
                  onChange={(e) => {
                    setPersonaId(e.target.value);
                    setClientId(newId());
                  }}
                >
                  {personas === null && <option value="">{t("common.loading")}</option>}
                  {/* With a persona marked, asking for none gets that persona all the same. */}
                  {personas && !personas.some((p) => p.is_default) && (
                    <option value="">{t("cards.startChatModal.noPersonaOption")}</option>
                  )}
                  {(personas ?? []).map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </Field>
            )}

            {data.connections && (
              <Field label={t("cards.startChatModal.aiLabel")}>
                <select
                  className="field"
                  value={aiId}
                  onChange={(e) => {
                    setAiId(e.target.value);
                    setClientId(newId());
                  }}
                >
                  {/* The AIs come with the personas: null personas is loading. */}
                  {ais.length === 0 && (
                    <option value="">
                      {personas === null ? t("common.loading") : t("cards.startChatModal.noConnectionOption")}
                    </option>
                  )}
                  {ais.map((ai) => (
                    <option key={ai.id} value={ai.id}>
                      {ai.name}
                    </option>
                  ))}
                </select>
              </Field>
            )}

            {/* Under the AI's: the one it plays with, chosen apart from it. */}
            <Field label={t("ways.sheet.title")}>
              <select
                className="field"
                disabled={ways === null}
                value={wayId}
                onChange={(e) => {
                  setWayId(e.target.value);
                  setClientId(newId());
                }}
              >
                {ways === null && <option value="">{t("common.loading")}</option>}
                {(ways?.ways ?? []).map((way) => (
                  <option key={way.id} value={way.id}>
                    {wayName(way, t)}
                  </option>
                ))}
              </select>
            </Field>

            <NoAiWarning loaded={personas !== null} ais={ais} />
          </>
        )}
        {/* Which, where there is a choice: the arrows of the first message lead to the others. */}
        {opening && opening.count > 1 && (
          <p className="text-sm text-mist">{t("cards.startChatModal.openingShown", { index: opening.index, count: opening.count })}</p>
        )}
        {error && (
          <p className="rounded-lg border border-blood/40 bg-blood/10 px-4 py-2.5 text-sm text-blood">
            {error}
          </p>
        )}

        {/* Its words wrap on a small phone with large text, rather than run past its edges. */}
        <button
          ref={enterButton}
          className="btn btn-primary w-full whitespace-normal"
          onClick={start}
          disabled={starting || personas === null}
        >
          {starting ? t("chat.openingScene") : t("cards.startChatModal.enterButton")}
        </button>
      </div>
    </Modal>
  );
}
