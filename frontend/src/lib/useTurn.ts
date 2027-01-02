import { data, DataError, type Asking, type TurnRequest } from "@/data";
import { arrived, loadSending, settleSending } from "@/lib/drafts";
import type { Translate } from "@/i18n/variant";
import { isUnanswered } from "@/lib/errors";
import type { Conversation, Message, Outlook, SpentTotal, TurnState } from "@/types";
import { useCallback, useEffect, useRef, useState } from "react";

const AFTER_A_FAILURE_MS = 2_000;
const AFTER_A_CLOSE_MS = 1_000;
/** `online`, `visibilitychange` and `focus` tend to arrive together as a phone wakes. */
const WAKING_MS = 200;
/** Failures kept quiet on waking with nothing under way, while the network comes back. */
const QUIET_FAILURES = 2;
/** How often a page in sight that follows nothing asks whether a turn has begun elsewhere. A window
 *  beside another, or a phone left open on the table, is in sight without ever being come back to. */
export const GLANCE_MS = 5_000;

export type Outcome = Extract<TurnState, { running: false }>["outcome"];

/** What a turn's end hands the page, when it carries it. `seen`: the page saw the turn run. */
export type Ended = { seen: boolean; glance: Outlook["current"] | null; spent: SpentTotal | null };

/** Only for a turn this page saw run: one found over, as the page opens or its answer lost, may
 *  have ended before a way was changed elsewhere, which changes no revision. */
export function endOf(state: Extract<TurnState, { running: false }>, sawItRun: boolean): Ended {
  return sawItRun ? { seen: true, glance: state.glance ?? null, spent: state.spent ?? null } : { seen: false, glance: null, spent: null };
}

/** Whether how a turn ended is said on this page: where it was asked for, which is where the person
 *  who asked is. A turn whose window was closed has no such page left: its end is said on whichever
 *  shows the story next. */
export function saidHere(outcome: Outcome, askedHere: boolean): boolean {
  return askedHere || !outcome || outcome.kind === "window_closed";
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A message that got no answer, and that the server, answering since, does not have. */
export const NOT_SENT = new DataError("This message was not sent.", { kind: "not_sent" });
/** The same, while the request that sent it is still on its way: it may yet arrive. */
export const NOT_ARRIVED = new DataError("This message has not arrived yet.", { kind: "not_arrived" });

/** Whether a turn was refused because another reply was being written, as one another window asked for. */
const saysRunning = (refusal: unknown) => refusal instanceof DataError && refusal.kind === "turn_running";

/** What the page goes on saying of a turn it was refused, once it knows how the turn stands. That another reply
 *  is being written, for as long as it is; once it is over, or was before the page could look, that the message
 *  still in the box was not sent, which nothing else would say. A message whose answer was lost, by where it is:
 *  sent by no request any more and not there, it was not sent; until then it may still arrive. Once it is not in
 *  the box as one on its way, it got there, whoever found it. */
export function stillRefused(refusal: unknown, { running, inBox, onItsWay }: { running: boolean; inBox: boolean; onItsWay: boolean }): unknown {
  const over = saysRunning(refusal) && !running;
  if (!over && !isUnanswered(refusal) && refusal !== NOT_SENT && refusal !== NOT_ARRIVED) return refusal;
  return inBox ? (onItsWay ? NOT_ARRIVED : NOT_SENT) : null;
}
/** From when the wait for a first word counts its seconds: a moment is no wait. */
export const COUNTED_FROM_MS = 3_000;

/** Whether what a reply's wait shows is there from the press of what asks for it, rather than from when the source has
 *  taken it. In the browser edition, whose storage can take seconds to; a server answers in a moment. Never for a
 *  message sent, which takes as long and shows it on its own button. */
export const shownAtPress = (edition: typeof data.edition, mode: TurnRequest["mode"]): boolean => edition !== "http" && mode !== "send";

/** What the reply's place says while no word has come: whether the model reasons, and for how long. */
export function waitingLine(thinking: boolean, waitedMs: number, name: string, t: Translate): string {
  const key = thinking ? "chat.stream.thinking" : "chat.stream.preparing";
  if (waitedMs < COUNTED_FROM_MS) return t(key, { name });
  return t(`${key}For`, { name, seconds: Math.floor(waitedMs / 1000) });
}

/** The words of the reply being written, for the one thing on screen that follows them. */
export class LiveText {
  private text = "";
  private listeners = new Set<() => void>();
  /** As the server saves them: not what some models think first, until that ends, nor its tag arriving. */
  get = () => {
    const head = this.text.trimStart();
    if (head.startsWith("<think>")) {
      const end = head.indexOf("</think>");
      return end < 0 ? "" : head.slice(end + "</think>".length).trimStart();
    }
    return head && "<think>".startsWith(head) ? "" : this.text;
  };
  /** Whether what has come is all thinking still, written into the reply as some models do. */
  reasoning = () => {
    const head = this.text.trimStart();
    if (head.startsWith("<think>")) return !head.includes("</think>");
    return head !== "" && "<think>".startsWith(head);
  };
  set(text: string) {
    this.text = text;
    this.listeners.forEach((listener) => listener());
  }
  add(delta: string) {
    this.set(this.text + delta);
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
}

type Answer = { request: TurnRequest } & ({ message: Message | null } | { error: unknown });

// Conversations whose turn was asked for from a page, which is where how it ended is said.
const asked = new Set<string>();
// Requests for a turn not answered yet, by conversation: one may still arrive.
const waiting = new Map<string, number>();
// The page showing each conversation, which hears the answers to what was asked for there.
const pages = new Map<string, (answer: Answer) => void>();
// Each conversation's message on its way, until it is answered or patience runs out.
const sending = new Map<string, Promise<void>>();

/** A message sent from a page left since, while it is on its way. */
export const onItsWay = (id: string) => sending.get(id);

/** Every GLANCE_MS while the page is in sight and `idle` holds, asks how the turn stands, and hands
 *  the answer to `seen` if both still hold when it comes. A hidden page asks nothing; a glance not
 *  answered yet is not asked again; one that fails says nothing, and the next comes at its time,
 *  not sooner. Returns what ends the glances, and gives up the one on its way. */
export function glancing(
  idle: () => boolean,
  ask: (asking: Asking) => Promise<TurnState>,
  seen: (state: TurnState) => void,
  page: { readonly visibilityState: DocumentVisibilityState } | undefined = globalThis.document,
): () => void {
  let asking: AbortController | null = null;
  const inSight = () => page?.visibilityState === "visible";
  const timer = setInterval(() => {
    if (asking || !inSight() || !idle()) return;
    const glance = new AbortController();
    asking = glance;
    ask({ signal: glance.signal, within: data.patience }).then(
      (state) => {
        if (!glance.signal.aborted && inSight() && idle()) seen(state);
      },
      () => {},
    ).finally(() => {
      if (asking === glance) asking = null;
    });
  }, GLANCE_MS);
  return () => {
    clearInterval(timer);
    asking?.abort();
    asking = null;
  };
}

/** Its answer, however late, goes to the page showing the conversation then; settles at it or at patience's end. */
function askFor(id: string, request: TurnRequest): Promise<void> {
  waiting.set(id, (waiting.get(id) ?? 0) + 1);
  let answered = false;
  let gaveUp = false;
  const tell = (answer: Answer) => pages.get(id)?.(answer);
  // The message on its way is no longer this one: a read found it, or a newer send replaced it.
  const found = () => !!request.client_id && loadSending(id)?.clientId !== request.client_id;
  const answer = data.turns.start(request).then(
    ({ user_message }) => {
      if (request.client_id) arrived(id, request.client_id);
      asked.add(id);
      return { request, message: user_message };
    },
    (error: unknown) => ({ request, error }),
  ).then((answer) => {
    answered = true;
    const left = (waiting.get(id) ?? 1) - 1;
    if (left) waiting.set(id, left);
    else waiting.delete(id);
    // Unanswered still: no more is known than when patience ran out.
    if (!("error" in answer && (found() || (gaveUp && isUnanswered(answer.error))))) tell(answer);
  });
  const patience = pause(data.patience).then(() => {
    if (answered || found()) return;
    gaveUp = true;
    tell({ request, error: new DataError("No answer in time.", { kind: "network" }) });
  });
  const settled = Promise.race([answer, patience]);
  if (request.mode === "send") {
    sending.set(id, settled);
    void settled.then(() => {
      if (sending.get(id) === settled) sending.delete(id);
    });
  }
  return settled;
}

/** The reply being written: ask the server how it stands, read when what is shown may be behind,
 *  follow the words until that ends for any reason, ask again. `read` fetches the conversation
 *  with what shows it, which says whether it did; `add` shows a message the server has taken;
 *  `settled` is told, once for each time the page has shown the story, when nothing is being
 *  written: at the end of a turn the page saw run, and otherwise once nothing asked for is still
 *  on its way. That is how the page learns a turn has ended, whether it saw it run or, its answer
 *  lost, only found it over. It is handed what the end of a turn it saw run carries. */
export function useTurn(
  id: string,
  read: (asking: Asking) => Promise<{ conversation: Conversation; show: () => boolean }>,
  add: (message: Message) => void,
  settled: (ended: Ended) => void = () => {},
) {
  // The message being written, "" until the server says which.
  const [writing, setWriting] = useState<string | null>(null);
  const [lost, setLost] = useState<unknown>(null);
  const [outcome, setOutcome] = useState<Outcome>(null);
  // What the server said no to, or could not be reached for, when a turn was last asked for.
  const [refused, setRefused] = useState<unknown>(null);
  // Whether the model has begun to reason, and when the turn began by this page's clock.
  const [thinking, setThinking] = useState(false);
  const [since, setSince] = useState<number | null>(null);
  // When a reply whose wait is shown from the press was asked for, until the source has taken it or refused it.
  // `pressed`: the same until the turn has ended, whose wait is counted from there.
  const [preparing, setPreparing] = useState<number | null>(null);
  const pressed = useRef<number | null>(null);
  // A stop asked from this page, until the turn it was asked of has ended: the server answers a stop
  // once what arrived is saved, and the turn can still be saving after that answer.
  const [stopping, setStopping] = useState(false);
  const stopAsked = useRef(false);
  const [text] = useState(() => new LiveText());
  const watching = useRef<AbortController | null>(null);
  // The same, the revision of what is on screen, and whether it may be behind the server.
  const shown = useRef({ writing: null as string | null, revision: null as number | null, behind: true });
  // Until when a message on its way that no request here waits for, sent before a reload say, may land.
  const unsure = useRef(0);
  // Whether the story has been shown since `settled` was last told.
  const owed = useRef(false);
  const adding = useRef(add);
  const settling = useRef(settled);
  useEffect(() => {
    adding.current = add;
    settling.current = settled;
  });

  /** `seen`: how the turn stands, as a glance has just been told, which is not asked again. */
  const watch = useCallback(async (quietly = false, seen?: TurnState) => {
    watching.current?.abort();
    const reader = new AbortController();
    watching.current = reader;
    const { signal } = reader;
    const asking = { signal, within: data.patience };
    let quiet = quietly ? QUIET_FAILURES : 0;
    let told = seen;
    try {
      while (!signal.aborted) {
        const started = Date.now();
        try {
          const state = told ?? await data.turns.state(id, asking);
          told = undefined;
          if (signal.aborted) return;
          const now = state.running ? state.message_id : null;
          if (shown.current.behind || now !== shown.current.writing
            || (!state.running && state.revision !== shown.current.revision)) {
            const { conversation, show } = await read(asking);
            if (signal.aborted) return;
            // Older than a change made by hand meanwhile, it is not shown, and another is sent.
            if (!show()) continue;
            owed.current = true;
            shown.current.behind = false;
            shown.current.revision = conversation.revision ?? null;
            if (settleSending(id, conversation.messages ?? [])) {
              asked.add(id);
              setRefused(null);
            }
            // Newer than the state: something began or ended in between, which it says next.
            if (!state.running && shown.current.revision !== state.revision) continue;
          }
          quiet = 0;
          setLost(null);
          setRefused((refusal: unknown) => stillRefused(refusal, {
            running: state.running, inBox: loadSending(id) !== null, onItsWay: waiting.has(id),
          }));
          if (!state.running) {
            // A turn this pass saw end is told at once. A story found with nothing being written is
            // not told while a request for a turn is still unanswered, which may be yet to begin
            // one: it is told on the first pass once none is, and this loop goes on until then.
            if (owed.current && (shown.current.writing !== null || !waiting.has(id))) {
              owed.current = false;
              settling.current(endOf(state, shown.current.writing !== null));
            }
            shown.current.writing = null;
            setWriting(null);
            stopAsked.current = false;
            setStopping(false);
            setThinking(false);
            setSince(null);
            pressed.current = null;
            text.set("");
            // How the turn this page asked for ended, while the server keeps it: a newer turn ends that.
            if (saidHere(state.outcome, asked.delete(id))) setOutcome(state.outcome);
            if (!waiting.has(id) && !(Date.now() < unsure.current && loadSending(id))) return;
            await pause(AFTER_A_FAILURE_MS); // what was asked for may arrive yet
            continue;
          }
          setOutcome(null);
          text.set(state.text);
          // Another reply than the one shown, begun since that one ended: a stop asked of the one
          // before is not asked of it. Only once the page shows an id: the "" of a turn just begun
          // here, and the null of one the server has not named yet, are the same turn, its id not
          // known yet. A reply read in that first moment, while the page still shows the one before,
          // is another all the same.
          if (shown.current.writing && state.message_id !== shown.current.writing) {
            stopAsked.current = false;
            setStopping(false);
          }
          shown.current.writing = state.message_id;
          setWriting(state.message_id);
          setThinking(state.thinking === true);
          // The server's count, for a page that joins the turn; one that says none leaves this page's.
          if (state.seconds !== undefined) setSince(Math.min(Date.now() - state.seconds * 1000, pressed.current ?? Infinity));
          else setSince((began) => began ?? Date.now());
          let ended = false;
          // A stream that breaks is no failure: whether the server can be reached is asked next.
          await data.turns.follow(id, (event) => {
            if ("end" in event) ended = true;
            else if ("thinking" in event) setThinking(true);
            else if ("text" in event) text.set(event.text);
            else text.add(event.delta);
          }, signal).catch(() => {});
          if (signal.aborted) return;
          // Given up on by something between here and the server, which is no end to the turn.
          if (!ended) await pause(AFTER_A_CLOSE_MS);
        } catch (error) {
          if (signal.aborted) return;
          if (quiet > 0) quiet -= 1;
          else setLost(error);
          await pause(AFTER_A_FAILURE_MS - (Date.now() - started));
        }
      }
    } finally {
      // Nothing here asks the server any more: a glance may.
      if (watching.current === reader) watching.current = null;
    }
  }, [id, read, text]);

  /** The server has what this page asked for: how it ends is said here. */
  const began = useCallback(() => {
    asked.add(id);
    setOutcome(null);
    // A new turn: a stop asked of the one before is not asked of it.
    stopAsked.current = false;
    setStopping(false);
    if (shown.current.writing === null) {
      shown.current.writing = "";
      setWriting("");
      setThinking(false);
      setSince(pressed.current ?? Date.now());
    }
    void watch();
  }, [id, watch]);

  /** Something asked for did not begin, or may not have. */
  const recheck = useCallback(() => {
    shown.current.behind = true;
    void watch();
  }, [watch]);

  /** No answer came: what was asked for may be under way all the same, and how it ends is said here. */
  const noAnswer = useCallback((error: unknown) => {
    asked.add(id);
    setLost(error);
    recheck();
  }, [id, recheck]);

  useEffect(() => {
    const hear = (answer: Answer) => {
      if (answer.request.mode !== "send") setPreparing(null);
      if (!("message" in answer)) pressed.current = null;
      if ("message" in answer) {
        setRefused(null);
        if (answer.message) adding.current(answer.message);
        began();
      } else if (answer.request.mode !== "send" && isUnanswered(answer.error)) noAnswer(answer.error);
      else {
        setRefused(answer.error);
        recheck();
      }
    };
    pages.set(id, hear);
    return () => {
      if (pages.get(id) === hear) pages.delete(id);
    };
  }, [id, began, noAnswer, recheck]);

  useEffect(() => {
    unsure.current = loadSending(id) ? Date.now() + data.patience : 0;
    let waking = setTimeout(watch);
    const comingBack = () => {
      if (document.visibilityState !== "visible") return;
      clearTimeout(waking);
      waking = setTimeout(() => watch(shown.current.writing === null && !waiting.has(id)), WAKING_MS);
    };
    window.addEventListener("online", comingBack);
    // A window that stayed visible, which the person comes back to, is told only this.
    window.addEventListener("focus", comingBack);
    document.addEventListener("visibilitychange", comingBack);
    return () => {
      clearTimeout(waking);
      watching.current?.abort();
      window.removeEventListener("online", comingBack);
      window.removeEventListener("focus", comingBack);
      document.removeEventListener("visibilitychange", comingBack);
    };
  }, [id, watch]);

  // A reply asked for on another device, or a story changed there, is seen within seconds by a page
  // in sight that follows nothing and waits for nothing, quietly, as on waking. The browser edition
  // keeps what it does: there each glance would be a listing of the platform's storage, every five
  // seconds, and a change made on another device is seen as the page is come back to.
  useEffect(() => {
    if (data.edition !== "http") return;
    return glancing(
      () => shown.current.writing === null && !waiting.has(id) && watching.current === null,
      (asking) => data.turns.state(id, asking),
      (state) => void watch(true, state),
    );
  }, [id, watch]);

  /** Asks for a turn, whose answer this page, or the one showing the conversation by then, hears. */
  const ask = useCallback((request: Omit<TurnRequest, "conversation_id">) => {
    setRefused(null);
    setOutcome(null);
    if (shownAtPress(data.edition, request.mode)) {
      pressed.current = Date.now();
      setPreparing(pressed.current);
    }
    return askFor(id, { conversation_id: id, ...request });
  }, [id]);

  /** The server answers once what arrived is saved. Asked once: a second tap before the turn has
   *  ended asks nothing more. */
  const stop = useCallback(async () => {
    if (stopAsked.current) return;
    stopAsked.current = true;
    setStopping(true);
    setRefused(null);
    try {
      await data.turns.stop(id, { within: data.patience });
      void watch();
    } catch (error) {
      // Not heard, or not known to be: it can be asked again.
      stopAsked.current = false;
      setStopping(false);
      noAnswer(error);
    }
  }, [id, watch, noAnswer]);

  const forget = useCallback(() => {
    setOutcome(null);
    setRefused(null);
  }, []);

  /** The person types: that another reply is being written was said of the message before. */
  const typed = useCallback(() => setRefused((refusal: unknown) => (saysRunning(refusal) ? null : refusal)), []);

  return { writing, preparing, text, thinking, since, lost, outcome, refused, ask, stop, stopping, forget, typed };
}
