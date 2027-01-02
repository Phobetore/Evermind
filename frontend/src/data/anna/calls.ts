/** What each call to a model leaves in Spending: one line, put down as the call leaves and ended as it ends,
 *  by the page that led it or by the one that takes it over. Whoever asks a model says for whom and for
 *  what, hands over what it hears, and says when it is over. A call never waits for its line, and is never
 *  refused nor changed for it. */
import { pyStrip } from "@/engine/text";
import { roundHalfEven } from "@/engine/ways";
import type { Message } from "@/types";
import { DataError } from "../errors";
import { costOf, errorOf, figuresOf, outcomeOf, pricingOf, thrown, tokensOf, type CallEnd } from "./callRules";
import { priceOf, type Listed } from "./catalog";
import { now } from "./host";
import * as kv from "./kv";
import { ratioOf, type ModelRow } from "./learning";
import { codeOf, count, hadBy, hadRun, NO_USAGE, STOPPED_FOR_LENGTH, tookBy, type Had, type ModelEvent, type Usage } from "./model";
import type { TurnInputs } from "./prompt";
import { keys } from "./schema";
import { ENERGY, type Line, type Purpose } from "./spendLines";
import { begin, end, LANDED_SOON_MS, nowHere } from "./spendStore";
import { callBegins, callEnds, onItsWay } from "./spentHere";
import { neverHad, type Asked, type became, type TurnRecord, type TurnRoot } from "./turnRoot";

/** What a call serves, copied onto its line as it begins. */
export type Who = Pick<Line,
  "purpose" | "conversation_id" | "conversation_title" | "card_id" | "card_name" | "card_kind" | "job_id" | "message_id" | "variant">;

const NOBODY: Omit<Who, "purpose"> = {
  conversation_id: null, conversation_title: null, card_id: null, card_name: null, card_kind: null, job_id: null, message_id: null, variant: null,
};

/** A call for a conversation, and for her character. `title`: the one it is being given. */
export const forConversation = (purpose: Purpose, { story, character }: Pick<TurnInputs, "story" | "character">, title: string | null = null): Who => ({
  ...NOBODY, purpose, conversation_id: story.id, conversation_title: title ?? story.title,
  card_id: character.id, card_name: character.name, card_kind: character.kind,
});

/** An ask of a turn: the message it writes into and which version of it. `inputs`: null for a page that takes
 *  the turn over and cannot read its story, whose line has the names its beginning copied. */
export function forTurn(id: string, turn: Pick<TurnRecord, "mode" | "base" | "reply_id">, inputs: TurnInputs | null, title: string | null = null): Who {
  const purpose = turn.mode === "send" ? "reply" : turn.mode;
  return {
    ...(inputs ? forConversation(purpose, inputs, title) : { ...NOBODY, purpose, conversation_id: id }),
    message_id: turn.base.target ?? turn.reply_id, variant: turn.base.index,
  };
}

/** The writing of a card. One not saved yet keeps no name, which nothing could forget: its first save gives
 *  its calls the name it is saved under. */
export const forCard = (job_id: string, { card_id, kind, name }: { card_id: string | null; kind: Line["card_kind"]; name: string | null }): Who =>
  ({ ...NOBODY, purpose: "card", job_id, card_id, card_name: card_id === null ? null : name, card_kind: kind });

/** The engine's count of a prompt as its model has been seen to count. */
export const asCounted = (tokens: number, learned: ModelRow | null): number =>
  roundHalfEven(tokens * ratioOf(learned));

/** How long a line waits for what it asks of the host: as its call begins, to be there while it runs; and once
 *  it is over, when nothing else hangs on it. Past it, the line does without. */
const ASKING_MS = { begins: 2_000, ended: 10_000 };
/** A storage that answers within this hears the host too: a page asleep, or whose link is cut, hears neither. */
const HEARS_MS = 5_000;
/** How many times a page that hears again puts its question to the host, where that link never answers in time. */
const HEARING_TRIES = 3;
/** How long the line of a turn taken over waits to know what its root says of the call once the turn is let go, when the
 *  host could not say whether it had it: the end of the turn is written in the story first. */
const LETTING_GO_MS = 60_000;
const listed = (model: string, within: number): Promise<Listed | null> => kv.asked(() => priceOf(model), { within }).catch(() => null);

function pricesOf(entry: Listed | null): Pick<Line, "model_name" | "price_in" | "price_out" | "price_source"> {
  const { price_in, price_out, source } = pricingOf(entry ?? {});
  return { model_name: entry?.name ?? null, price_in, price_out, price_source: source === null ? null : "read" };
}

/** How a call ended, for what its reader knows better than its events. `wrote`: whether anything of it is
 *  used, where that takes more than words having come. `cut`: it did not end on its own, being closed where it
 *  was seen to repeat itself. `error`: what was thrown in place of its end. `unheard`: the host was not read to
 *  its end, and what is said here comes from elsewhere. `turn`: of one taken over, what its root says of it once this
 *  page let its turn go. */
type How = { stopped?: boolean; wrote?: boolean; cut?: boolean; discarded?: boolean; error?: unknown; unheard?: boolean; turn?: () => ReturnType<typeof became> };

/** The line of one call, as its reader tells it. */
export type Recording = {
  /** What is heard of it, event by event. */
  hears(event: ModelEvent): void;
  /** It is over. Said again, it changes nothing. */
  ended(how?: How): void;
  /** What it gave is thrown away after its end. */
  discarded(): void;
  /** Settled once it is over and its line asks the host nothing more: in a session that is closed, the host no longer
   *  says that it never had a call. */
  unasked(): Promise<void>;
};

/** `session`: the host's, of a turn; null for a plain call, whose end alone says what it took. */
type Ask = { id: string; model: string; tokens_in: number | Promise<number>; session: string | null } & Pick<Asked, "at" | "day" | "attempt">;
/** What the root of a turn says of a call its page made: what had come of it, and its stream; `alive`: the host's
 *  time when it was last written, as the page that takes the turn over read it, null when not told. */
type Taken = { text: string; stream: string | null; alive: number | null };

/** The end of a call the host says it never had. */
const NEVER_HAD: CallEnd = { type: "failed", error: new DataError("The host never had this call.", { cause: { code: "not_found" } }) };

/** Whether the host had a run, as it says when it is asked: `inTime`, nothing when it does not say in time; `said`,
 *  whatever it says, whenever it does. A phone that fell asleep as it asked hears its answer as it wakes, the end of
 *  its wait with it. */
function askedOf(session: string, run: string): { inTime: Promise<Had>; said: Promise<Had> } {
  let tell: (had: Had) => void = () => {};
  const said = new Promise<Had>((resolve) => (tell = resolve));
  const inTime = kv.asked((gone) => hadRun(session, run, gone).then((had) => (tell(had), had)), { within: ASKING_MS.ended })
    .catch(() => "nothing" as const);
  return { inTime, said };
}

const tells = (had: Had | null): had is "had" | "never" | "closed" => had !== null && had !== "nothing";

/** What the host says of a run by the time its line can be written, for a page that heard nothing as it first asked (`said`:
 *  that answer, should it come). The ten seconds it waited count only where it could hear: a phone that slept, or was cut
 *  off, waited for nothing, and the answer comes as it wakes. Throws while the storage does not answer either: the line,
 *  which could not be written, waits with it. */
async function hearing(session: string, run: string, said: Promise<Had>): Promise<Had> {
  for (let tries = 0; tries < HEARING_TRIES; tries++) {
    await kv.listed(keys.spending);
    const before = await settledAs(said);
    if (tells(before)) return before;
    const asking = askedOf(session, run);
    const had = await Promise.race([asking.inTime, said.then((late) => (tells(late) ? late : asking.inTime))]);
    if (tells(had)) return had;
    said = asking.said;
    if (await hears()) break;
  }
  return "nothing";
}

/** Whether this page hears: the storage answers it at once. */
const hears = (): Promise<boolean> => kv.asked(() => kv.answers(), { within: HEARS_MS }).catch(() => false);

/** What the host says a turn took, for one whose reading was left before its end; null when it does not say in time. */
const tookOf = (session: string, run: string, stream: string | null): Promise<Usage | null> =>
  kv.asked((gone) => tookBy(session, run, stream, gone), { within: ASKING_MS.ended }).catch(() => null);

/** What a promise gave, if it has settled already; null if not. */
const settledAs = <T>(work: Promise<T>): Promise<T | null> => Promise.race([work, Promise.resolve(null)]);

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Whether there is no call to have a line, when the host does not say so of one taken over: another page that had the
 *  turn was told it, and noted it in the root. Where that went with its conversation before this page let the turn go, a
 *  session that is closed stands for it: it is so once another has ended the turn. Not told in time, there may be one. */
async function isNone(had: Had, turn: How["turn"]): Promise<boolean> {
  if (had === "never" || had === "had" || turn === undefined) return had === "never";
  const its = await kv.asked(turn, { within: LETTING_GO_MS }).catch(() => "there");
  return its === "none" || (its === "gone" && had === "closed");
}

function recorder(who: Who, { id, model, tokens_in, session, at, day, attempt }: Ask, taken: Taken | null): Recording {
  let text = taken?.text ?? "";
  let stream = taken?.stream ?? null;
  let named = stream !== null;
  let served: string | null = null;
  let last: CallEnd | null = null;
  let over = false;
  let thrownAway = false;
  /** Its end, as it was written, once it goes to be. */
  let written: Promise<Line> | null = null;
  let told = () => {};
  const unasked = new Promise<void>((resolve) => (told = resolve));

  /** The line as its call begins, at the price of the model it is asked of, or of the one that served it. */
  const running = async (by: string, within: number): Promise<Line> => ({
    ...who, id, attempt, started_at: at, server_at: null, ended_at: null, day, outcome: "running",
    model_id: by, model_asked: model, model_served: null, ...pricesOf(await listed(by, within)),
    tokens_in: await tokens_in, tokens_out: 0, tokens_reasoning: null, tokens_source: "estimated",
    cost: null, cost_source: "none", currency: ENERGY, cut: false, usage_raw: null,
  });

  if (!taken) callBegins(id);
  // The call itself goes out first: a day's key may weigh more than it does. Its end waits until its beginning
  // is on its way.
  const begun = taken ? null : pause(0).then(() => running(model, ASKING_MS.begins)).then((line) => kv.later(() => begin(line)));

  /** Whether its reading was left before its end: stopped, cut where the reply was over, or ended by a page that went
   *  without a word of it. The host says what it took all the same, once it has let its model go. */
  const isLeft = (how: How): boolean => session !== null && (last === null || how.unheard === true);

  /** What the host says of a call taken over, once it does, after its line stopped waiting for it; and whether this page
   *  could hear it by then. */
  let late: Promise<Had> | null = null;
  let heard = true;

  /** Whether the host had a call taken over, which may never have left the page that is gone: a word of it, or its
   *  name, says so; the end that was read may; and the host is asked when it was not read back, as one stopped. */
  async function hadIt(): Promise<Had> {
    if (named || text !== "" || last?.type === "done") return "had";
    if (last !== null) return hadBy(codeOf(last.error.cause));
    if (session === null) return "nothing";
    const asking = askedOf(session, id);
    late = asking.said;
    const had = await asking.inTime;
    heard = had !== "nothing" || (await hears());
    return had;
  }

  /** Its line. `known`: whether the host had it, as it said too late for the first look. */
  async function whole(how: How, known?: Had): Promise<{ line: Line; heard: boolean; had: Had }> {
    const ended_at = nowHere().at;
    const had = taken === null ? "had" : known ?? await hadIt();
    const lost = last === null && had === "never";
    const took = had === "had" && isLeft(how) ? await tookOf(session!, id, stream) : null;
    const said = { text, named, took, end: lost ? NEVER_HAD : last ?? (how.error === undefined ? null : thrown(asError(how.error))) };
    const figures = figuresOf(said);
    // Its session stays open while the host may still say that it never had it.
    if (heard) told();
    const outcome = how.discarded ? "discarded"
      : outcomeOf(errorOf(said), figures, { stopped: !lost && how.stopped === true, wrote: how.wrote ?? pyStrip(text) !== "" });
    const line = await running(served ?? model, ASKING_MS.ended);
    const tokens = tokensOf(figures, { outcome, prompt_estimate: line.tokens_in });
    const [cost, , cost_source] = costOf(figures, tokens, pricingOf(line), { outcome, local: false });
    return {
      line: {
        ...line, ended_at, outcome, model_served: served,
        tokens_in: tokens.tokens_in, tokens_out: tokens.tokens_out, tokens_reasoning: tokens.reasoning, tokens_source: tokens.source,
        cost, cost_source, cut: figures.cut || how.cut === true, usage_raw: (took ?? last?.usage)?.said ?? null,
      },
      heard: !how.unheard && outcome !== "refused" && (tokens.source === "server" || cost_source === "reported"),
      had,
    };
  }

  return {
    hears(event) {
      if (event.type === "delta") text += event.text;
      else if (event.type === "whole") text = event.text;
      else if (event.type === "meta") {
        named = true;
        stream = event.streamId ?? stream;
        served = event.model ?? served;
      } else {
        last = event;
        served = event.model ?? served;
      }
    },
    ended(how = {}) {
      if (over) return;
      over = true;
      const ending = whole(how);
      const kept = (async () => {
        let { line, heard: toItsEnd, had } = await ending;
        let none = await isNone(had, how.turn);
        // The host may have said since that it never had it: that stands in place of nothing.
        if (had === "nothing" && late && (await settledAs(late)) === "never") {
          ({ line, heard: toItsEnd, had } = await whole(how, "never"));
          none = true;
        }
        /** Of one this page has no word of because it could hear none: what the host says of it once its line can be written. */
        const sure = had !== "nothing" || none || heard ? undefined : async () => {
          const said = await hearing(session!, id, late!);
          heard = true;
          if (!tells(said) || said === "closed") {
            told();
            return null;
          }
          const again = await whole(how, said);
          if (said === "never") kv.later(() => neverHad(who.conversation_id!, id));
          return { line: again.line, first: !again.heard, begun: said === "never" };
        };
        if (had === "never") kv.later(() => neverHad(who.conversation_id!, id));
        // Its own page ends a line where it put it down, when that was soon after the call began: another
        // looks for it only after that, be it another tab of the same window, which need not wait for a turn
        // to look dead. One on another device did, whatever their two clocks say. The whole of it each time:
        // of two tabs that took the turn one from the other, the second still looks after the first.
        const age = taken ? now() - Date.parse(at) : Infinity;
        if (age >= 0 && age < LANDED_SOON_MS) await pause(LANDED_SOON_MS);
        await begun;
        // An estimate never takes the place of an end, which may say what the host did. And a call the host
        // never had has a line only if one was put down.
        const said = thrownAway ? { ...line, outcome: "discarded" as const } : line;
        const standing = end(said, {
          over: taken !== null, first: !toItsEnd, begun: none, ...(taken?.alive != null ? { alive: taken.alive } : {}), ...(sure ? { sure } : {}),
        });
        written = standing.then(() => said);
        return standing;
      })();
      callEnds({ id, conversation: who.conversation_id, taken: taken !== null, asking: isLeft(how) }, ending, kept);
    },
    discarded() {
      thrownAway = true;
      // Said again only once its end is written: before, that end says it.
      if (!written) return;
      onItsWay(written.then((line) => end({ ...line, outcome: "discarded" })));
    },
    unasked: () => unasked,
  };
}

const asError = (error: unknown): DataError => (error instanceof DataError ? error : new DataError("The call failed."));

/** A call that leaves this page now: its line is put down beside it. `tokens_in`: what its prompt is counted to
 *  be (`asCounted`). A turn's has the id of its run, and is dated as its root dates it: a page that slept since
 *  would take its line for one nobody else can have looked for. */
export const recording = (who: Who, ask: Pick<Ask, "model" | "tokens_in"> & Partial<Ask>): Recording =>
  recorder(who, { id: kv.id32(), attempt: 0, session: null, ...nowHere(), ...ask }, null);

/** The ask under way of a turn taken over, whose page is gone; null when its root says nothing of one. `alive`: the
 *  host's time when that root was last written, which tells a clear made since its page went, whatever its clock. */
export const takenOver = (who: Who, turn: TurnRecord, alive: number | null = null): Recording | null => turn.asked ? recorder(
  who, { id: turn.run_id, model: turn.model, session: turn.session, ...turn.asked }, { text: turn.partial, stream: turn.stream_id, alive },
) : null;

/** Ends the line of a reply already in the story, written by a page that went before it let the turn go: that
 *  page most often ended the line too, better than the story tells. `message`: the one written into, when the
 *  story could be read; `last`: how the turn failed, when it did. */
export function endedByStory(call: Recording, turn: TurnRecord, message: Message | undefined, last: TurnRoot["last"]): void {
  const version = turn.base.index;
  const { interrupted, ceiling, repeated, usage } = (message?.meta ?? {}) as Record<string, unknown>;
  const marked = (marks: unknown) => Object.hasOwn((marks ?? {}) as object, String(version));
  const cutShort = Array.isArray(interrupted) && interrupted.includes(version);
  // More of a reply is in one version with what it goes on with: only its root tells the two apart.
  if (message && turn.mode !== "continue") call.hears({ type: "whole", text: message.variants[version] || turn.partial });
  if (last) call.hears({ type: "failed", error: new DataError(last.message, { kind: last.kind }) });
  else if (message) {
    const { prompt, completion, model } = (usage ?? {}) as Record<string, unknown>;
    call.hears({
      type: "done", stop: marked(ceiling) ? STOPPED_FOR_LENGTH : null,
      usage: { ...NO_USAGE, input: count(prompt), output: count(completion) }, model: typeof model === "string" ? model : null,
    });
  }
  call.ended({ stopped: cutShort && !last, wrote: true, cut: marked(repeated), unheard: true });
}

/** The events of a call as they go by, each heard for its line too, which ends if reading them throws. */
export async function* heardBy(call: Recording, events: AsyncGenerator<ModelEvent>): AsyncGenerator<ModelEvent> {
  try {
    for await (const event of events) {
      call.hears(event);
      yield event;
    }
  } catch (error) {
    call.ended({ error });
    throw error;
  }
}

type Plain = { text: string } & Omit<Extract<ModelEvent, { type: "done" }>, "type">;

/** The answer of a plain call, heard for its line too: gives what it gives, throws what it throws. `useless`:
 *  whether it is thrown away as soon as it is read. */
export async function answeredBy<T extends Plain>(call: Recording, asked: Promise<T>, useless: (text: string) => boolean): Promise<T> {
  try {
    const answer = await asked;
    call.hears({ type: "delta", text: answer.text });
    call.hears({ type: "done", stop: answer.stop, usage: answer.usage, model: answer.model });
    call.ended({ discarded: useless(answer.text) });
    return answer;
  } catch (error) {
    call.ended({ error });
    throw error;
  }
}
