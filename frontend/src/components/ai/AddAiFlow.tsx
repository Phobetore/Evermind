import { useConfirm } from "@/components/ui/Confirm";
import { Modal } from "@/components/ui/Modal";
import { data, DataError, type DataSource } from "@/data";
import { BUILT_IN } from "@/engine";
import type { Translate } from "@/i18n/I18nProvider";
import { useT } from "@/i18n/useT";
import { describeError } from "@/lib/errors";
import { offeredWay } from "@/lib/ways";
import type { Ai, Conversation, Family, Service, WayFields } from "@/types";
import { clsx } from "clsx";
import { ChevronRight, Loader2 } from "lucide-react";
import { Fragment, useEffect, useId, useMemo, useReducer, useRef, useState } from "react";
import { Link } from "react-router";
import {
  CHIPS, CREDIT_LINES, HOSTED_FAMILIES, KEY_PAGES, LOCAL_FAMILIES, addressParts, dockerRetry, footOf, have, initial, priceMissing, pricesUntold,
  reduce, serviceRef, toCreate, type Chip, type FlowError, type FlowEvent, type FlowState, type Origin,
} from "./addFlow";
import { RowCostLine } from "./CostLine";
import { ModelPickList } from "./ModelPickList";

type Connections = NonNullable<DataSource["connections"]>;

/** A key field that does not offer to keep what is typed: a password field would have the browser
 *  propose to store the key in its own synced manager, and "it stays on your PC" would be untrue.
 *  Masked where the browser can (Chrome, Safari); elsewhere it shows, on the person's own screen. */
const KEY_FIELD = {
  type: "text",
  autoComplete: "off",
  autoCapitalize: "none",
  autoCorrect: "off",
  spellCheck: false,
  className: "field min-w-[min(100%,10rem)] flex-1 [-webkit-text-security:disc]",
} as const;

/** Adding AIs: where the service runs, its key once, then any of its models. Nothing is written
 *  before the foot's button, but the removal of a service that holds no AI; closing forgets the
 *  key typed and the list read. */
export function AddAiFlow({ origin, onAdded, onClose }: {
  origin: Origin;
  onAdded(result: { service: Service; models: Ai[]; conversation: Conversation | null }): void;
  onClose(): void;
}) {
  const t = useT();
  // Drawn only where the edition keeps its own models.
  const connections = data.connections as Connections;
  const [state, dispatch] = useReducer(reduce, origin, initial);
  const [services, setServices] = useState<Service[] | null>(null);
  const [ais, setAis] = useState<Ai[]>([]);
  // The way offered to new conversations, which each row's estimate weighs: null until read.
  const [way, setWay] = useState<WayFields | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [rereading, setRereading] = useState(false);
  // The first AI the foot added: its page is where a price not given is typed.
  const [added, setAdded] = useState<Ai | null>(null);
  // One read at a time: the one asked last is the only one whose answer counts.
  const reading = useRef<AbortController | null>(null);
  // Read before the request is sent: two touches in one frame both arrive before the button is
  // drawn disabled, on the slow link most of all.
  const sending = useRef(false);

  useEffect(() => {
    Promise.all([connections.services.list(), connections.models.list()]).then(
      ([listed, models]) => {
        setServices(listed);
        setAis(models);
      },
      (error) => {
        setServices([]);
        setLoadError(describeError(error, t));
      },
    );
  }, [connections, t]);

  // Once, on opening. Without it the rows only lack their estimate.
  useEffect(() => {
    data.ways.list().then((ways) => setWay(offeredWay(ways)), () => {});
  }, []);

  // A read still on its way is given up with the dialog.
  useEffect(() => () => reading.current?.abort(), []);

  function errorOf(error: unknown): FlowError {
    const told = error instanceof DataError ? error : null;
    return {
      kind: told?.kind ?? "unexpected",
      message: describeError(error, t),
      ...(told?.params?.in_container ? { inContainer: true } : {}),
    };
  }

  /** Asks the server for the list, for the state the flow is now in. */
  function read(next: FlowState, fresh: boolean) {
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;
    const inPlace = next.step === "pick";
    if (inPlace) setRereading(true);
    connections.probe(serviceRef(next), { fresh, asking: { signal: controller.signal } }).then(
      (list) => {
        if (!controller.signal.aborted) dispatch({ type: "read", list });
      },
      (error) => {
        if (!controller.signal.aborted) dispatch({ type: "failed", error: errorOf(error) });
      },
    ).finally(() => {
      if (reading.current === controller) {
        reading.current = null;
        setRereading(false);
      }
    });
  }

  /** An event of the person's, and the read it leads to. */
  function go(event: FlowEvent) {
    const next = reduce(state, event);
    if (next === state) return;
    if (state.step === "reading" || (state.step === "pick" && next.step !== "pick")) {
      reading.current?.abort();
      reading.current = null;
      setRereading(false);
    }
    dispatch(event);
    if (next.step === "reading" && state.step !== "reading") read(next, false);
  }

  function reread() {
    if (state.step !== "pick" || !state.list) return;
    dispatch({ type: "retry" });
    read(state, true);
  }

  async function confirmFoot() {
    const foot = footOf(state);
    if (sending.current || foot.kind === "tick") return;
    sending.current = true;
    dispatch({ type: "adding" });
    try {
      if (foot.kind === "saveKey") {
        await connections.services.update(state.serviceId as string, { api_key: state.draft?.api_key ?? null });
        dispatch({ type: "keySaved" });
      } else {
        const result = await connections.models.create(toCreate(state));
        setAis((before) => [...before.filter((ai) => !result.models.some((made) => made.id === ai.id)), ...result.models]);
        setAdded(result.models.find((ai) => ai.model === state.picked[0]) ?? result.models[0] ?? null);
        dispatch({ type: "added" });
        onAdded(result);
      }
    } catch (error) {
      dispatch({ type: "addFailed", error: errorOf(error) });
    } finally {
      sending.current = false;
    }
  }

  const saved = state.serviceId ? services?.find((s) => s.id === state.serviceId) ?? null : null;
  const family: Family = state.list?.family ?? state.chip?.family ?? saved?.family ?? "generic";
  const name = state.chip?.label ?? saved?.name ?? null;
  // Made again only with the list or the AIs: « Cheapest » prices every row again when it changes.
  const { list, serviceId } = state;
  const mine = useMemo(() => have({ list, serviceId }, ais), [list, serviceId, ais]);

  return (
    <Modal title={t("ai.add.title")} onClose={onClose} wide tall>
      {state.step === "where" && (
        <Where services={services} loadError={loadError} connections={connections} onChoose={go} />
      )}
      {state.step === "key" && (
        <KeyStep
          service={name ?? ""}
          family={family}
          initialKey={state.draft?.api_key ?? ""}
          onKey={(key) => go({ type: "key", key })}
          onBack={() => go({ type: "back" })}
        />
      )}
      {state.step === "address" && (
        <AddressStep
          initialAddress={state.draft?.base_url ?? ""}
          initialKey={state.draft?.api_key ?? ""}
          onAddress={(base_url, key) => go({ type: "address", base_url, key })}
          onBack={() => go({ type: "back" })}
        />
      )}
      {state.step === "reading" && (
        <div className="flex flex-col items-start gap-4 py-4" role="status">
          <p className="flex items-center gap-2 text-parchment-dim">
            <Loader2 className="h-5 w-5 animate-spin" />
            {name ? t("ai.add.reading", { service: name }) : t("ai.add.readingServer")}
          </p>
          <button type="button" className="btn btn-ghost" onClick={() => go({ type: "cancel" })}>
            {t("common.cancel")}
          </button>
        </div>
      )}
      {state.step === "failed" && state.error && (
        <Failed
          state={state}
          line={failureLine(state.error, state, name, family, t)}
          onEvent={go}
        />
      )}
      {state.step === "pick" && (
        <Pick
          state={state}
          name={name}
          family={family}
          way={way}
          have={mine}
          rereading={rereading}
          failure={state.error && failureLine(state.error, state, name, family, t)}
          onEvent={(event) => dispatch(event)}
          onReread={reread}
          onBack={() => go({ type: "back" })}
          onConfirm={confirmFoot}
        />
      )}
      {state.step === "done" && (
        <div className="flex flex-col items-start gap-3" role="status">
          <p className="font-display text-lg font-semibold">{t("ai.add.done", { count: state.picked.length })}</p>
          <p className="text-sm text-mist">{t("ai.add.doneHint", { count: state.picked.length })}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            {added && priceMissing(added) && (
              // Its page, with the price's field open: Spending counts nothing of it until then.
              <Link
                to={`/settings/ai/${added.id}`}
                state={{ price: true }}
                className="btn btn-ghost max-w-full whitespace-normal"
              >
                {t("ai.add.typePrice")}
              </Link>
            )}
            <button type="button" className="btn btn-primary max-w-full whitespace-normal" onClick={onClose}>
              {t("ai.add.backToSettings")}
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}

/** The sentence for a read that failed, naming the service and, for one at home, its address. */
function failureLine(error: FlowError, state: FlowState, name: string | null, family: Family, t: Translate): string {
  const service = name ?? t("ai.add.theServer");
  const address = state.draft?.base_url ?? "";
  switch (error.kind) {
    case "unreachable":
      if (state.chip?.local || (state.chip === null && LOCAL_FAMILIES.has(family))) {
        return t("ai.add.unreachableLocal", { service, address });
      }
      if (HOSTED_FAMILIES.has(family)) return t("ai.add.unreachableHosted", { service });
      return t("ai.add.unreachableOther", { service, address });
    case "list_timeout":
      return t("ai.add.timeout", { service });
    case "model_auth_refused":
      return t("ai.add.keyRefused", { service });
    case "model_rate_limited":
      return t("ai.add.rateLimited", { service });
    case "model_unreadable":
      return t("ai.add.unreadable", { service });
    case "list_empty":
      return t(family === "ollama" ? "ai.add.emptyOllama" : "ai.add.empty", { service });
    default:
      return error.message;
  }
}

function Where({ services, loadError, connections, onChoose }: {
  services: Service[] | null;
  loadError: string | null;
  connections: Connections;
  onChoose(event: FlowEvent): void;
}) {
  const t = useT();
  const confirm = useConfirm();
  const [gone, setGone] = useState<Set<string>>(() => new Set());
  const [refused, setRefused] = useState<Record<string, string>>({});
  const shown = services?.filter((s) => !gone.has(s.id)) ?? [];

  async function remove(service: Service) {
    const sure = await confirm(t("ai.add.removeConfirm", { service: service.name }), {
      action: t("ai.add.remove"),
      danger: true,
    });
    if (!sure) return;
    setRefused((before) => {
      const rest = { ...before };
      delete rest[service.id];
      return rest;
    });
    try {
      await connections.services.remove(service.id);
      setGone((before) => new Set(before).add(service.id));
    } catch (error) {
      // An AI added on it from another device meanwhile: the service stays, and says why here.
      setRefused((before) => ({ ...before, [service.id]: describeError(error, t) }));
    }
  }

  const chipButton = (chip: Chip) => (
    <button
      key={chip.label}
      type="button"
      className="btn btn-ghost max-w-full whitespace-normal !px-3 !py-1.5 text-sm"
      onClick={() => onChoose({ type: "chip", chip })}
    >
      {chip.label}
    </button>
  );

  return (
    <div className="flex flex-col gap-5">
      <h3 className="font-display text-lg font-semibold">{t("ai.add.where")}</h3>
      {loadError && <p role="alert" className="text-sm text-blood">{loadError}</p>}
      {shown.length > 0 && (
        <section className="flex flex-col gap-2">
          <h4 className="ui-label">{t("ai.add.savedTitle")}</h4>
          <ul className="flex flex-col gap-2">
            {shown.map((service) => (
              <li key={service.id} className="rounded-xl border border-ink-700">
                {/* At large text the button that removes goes under the row, which keeps its width. */}
                <div className="flex flex-wrap items-stretch">
                  <button
                    type="button"
                    className="flex min-h-14 min-w-0 flex-[1_1_8rem] items-center gap-[min(0.75rem,12px)] px-[min(0.75rem,12px)] py-2.5 text-left"
                    onClick={() => onChoose({
                      type: "service", id: service.id, provider: service.provider, base_url: service.base_url,
                    })}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block font-display text-sm font-medium text-parchment [overflow-wrap:anywhere]">{service.name}</span>
                      <span className="block text-xs text-mist [overflow-wrap:anywhere]">
                        {service.base_url}
                        {/* The hint carries its own ellipsis. */}
                        {service.api_key_set && ` · ${service.api_key_hint}`}
                      </span>
                      <span className="block text-xs text-mist">
                        {service.model_count > 0
                          ? t("ai.add.saved", { count: service.model_count })
                          : t("ai.add.savedNone")}
                      </span>
                    </span>
                    <ChevronRight className="h-4 w-4 shrink-0 text-mist" />
                  </button>
                  {service.model_count === 0 && (
                    <button
                      type="button"
                      className="btn btn-danger m-[min(0.5rem,8px)] ml-auto !px-[min(0.75rem,12px)] !py-1.5 text-sm"
                      onClick={() => remove(service)}
                    >
                      {t("ai.add.remove")}
                    </button>
                  )}
                </div>
                {refused[service.id] && (
                  <p role="alert" className="border-t border-ink-700 px-3 py-2 text-sm text-blood">{refused[service.id]}</p>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      <section className="flex flex-col gap-2">
        <h4 className="ui-label">{t("ai.add.localTitle")}</h4>
        <div className="flex flex-wrap gap-2">{CHIPS.filter((c) => c.local).map(chipButton)}</div>
      </section>
      <section className="flex flex-col gap-2">
        <h4 className="ui-label">{t("ai.add.onlineTitle")}</h4>
        <div className="flex flex-wrap gap-2">{CHIPS.filter((c) => !c.local).map(chipButton)}</div>
      </section>
      <div>
        <button type="button" className="btn btn-ghost max-w-full whitespace-normal !px-3 !py-1.5 text-sm" onClick={() => onChoose({ type: "other" })}>
          {t("ai.add.other")}
        </button>
      </div>
      <p className="text-sm text-mist">{t("ai.add.findsItself")}</p>
    </div>
  );
}

/** Pasting from the page needs a secure context: over plain HTTP on the home network, the phone's
 *  own long press is the way. */
const canPaste = () => window.isSecureContext && typeof navigator.clipboard?.readText === "function";

/** The key's field, with the page's paste where the browser allows it: the add flow's, and the
 *  service's form on an AI's page. */
export function KeyField({ value, onChange, placeholder, id }: {
  value: string;
  onChange(value: string): void;
  placeholder: string;
  id: string;
}) {
  const t = useT();
  const [pasteRefused, setPasteRefused] = useState(false);
  const [paste] = useState(canPaste);
  return (
    <div className="flex flex-col gap-1.5">
      {/* The paste goes under the field when both do not fit side by side. */}
      <div className="flex flex-wrap gap-2">
        <input
          {...KEY_FIELD}
          id={id}
          value={value}
          placeholder={placeholder}
          onChange={(e) => onChange(e.target.value)}
        />
        {paste && (
          <button
            type="button"
            className="btn btn-ghost max-w-full shrink-0 whitespace-normal"
            onClick={() => navigator.clipboard.readText().then(
              (text) => {
                setPasteRefused(false);
                onChange(text.trim());
              },
              () => setPasteRefused(true),
            )}
          >
            {t("ai.add.paste")}
          </button>
        )}
      </div>
      {(!paste || pasteRefused) && (
        <p className="text-xs text-mist">{t(pasteRefused ? "ai.add.pasteRefused" : "ai.add.longPress")}</p>
      )}
    </div>
  );
}

function KeyStep({ service, family, initialKey, onKey, onBack }: {
  service: string;
  family: Family;
  initialKey: string;
  onKey(key: string): void;
  onBack(): void;
}) {
  const t = useT();
  const id = useId();
  const [key, setKey] = useState(initialKey);
  // Named as the service's site is, whatever name its saved copy was given.
  const site = CHIPS.find((chip) => chip.family === family)?.label ?? service;
  const keysPage = KEY_PAGES[family];
  const credit = CREDIT_LINES[family];
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        onKey(key);
      }}
    >
      <label htmlFor={id} className="font-display text-lg font-semibold">{t("ai.add.keyTitle", { service })}</label>
      <KeyField id={id} value={key} onChange={setKey} placeholder={t("ai.add.keyPlaceholder")} />
      {keysPage && (
        // Another tab, which learns nothing of this page; Evermind itself asks nothing of the site.
        <a
          className="self-start py-1 text-sm text-ember-400 underline underline-offset-2 hover:text-ember-300"
          href={keysPage}
          target="_blank"
          rel="noopener noreferrer"
        >
          {t("ai.add.noKeyYet", { service: site })}
        </a>
      )}
      {credit && <p className="text-sm text-mist">{t(credit, { service: site })}</p>}
      <p className="text-sm text-mist">{t("ai.add.keyOnce")}</p>
      <div className="mt-2 flex flex-wrap justify-between gap-2">
        <button type="button" className="btn btn-ghost max-w-full whitespace-normal" onClick={onBack}>{t("ai.add.back")}</button>
        <button type="submit" className="btn btn-primary max-w-full whitespace-normal" disabled={!key.trim()}>{t("ai.add.seeModels")}</button>
      </div>
    </form>
  );
}

function AddressStep({ initialAddress, initialKey, onAddress, onBack }: {
  initialAddress: string;
  initialKey: string;
  onAddress(base_url: string, key: string): void;
  onBack(): void;
}) {
  const t = useT();
  const ids = useId();
  const [address, setAddress] = useState(initialAddress);
  const [key, setKey] = useState(initialKey);
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        onAddress(address, key);
      }}
    >
      <h3 className="font-display text-lg font-semibold">{t("ai.add.addressTitle")}</h3>
      <label className="flex flex-col gap-1.5 text-sm text-parchment-dim" htmlFor={`${ids}-address`}>
        {t("ai.add.addressLabel")}
        <input
          id={`${ids}-address`}
          className="field"
          type="text"
          inputMode="url"
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          placeholder="http://192.168.1.20:8080/v1"
          value={address}
          onChange={(e) => setAddress(e.target.value)}
        />
      </label>
      <label className="text-sm text-parchment-dim" htmlFor={`${ids}-key`}>{t("ai.add.addressKeyLabel")}</label>
      <KeyField id={`${ids}-key`} value={key} onChange={setKey} placeholder={t("ai.add.addressKeyPlaceholder")} />
      <div className="mt-2 flex flex-wrap justify-between gap-2">
        <button type="button" className="btn btn-ghost max-w-full whitespace-normal" onClick={onBack}>{t("ai.add.back")}</button>
        <button type="submit" className="btn btn-primary max-w-full whitespace-normal" disabled={!address.trim()}>{t("ai.add.seeModels")}</button>
      </div>
    </form>
  );
}

/** A sentence whose address goes to the next line only between its pieces (addressParts). */
function WithAddress({ said, address }: { said: string; address: string }) {
  const at = said.indexOf(address);
  if (at < 0) return <>{said}</>;
  return (
    <>
      {said.slice(0, at)}
      {addressParts(address).map((part, i) => (
        <Fragment key={i}>{i > 0 && <wbr />}{part}</Fragment>
      ))}
      {said.slice(at + address.length)}
    </>
  );
}

function Failed({ state, line, onEvent }: { state: FlowState; line: string; onEvent(event: FlowEvent): void }) {
  const t = useT();
  const id = useId();
  // A local chip's address is put right here: the server may listen elsewhere, or on another PC.
  const [address, setAddress] = useState(state.draft?.base_url ?? "");
  const refused = state.error?.kind === "model_auth_refused";
  // In Docker, the server on this PC is reached at the computer's own name.
  const inDocker = state.error?.kind === "unreachable" && state.error.inContainer === true;
  const there = dockerRetry(state);
  return (
    <form
      className="flex flex-col items-start gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        onEvent({ type: "retry", ...(state.chip?.local ? { base_url: address } : {}) });
      }}
    >
      {/* Said with the failure, in the same announcement. */}
      <div role="alert" className="flex flex-col gap-3">
        <p className="text-sm text-blood">{line}</p>
        {inDocker && <p className="text-sm text-parchment-dim">{t("ai.add.inDocker")}</p>}
      </div>
      {there && (
        <button
          type="button"
          className="btn btn-primary max-w-full whitespace-normal break-words"
          // Named whole: read from its pieces, the name would be "http:// host .docker …".
          aria-label={t("ai.add.tryAddress", { address: there })}
          onClick={() => onEvent({ type: "retry", base_url: there })}
        >
          <WithAddress said={t("ai.add.tryAddress", { address: there })} address={there} />
        </button>
      )}
      {state.chip?.local && (
        <label className="flex w-full flex-col gap-1.5 text-sm text-parchment-dim" htmlFor={id}>
          {t("ai.add.addressLabel")}
          <input
            id={id}
            className="field"
            type="text"
            inputMode="url"
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            value={address}
            onChange={(e) => setAddress(e.target.value)}
          />
        </label>
      )}
      <div className="flex flex-wrap gap-2">
        <button type="submit" className={clsx("btn max-w-full whitespace-normal", there ? "btn-ghost" : "btn-primary")}>
          {t("ai.add.retry")}
        </button>
        {refused && state.serviceId !== null && (
          <button type="button" className="btn btn-ghost max-w-full whitespace-normal" onClick={() => onEvent({ type: "newKey" })}>
            {t("ai.add.changeKey")}
          </button>
        )}
      </div>
      {!refused && (
        <button type="button" className="btn btn-ghost max-w-full whitespace-normal !px-3 !py-1.5 text-sm" onClick={() => onEvent({ type: "byHand" })}>
          {t("ai.add.byHand")}
        </button>
      )}
      <button type="button" className="btn btn-ghost mt-2 max-w-full whitespace-normal" onClick={() => onEvent({ type: "back" })}>
        {t("ai.add.back")}
      </button>
    </form>
  );
}

function Pick({ state, name, family, way, have: already, rereading, failure, onEvent, onReread, onBack, onConfirm }: {
  state: FlowState;
  name: string | null;
  family: Family;
  way: WayFields | null;
  have: ReadonlyMap<string, Ai>;
  rereading: boolean;
  failure: string | null;
  onEvent(event: FlowEvent): void;
  onReread(): void;
  onBack(): void;
  onConfirm(): void;
}) {
  const t = useT();
  const foot = footOf(state);
  const [placeFoot, footStuck] = useStuckFoot();
  const nameOf = (id: string) => state.list?.models.find((m) => m.id === id)?.name ?? id;
  // The price's sentence names the service; another address, its host.
  const shownName = name ?? hostOf(state.draft?.base_url ?? "");
  const label = state.pending
    ? t("ai.add.adding")
    : foot.kind === "tick" ? t("ai.add.tickOne")
      : foot.kind === "saveKey" ? t("ai.add.saveKey")
        : foot.kind === "add" ? t("ai.add.addCount", { count: foot.count })
          : foot.count === 1 ? t("ai.add.addAndAnswer", { name: nameOf(foot.last) })
            : t("ai.add.addHere", { count: foot.count, name: nameOf(foot.last) });

  return (
    <div className="flex flex-col gap-3">
      {state.list && (
        <div>
          <p className="font-display text-lg font-semibold">
            {name ? t("ai.add.answered", { service: name }) : t("ai.add.answeredServer")}
          </p>
          <p className="text-sm text-mist">{t("ai.add.which")}</p>
        </div>
      )}
      {state.list && pricesUntold(state.list) && (
        <p className="text-sm text-parchment-dim">{t("ai.add.noPrices", { service: shownName })}</p>
      )}
      {failure && (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-blood/40 bg-blood/10 px-3 py-2">
          <p role="alert" className="min-w-0 flex-1 text-sm text-blood">{failure}</p>
          <button type="button" className="btn btn-ghost !px-3 !py-1.5 text-sm" onClick={onReread}>{t("ai.add.retry")}</button>
        </div>
      )}
      {state.keySaved && <p role="status" className="text-sm text-moss">{t("ai.add.keySaved")}</p>}
      {rereading && (
        <p role="status" className="flex items-center gap-2 text-sm text-mist">
          <Loader2 className="h-4 w-4 animate-spin" />
          {name ? t("ai.add.reading", { service: name }) : t("ai.add.readingServer")}
        </p>
      )}
      <ModelPickList
        list={state.list}
        service={{ name: shownName, family }}
        // Until the ways are read, sorted under balanced, the way offered until another is chosen.
        way={way ?? BUILT_IN.balanced}
        have={already}
        picked={state.picked}
        typed={state.typed}
        answers={state.answers}
        onPick={(id) => onEvent({ type: "pick", id })}
        onUseAsIs={(id) => onEvent({ type: "useAsIs", id })}
        onAnswer={(id, answer) => onEvent({ type: "answer", id, answer })}
        onReread={onReread}
        extra={way ? (row) => <RowCostLine row={row} ai={already.get(row.id) ?? null} family={family} way={way} /> : undefined}
      />
      {/* Stuck at the box's own edge, over its padding: no row shows below it. Unless it would take more
          than a third of the box (very large text on a small phone): it then comes after the list. */}
      <div
        ref={placeFoot}
        className={clsx(
          "-mx-4 -mb-4 mt-2 border-t border-ink-700 bg-ink-900 px-4 py-3 sm:-mx-6 sm:-mb-6 sm:px-6",
          footStuck && "sticky -bottom-4 sm:-bottom-6",
        )}
      >
        {state.addError && <p role="alert" className="mb-2 text-sm text-blood">{state.addError.message}</p>}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <button type="button" className="btn btn-ghost max-w-full whitespace-normal" onClick={onBack} disabled={state.pending}>{t("ai.add.back")}</button>
          <button
            type="button"
            className="btn btn-primary min-w-0 !whitespace-normal"
            disabled={foot.kind === "tick" || state.pending}
            onClick={onConfirm}
          >
            {label}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Whether the foot of the list stays at the bottom of the box: as long as it takes no more than a
 *  third of the box's height, measured again as either changes size. */
function useStuckFoot() {
  const [node, setNode] = useState<HTMLDivElement | null>(null);
  const [on, setOn] = useState(true);
  useEffect(() => {
    const box = node?.closest(".panel");
    if (!node || !box) return;
    const measure = () => setOn(node.offsetHeight <= box.clientHeight / 3);
    const watch = new ResizeObserver(measure);
    watch.observe(node);
    watch.observe(box);
    measure();
    return () => watch.disconnect();
  }, [node]);
  return [setNode, on] as const;
}

function hostOf(address: string): string {
  try {
    return new URL(address).host || address;
  } catch {
    return address;
  }
}
