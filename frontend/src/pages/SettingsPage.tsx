import { AddAiFlow } from "@/components/ai/AddAiFlow";
import { AiLine } from "@/components/ai/AiLine";
import { CostLine } from "@/components/ai/CostLine";
import { MigrationNotice } from "@/components/ai/MigrationNotice";
import { SpentLine } from "@/components/spending/SpentLine";
import { Field } from "@/components/editor/Field";
import { useAccess } from "@/components/layout/Access";
import { WaysList } from "@/components/ways/WaysList";
import { LanguageSelect } from "@/components/layout/LanguageSelect";
import { DisplayControls } from "@/components/display/DisplayControls";
import { ExportSection } from "@/components/settings/ExportSection";
import { ImportSection } from "@/components/settings/ImportSection";
import { useConfirm } from "@/components/ui/Confirm";
import { EmptyState } from "@/components/ui/EmptyState";
import { LoadFailure } from "@/components/ui/LoadFailure";
import { data, type DataSource } from "@/data";
import { useI18n } from "@/i18n/I18nProvider";
import { useT } from "@/i18n/useT";
import { energyText } from "@/lib/energy";
import { describeError } from "@/lib/errors";
import { usePlaceholderRoom } from "@/lib/placeholderRoom";
import { isNewer, latestRelease, type Release } from "@/lib/releases";
import { offeredWay } from "@/lib/ways";
import type { Ai, Energy, Installation, Settings, Ways } from "@/types";
import { Cable, ChevronRight, Loader2, LogOut, Plus, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router";

export function SettingsPage() {
  const { t, locale } = useI18n();
  const { status: accessStatus } = useAccess();
  const [ais, setAis] = useState<Ai[] | null>(null);
  // Read with the AIs: each line's estimate weighs the way offered to new conversations. Read in
  // every edition: the ways to play are in both.
  const [ways, setWays] = useState<Ways | null>(null);
  const [adding, setAdding] = useState(false);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [savedFlash, setSavedFlash] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [loadFailure, setLoadFailure] = useState<{ error: unknown } | null>(null);
  const [reloads, setReloads] = useState(0);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const errorLine = useRef<HTMLParagraphElement>(null);
  const displayTitle = useId();
  const aisTitle = useId();
  const spendingTitle = useId();

  const load = useCallback(() => {
    Promise.all([
      data.connections?.models.list().then(setAis),
      data.ways.list().then(setWays),
      data.settings.get().then(setSettings),
    ]).then(() => setLoadFailure(null), (error) => setLoadFailure({ error }));
  }, []);

  useEffect(load, [load]);

  // What each update of the automatic memory takes of the person's Energy, in an edition that says it.
  const [update, setUpdate] = useState<Energy | null>(null);
  useEffect(() => {
    const read = () => void data.energy?.update().then(setUpdate, () => {});
    read();
    return data.energy?.onPrices(read);
  }, []);

  // The page scrolls inside <main>, and the line is at the top of it.
  useEffect(() => {
    if (saveError) errorLine.current?.scrollIntoView({ block: "nearest" });
  }, [saveError]);

  function flashSaved() {
    setSavedFlash(true);
    if (flashTimer.current) clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => setSavedFlash(false), 1500);
  }

  /** The controls hold what is stored, so a save that fails and says nothing
   *  looks like a control that will not move. */
  async function attempt(save: () => Promise<void>) {
    setSaveError(null);
    try {
      await save();
    } catch (e) {
      setSaveError(describeError(e, t));
    }
  }

  function saveSettings(patch: Partial<Settings>) {
    return attempt(async () => {
      setSettings(await data.settings.update(patch));
      flashSaved();
    });
  }

  return (
    // The side gutters are layout, not text: in pixels at most, so that the largest text does not
    // double them and take from the words the room they need.
    <div className="mx-auto max-w-4xl px-[min(1.5rem,24px)] py-10">
      <header className="mb-8 animate-rise">
        {/* One long word at the largest text (Einstellungen): broken rather than slide the page. */}
        <h1 className="font-display text-3xl font-semibold break-words hyphens-auto">{t("nav.settings")}</h1>
        <p className="mt-1 text-mist">{t("settings.subtitle")}</p>
      </header>

      {saveError && (
        <p
          ref={errorLine}
          role="alert"
          className="mb-6 rounded-lg border border-blood/40 bg-blood/10 px-4 py-2.5 text-sm text-blood"
        >
          {saveError}
        </p>
      )}

      {/* Not in place of the page: what needs no reading still works. */}
      {loadFailure && (
        <div className="mb-6">
          <LoadFailure
            error={loadFailure.error}
            onRetry={() => {
              load();
              setReloads(reloads + 1);
            }}
          />
        </div>
      )}

      {/* Where the sidebar, and the choice in it, is not shown. */}
      <section className="mb-10 grid gap-4 sm:grid-cols-2 md:hidden">
        <Field label={t("nav.language")}>
          <LanguageSelect />
        </Field>
      </section>

      {/* My AIs: only an edition that keeps its own models has them. Each opens its own page;
          nothing is read from their servers here, the lines say the last read. */}
      {data.connections && (
        <section className="mb-10" aria-labelledby={aisTitle}>
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
            {/* A key of its own: drawn in capitals, the German "KIs" would read "KIS". */}
            <h2 id={aisTitle} className="ui-label">{t("ai.mine")}</h2>
            <button type="button" className="btn btn-ghost max-w-full whitespace-normal !py-1.5 text-sm" onClick={() => setAdding(true)}>
              <Plus className="h-4 w-4" />
              {t("ai.add.open")}
            </button>
          </div>
          {/* What all of them cost of late, even when it is nothing: the way to Spending. */}
          <div className="-mt-2 mb-3">
            <SpentLine query={{ days: 30 }} sentence="settings" to="#/spending?per=30" hideWhenNothing={false} />
          </div>
          {adding && (
            <AddAiFlow
              origin={{ from: "settings" }}
              // Read again whole: the first AI added becomes the default, which the list shows.
              onAdded={() => data.connections?.models.list().then(setAis, () => {})}
              onClose={() => setAdding(false)}
            />
          )}

          {ais && (
            <MigrationNotice
              ais={ais.filter((ai) => ai.migrated && ai.notices.length > 0)}
              onChanged={(saved) => setAis((before) => before && before.map((ai) => ai.id === saved.id ? saved : ai))}
            />
          )}

          {ais === null ? (
            !loadFailure && <div className="text-mist animate-pulse-soft">{t("common.loading")}</div>
          ) : ais.length === 0 ? (
            <EmptyState icon={Cable} title={t("ai.empty.title")}>
              {t("ai.empty.body")}
            </EmptyState>
          ) : (
            <ul className="stagger flex flex-col gap-3">
              {ais.map((ai) => (
                <li key={ai.id}>
                  <Link
                    to={`/settings/ai/${ai.id}`}
                    // As the ways' lines: gutters in pixels at most, or the largest text squeezes the words.
                    className="panel flex items-center justify-between gap-[min(0.75rem,12px)] px-[min(1.25rem,20px)] py-4 hover:border-ink-600"
                  >
                    <AiLine ai={ai} extra={ways && <CostLine ai={ai} way={offeredWay(ways)} />} />
                    <ChevronRight className="h-4 w-4 shrink-0 text-mist" aria-hidden="true" />
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {/* The way to Spending where there are no AIs to say it of. */}
      {data.spending && !data.connections && (
        <section className="mb-10" aria-labelledby={spendingTitle}>
          <h2 id={spendingTitle} className="ui-label mb-1">{t("spending.title")}</h2>
          <SpentLine query={{ days: 30 }} sentence="titled" to="#/spending?per=30" reread={reloads} hideWhenNothing={false} />
        </section>
      )}

      {ways && <WaysList ways={ways} ais={ais} />}

      {/* Kept on this device, not on the server: shown even when the server's settings could not be read. */}
      <section className="mb-10 max-w-xl" aria-labelledby={displayTitle}>
        <h2 id={displayTitle} className="ui-label mb-3">{t("display.settingsTitle")}</h2>
        <DisplayControls where="settings" />
      </section>

      {settings && (
        <section className="mb-10">
          <h2 className="ui-label mb-2">{t("settings.autoMemoryTitle")}</h2>
          <label className="touch-target flex cursor-pointer items-start gap-3 text-sm text-parchment-dim">
            <input
              type="checkbox"
              checked={settings.auto_memory}
              onChange={(e) => saveSettings({ auto_memory: e.target.checked })}
              className="mt-0.5 h-4 w-4 accent-[#e29a3e]"
            />
            <span>
              {t("settings.autoMemoryHint.before")}{" "}
              <em>{t("settings.autoMemoryHint.emphasis")}</em>{" "}
              {t("settings.autoMemoryHint.after", { amount: update ? energyText(update.likely, locale, t) : "…" })}
            </span>
          </label>
        </section>
      )}

      {settings && (
        <section>
          <h2 className="ui-label mb-2">{t("settings.globalInstructionsTitle")}</h2>
          <p className="mb-3 text-sm leading-relaxed text-mist">
            {t("settings.globalInstructionsHint.part1")}{" "}
            <em>{t("settings.globalInstructionsHint.emphasis")}</em>{" "}
            {t("settings.globalInstructionsHint.part2")}{" "}
            <em>{t("settings.globalInstructionsHint.emphasis")}</em>{" "}
            {t("settings.globalInstructionsHint.part3")}
          </p>
          <GlobalInstructions
            initial={settings.global_instructions}
            onSave={(v) => saveSettings({ global_instructions: v })}
          />
          {savedFlash && <p className="mt-2 text-sm text-moss animate-fade">{t("settings.savedFlash")}</p>}
        </section>
      )}

      {data.access && accessStatus?.enabled && <Access />}

      {data.updates && settings && (
        <About
          updates={data.updates}
          asks={settings.update_check}
          onAsksChange={(update_check) => saveSettings({ update_check })}
        />
      )}

      {data.backup && <ExportSection backup={data.backup} />}
      {data.restore && <ImportSection restore={data.restore} onDone={load} />}
    </div>
  );
}

function GlobalInstructions({
  initial,
  onSave,
}: {
  initial: string;
  onSave: (value: string) => void;
}) {
  const t = useT();
  const [value, setValue] = useState(initial);
  // An import may bring some where there were none: shown, unless something was typed meanwhile.
  const [stored, setStored] = useState(initial);
  if (stored !== initial) {
    setStored(initial);
    if (value === stored) setValue(initial);
  }
  const room = usePlaceholderRoom(t("settings.globalInstructionsPlaceholder"));
  return (
    <div>
      <textarea
        ref={room}
        className="field min-h-32"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder={t("settings.globalInstructionsPlaceholder")}
      />
      <button className="btn btn-ghost mt-2 max-w-full whitespace-normal" onClick={() => onSave(value)} disabled={value === initial}>
        {t("settings.saveInstructions")}
      </button>
    </div>
  );
}

/** Signing out, for the devices that had to give the password to get in. */
function Access() {
  const t = useT();
  const confirm = useConfirm();
  const { signOut: leave } = useAccess();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function signOut(everywhere: boolean) {
    if (everywhere) {
      const sure = await confirm(t("settings.access.logoutEverywhereConfirm"), {
        action: t("settings.access.logoutEverywhere"),
        danger: true,
      });
      if (!sure) return;
    }
    setBusy(true);
    setError(null);
    try {
      // Signed out, the device meets the gate, which takes it to the login.
      await leave(everywhere);
    } catch (e) {
      setError(describeError(e, t));
      setBusy(false);
    }
  }

  return (
    <section className="mt-10">
      <h2 className="ui-label mb-2">{t("settings.access.title")}</h2>
      <div className="panel px-5 py-4">
        <p className="text-sm leading-relaxed text-mist">{t("settings.access.hint")}</p>
        <div className="mt-3 flex flex-wrap gap-3">
          <button
            type="button"
            className="btn btn-ghost max-w-full whitespace-normal !py-1.5 text-sm"
            onClick={() => signOut(false)}
            disabled={busy}
          >
            <LogOut className="h-4 w-4" />
            {t("settings.access.logout")}
          </button>
          <button
            type="button"
            className="btn btn-ghost max-w-full whitespace-normal !py-1.5 text-sm"
            onClick={() => signOut(true)}
            disabled={busy}
          >
            {t("settings.access.logoutEverywhere")}
          </button>
        </div>
        {error && <p className="mt-3 text-sm text-blood">{error}</p>}
      </div>
    </section>
  );
}

/** Version, a way back to the project, and whether a newer release exists: a self-hosted app has
 *  no other way of telling. */
function About({
  updates,
  asks,
  onAsksChange,
}: {
  updates: NonNullable<DataSource["updates"]>;
  /** Whether the page asks GitHub on its own when it opens. */
  asks: boolean;
  onAsksChange: (asks: boolean) => void;
}) {
  const t = useT();
  const [installed, setInstalled] = useState<Installation | null>(null);
  const [latest, setLatest] = useState<Release | null>(null);
  const [checking, setChecking] = useState(false);
  // What the last press of the button came back with: nothing until it is pressed.
  const [verdict, setVerdict] = useState<"current" | "unreachable" | null>(null);

  useEffect(() => {
    updates.get().then(setInstalled).catch(() => {});
  }, [updates]);

  // Not reaching GitHub is no news here: only the button owes an answer.
  useEffect(() => {
    if (asks) latestRelease().then(setLatest).catch(() => {});
  }, [asks]);

  async function checkNow() {
    setChecking(true);
    setVerdict(null);
    try {
      const release = await latestRelease();
      setLatest(release);
      // Nothing to say when there is an update: the notice above says it.
      if (!isNewer(release.version, installed?.current ?? "")) setVerdict("current");
    } catch {
      setVerdict("unreachable");
    }
    setChecking(false);
  }

  const update = latest && installed && isNewer(latest.version, installed.current) ? latest : null;

  return (
    <section className="mt-10">
      <h2 className="ui-label mb-2">{t("settings.about.title")}</h2>
      <div className="panel px-5 py-4">
        <p className="text-sm text-mist">
          Evermind {installed?.current ?? "—"}
        </p>

        {update && (
          <div className="mt-3 rounded-xl border border-ember-500/40 bg-ember-glow px-4 py-3">
            <p className="text-sm font-semibold text-ember-300">
              {t("settings.about.updateAvailable").replace("{version}", update.version)}
            </p>
            {installed?.command ? (
              <>
                <p className="mt-1 text-sm leading-relaxed text-mist">
                  {t("settings.about.updateHint")}
                </p>
                {/* On one line, scrolled if need be: broken after "--", the command reads as another. */}
                <code className="mt-2 block overflow-x-auto whitespace-pre rounded-lg border border-ink-600 bg-ink-950/60 px-3 py-2 text-xs text-parchment-dim">
                  {installed.command}
                </code>
              </>
            ) : (
              <p className="mt-1 text-sm leading-relaxed text-mist">
                {t(installed?.kind === "built" ? "settings.about.builtHint" : "settings.about.zipHint.before")}{" "}
                <a
                  className="text-ember-400 hover:text-ember-300"
                  href="https://github.com/Phobetore/Evermind/blob/main/INSTALL.md#updating"
                  target="_blank"
                  rel="noreferrer noopener"
                >
                  {t("settings.about.zipHint.link")}
                </a>
                {t("settings.about.zipHint.after")}
              </p>
            )}
            {update.url && (
              <a
                className="mt-2 inline-block text-sm text-ember-400 hover:text-ember-300"
                href={update.url}
                target="_blank"
                rel="noreferrer noopener"
              >
                {t("settings.about.releaseNotes")}
              </a>
            )}
          </div>
        )}

        <p className="mt-2 text-sm leading-relaxed text-mist">
          {t("settings.about.starHint")}
        </p>
        <div className="mt-3 flex flex-wrap gap-4 text-sm pointer-coarse:gap-y-6">
          <a
            className="touch-target text-ember-400 hover:text-ember-300"
            href="https://github.com/Phobetore/Evermind"
            target="_blank"
            rel="noreferrer noopener"
          >
            {t("settings.about.projectLink")}
          </a>
          <a
            className="touch-target text-mist hover:text-parchment"
            href="https://github.com/Phobetore/Evermind/issues/new/choose"
            target="_blank"
            rel="noreferrer noopener"
          >
            {t("settings.about.reportLink")}
          </a>
        </div>

        <div className="mt-4 border-t border-ink-700 pt-3">
          <label className="touch-target flex cursor-pointer items-start gap-3 text-sm text-mist">
            <input
              type="checkbox"
              checked={asks}
              onChange={(e) => onAsksChange(e.target.checked)}
              className="mt-0.5 h-4 w-4 accent-[#e29a3e]"
            />
            <span>{t("settings.about.checkHint")}</span>
          </label>

          <div className="mt-3 flex flex-wrap items-center gap-3">
            {/* As on an AI's page: at the largest text the icon goes above, the words keep whole. */}
            <button
              type="button"
              className="btn btn-ghost max-w-full flex-wrap whitespace-normal break-words hyphens-auto !px-[min(1.1rem,17.6px)] !py-1.5 text-sm"
              onClick={checkNow}
              disabled={checking || !installed}
            >
              {checking ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <RefreshCw className="h-4 w-4" />
              )}
              {t("settings.about.checkNow")}
            </button>
            {/* There before it has anything to say, as a screen reader only hears a change. */}
            <span role="status" className={verdict === "current" ? "text-sm text-moss" : "text-sm text-mist-dim"}>
              {verdict === "current" && t("settings.about.upToDate")}
              {verdict === "unreachable" && t("settings.about.unreachable")}
            </span>
          </div>
        </div>
      </div>
    </section>
  );
}
