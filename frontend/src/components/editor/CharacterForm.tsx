import { AlternateGreetings } from "@/components/editor/AlternateGreetings";
import { AssistFailure } from "@/components/editor/AssistFailure";
import { AssistProgress } from "@/components/editor/AssistProgress";
import { InItsRoom } from "@/components/chat/InItsRoom";
import { Field } from "@/components/editor/Field";
import { LorebookSection } from "@/components/editor/LorebookSection";
import { NumberField, ROLES } from "@/components/editor/LoreEntrySettings";
import { RereadBanner } from "@/components/editor/RereadBanner";
import { fieldLabelKey, KIND_COPY, labelKey } from "@/components/editor/fieldLabels";
import { TagInput } from "@/components/editor/TagInput";
import { useAskBeforeLeaving } from "@/components/editor/useAskBeforeLeaving";
import { keptOnDelete } from "@/components/spending/keptOnDelete";
import { Avatar } from "@/components/ui/Avatar";
import { useConfirm } from "@/components/ui/Confirm";
import { data, DataError, type AssistField, type AssistState, type CharacterInput, type OriginalCard } from "@/data";
import { useI18n } from "@/i18n/I18nProvider";
import {
  addedSince, addedToAFullCard, clientIdFor, describeOutcome, fieldsToTake, follow, forgetJob, forgetJobIds, jobIdsOf, keepJobId,
  moveJob, nothingMissing, outcome, rememberJob, rememberedJob, scopeOf, toldOf, withoutTwins,
} from "@/lib/assist";
import { cardFile, findOriginal, rereadPlan, type ExportWarning, type FoundCard, type RereadMode } from "@/lib/cards";
import { draftHeld, newLoreEntry, NO_LORE_DRAFT, readLoreDraft, type LoreDraft } from "@/lib/loreEntry";
import { usePlaceholderRoom } from "@/lib/placeholderRoom";
import { energyText } from "@/lib/energy";
import { savePortrait } from "@/lib/portraitSizes";
import { keptByThePage } from "@/lib/spending";
import { taking } from "@/lib/taking";
import { HELD_MOST_MS, useCounting, WEIGHED_LEAST_MS } from "@/lib/useCounting";
import { agreedAsItLeaves, useEnergyAsk, type Takes } from "@/lib/useEnergyAsk";
import { stillSo, useHolding } from "@/lib/useHolding";
import { describeError, isUnanswered } from "@/lib/errors";
import { downloadBlob, isolated, newId } from "@/lib/utils";
import type { Ai, CharacterWithLore, Energy, LoreEntry, NoteRole } from "@/types";
import { clsx } from "clsx";
import {
  BookOpenText, ChevronDown, FileDown, ImagePlus, Loader2, Sparkles, Trash2, UserRound,
} from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";

type Draft = CharacterInput;

const EMPTY: Draft = {
  kind: "character",
  name: "",
  tagline: "",
  description: "",
  personality: "",
  scenario: "",
  greeting: "",
  alternate_greetings: [],
  example_dialogues: "",
  system_prompt: "",
  post_history_instructions: "",
  creator_notes: "",
  tags: [],
  creator: "",
  character_version: "",
  nickname: "",
  character_note: "",
  character_note_depth: 4,
  character_note_role: "system",
  creator_notes_multilingual: {},
  card_rules: 2,
};

/** What the form edits, and nothing else of the card it was filled from: a favourite chosen
 *  elsewhere meanwhile is not undone by a save. */
const edited = (draft: Draft): Draft =>
  Object.fromEntries(Object.keys(EMPTY).map((key) => [key, draft[key as keyof Draft]])) as Draft;

/** What the assistant is told is written already. */
function existingOf(draft: Draft, loreEntries: LoreEntry[], loreDraft: LoreDraft): Record<string, unknown> {
  const existing: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(draft)) {
    if (typeof value === "string" && value.trim()) existing[key] = value;
    if (Array.isArray(value) && value.length > 0) existing[key] = value;
  }
  delete existing.kind;
  existing.lore_entries = loreEntries.length > 0 ? loreEntries : undefined;
  // The entry being typed, apart from the book's: a subject the assistant leaves to the person.
  const held = draftHeld(loreDraft);
  if (held) existing.lore_draft = held;
  return existing;
}

/** What a card asked for from the form as it stands would take, in an edition that says it. */
const costOf = ({ brief, draft, loreEntries, loreDraft }: { brief: string; draft: Draft; loreEntries: LoreEntry[]; loreDraft: LoreDraft }) =>
  data.energy!.card({ prompt: brief, kind: draft.kind, existing: existingOf(draft, loreEntries, loreDraft) });

/** How long after the last letter typed what the card takes is worked out again. */
const COSTED_AFTER_MS = 400;

/** How long the read of a card's conversations may hold back the question that deletes it: past
 *  that, on a slow link, the question is asked without their number. */
const COUNT_PATIENCE_MS = 3000;

/** How many conversations go with a card, read as the window that deletes it opens; null when the
 *  read fails or comes too late. */
async function conversationCount(id: string): Promise<number | null> {
  let late: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      data.conversations.list({ character_id: id }).then((list) => list.length, () => null),
      new Promise<null>((giveUp) => {
        late = setTimeout(() => giveUp(null), COUNT_PATIENCE_MS);
      }),
    ]);
  } finally {
    clearTimeout(late);
  }
}

/** `onReload` fills the form again from the card as it is saved now; `reloaded`, the form so
 *  filled, which takes the focus at its title. */
export function CharacterForm({ initial, onReload, reloaded = false }: {
  initial?: CharacterWithLore; onReload?: () => Promise<void>; reloaded?: boolean;
}) {
  const navigate = useNavigate();
  const { t, locale } = useI18n();
  const confirm = useConfirm();
  const editing = Boolean(initial);
  const scope = scopeOf(initial?.id);
  // A job this page began and has not seen the end of: the person reloaded, came back from another
  // page, or unlocked a phone. Read once, as the form opens, so that it opens as it was left.
  const [remembered] = useState(() => rememberedJob(scope));
  const [start] = useState<Draft>(() => initial ?? (remembered ? { ...EMPTY, kind: remembered.kind } : EMPTY));
  const [draft, setDraft] = useState<Draft>(start);
  const [avatarFile, setAvatarFile] = useState<File | null>(null);
  const [avatarPreview, setAvatarPreview] = useState<string | null>(initial?.avatar_url ?? null);
  const [advanced, setAdvanced] = useState(false);
  const [saving, setSaving] = useState(false);
  // The card's conversations being counted, for the question that deletes it, and where the page
  // is meanwhile: none once the form is gone. A question asked where the page has moved since is a
  // no, as one already open is (DropQuestionOnLeave).
  const [counting, setCounting] = useState(false);
  const location = useLocation();
  const where = useRef<typeof location | null>(location);
  useEffect(() => {
    where.current = location;
    return () => {
      where.current = null;
    };
  }, [location]);
  const [error, setError] = useState<string | null>(null);
  // The card was saved elsewhere since the form read it: nothing of this save was written.
  const [stale, setStale] = useState(false);
  // The date of the card as the form last read or saved it, which a save names: saved elsewhere
  // since, it is refused rather than written over the other save.
  const readAt = useRef(initial?.updated_at);
  const heading = useRef<HTMLHeadingElement>(null);
  const tagsId = useId();
  const seeSavedButton = useRef<HTMLButtonElement>(null);
  // The save button is disabled while it saves, and lets the focus go: the choice takes it.
  useEffect(() => {
    if (stale) seeSavedButton.current?.focus();
  }, [stale]);
  // The page's own form is gone with what was typed: the keyboard begins again at the title.
  useEffect(() => {
    if (reloaded) heading.current?.focus();
  }, [reloaded]);
  // Apart from `error`, which is about saving or deleting: an export that fails
  // must not wipe out a save that did too, and its message belongs by the buttons.
  const [exportError, setExportError] = useState<string | null>(null);
  // What the file just written cannot do; it was written all the same.
  const [exportWarnings, setExportWarnings] = useState<ExportWarning[]>([]);
  const [brief, setBrief] = useState(remembered?.brief ?? "");
  const [generating, setGenerating] = useState(Boolean(remembered));
  // `words`: what the AI answered in place of a card.
  const [assistError, setAssistError] = useState<{ text: string; words?: string } | null>(null);
  // What the end of a job has to say when nothing failed: a card that arrived in part.
  const [assistNote, setAssistNote] = useState<string | null>(null);
  // The last state of the job, and when the page had it: the clock counts in the page between two.
  const [seen, setSeen] = useState<{ state: AssistState | null; at: number } | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [ais, setAis] = useState<Ai[]>([]);
  const [assistAiId, setAssistAiId] = useState("");
  const [loreEntries, setLoreEntries] = useState<LoreEntry[]>(initial?.lore_entries ?? []);
  // The entry typed under the lorebook and not added: the save keeps it, or stops and says why.
  const [loreDraft, setLoreDraft] = useState<LoreDraft>(NO_LORE_DRAFT);
  const [loreRefused, setLoreRefused] = useState(0);
  // A card made before cards were kept whole: the card it came from, looked for once (undefined
  // until then), and what a choice made in the banner leaves for the save to keep.
  const [original, setOriginal] = useState<FoundCard | null | undefined>(undefined);
  const [originalFailure, setOriginalFailure] = useState<{ error: unknown } | null>(null);
  const [pendingCard, setPendingCard] = useState<OriginalCard | null>(null);
  const [rereadChosen, setRereadChosen] = useState(false);
  // The entries the click left as they are: known only from the plan, which only the click makes.
  const [rereadLeft, setRereadLeft] = useState(0);
  // The form as it opened: a form that still holds it loses nothing when it is left.
  const [asOpened] = useState(() => JSON.stringify([edited(start), initial?.lore_entries ?? []]));
  const typed = useMemo(() => JSON.stringify([edited(draft), loreEntries]), [draft, loreEntries]);
  const letGo = useAskBeforeLeaving(
    typed !== asOpened || readLoreDraft(loreDraft).kind !== "none" || avatarFile !== null || pendingCard !== null,
  );
  const fileInput = useRef<HTMLInputElement>(null);
  // A save whose portrait fails has made the new card already.
  const created = useRef("");
  // The card a job belongs to: a card saved meanwhile is no longer "new".
  const scopeNow = useCallback(() => scopeOf(initial?.id || created.current), [initial?.id]);
  // A start whose answer was lost, which may have begun a job: asked again for the same brief, it is that
  // job, which was told of the book as it was then.
  const lostStart = useRef<{ clientId: string; brief: string; told: string[] } | null>(null);

  useEffect(() => {
    data.connections?.models.list().then(setAis).catch(() => {});
  }, []);

  // Bumped by the banner's "try again": a failure of the road says nothing of the card.
  const [lookAgain, setLookAgain] = useState(0);
  useEffect(() => {
    if (initial?.card_rules !== 1) return;
    let live = true;
    findOriginal(initial).then(
      (found) => { if (live) setOriginal(found); },
      (error) => { if (live) setOriginalFailure({ error }); },
    );
    return () => {
      live = false;
    };
  }, [initial, lookAgain]);

  const watching = useRef<AbortController | null>(null);
  // The job whose end is in the form already: the two ways to learn of it must not both add its entries.
  const settled = useRef("");
  const here = useRef(false);
  const job = useRef("");
  // The entries of the book the job was told of: any other was typed since.
  const told = useRef(remembered?.told ?? []);
  // What the callbacks below need of the page as it is now, without being made again for it.
  const latest = useRef({ t, kind: draft.kind, draft, loreEntries, loreDraft });
  useEffect(() => {
    latest.current = { t, kind: draft.kind, draft, loreEntries, loreDraft };
  });
  const label = useCallback((field: AssistField) => latest.current.t(labelKey(field, latest.current.kind)), []);

  /** Puts what a job wrote in the form, once, and lets go of the job. */
  const settle = useCallback((state: AssistState) => {
    if (settled.current === state.id) return;
    settled.current = state.id;
    const { loreEntries: book, loreDraft: typing } = latest.current;
    const since = addedSince(book, told.current).flatMap((entry) => entry.keys);
    const ended = withoutTwins(outcome(state), book, [...since, ...(draftHeld(typing)?.keys ?? [])]);
    // A card that lacked nothing when the job ended gets entries alone: what came is what is said.
    const full = nothingMissing(latest.current.draft, latest.current.loreEntries);
    // What was typed while the model wrote stays: only a field still empty takes what it wrote.
    setDraft((d) => ({ ...d, ...fieldsToTake(d, ended.fields) }));
    if (ended.lore.length) {
      const additions = ended.lore.map((entry) => ({ ...newLoreEntry(entry.keys, entry.content), id: newId() }));
      setLoreEntries((prev) => [...prev, ...additions]);
    }
    forgetJob(scopeNow());
    setGenerating(false);
    setStopping(false);
    setWaiting(false);
    setSeen(null);
    const said = describeOutcome(ended, latest.current.t, label);
    if (state.error && said) setAssistError({ text: said, words: state.error.said });
    else setAssistNote(full ? addedToAFullCard(ended.lore.length, latest.current.t) : said);
  }, [scopeNow, label]);

  /** The server does not know the job any more, or it never had it. */
  const lost = useCallback(() => {
    watching.current?.abort();
    forgetJob(scopeNow());
    setGenerating(false);
    setStopping(false);
    setWaiting(false);
    setSeen(null);
    setAssistError({ text: latest.current.t("characters.assist.gone") });
  }, [scopeNow]);

  /** Follows a job until it ends. Leaving the form only stops the following: the job goes on, and is found again. */
  const watch = useCallback((id: string) => {
    watching.current?.abort();
    const own = new AbortController();
    watching.current = own;
    job.current = id;
    const at = Date.now();
    setGenerating(true);
    setAssistError(null);
    setAssistNote(null);
    setSeen((before) => before ?? { state: null, at });
    void follow(id, {
      signal: own.signal,
      onState: (state) => setSeen({ state, at: Date.now() }),
      onWaiting: setWaiting,
    }).then((end) => {
      if (end.kind === "aborted") return;
      if (end.kind === "ended") return settle(end.state);
      if (end.kind === "gone") return lost();
      // Not forgotten: a failure of the road says nothing of the job, which may be found on the next try.
      setGenerating(false);
      setWaiting(false);
      setSeen(null);
      const { t } = latest.current;
      setAssistError({ text: describeError(end.error, t, t("characters.assist.generateError")) });
    });
  }, [settle, lost]);

  async function stop() {
    if (!job.current || stopping) return;
    setStopping(true);
    try {
      const state = await data.characters.assist.stop(job.current);
      if (state.running) return setStopping(false);
      // Its end is told here, and the following, which may tell it too, is let go.
      watching.current?.abort();
      settle(state);
    } catch (e) {
      if (e instanceof DataError && e.kind === "not_found") return lost();
      setStopping(false);
      setAssistError({ text: describeError(e, t, t("characters.assist.generateError")) });
    }
  }

  useEffect(() => {
    // A new card that opens with no job to find again has lost the text of the drafts before it:
    // what they cost is not this card's.
    if (scope === "new" && !remembered) forgetJobIds(scope);
  }, [scope, remembered]);

  useEffect(() => {
    here.current = true;
    const picking = remembered ? setTimeout(() => watch(remembered.id)) : undefined;
    return () => {
      here.current = false;
      clearTimeout(picking);
      watching.current?.abort();
    };
  }, [remembered, watch]);

  // What a card asked for now takes of the person's Energy, in an edition that says it: worked out as the form opens,
  // then each time the typing pauses, and as the assistant ends, which may have shown more of what its model takes; and again
  // once what was said is so no more (`recosted`), as a card just written has its model read the most of the next one again for
  // a few minutes. What was said last stays until then. `of`: the form it is the cost of; `isSo`: whether its minutes last.
  const [recosted, setRecosted] = useState(0);
  const form = useMemo(() => ({ brief, draft, loreEntries, loreDraft, generating, recosted }), [brief, draft, loreEntries, loreDraft, generating, recosted]);
  const [costKept, setCost] = useState<{ of: typeof form; energy: Energy; isSo: () => boolean } | null>(null);
  const { over, holds } = useHolding(costKept?.energy ?? null, useCallback(() => setRecosted((n) => n + 1), []));
  const cost = over ? null : costKept;
  const uncosted = useCounting(cost !== null);
  const agreed = useEnergyAsk();
  const costLine = useId();
  // Pressed before the page knows what the form takes as it is now: worked out first, its button turning.
  const [weighing, setWeighing] = useState(false);
  const costed = useRef(false);
  const typedAt = useRef(0);
  useEffect(() => {
    if (!data.energy) return;
    let old = false;
    typedAt.current = performance.now();
    const asked = setTimeout(() => {
      costOf(form).then(
        (energy) => {
          if (!old) setCost({ of: form, energy, isSo: stillSo(energy.holds) });
        },
        // Said again at the next letter.
        () => {},
      );
    }, costed.current ? COSTED_AFTER_MS : 0);
    costed.current = true;
    return () => {
      old = true;
      clearTimeout(asked);
    };
  }, [form]);

  /** Whether the person agrees to what this form takes as it leaves. What was said may be of a form from before, or so no
   *  more, as it is pressed or once the question was read: it is then worked out first, for no longer than its button is held
   *  for it in all. */
  async function allowed(): Promise<boolean> {
    let said = cost?.of === form ? { ...cost, isSo: () => cost.isSo() && holds() } : null;
    const known = async (): Promise<Takes> => {
      if (said?.isSo()) return said.energy;
      setWeighing(true);
      const most = Math.max(WEIGHED_LEAST_MS, typedAt.current + HELD_MOST_MS - performance.now());
      const late = new Promise<null>((resolve) => setTimeout(() => resolve(null), most));
      const energy = await Promise.race([costOf(form).catch(() => null), late]);
      if (!here.current) return "unknown";
      setWeighing(false);
      if (!energy) return "unknown";
      said = { of: form, energy, isSo: stillSo(energy.holds) };
      setCost(said);
      return energy;
    };
    // Nothing is asked of who has gone to another page meanwhile.
    return agreedAsItLeaves(known, async (takes) => here.current && agreed(takes));
  }

  const costSaid = cost && t("anna.cost.one", { amount: energyText(cost.energy.likely, locale, t) });

  const copy = KIND_COPY[draft.kind];
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) =>
    setDraft((d) => ({ ...d, [key]: value }));

  const current = useMemo(() => ({ ...draft, lore_entries: loreEntries }), [draft, loreEntries]);

  /** The name the form gives any field the old reader read. */
  const fieldLabel = (field: string) => t(fieldLabelKey(field, draft.kind));

  /** Puts the choice made in the banner in the form; the save keeps it, and nothing else does. */
  function applyReread(mode: RereadMode) {
    if (original === undefined) return;
    const plan = rereadPlan(current, original, mode);
    setDraft((d) => ({ ...d, ...plan.fields }));
    // The entries of the form keep their ids, which the plan carries over; those the card adds,
    // among them at their place, get new ones.
    setLoreEntries(plan.lore.map((entry) => ({ ...entry, id: "id" in entry && typeof entry.id === "string" ? entry.id : newId() })));
    setPendingCard(plan.card);
    // Only a re-reading speaks of the entries: keeping only stores the card for the export, and says nothing of what it pairs.
    setRereadLeft(mode === "reread" ? plan.left : 0);
    setRereadChosen(true);
  }

  async function generate() {
    if (!brief.trim() || generating || weighing) return;
    if (data.energy && !(await allowed())) return;
    setGenerating(true);
    setAssistError(null);
    setAssistNote(null);
    setSeen({ state: null, at: Date.now() });
    const clientId = clientIdFor(lostStart.current, brief);
    const toldNow = lostStart.current?.clientId === clientId
      ? lostStart.current.told
      : toldOf(loreEntries);
    try {
      // A saved card names itself, and what the job costs counts under it.
      const cardId = initial?.id || created.current || undefined;
      const { id } = await data.characters.assist.start({
        prompt: brief,
        kind: draft.kind,
        existing: existingOf(draft, loreEntries, loreDraft),
        model_id: assistAiId || null,
        client_id: clientId,
        ...(cardId ? { card_id: cardId } : {}),
      });
      // Written down before anything else: from here the job is the server's, and a page that is
      // left or reloaded from now on finds it again.
      told.current = toldNow;
      rememberJob(scopeNow(), { id, brief, kind: draft.kind, told: toldNow });
      // A card not saved yet claims it at its first save.
      if (!cardId) keepJobId(scopeNow(), id);
      lostStart.current = null;
      if (here.current) watch(id);
    } catch (e) {
      lostStart.current = isUnanswered(e) ? { clientId, brief, told: toldNow } : null;
      setAssistError({ text: describeError(e, t, t("characters.assist.generateError")) });
      setGenerating(false);
      setSeen(null);
    }
  }

  /** `mine`: written over a save made elsewhere since, once the person has chosen to. */
  async function save(mine = false) {
    if (!draft.name.trim()) {
      setError(t("personas.nameRequired"));
      return;
    }
    const fromDraft = readLoreDraft(loreDraft);
    // Half an entry cannot be saved, and saving without it would lose it unsaid: the person chooses.
    if (fromDraft.kind === "unfinished") {
      setLoreRefused((n) => n + 1);
      return;
    }
    const entries = fromDraft.kind === "entry" ? [...loreEntries, { ...fromDraft.entry, id: newId() }] : loreEntries;
    setSaving(true);
    setError(null);
    setStale(false);
    try {
      const id = initial?.id || created.current;
      // The card a choice in the banner found goes with the save, kept with its reading.
      const card = { ...edited(draft), lore_entries: entries, ...(pendingCard ? { card: pendingCard } : {}) };
      const since = !mine && readAt.current !== undefined ? { unchanged_since: readAt.current } : {};
      const saved = id
        ? await data.characters.update(id, { ...card, ...since })
        : await data.characters.create({ ...card, assist_jobs: jobIdsOf("new") });
      // Saved again from here, after a portrait that failed, the card is this save's.
      readAt.current = saved.updated_at;
      // The draft is an entry of the card now: a save made again does not add it twice.
      setLoreEntries(entries);
      setLoreDraft(NO_LORE_DRAFT);
      setLoreRefused(0);
      // Claimed: the next new card starts with none.
      if (!id) forgetJobIds("new");
      created.current = saved.id;
      // A job begun on this card while it was not saved is the new card's now.
      if (!initial) moveJob("new", saved.id);
      if (avatarFile) {
        readAt.current = (await savePortrait(saved.id, avatarFile)).updated_at;
      }
      letGo();
      navigate(`/characters/${saved.id}`);
    } catch (e) {
      setSaving(false);
      // What was typed stays, until the person chooses between it and the card as saved.
      if (e instanceof DataError && e.kind === "card_changed") return setStale(true);
      setError(describeError(e, t, t("personas.saveError")));
    }
  }

  /** The card as it is saved now, in place of what was typed, which the person agrees to lose. */
  async function seeSaved() {
    const asked = { action: t("characters.form.seeSaved"), danger: true };
    if (!(await confirm(t("characters.form.seeSavedQuestion"), asked))) return;
    if (!onReload) {
      // A card made here, saved elsewhere since: its own edit page reads it.
      letGo();
      navigate(`/characters/${created.current}/edit`, { replace: true, state: { reloaded: true } });
      return;
    }
    try {
      await onReload();
    } catch (e) {
      setError(describeError(e, t));
    }
  }

  async function remove() {
    if (!initial || counting) return;
    const kept = keptOnDelete(t);
    const asked = { action: t("common.delete"), danger: true, details: kept?.details };
    const name = isolated(initial.name);
    const from = where.current;
    setCounting(true);
    const count = await conversationCount(initial.id);
    setCounting(false);
    // Left while they were counted, as a Back on a slow link does: the question would be about a
    // page that is gone, and a yes would delete from it.
    if (where.current !== from) return;
    const question = count === null
      ? t("characters.form.confirmDelete", { name })
      : count
        ? t("characters.form.confirmDeleteWith", { name, count })
        : t("characters.form.confirmDeleteAlone", { name });
    const gone = () => data.characters.remove(initial.id, { forgetName: kept?.forgetName() ?? false });
    if (keptByThePage()) {
      // Her name is on a key for each day she was called on, as her conversations' titles are: the question
      // stays while they are written, and says itself what fails, with nothing deleted then.
      const deletion = taking({ kind: "card", id: initial.id }, gone);
      const done = await confirm(question, { ...asked, work: deletion.work });
      deletion.left();
      if (!done) return;
    } else {
      if (!(await confirm(question, asked))) return;
      try {
        await gone();
      } catch (e) {
        return setError(describeError(e, t));
      }
    }
    letGo();
    navigate("/");
  }

  async function exportCard(format: "json" | "png") {
    if (!initial) return;
    setExportError(null);
    setExportWarnings([]);
    try {
      const { blob, filename, warnings } = await cardFile(initial, format);
      downloadBlob(blob, filename);
      setExportWarnings(warnings);
    } catch (e) {
      // Called from a click, so a rejection would reach nobody: say it here.
      setExportError(`${t("characters.form.exportError")} ${describeError(e, t)}`);
    }
  }

  const briefPlaceholder = draft.kind === "scenario"
    ? t("characters.assist.briefPlaceholderScenario")
    : t("characters.assist.briefPlaceholderCharacter");
  const briefRoom = usePlaceholderRoom(briefPlaceholder);
  const dialoguesRoom = usePlaceholderRoom(t("characters.form.exampleDialoguesPlaceholder"));

  return (
    // Gutters of 24px at most: layout, not text, so that a very large text keeps its room.
    <div className="mx-auto max-w-3xl px-[min(1.5rem,24px)] py-10">
      <header className="@container mb-8 flex flex-wrap items-center justify-between gap-4 animate-rise">
        {/* A name goes whole onto a line that holds it: a word is cut between syllables only where the
            column is too narrow for ten letters of this size. */}
        <h1
          ref={heading}
          tabIndex={-1}
          className="min-w-0 break-words font-display text-3xl font-semibold outline-none @max-[9rem]:hyphens-auto @max-[9rem]:[hyphenate-limit-chars:10]"
        >
          {editing ? t("characters.form.editCardTitle", { name: initial!.name }) : t("characters.form.newCardTitle")}
        </h1>
        {editing && (
          <div className="flex max-w-full flex-wrap gap-2">
            <button className="btn btn-ghost" onClick={() => exportCard("json")}>
              <FileDown className="h-4 w-4" /> JSON
            </button>
            <button className="btn btn-ghost" onClick={() => exportCard("png")}>
              <FileDown className="h-4 w-4" /> PNG
            </button>
          </div>
        )}
        {exportError && (
          <p
            role="alert"
            className="w-full rounded-lg border border-blood/40 bg-blood/10 px-4 py-2.5 text-sm text-blood"
          >
            {exportError}
          </p>
        )}
        {exportWarnings.map((warning) => (
          <p
            key={warning}
            role="status"
            className="w-full rounded-lg border border-ember-600/40 bg-ember-glow px-4 py-2.5 text-sm text-ember-300"
          >
            {t(`cards.exportWarning.${warning}`)}
          </p>
        ))}
      </header>

      <div className="flex flex-col gap-5">
        {initial?.card_rules === 1 && (
          <RereadBanner
            current={current}
            found={original}
            failure={originalFailure}
            hasCard={initial.has_card}
            applied={rereadChosen}
            left={rereadLeft}
            label={fieldLabel}
            onApply={applyReread}
            onRetry={() => {
              setOriginalFailure(null);
              setLookAgain((n) => n + 1);
            }}
          />
        )}

        <div className="flex flex-wrap gap-2">
          {(
            [
              { value: "character", labelKey: "chat.panel.kindCharacter", icon: UserRound },
              { value: "scenario", labelKey: "chat.panel.kindScenario", icon: BookOpenText },
            ] as const
          ).map(({ value, labelKey, icon: Icon }) => (
            <button
              key={value}
              type="button"
              onClick={() => set("kind", value)}
              className={clsx(
                "flex max-w-full flex-1 items-center justify-center gap-2 rounded-xl border py-3 font-display font-medium transition-colors",
                draft.kind === value
                  ? value === "scenario"
                    ? "border-arcane-500/60 bg-arcane-glow text-arcane-300"
                    : "border-ember-500/60 bg-ember-glow text-ember-300"
                  : "border-ink-700 text-mist hover:border-ink-500",
              )}
            >
              <Icon className="h-4 w-4" /> {t(labelKey)}
            </button>
          ))}
        </div>

        {/* Its sides in pixels at most, as the lorebook's: layout, not text. */}
        <div className="rounded-xl border border-ember-600/35 bg-ember-glow/40 px-[min(1rem,16px)] py-4">
          <div className="mb-2 flex items-center gap-2">
            <Sparkles className="h-4 w-4 shrink-0 text-ember-400" />
            <span className="font-display text-sm font-semibold text-ember-300">
              {t("characters.assist.heading")}
            </span>
          </div>
          <textarea
            ref={briefRoom}
            className="field min-h-20"
            value={brief}
            onChange={(e) => setBrief(e.target.value)}
            disabled={generating}
            readOnly={weighing}
            placeholder={briefPlaceholder}
          />
          {data.energy && (
            <InItsRoom
              id={costLine}
              data-cost
              said={costSaid && !weighing ? costSaid : t("anna.cost.counting")}
              room={weighing ? costSaid : null}
              className="mt-2 text-xs text-mist [overflow-wrap:anywhere]"
            />
          )}
          <div className="mt-2 flex flex-wrap items-center justify-between gap-3">
            {/* The sentence takes the width; the select goes above it when both do not fit side by side. */}
            <div className="flex min-w-0 flex-[1_1_16rem] flex-wrap items-center gap-2">
              {ais.length > 1 && (
                <select
                  className="field !w-auto max-w-[min(13rem,100%)] !py-1.5 text-xs"
                  value={assistAiId}
                  onChange={(e) => setAssistAiId(e.target.value)}
                  disabled={generating}
                  title={t("characters.assist.connectionSelectTitle")}
                  // The control is deliberately unlabelled on screen, so a
                  // screen reader would otherwise announce it as just "combo box".
                  aria-label={t("characters.assist.connectionSelectTitle")}
                >
                  <option value="">{t("settings.defaultConnectionLabel")}</option>
                  {ais.map((ai) => (
                    <option key={ai.id} value={ai.id}>
                      {ai.name}
                    </option>
                  ))}
                </select>
              )}
              <p className="min-w-0 flex-[1_1_10rem] text-xs text-mist-dim">
                {t("characters.assist.fieldsKeptHint")}
              </p>
            </div>
            {/* Under very large text its icon goes above its words, which take the width, its sides
                staying as they are. */}
            <button
              type="button"
              className="btn btn-primary max-w-full flex-wrap gap-y-1 whitespace-normal px-[min(1.1rem,17.6px)] !py-2 text-sm"
              onClick={generate}
              disabled={!brief.trim() || generating || uncosted || weighing}
              aria-describedby={data.energy ? costLine : undefined}
            >
              {generating ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" /> {t("characters.assist.generatingButton")}
                </>
              ) : (
                <>
                  {weighing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />} {t("characters.assist.generateButton")}
                </>
              )}
            </button>
          </div>
          {/* Said before the call is spent: on a card that lacks nothing, the model only adds entries. */}
          {!generating && nothingMissing(draft, loreEntries) && (
            <p className="mt-2 text-xs text-mist-dim">{t("characters.assist.allFilled")}</p>
          )}
          {generating && seen && (
            <AssistProgress
              state={seen.state}
              since={seen.at}
              waiting={waiting}
              stopping={stopping}
              label={label}
              onStop={stop}
            />
          )}
          {/* Each sentence is announced once by a screen reader, as it appears. */}
          {assistNote && (
            <p role="status" className="mt-2 break-words rounded-lg border border-ember-600/35 bg-ink-900/50 px-3 py-2 text-sm text-parchment">
              {assistNote}
            </p>
          )}
          {assistError && <AssistFailure {...assistError} choice={ais.length > 1} />}
        </div>

        {/* At the largest text, the name and the tagline go under the portrait. */}
        <div className="flex flex-wrap gap-5">
          <button
            type="button"
            onClick={() => fileInput.current?.click()}
            className="group relative h-36 w-28 shrink-0 overflow-hidden rounded-xl border border-ink-600 transition-colors hover:border-ember-500"
            aria-label={t("characters.form.chooseAvatarAriaLabel")}
          >
            {avatarPreview ? (
              <Avatar name={draft.name} src={avatarPreview} rounded="rounded-none" className="h-full w-full" />
            ) : (
              <div className="flex h-full w-full flex-col items-center justify-center gap-1 bg-ink-850 text-mist-dim">
                <ImagePlus className="h-6 w-6" />
                <span className="text-[0.65rem]">{t("characters.form.portraitPlaceholder")}</span>
              </div>
            )}
            <div className="absolute inset-0 hidden items-center justify-center bg-ink-950/60 group-hover:flex">
              <ImagePlus className="h-6 w-6 text-parchment" />
            </div>
          </button>
          <input
            ref={fileInput}
            type="file"
            accept="image/png,image/jpeg,image/webp"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) {
                setAvatarFile(f);
                setAvatarPreview(URL.createObjectURL(f));
              }
            }}
          />
          <div className="flex min-w-[min(10rem,100%)] flex-1 flex-col gap-4">
            <Field label={t("personas.nameLabel")}>
              <input
                className="field"
                value={draft.name}
                onChange={(e) => set("name", e.target.value)}
                placeholder={draft.kind === "scenario" ? t("characters.form.namePlaceholderScenario") : t("characters.form.namePlaceholderCharacter")}
              />
            </Field>
            <Field label={t("characters.form.taglineLabel")} hint={t("characters.form.taglineHint")}>
              <input
                className="field"
                value={draft.tagline}
                onChange={(e) => set("tagline", e.target.value)}
              />
            </Field>
          </div>
        </div>

        <Field label={t(copy.description.labelKey)} hint={t(copy.description.hintKey)}>
          <textarea
            className="field min-h-36"
            value={draft.description}
            onChange={(e) => set("description", e.target.value)}
          />
        </Field>

        <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
          <Field label={t(copy.personality.labelKey)} hint={t(copy.personality.hintKey)}>
            <textarea
              className="field min-h-24"
              value={draft.personality}
              onChange={(e) => set("personality", e.target.value)}
            />
          </Field>
          <Field label={t(copy.scenario.labelKey)} hint={t(copy.scenario.hintKey)}>
            <textarea
              className="field min-h-24"
              value={draft.scenario}
              onChange={(e) => set("scenario", e.target.value)}
            />
          </Field>
        </div>

        <Field label={t(copy.greeting.labelKey)} hint={t(copy.greeting.hintKey)}>
          <textarea
            className="field min-h-28"
            value={draft.greeting}
            onChange={(e) => set("greeting", e.target.value)}
          />
        </Field>

        <AlternateGreetings
          greetings={draft.alternate_greetings}
          onChange={(greetings) => set("alternate_greetings", greetings)}
        />

        <Field label={t("characters.form.tagsLabel")} of={tagsId}>
          <TagInput id={tagsId} value={draft.tags} onChange={(tags) => set("tags", tags)} />
        </Field>

        <Field
          label={t("characters.form.exampleDialoguesLabel")}
          hint={t("characters.form.exampleDialoguesHint")}
        >
          <textarea
            ref={dialoguesRoom}
            className="field min-h-28"
            value={draft.example_dialogues}
            onChange={(e) => set("example_dialogues", e.target.value)}
            placeholder={t("characters.form.exampleDialoguesPlaceholder")}
          />
        </Field>

        <LorebookSection
          entries={loreEntries}
          onChange={setLoreEntries}
          rules={draft.card_rules}
          draft={loreDraft}
          onDraftChange={(changed) => {
            setLoreDraft(changed);
            // Finished or cleared, the draft no longer stops a save: what was said of it goes.
            if (readLoreDraft(changed).kind !== "unfinished") setLoreRefused(0);
          }}
          refused={loreRefused}
        />

        <button
          type="button"
          onClick={() => setAdvanced(!advanced)}
          className="touch-target flex items-center gap-2 self-start font-display text-sm font-medium text-mist transition-colors hover:text-parchment"
        >
          <ChevronDown className={clsx("h-4 w-4 shrink-0 transition-transform", advanced && "rotate-180")} />
          {t("characters.form.advancedSettingsToggle")}
        </button>
        {advanced && (
          <div className="flex flex-col gap-5 rounded-xl border border-ink-700 bg-ink-900/60 px-[min(1.25rem,20px)] py-5 animate-fade">
            <Field
              label={t("characters.form.systemPromptLabel")}
              hint={t("characters.form.systemPromptHint")}
            >
              <textarea
                className="field"
                value={draft.system_prompt}
                onChange={(e) => set("system_prompt", e.target.value)}
              />
            </Field>
            <Field
              label={t("characters.form.postHistoryLabel")}
              hint={t("characters.form.postHistoryHint")}
            >
              <textarea
                className="field"
                value={draft.post_history_instructions}
                onChange={(e) => set("post_history_instructions", e.target.value)}
              />
            </Field>
            <Field label={t("characters.creatorNotesLabel")} hint={t("characters.form.creatorNotesHint")}>
              <textarea
                className="field"
                value={draft.creator_notes}
                onChange={(e) => set("creator_notes", e.target.value)}
              />
            </Field>
            {draft.card_rules === 2 && (
              <>
                <Field label={t("characters.form.nicknameLabel")} hint={t("characters.form.nicknameHint")}>
                  <input
                    className="field"
                    maxLength={200}
                    value={draft.nickname}
                    onChange={(e) => set("nickname", e.target.value)}
                  />
                </Field>
                <Field label={t("characters.form.noteLabel")}>
                  <textarea
                    className="field"
                    value={draft.character_note}
                    onChange={(e) => set("character_note", e.target.value)}
                  />
                </Field>
                <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
                  <Field
                    label={t("characters.form.noteDepthLabel")}
                    hint={t("characters.form.noteDepthHint", { count: draft.character_note_depth })}
                  >
                    <NumberField
                      value={draft.character_note_depth}
                      onChange={(depth) => set("character_note_depth", depth)}
                    />
                  </Field>
                  <Field label={t("characters.form.noteRoleLabel")} hint={t("lorebook.roleHint")}>
                    <select
                      className="field"
                      value={draft.character_note_role}
                      onChange={(e) => set("character_note_role", e.target.value as NoteRole)}
                    >
                      {ROLES.map((role) => (
                        <option key={role} value={role}>{t(`lorebook.role.${role}`)}</option>
                      ))}
                    </select>
                  </Field>
                </div>
                {Object.keys(draft.creator_notes_multilingual).length > 0 && (
                  <div className="flex flex-col gap-4">
                    <span className="ui-label">{t("characters.form.multilingualLabel")}</span>
                    {Object.entries(draft.creator_notes_multilingual).map(([language, text]) => (
                      <Field key={language} label={language}>
                        <textarea
                          className="field"
                          value={text}
                          onChange={(e) =>
                            set("creator_notes_multilingual", {
                              ...draft.creator_notes_multilingual, [language]: e.target.value,
                            })
                          }
                        />
                      </Field>
                    ))}
                  </div>
                )}
              </>
            )}
            <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
              <Field label={t("characters.form.creatorLabel")}>
                <input
                  className="field"
                  value={draft.creator}
                  onChange={(e) => set("creator", e.target.value)}
                />
              </Field>
              <Field label={t("characters.form.versionLabel")}>
                <input
                  className="field"
                  value={draft.character_version}
                  onChange={(e) => set("character_version", e.target.value)}
                />
              </Field>
            </div>
          </div>
        )}

        {error && (
          <p className="rounded-lg border border-blood/40 bg-blood/10 px-4 py-2.5 text-sm text-blood">
            {error}
          </p>
        )}

        {stale && (
          <div role="alert" className="rounded-lg border border-ember-600/40 bg-ember-glow px-4 py-3 text-sm text-ember-300">
            <p className="break-words">{t("characters.form.savedElsewhere")}</p>
            <div className="mt-3 flex flex-wrap gap-2">
              <button ref={seeSavedButton} type="button" className="btn btn-ghost max-w-full whitespace-normal" onClick={seeSaved}>
                {t("characters.form.seeSaved")}
              </button>
              <button
                type="button"
                className="btn btn-primary max-w-full whitespace-normal"
                onClick={() => save(true)}
                disabled={saving}
              >
                {t("characters.form.keepMine")}
              </button>
            </div>
          </div>
        )}

        {/* Wrapping: three buttons in German or French are wider than a phone. */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-ink-700 pt-5">
          {editing ? (
            // Busy while the card's conversations are counted, and deaf to a second press, but not
            // disabled: the focus stays on it, for the window's No to hand it back.
            <button className="btn btn-danger" onClick={remove} aria-busy={counting} aria-disabled={counting || undefined}>
              {counting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />} {t("common.delete")}
            </button>
          ) : (
            <span />
          )}
          <div className="ml-auto flex flex-wrap justify-end gap-2">
            <button className="btn btn-ghost" onClick={() => navigate(-1)}>
              {t("common.cancel")}
            </button>
            <button className="btn btn-primary" onClick={() => save()} disabled={saving}>
              {saving ? t("characters.form.savingButton") : editing ? t("common.save") : t("characters.form.createButton")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
