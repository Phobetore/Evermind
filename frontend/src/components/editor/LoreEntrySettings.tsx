import { Field } from "@/components/editor/Field";
import { TagInput } from "@/components/editor/TagInput";
import { useT } from "@/i18n/useT";
import type { LoreEntry, NoteRole } from "@/types";
import { useState } from "react";

/** The largest whole number JSON and JavaScript both hold exactly: the server's bound too. */
const WHOLE = Number.MAX_SAFE_INTEGER;

/** The places Evermind lets a person choose; the others SillyTavern has are shown as they are read. */
const CHOSEN_PLACES = [0, 1, 4];

/** A closed choice, its sides kept from growing with the text: they would take the room of its words. */
const CHOICE = "field !px-[10px]";

export const ROLES: NoteRole[] = ["system", "user", "assistant"];

/**
 * A whole number typed in a box. What is typed is kept as typed until it is a number the card can
 * hold: a half-typed "-" or an emptied box must not be turned into 0 under the person's fingers.
 * Leaving the box shows the number that is saved.
 */
export function NumberField({
  value, min = 0, onChange,
}: {
  value: number;
  min?: number;
  onChange: (value: number) => void;
}) {
  const [text, setText] = useState(String(value));
  // The value can change from outside (a save, another place chosen): the box follows it, unless
  // what is typed already is that number. Adjusted while rendering, as React asks for a value
  // derived from a prop.
  const [followed, setFollowed] = useState(value);
  if (followed !== value) {
    setFollowed(value);
    if (!/^-?\d+$/.test(text) || Number(text) !== value) setText(String(value));
  }

  return (
    <input
      type="number"
      step={1}
      min={min}
      className="field"
      value={text}
      onChange={(e) => {
        const typed = e.target.value;
        setText(typed);
        const n = Number(typed);
        if (/^-?\d+$/.test(typed) && Number.isSafeInteger(n) && n >= min && n <= WHOLE) onChange(n);
      }}
      onBlur={() => setText(String(value))}
    />
  );
}

/** A switch: the row is as high as a thumb needs on a touch screen, and the whole row answers. */
function Switch({
  label, checked, onChange, marked = false,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  /** Its words are cut only where the label marks them, by a soft hyphen: a compound the dictionary
   *  would cut between other syllables, which would read as another word. */
  marked?: boolean;
}) {
  return (
    <label className="flex cursor-pointer items-center gap-2 text-sm text-parchment-dim pointer-coarse:min-h-11">
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="h-4 w-4 shrink-0 accent-[#8b66b3]"
      />
      <span className={`syllables min-w-0 [hyphenate-limit-chars:12] ${marked ? "hyphens-manual" : ""}`}>{label}</span>
    </label>
  );
}

/** What the card says of one lorebook entry beyond its keys and its text: when it applies, and
 *  where it is put. Every change goes up as the fields it changes; the rest of the entry is
 *  the caller's, and stays as it was read. */
export function LoreEntrySettings({
  entry, id, label, onChange,
}: {
  entry: LoreEntry;
  /** For the button that opens it to name it. */
  id: string;
  /** Says which entry these are the settings of: every entry has a panel of the same name. */
  label: string;
  onChange: (changes: Partial<LoreEntry>) => void;
}) {
  const t = useT();
  const place = entry.position;
  // A place the form has no choice for stays on offer while it is the entry's, so that
  // the select shows what the card says and a save sends it back as it came.
  const unchosen = !CHOSEN_PLACES.includes(place);
  // A closed choice shows one line and cuts what is longer: what becomes of the entry is said under it.
  const placeHint = place === 7 ? t("lorebook.place.namedHint") : unchosen ? t("lorebook.place.otherHint") : undefined;

  return (
    <div
      id={id}
      role="group"
      aria-label={label}
      className="mt-3 flex flex-col gap-4 rounded-md border border-ink-700 bg-ink-850/60 px-[min(0.75rem,12px)] py-3 animate-fade"
    >
      <Switch
        label={t("lorebook.constantLabel")}
        checked={entry.constant}
        onChange={(constant) => onChange({ constant })}
      />

      <div className="flex flex-col gap-2">
        <span className="ui-label syllables">{t("lorebook.secondaryKeysLabel")}</span>
        <TagInput
          value={entry.secondary_keys}
          onChange={(secondary_keys) => onChange({ secondary_keys })}
          placeholder={t("lorebook.secondaryKeysPlaceholder")}
          ariaLabel={t("lorebook.secondaryKeysLabel")}
        />
        <Switch
          label={t("lorebook.selectiveLabel")}
          marked
          checked={entry.selective}
          onChange={(selective) => onChange({ selective })}
        />
        <Field label={t("lorebook.logicLabel")}>
          <select
            className={CHOICE}
            value={entry.selective_logic}
            onChange={(e) => onChange({ selective_logic: Number(e.target.value) as LoreEntry["selective_logic"] })}
          >
            {[0, 1, 2, 3].map((logic) => (
              <option key={logic} value={logic}>{t(`lorebook.logic.${logic}`)}</option>
            ))}
          </select>
        </Field>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Field label={t("lorebook.orderLabel")}>
          <NumberField
            value={entry.insertion_order}
            min={-WHOLE}
            onChange={(insertion_order) => onChange({ insertion_order })}
          />
        </Field>
        <Field label={t("lorebook.placeLabel")} hint={placeHint}>
          <select
            className={CHOICE}
            value={place}
            onChange={(e) => onChange({ position: Number(e.target.value) })}
          >
            <option value={0}>{t("lorebook.place.before")}</option>
            <option value={1}>{t("lorebook.place.after")}</option>
            <option value={4}>{t("lorebook.place.depth")}</option>
            {unchosen && (
              <option value={place}>
                {place === 7 ? t("lorebook.place.named") : t("lorebook.place.other", { place })}
              </option>
            )}
          </select>
        </Field>
      </div>

      {place === 4 && (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          {/* Counted as the character's note is, and said in the same words. */}
          <Field label={t("lorebook.depthLabel")} hint={t("characters.form.noteDepthHint", { count: entry.depth })}>
            <NumberField value={entry.depth} onChange={(depth) => onChange({ depth })} />
          </Field>
          <Field label={t("lorebook.roleLabel")} hint={t("lorebook.roleHint")}>
            <select
              className={CHOICE}
              value={entry.role}
              onChange={(e) => onChange({ role: e.target.value as NoteRole })}
            >
              {ROLES.map((role) => (
                <option key={role} value={role}>{t(`lorebook.role.${role}`)}</option>
              ))}
            </select>
          </Field>
        </div>
      )}

      <div className="flex flex-col gap-1">
        <Switch
          label={t("lorebook.wholeWordsLabel")}
          checked={entry.whole_words}
          onChange={(whole_words) => onChange({ whole_words })}
        />
        <Switch
          label={t("lorebook.excludeRecursionLabel")}
          checked={entry.exclude_recursion}
          onChange={(exclude_recursion) => onChange({ exclude_recursion })}
        />
        <Switch
          label={t("lorebook.preventRecursionLabel")}
          checked={entry.prevent_recursion}
          onChange={(prevent_recursion) => onChange({ prevent_recursion })}
        />
      </div>
    </div>
  );
}
