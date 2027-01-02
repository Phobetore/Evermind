/** What the storm sees of Spending from outside its pages: each call to a model as its page makes it and as the
 *  host has it, each write of a line as it leaves and as it lands, what each clear looked at and what it took,
 *  and what each window was told a conversation had cost. Then what must hold of them.
 *
 *  S1: a call has one line. Each call the host had, and each one a page still open made, is under a key of the day
 *      it began on, and ended there; no line is of a call nobody made. Let through, each judged for the call at
 *      hand and counted (Excuse):
 *      - one a clear took, or that another page took over, found nowhere and left so, as a clear since covers it; and
 *        one left running, of a page closed since, whose beginning was on its way as a clear took its end, which
 *        another page had written: it lands only then, when a phone slept in between; and the copy left running
 *        that its own page put down as it woke, after another took its call over and named it taken, when a clear
 *        that had not seen that copy took the key naming it so; and the one of a call the host never had, put down
 *        as its page woke and closed at once, when another that took its turn over had been told so, and found no line;
 *      - one of a page whose link takes more than five seconds for each call of the storage: it creates no key;
 *      - one whose page closed before a write that held its line, or its end, landed, when nobody else can write
 *        it: a pass, a pen or a card; a turn's whose root named it no more, as the page that led it last had let it
 *        go; and a turn's whose conversation went. She closed before it was over, with its end on its way, or no
 *        later than it may wait to be written: 12 s for a call of her own; for a turn she took over 17 s, 27 s when
 *        she asked the host whether it had the call, and a minute more only when it could not say; and 10 s more for
 *        any turn, left before its end, of which she asks the host what it took. She is the page that led the turn
 *        last, though she closed before she heard that she had it: one that read since that it was taken from her
 *        leaves it, with its line, and owes neither;
 *      - and a line with no call, for a run its page closed just before it sent, or slept since for as long as a
 *        session lasts: its root had said it was about to, and the host can no longer say that it never had it, its
 *        session being over.
 *  S2: a call is ended under one key at most, and a copy of it left running under another is named taken.
 *  S3: the metadata of each key are what its lines add up to.
 *  S4: what Spending says of a period, read from those metadata, is what all its lines add up to.
 *  S5: a key is created, and given its calls, by the page that drew it alone.
 *  S6: nothing is paid twice: the host is sent a call once, and a press of the pen, a pass or a card asks again
 *      only when its last call gave nothing.
 *  S7: a call ended under two keys is the one mix of two pages that is let through (doubles.ts).
 *  S8: the line of a turn said to be at what the host took is at what the frames of its run say, to the last digit;
 *      and none is worked out from a price beside a count that says it.
 *
 *  The total a window holds of a conversation is the one read fresh, but for six things it never hears of, the
 *  call each time named. */
import { AsyncLocalStorage } from "node:async_hooks";
import type { SpentTotal } from "@/types";
import type { Cut } from "../../types";
import type { Recording, Who } from "../calls";
import { CLOCK_RTT_MAX_MS, serverMs } from "../clock";
import { sizeOf } from "../kv";
import { keys } from "../schema";
import { staleOf, totalOf } from "../spendingRules";
import { RUNNING_AT_MOST_MS, type DayRoot, type Line, type Purpose } from "../spendLines";
import { LANDED_SOON_MS, sumsOf, type Ending } from "../spendStore";
import { isBlind, type Landing, type Look } from "./doubles";
import type { Call, FakeHost, FakeStore, Link } from "./store";

/** The least a link is counted to carry, in bytes; four times that on the way up. */
const SMALLEST = 50;
/** Past this, a read that saw a key absent is too old for its creation to leave: it is read again. */
const TOO_SLOW_MS = 5_000;

/** A page as it writes its lines. `slow`: each call of the storage takes its link more than five seconds. */
export type Writer = {
  name: string; dead: boolean; slow: boolean;
  /** Whether ends of hers wait for her next write, as the storage refused them. */
  owes: () => boolean;
  /** Her device's time. */
  now: () => number;
  /** Its plain calls noted and not sent yet, oldest first, by their mark. */
  toSend: Map<string | null, Called[]>;
  /** How many times its person pressed the pen. */
  pens: number;
  /** What it last read of each conversation's total. */
  reads: Map<string, Read>;
  /** The key it last wrote a line of its own under. */
  key: string | null;
};

/** What a total was read from: the keys as they were listed, when that was in the books' own count, and by the host's
 *  time and her device's. */
type Read = { seen: Map<string, DayRoot>; order: number; server: number; device: number };

/** An ask of a turn as its root said it: the page that began it and the last to lead it, its session, and whether the
 *  root says when it left and what it was counted to be. `letGo`: a page had the root name it no more, as the turn
 *  ended or was asked again; or the root went with its conversation while it named it. Null while it does. `told`: the
 *  last to lead it that had an answer to its write; `wrote`: when a page last wrote it, in the books' own count, which is
 *  how another hears of its call. `page`: the one its root names; `lost`: those that read there, since they last led it,
 *  that another does. */
type Turn = { by: Writer; led: Writer; told: Writer; page: string; lost: Set<Writer>; wrote: number; session: string | null; asked: boolean; letGo: "by a page" | "with its conversation" | null };
/** A page asking the host how a run stands, and what came of it. */
type Asked = { by: Writer; at: number; said: "had" | "never had" | "gone" | "asked too late" | "lost" | null };
/** How long a page waits for that answer as it ends the line of a turn it took over. */
const ASKING_MS = 10_000;
/** What a page may wait for between a call that is over and the writing of its line. The price of its model, and its
 *  beginning on its way: */
const PRICE_MS = ASKING_MS + 2_000;
/** for a turn taken over, its first page's line to land besides; and its root to let the turn go, only where the host
 *  could not say whether it had the call. */
const LETTING_GO_MS = 60_000;

/** A call to a model, as the page that makes it says it. */
export type Called = {
  id: string; by: Writer; purpose: Purpose; mark: string | null; conversation: string | null; attempt: number; day: string;
  /** When it was made, in the books' own count. */
  made: number;
  /** What the host did with it; null when it never came to it. `sent`: how many times it came. */
  host: "had" | "refused" | null; sent: number;
  /** The writes that were to put its line down: how many left, and when the first landed. */
  left: number; landed: number | null;
  /** The last clear that took it, when no line of it came since. `ended`: it took it as one that was. And whether its
   *  beginning, on its way by then, landed only after: nobody but its own page ends it again. */
  cleared: { by: Writer; ended: boolean; order: number } | null; late: boolean;
  /** Whether a running line of it landed once a key had named it taken; and whether a clear took the key that named it
   *  so, and had seen a running line of it then. */
  copied: boolean; unmarked: { saw: boolean } | null;
} & Ended;

/** What each page does of the end of a call: one that took its turn over may do it all before the page that made it,
 *  asleep, has sent it. */
type Ended = {
  /** Each end asked for, when it was and was over with, in the books' own count, and the line it left; `refused`:
   *  by the storage at each try, so that it waits for that page's next write. */
  ends: { by: Writer; line: Line; how: Ending; order: number; over: number; standing: Line | null; refused: boolean }[];
  /** When each page said it over; how far she is with the end she writes then; and how far she was as she closed,
   *  when she did: `late`, had she not begun to write it long after she said it. */
  saidOver: Map<Writer, number>;
  progress: Map<Writer, "on its way" | "left none" | "over">;
  closed: Map<Writer, "under way" | "to come" | "late" | "on its way" | "waiting" | "over">;
};

/** Some work of a page on Spending. `ends`: the calls its writes end; `clear`: what it was asked to take, for a
 *  clear, and `noted`, once it said so; `since`: when it was begun, in the books' own count; `seen`: the keys as it last
 *  listed them, for a work that is judged by what it saw; `failed`: its last call of the storage was; `carried`: when the
 *  link of its page carried what it sent, or its answer. */
export type Work = {
  looks: Look[]; ends: Set<string>; clear: { before: string | null } | null; noted: boolean; since: number; seen: Map<string, DayRoot> | null; failed: boolean;
  carried: [from: number, to: number][];
};
const work = (more: Partial<Work> = {}): Work => ({ looks: [], ends: new Set(), clear: null, noted: false, since: 0, seen: null, failed: false, carried: [], ...more });

/** How long some intervals last together since an instant, where they overlap counted once. */
function together(some: readonly [from: number, to: number][], since: number, until: number): number {
  let [all, reached] = [0, since];
  for (const [from, to] of [...some].sort(([a], [b]) => a - b)) {
    const end = Math.min(to, until);
    if (end <= reached) continue;
    all += end - Math.max(from, reached);
    reached = end;
  }
  return all;
}

/** The page whose code runs and what it works on: carried through its awaits, and by the storm through its
 *  timers. One for every storm, as each slows down every promise made after it. */
export const atWork = new AsyncLocalStorage<{ writer: Writer; work: Work | null }>();

/** What a clear notes of itself: when the last of everything was, and the last of the days before one. */
type Cleared = { since?: string; all?: string; part?: { at: string; before: string } };
const covers = ({ all, part }: Cleared, { started_at, day }: Line): boolean =>
  (all !== undefined && started_at < all) || (part !== undefined && day < part.before && started_at < part.at);
/** Whether the clear a note says, of everything or of the days before one, takes the calls of a line's day. */
const takesItsDay = ({ since, all, part }: Cleared, { day }: Line): boolean => since !== undefined && (all === since || (part !== undefined && part.at === since && day < part.before));

/** Why a call has no line, or one that is not ended: what it is not held to have. */
type Excuse = "cleared" | "its mark taken by a clear" | "left to a clear" | "its page woke once it was known never to be had, and closed" | "too slow a link" | "its page closed" | "its page closed once its root let it go" | "its page closed and its conversation went";
/** What a call lacks, and why. */
export type Lacks = `no line: ${Excuse}` | `left running: ${Excuse}` | "a line and perhaps no call";
/** Why the total a window holds is not the one read fresh. */
export type Unheard = "a pen of another window" | "a pass of another window that found its memory taken" | "a clear by another window" | "a line not there yet" | "a line never kept" | "a call under way, old by her clock";

const TURNS: readonly Purpose[] = ["reply", "regenerate", "continue"];
export const isTurn = ({ purpose }: { purpose: Purpose }): boolean => TURNS.includes(purpose);
const markOf = ({ purpose, conversation_id, job_id }: Who): string | null =>
  purpose === "pen" ? null : purpose === "card" ? keys.assist(job_id!) : purpose === "memory" || purpose === "consolidation" ? keys.memory(conversation_id!) : keys.turn(conversation_id!);

/** Keys sorted, so that two values compare whatever the order the storage gave their keys in. */
function inOrder(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(inOrder);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, inner]) => [key, inOrder(inner)]));
}
const print = (value: unknown) => JSON.stringify(inOrder(JSON.parse(JSON.stringify(value))));

const short = (id: string) => id.slice(0, 6);
const isOver = ({ outcome }: Line) => outcome !== "running";
/** Who was to write the end of a call, and how far each was as she closed. */
const how = ({ by, closed }: Called) => `${by.dead ? "" : "its page open, "}${[...closed].map(([writer, its]) => `${writer.name} closed with it ${its}`).join(", ")}`;

export class Books {
  readonly calls = new Map<string, Called>();
  private readonly endings = new Map<string, Ended>();
  /** What was broken at the moment it was. */
  readonly violations: string[] = [];
  /** Each key of Spending as the last call to change it left it. */
  readonly roots = new Map<string, DayRoot>();
  /** Each call a key ever named taken. */
  private readonly taken = new Set<string>();
  private readonly drawnBy = new Map<string, Writer>();
  /** Each time a clear took lines from a key its page was writing under: whose it was, and who cleared it. */
  private readonly clearedOf: { of: Writer; by: Writer; order: number }[] = [];
  private readonly landings = new Map<string, Landing[]>();
  /** What was noted of the clears, each time it was, and the host's time then. */
  private readonly noted: { clears: Cleared; order: number; at: number }[] = [];
  /** Each turn its root ever named, by its run, and the run each root names now. */
  private readonly turns = new Map<string, Turn>();
  private readonly naming = new Map<string, string>();
  private readonly statuses = new Map<string, Asked[]>();
  /** The sessions a page closed. */
  private readonly closed = new Set<string>();
  private readonly sentAs = new WeakMap<object, Called>();
  private readonly works = new WeakMap<object, { work: Work | null; looks: Look[] }>();
  /** Calls of the storage on Spending, as they land; and all that is noted here, in order. */
  private seq = 0;
  private order = 0;
  private readonly store: FakeStore;
  trace: ((line: string) => void) | undefined;

  constructor(store: FakeStore) {
    this.store = store;
  }

  wrong(what: string): void {
    this.trace?.(`!! ${what}\n`);
    this.violations.push(what);
  }

  writer(name: string, link: Link | null): Writer {
    return { name, dead: false, owes: () => false, now: () => Date.now(), slow: link !== null && link.base > TOO_SLOW_MS, toSend: new Map(), pens: 0, reads: new Map(), key: null };
  }

  /** The modules of a page that make calls and write lines, seen: each does what it does. */
  modules(writer: Writer, nowHere: () => { at: string; day: string }) {
    const doing = <T>(its: Work, act: () => T): T => atWork.run({ writer, work: its }, act);
    const heard = (id: string, call: Recording): Recording => ({
      ...call, ended: (said) => {
        const { saidOver } = this.ending(id);
        if (!saidOver.has(writer)) saidOver.set(writer, this.store.now());
        call.ended(said);
      },
    });
    return {
      calls: (real: typeof import("../calls")): typeof import("../calls") => ({
        ...real,
        recording: (who, ask): Recording => {
          const id = ask.id ?? Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
          // Dated here, as it would be there.
          const { at, day } = { ...nowHere(), ...ask };
          this.makes(writer, id, who, ask.attempt ?? 0, day);
          return heard(id, real.recording(who, { ...ask, id, at, day }));
        },
        takenOver: (who, turn, alive) => {
          const call = real.takenOver(who, turn, alive);
          return call && heard(turn.run_id, call);
        },
      }),
      spendStore: (real: typeof import("../spendStore")): typeof import("../spendStore") => ({
        ...real,
        begin: (...asked) => doing(work({ since: this.order }), () => real.begin(...asked)),
        end: (line, how = {}) => {
          const { ends, progress } = this.ending(line.id);
          const asked = { by: writer, line, how, order: ++this.order, over: Infinity, standing: null as Line | null, refused: false };
          ends.push(asked);
          progress.set(writer, "on its way");
          this.trace?.(`  ${writer.name} ends ${short(line.id)} ${line.outcome}${how.over ? " taken over" : ""}${how.first ? " if nobody did" : ""}${how.begun ? " if begun" : ""}\n`);
          const its = work();
          const ending = doing(its, () => real.end(line, how));
          void ending.then((standing) => {
            Object.assign(asked, { over: ++this.order, standing, refused: its.failed });
            if (ends.findLast(({ by }) => by === writer) === asked) progress.set(writer, standing ? "over" : "left none");
          });
          return ending;
        },
        clear: (before) => doing(work({ clear: { before }, seen: new Map() }), () => real.clear(before)),
      }),
    };
  }

  /** Sees what a page's host is asked: the calls to a model by the request, and those of the storage on
   *  Spending as they leave and as they land. Set once its own hooks are. */
  watch(writer: Writer, host: FakeHost): void {
    const { llm, storage, afterCall, afterRefusal } = host;
    const { complete, stream } = llm;
    llm.complete = (request, mark) => {
      this.sends(writer, request, mark);
      return complete(request, mark);
    };
    llm.stream = (request, signal, mark) => {
      this.sends(writer, request, mark);
      return stream(request, signal, mark);
    };
    for (const call of ["get", "set", "delete", "list"] as const) {
      const through = storage[call] as (asked: object) => Promise<unknown>;
      (storage as unknown as Record<string, unknown>)[call] = (asked: { key?: string; prefix?: string }) => {
        const at = asked.key ?? asked.prefix ?? "";
        if (/^t\/[^/]+$/.test(at) && (call === "set" || call === "get")) {
          const answer = through(asked);
          answer.then((said) => (call === "set" ? this.told(writer, at) : this.reads(writer, said)), () => {});
          return answer;
        }
        if (!/^(spend\/|meta\/spending$)/.test(at)) return through(asked);
        const its = this.leaves(writer, call, asked);
        const answer = through(asked);
        if (its) answer.then(() => (its.failed = false), () => (its.failed = true));
        if (its && host.link) answer.then((said) => its.carried.push([this.store.now() - host.carries(Math.max(sizeOf(said ?? null), SMALLEST)), this.store.now()]), () => {});
        return answer;
      };
    }
    if (host.link) {
      // It reaches the storage once its link has carried it there.
      const { beforeCall } = host;
      host.beforeCall = (call, key, asked) => {
        const { value = null } = asked as { value?: unknown };
        this.works.get(asked)?.work?.carried.push([this.store.now() - host.carries(call === "set" ? sizeOf(value) : 4 * SMALLEST), this.store.now()]);
        return beforeCall?.(call, key, asked);
      };
    }
    const { runStatus } = host.agent;
    host.agent.runStatus = (asked) => {
      const answer = runStatus(asked);
      this.asks(writer, asked.run_id, answer);
      return answer;
    };
    host.afterCall = (call, key, asked) => {
      if (call === "run" || call === "complete" || call === "stream") this.reaches(call, asked, "had");
      else if (call === "remove") this.closed.add((asked as { app_session_uuid: string }).app_session_uuid);
      else if ((call === "set" || call === "delete") && /^t\/[^/]+$/.test(key)) this.claims(writer, key);
      else if (/^(spend\/|meta\/spending$)/.test(key)) this.lands(writer, call, key, asked);
      return afterCall?.(call, key, asked);
    };
    host.afterRefusal = (call, key, asked) => {
      if (call === "run" || call === "complete" || call === "stream") this.reaches(call, asked, "refused");
      afterRefusal?.(call, key, asked);
    };
  }

  /** A page closes, with what she was writing. */
  closes(writer: Writer): void {
    writer.dead = true;
    const owes = writer.owes();
    for (const id of new Set([...this.calls.keys(), ...this.turns.keys()])) {
      const { progress, saidOver, closed } = this.ending(id);
      const [its, said] = [progress.get(writer), saidOver.get(writer)];
      if (its) closed.set(writer, its === "left none" ? (owes ? "waiting" : "over") : its);
      else if (said !== undefined) closed.set(writer, this.store.now() - said > this.within(writer, id) ? "late" : "to come");
      else if (this.calls.get(id)?.by === writer || this.turns.get(id)?.led === writer) closed.set(writer, "under way");
    }
  }

  /** How long a page may take to write the end of this call once she said it over, by what she waits for. */
  private within(writer: Writer, id: string): number {
    const asked = (this.statuses.get(id) ?? []).filter(({ by }) => by === writer);
    if (!this.turns.has(id)) return PRICE_MS;
    // A turn whose reading was left before its end: the host is asked what it took.
    const own = PRICE_MS + ASKING_MS;
    if (this.calls.get(id)?.by === writer && !asked.length) return own;
    const told = !asked.length || asked.some(({ said }) => said === "had" || said === "never had");
    return own + LANDED_SOON_MS + (asked.length ? ASKING_MS : 0) + (told ? 0 : LETTING_GO_MS);
  }

  /** Whether a page still open said a call over and has yet to write its end: she may be between two looks at what the
   *  host says of it, with nothing on its way. */
  writingEnds = (): boolean => [...this.endings.values()]
    .some(({ saidOver, progress }) => [...saidOver.keys()].some((writer) => !writer.dead && (progress.get(writer) ?? "on its way") === "on its way"));

  private ending(id: string): Ended {
    const its = this.endings.get(id) ?? { ends: [], saidOver: new Map(), progress: new Map(), closed: new Map() };
    this.endings.set(id, its);
    return its;
  }

  private makes(by: Writer, id: string, who: Who, attempt: number, day: string): void {
    const mark = markOf(who);
    const its: Called = {
      id, by, purpose: who.purpose, mark, conversation: who.conversation_id, attempt, day, made: ++this.order, host: null, sent: 0, left: 0,
      landed: null, cleared: null, late: false, copied: false, unmarked: null, ...this.ending(id),
    };
    this.trace?.(`  ${by.name} makes ${short(id)} ${who.purpose} ${attempt} under ${mark?.slice(0, 12)}\n`);
    if (this.calls.has(id)) this.wrong(`S6 ${short(id)} is made twice, the second time by ${by.name}`);
    if (!isTurn(who)) {
      by.toSend.set(mark, [...(by.toSend.get(mark) ?? []), its]);
    }
    this.calls.set(id, its);
  }

  /** What each turn's root says of the ask under way, as it lands: the page that takes the turn over ends its line
   *  by it. One whose root goes with its conversation is nobody's to take. */
  private claims(writer: Writer, key: string): void {
    const turn = (this.store.peek(key) as { turn?: { run_id: string; page: string; session: string | null; asked?: unknown } | null } | undefined)?.turn;
    const was = this.naming.get(key);
    if (turn) this.naming.set(key, turn.run_id);
    else this.naming.delete(key);
    if (was !== undefined && was !== turn?.run_id) this.turns.get(was)!.letGo = this.store.peek(key) === undefined ? "with its conversation" : "by a page";
    if (!turn) return;
    // A page that closed as her takeover was on its way had the turn all the same, and did nothing of it.
    if (writer.dead && !this.ending(turn.run_id).closed.has(writer)) this.ending(turn.run_id).closed.set(writer, "under way");
    const its = this.turns.get(turn.run_id) ?? { by: writer, led: writer, told: writer, page: "", lost: new Set<Writer>(), wrote: 0, session: null, asked: false, letGo: null };
    its.lost.delete(writer);
    this.turns.set(turn.run_id, Object.assign(its, { led: writer, page: turn.page, wrote: ++this.order, session: turn.session, asked: turn.asked !== undefined }));
  }

  /** A page is answered that it wrote the root of a turn: it knows that it leads the one it names. */
  private told(writer: Writer, key: string): void {
    const its = this.turns.get(this.naming.get(key) ?? "");
    if (its?.led === writer) its.told = writer;
  }

  /** A page is given the root of a turn: one that led it knows from then on that another does. */
  private reads(writer: Writer, said: unknown): void {
    const turn = (said as { value?: { turn?: { run_id?: string; page?: string } | null } | null }).value?.turn;
    const its = turn && this.turns.get(turn.run_id ?? "");
    if (its && turn.page === its.page && its.led !== writer) its.lost.add(writer);
  }

  /** What the host answered a page that asked how a run stands: null while it has not. */
  private asks(writer: Writer, run: string, answer: Promise<unknown>): void {
    const its: Asked = { by: writer, at: this.store.now(), said: null };
    this.statuses.set(run, [...(this.statuses.get(run) ?? []), its]);
    answer.then(() => (its.said = "had"), (error: unknown) => {
      const code = String((error as { code?: unknown } | null)?.code);
      // Told that the session is over once a page closed it, it was asked too late.
      its.said = code === "not_found" ? "never had" : !code.startsWith("APP_SESSION") ? "lost" : this.closed.has(this.turns.get(run)?.session ?? "") ? "asked too late" : "gone";
      this.trace?.(`  ${writer.name} asked of ${short(run)} at ${new Date(its.at).toISOString().slice(11, 23)}, and is told at ${new Date(this.store.now()).toISOString().slice(11, 23)}: ${its.said}\n`);
    });
  }

  private sends(by: Writer, request: object, mark: string | null): void {
    const its = by.toSend.get(mark)?.shift();
    if (its) this.sentAs.set(request, its);
    else this.wrong(`S1 ${by.name} sends a call under ${mark} that has no line to come`);
  }

  private reaches(call: "run" | "complete" | "stream", asked: object, host: "had" | "refused"): void {
    const { run_id, request } = asked as { run_id?: string; request?: object };
    const its = run_id === undefined ? this.sentAs.get(request!) : this.calls.get(run_id);
    if (!its) return this.wrong(`S1 the host has a ${call} (${run_id?.slice(0, 6)}) that has no line to come`);
    if (++its.sent > 1) this.wrong(`S6 the host is sent ${short(its.id)} (${its.purpose}) ${its.sent} times`);
    if (its.host !== "had") its.host = host;
  }

  /** A call of the storage leaves its page: the work it is of. */
  private leaves(writer: Writer, call: Call, asked: { key?: string }): Work | null {
    const its = atWork.getStore()?.work ?? null;
    this.works.set(asked, { work: its, looks: [...(its?.looks ?? [])] });
    const { key = "", value, if_match } = asked as { key?: string; value?: unknown; if_match?: string };
    if (call !== "set" || !key.startsWith("spend/")) return its;
    const there = this.roots.get(key)?.lines;
    for (const [id, line] of Object.entries((value as DayRoot).lines)) {
      if (!there?.[id]) {
        const made = this.calls.get(id);
        if (made) made.left++;
      }
      if (its && isOver(line) && there?.[id]?.outcome !== line.outcome) its.ends.add(id);
    }
    if (if_match !== undefined) return its;
    const drew = this.drawnBy.get(key);
    if (!drew) this.drawnBy.set(key, writer);
    else if (drew !== writer) this.wrong(`S5 ${writer.name} creates ${key}, which ${drew.name} drew`);
    return its;
  }

  private lands(writer: Writer, call: Call, key: string, asked: object): void {
    this.seq++;
    this.order++;
    const { work: its = null, looks = [] } = this.works.get(asked) ?? {};
    if (key === "meta/spending") {
      if (call !== "set") return;
      this.noted.push({ clears: this.store.peek(key) as Cleared, order: this.order, at: this.store.now() });
      if (its?.clear && !its.noted) {
        its.noted = true;
        this.clears++;
      }
      return;
    }
    if (call === "list") {
      its?.looks.push({ prefix: key, seq: this.seq, at: this.store.now() });
      if (its?.seen) {
        for (const each of its.seen.keys()) if (each.startsWith(key)) its.seen.delete(each);
        for (const [each, root] of this.roots) if (each.startsWith(key)) its.seen.set(each, root);
      }
      return;
    }
    if (call === "set" || call === "delete") this.changes(writer, key, its, looks, (asked as { if_match?: string }).if_match !== undefined);
  }

  /** A write of a key as it lands. `conditional`: the storage took it because the key was as its page read it. */
  private changes(writer: Writer, key: string, its: Work | null, looks: readonly Look[], conditional: boolean): void {
    const before = this.roots.get(key);
    const root = this.store.peek(key) as DayRoot | undefined;
    this.trace?.(`  [${this.seq} ${new Date(this.store.now()).toISOString().slice(5, 23)}] ${writer.name} ${root ? "writes" : "deletes"} ${key.slice(6)} ${
      root ? Object.values(root.lines).map((line) => `${short(line.id)}:${line.outcome.slice(0, 4)}`).join(" ") : ""}${root?.taken.length ? ` taken ${root.taken.map(short).join(" ")}` : ""}\n`);
    if (root) this.roots.set(key, root);
    else this.roots.delete(key);
    const of = this.drawnBy.get(key)!;
    if (!its?.clear && of === writer) writer.key = key;
    if (its?.clear && of.key === key) this.clearedOf.push({ of, by: writer, order: this.order });
    for (const [id, was] of Object.entries(before?.lines ?? {})) {
      if (root?.lines[id]) continue;
      const clear = its?.clear;
      if (!clear) {
        if (this.goesWithAClear(writer, id)) {
          const made = this.calls.get(id);
          if (made) made.cleared = { by: writer, ended: true, order: this.order };
          continue;
        }
        this.wrong(`S1 ${short(id)} goes from ${key} by a write of ${writer.name} that clears nothing`);
        continue;
      }
      // Taken as the clear found it: over, or left running by a call that ended elsewhere, or for too long.
      const known = conditional ? was : its.seen?.get(key)?.lines[id];
      if (clear.before !== null && was.day >= clear.before) this.wrong(`S1 a clear by ${writer.name} of the days before ${clear.before} takes ${short(id)}, of ${was.day}`);
      else if (!known) this.wrong(`S1 a clear by ${writer.name} takes ${short(id)} from ${key}, which it had not seen there`);
      else if (!isOver(known) && !this.taken.has(id) && this.underWay(known)) this.wrong(`S1 a clear by ${writer.name} takes ${short(id)} from ${key}, seen under way`);
      const made = this.calls.get(id);
      if (made) made.cleared = { by: writer, ended: isOver(was) || this.taken.has(id), order: this.order };
    }
    // A clear that takes the key naming a copy taken: whether it had seen that copy under way.
    for (const id of its?.clear ? (before?.taken ?? []) : []) {
      const made = this.calls.get(id);
      if (!made || root?.taken.includes(id)) continue;
      made.unmarked = { saw: [...(its!.seen?.values() ?? [])].some(({ lines }) => lines[id] !== undefined && !isOver(lines[id])) };
    }
    if (!root) return;
    for (const id of root.taken) this.taken.add(id);
    for (const [id, line] of Object.entries(root.lines)) {
      const was = before?.lines[id];
      if (!was) {
        const made = this.calls.get(id);
        if (made) {
          if (!isOver(line) && this.taken.has(id)) made.copied = true;
          made.landed ??= this.order;
          made.late = !isOver(line) && made.cleared?.ended === true && its !== null && its.since < made.cleared.order;
          made.cleared = null;
        } else if (!this.perhapsNeverSent(writer, id)) this.wrong(`S1 ${writer.name} puts ${short(id)} under ${key}, a call nobody made`);
        const drew = this.drawnBy.get(key);
        if (drew !== writer) this.wrong(`S5 ${writer.name} puts ${short(id)} under ${key}, which ${drew?.name} drew`);
      } else if (isOver(was) && !isOver(line)) this.wrong(`S1 ${writer.name} undoes the end of ${short(id)} under ${key}`);
      if (isOver(line) && !(was && isOver(was))) {
        const alone = () => its?.ends.size === 1;
        const at = this.store.now();
        const carried = its ? (since: number) => together(its.carried, since, at) : undefined;
        this.landings.set(id, [...(this.landings.get(id) ?? []), { key, page: writer, seq: this.seq, at, looks, alone, carried }]);
      }
    }
    if (print(sumsOf(root)) !== print(this.store.peekMeta(key) ?? null)) this.wrong(`S3 the metadata of ${key}, as ${writer.name} writes it, are not what its lines add up to`);
  }

  /** Whether a page takes away the line of a call as it may: she asked to end it, and a clear noted after that covers
   *  its day, as it would have taken it had the end landed before it. */
  private goesWithAClear(writer: Writer, id: string): boolean {
    return this.ending(id).ends.some(({ by, line, order: asked }) => by === writer
      && this.noted.some(({ clears: { all, part }, order }) => order > asked && (all !== undefined || (part !== undefined && line.day < part.before))));
  }

  /** Whether a page puts down the line of a run that was never sent as it must: it took the turn over, whose page
   *  had said in its root that it was about to send it, and closed; and the host, asked, could not say that it never
   *  had it, the session being over by itself, or said nothing in time. It may have had it, and been paid for it. One
   *  that is still open slept, when its session is over by itself: it was to write its root again long before. */
  private perhapsNeverSent(writer: Writer, run: string): boolean {
    const turn = this.turns.get(run);
    const answers = (this.statuses.get(run) ?? []).filter(({ by }) => by === writer);
    if (!turn?.asked || turn.by === writer || !answers.length || answers.some(({ said }) => said !== null && said !== "gone" && said !== "lost")) return false;
    return answers.at(-1)!.said === "gone" || (turn.by.dead && this.store.now() - answers[0].at >= ASKING_MS);
  }

  /** Whether a line left running is of a call still under way, by the host's time as a page may measure it. One
   *  its page could not date by it is not judged: a device's clock can be hours off. */
  private underWay({ server_at }: Line): boolean {
    const began = serverMs(server_at);
    return began !== null && this.store.now() - began < RUNNING_AT_MOST_MS - CLOCK_RTT_MAX_MS;
  }

  /** The lines of a conversation that count at some time, as a total reads them from these keys: by call, as one ended
   *  twice at once counts twice. */
  private counted(roots: ReadonlyMap<string, DayRoot>, conversation: string, server: number, device = server): Map<string, Line[]> {
    const taken = new Set([...roots.values()].flatMap((root) => root.taken));
    const lines = [...roots.values()].flatMap((root) => Object.values(root.lines))
      .filter((line) => line.conversation_id === conversation && (isOver(line) || !taken.has(line.id)))
      .map((line) => staleOf(line, server, device)).filter(isOver);
    return Map.groupBy(lines, ({ id }) => id);
  }

  /** Whether a call for this conversation is under a key. */
  hasLines = (conversation: string): boolean =>
    [...this.roots.values()].some(({ lines }) => Object.values(lines).some((line) => line.conversation_id === conversation));

  /** What a work that reads a conversation's total looks at; `read` once it was told one. */
  reading(writer: Writer, conversation: string): { work: Work; read: () => void } {
    const its = work({ seen: new Map() });
    return { work: its, read: () => void writer.reads.set(conversation, { seen: its.seen!, order: ++this.order, server: this.store.now(), device: writer.now() }) };
  }

  /** No number said of Spending is below nothing, or none at all. A nothing with a sign is shown with it. */
  shows(writer: Writer, what: string, said: unknown): void {
    const walk = (value: unknown, path: string): void => {
      if (typeof value === "number" && (!Number.isFinite(value) || value < 0 || Object.is(value, -0))) {
        this.wrong(`${writer.name} reads ${what} with ${Object.is(value, -0) ? "-0" : value} at ${path}`);
      } else if (value !== null && typeof value === "object") for (const [key, inner] of Object.entries(value)) walk(inner, `${path}.${key}`);
    };
    walk(said, "");
  }

  /** How many clears were made. */
  clears = 0;

  /** A work that reads Spending, and whether what it listed last holds no call of one thing in a period: a clear may
   *  have taken them, or a new card her drafts, since a page was told of them. */
  opening(cut: Cut, key: string, { from = "", to = "9999" }: { from?: string; to?: string }): { work: Work; holdsNone: () => boolean } {
    const its = work({ seen: new Map() });
    const idOf = (line: Line) => ({
      model: line.model_id, conversation: line.conversation_id, use: line.purpose === "consolidation" ? "memory" : line.purpose,
      card: line.card_id ?? (line.purpose === "card" ? "" : null),
    })[cut];
    const holdsNone = () => ![...its.seen!.values()].flatMap(({ lines }) => Object.values(lines))
      .some((line) => isOver(line) && line.day >= from && line.day <= to && idOf(line) === key);
    return { work: its, holdsNone };
  }

  /** S8 of the line of a turn that ended: whether it is at what the host says its run took, null when the host says
   *  nothing of it. */
  private atItsAmount(call: Called, line: Line): boolean | null {
    const run = this.store.model.runs.find(({ run_id }) => run_id === call.id);
    const took = run ? this.store.model.tookOf(run) : null;
    const { totals, total_quota_consumed: atItsEnd } = (line.usage_raw ?? {}) as { totals?: { credits?: number }; total_quota_consumed?: number };
    if (line.cost_source !== "reported") {
      if (totals?.credits !== undefined || atItsEnd !== undefined) this.wrong(`S8 ${short(call.id)} is ${line.cost_source}, beside what the host says it took`);
      return took === null ? null : false;
    }
    if (line.cost !== took) this.wrong(`S8 ${short(call.id)} is at ${line.cost}, and the host says ${took}`);
    return true;
  }

  /** S1, S2, S6, S7 and S8 once everything settled: how many calls each excuse was used for, and how many were ended
   *  twice; the turns at the amount the host said, those of them left before their end, and those worked out though the
   *  host said one, to a page that did not hear it. */
  settled(): { excused: Map<Lacks, number>; doubles: number; calls: number; lines: number; said: number; saidLate: number; unsaid: number } {
    const [excused, amounts] = [new Map<Lacks, number>(), { said: 0, saidLate: 0, unsaid: 0 }];
    const excuse = (why: Lacks) => void excused.set(why, (excused.get(why) ?? 0) + 1);
    let doubles = 0;
    const under = new Map<string, { key: string; line: Line }[]>();
    for (const [key, { lines }] of this.roots) for (const line of Object.values(lines)) under.set(line.id, [...(under.get(line.id) ?? []), { key, line }]);
    const takenNow = new Set([...this.roots.values()].flatMap((root) => root.taken));
    for (const id of under.keys()) if (!this.calls.has(id)) excuse("a line and perhaps no call");
    for (const call of this.calls.values()) {
      const its = under.get(call.id) ?? [];
      const said = `${short(call.id)} (${call.purpose} of ${call.by.name})`;
      if (!its.length) {
        // Of one the host never took, its page closed, nobody can tell that it was made.
        if (call.host !== "had" && call.by.dead) continue;
        const why = this.whyNowhere(call);
        if (why) excuse(`no line: ${why}`);
        else this.wrong(`S1 ${said} is nowhere: the host ${call.host ?? "never had"} it, ${call.left} writes of it left, ${call.ends.length} ends, ${how(call)}`);
        continue;
      }
      if (its.some(({ line }) => line.purpose !== call.purpose || line.conversation_id !== call.conversation || line.attempt !== call.attempt)) {
        this.wrong(`S1 the line of ${said} is of another`);
      }
      for (const { key, line } of its) {
        if (line.day !== call.day || key.split("/")[1] !== call.day) this.wrong(`S1 ${said} began on ${call.day}, and is under ${key}, of ${line.day}`);
      }
      const ended = its.filter(({ line }) => isOver(line));
      const running = its.filter(({ line }) => !isOver(line));
      for (const { line } of isTurn(call) ? ended : []) {
        const at = this.atItsAmount(call, line);
        if (at) amounts.said++;
        if (at && line.outcome === "stopped") amounts.saidLate++;
        if (at === false) amounts.unsaid++;
      }
      // A copy its own page put down as it woke, once another had taken its call over, whose mark went with a clear
      // that never saw it: nothing names it a copy any more, and nobody looks for it.
      const unmarked = call.copied && call.unmarked?.saw === false && !takenNow.has(call.id)
        && call.ends.some(({ by, how }) => by !== call.by && how.over === true) && running.every(({ key }) => this.drawnBy.get(key) === call.by);
      if (!ended.length) {
        const why = call.late && call.by.dead ? "cleared" : unmarked ? "its mark taken by a clear" : this.whyUnwritten(call, false);
        if (why) excuse(`left running: ${why}`);
        else this.wrong(`S1 ${said} is never ended, under ${running.map(({ key }) => key).join(" and ")}: ${call.ends.length} ends, ${how(call)}`);
      }
      if (running.length && its.length > 1 && !takenNow.has(call.id)) this.wrong(`S2 ${said} is under ${its.map(({ key }) => key).join(" and ")}, and nothing says which is the copy`);
      if (ended.length < 2) continue;
      doubles++;
      const ends = ended.map(({ key }) => this.landings.get(call.id)!.filter((each) => each.key === key).at(-1)!);
      if (!isBlind(ends)) this.wrong(`S7 ${said} is ended under ${ended.map(({ key }) => key).join(" and ")}`);
    }
    // Asked again under one mark, one call after the other: only after one that gave nothing of use.
    const last = new Map<string, Called>();
    for (const call of this.calls.values()) {
      if (isTurn(call)) continue;
      const where = `${call.by.name} ${call.mark}`;
      const before = last.get(where);
      last.set(where, call);
      if (call.purpose === "card" && call.attempt === 0 && before) this.wrong(`S6 ${call.by.name} asks ${short(call.id)} for a card asked for already`);
      const gave = before?.ends[0]?.line.outcome;
      if (call.attempt > 0 && (before?.attempt !== call.attempt - 1 || (gave === undefined ? !call.by.dead : ["whole", "stopped"].includes(gave)))) {
        this.wrong(`S6 ${call.by.name} asks ${short(call.id)} again (${call.purpose}, ${call.attempt}) after one that was ${gave}`);
      }
    }
    for (const writer of new Set([...this.calls.values()].map(({ by }) => by))) {
      const pens = [...this.calls.values()].filter(({ by, purpose, attempt }) => by === writer && purpose === "pen" && attempt === 0).length;
      if (pens > writer.pens) this.wrong(`S6 ${writer.name} asks ${pens} pens for ${writer.pens} presses`);
    }
    return { excused, doubles, calls: this.calls.size, lines: under.size, ...amounts };
  }

  private whyNowhere(call: Called): Excuse | null {
    // Its own page puts it down again as it ends, unless it had.
    const { cleared } = call;
    if (cleared && (cleared.ended || !call.ends.some(({ how, order }) => !how.over && order > cleared.order))) return "cleared";
    return call.landed === null || cleared ? this.whyUnwritten(call, true) : null;
  }

  /** Why the end of a call is under no key. Each page that was to write it closed before it had, or has a link too
   *  slow to create a key, which it needs when the call is `nowhere`. Null when one of them could have written it, or
   *  when another page could have taken the call over. Only a turn is taken over: by its root, for as long as that
   *  names the ask, and its conversation is there. */
  private whyUnwritten(call: Called, nowhere: boolean): Excuse | null {
    const turn = isTurn(call) ? this.turns.get(call.id) : undefined;
    // A deletion under way may have left the root behind: its story goes first.
    const went = turn !== undefined && this.store.peek(keys.story(call.conversation!)) === undefined;
    if (turn && !turn.letGo && !went) return null;
    // By the devices' clocks, or by the host's from when the root of its turn was last written.
    const covered = ({ line, how, over }: Called["ends"][number]) => how.over === true && this.noted.some(({ clears, order, at }) => order < over
      && (covers(clears, line) || (typeof how.alive === "number" && at > how.alive && takesItsDay(clears, line))));
    // Whoever took it over, and found it nowhere, owes nothing of a call the host told it that it never had, nor of
    // one a clear covers.
    const owesNone = (writer: Writer) => {
      const its = call.ends.filter(({ by }) => by === writer);
      return its.length > 0 && its.every((end) => end.over < Infinity && end.standing === null && !end.refused && (end.how.begun === true || covered(end)));
    };
    // Nor does one whose takeover landed with its answer lost, when the root went before she read it again: the one
    // before her does, who hears that the root went, unless she had read that it was taken from her.
    const led = turn ? (went && !turn.lost.has(turn.told) ? turn.told : turn.led) : call.by;
    const owing = [...new Set([led, ...call.saidOver.keys()])].filter((writer) => !owesNone(writer));
    if (!owing.length) {
      if (call.ends.some((end) => owesNone(end.by) && covered(end))) return "left to a clear";
      const { by, host, landed, ends } = call;
      // The one that sent it after all, once another had been told that it never was, is the only one to know of it.
      if (nowhere && by.slow) return "too slow a link";
      return host !== "had" && by.dead && landed !== null && ends.every((end) => end.by !== by && end.how.begun === true && end.over < landed)
        ? "its page woke once it was known never to be had, and closed" : null;
    }
    const tooSlow = ({ slow }: Writer) => nowhere && slow;
    if (!owing.every((writer) => tooSlow(writer) || (writer.dead && !["late", "over", undefined].includes(call.closed.get(writer))))) return null;
    if (owing.some(tooSlow)) return "too slow a link";
    return !turn ? "its page closed" : turn.letGo === "by a page" ? "its page closed once its root let it go" : "its page closed and its conversation went";
  }

  /** The calls of hers a window added to the total of a conversation since it read it. */
  added(writer: Writer, conversation: string): Line[] {
    const from = writer.reads.get(conversation)?.order ?? Infinity;
    return [...this.calls.values()].filter((call) => call.conversation === conversation)
      .flatMap(({ ends }) => ends.find(({ by, order }) => by === writer && order > from)?.line ?? []);
  }

  /** What the total of a conversation a window holds leaves out, or counts in excess, of the one read fresh: each
   *  call by what kept the window from hearing of it. */
  unheard(writer: Writer, conversation: string, held: SpentTotal, fresh: SpentTotal): Unheard[] {
    const read = writer.reads.get(conversation);
    const where = `${writer.name} holds ${print(held)} of ${short(conversation)}, which is ${print(fresh)}`;
    if (!read) {
      this.wrong(`${where}, and it never read it`);
      return [];
    }
    const there = this.counted(this.roots, conversation, this.store.now());
    const hers = this.counted(read.seen, conversation, read.server, read.device);
    // What she would have counted with her device's clock right: a line the host never dated is as old as that clock says.
    const onTime = this.counted(read.seen, conversation, read.server);
    for (const call of this.calls.values()) {
      // She counts her own as it ended, and one she took over as it was kept.
      for (const { by, line, how, order, standing } of call.ends) {
        if (by === writer && call.conversation === conversation && order > read.order) hers.set(call.id, [(how.over ? standing : null) ?? line]);
      }
    }
    const near = (a: SpentTotal, b: SpentTotal, n: number) => a.calls === b.calls && a.unpriced_calls === b.unpriced_calls && Math.abs(a.total - b.total) <= 1e-6 * (n + 1);
    const sum = totalOf([...hers.values()].flat(), { conversation, days: "all", today: "" });
    if (!near(sum, held, hers.size)) this.wrong(`${where}: the calls it saw make ${print(sum)}`);
    const why = new Set<Unheard>();
    // What she counts of each call, less the lines kept at the same cost: what is left of it is at another, or in excess.
    const same = (id: string, { cost }: Line) => {
      const at = hers.get(id)?.findIndex((line) => line.cost === cost) ?? -1;
      if (at >= 0) hers.get(id)!.splice(at, 1);
      return at >= 0;
    };
    const others = [...there].flatMap(([id, lines]) => lines.filter((line) => !same(id, line)).map((line) => ({ id, line, twice: lines.length > 1 })));
    for (const { id, line, twice } of others) {
      // One of a run perhaps never sent is of the page that put it down.
      const { by, made } = this.calls.get(id) ?? { by: this.landings.get(id)![0].page, made: 0 };
      const counted = hers.get(id)?.shift();
      const said = `${where}: ${short(id)} (${line.purpose} of ${(by as Writer).name})`;
      // Of a call ended twice at once, this line is the one that was not there, whatever the other was.
      const wasThere = [...read.seen.values()].filter(({ lines }) => id in lines).length >= (twice ? 2 : 1);
      if (counted) {
        // Counted as stopped while it was under way, as her device's clock may be hours off: its end is what she never heard.
        // A pen writes neither the root of the turns nor the memory, nor does a pass that found the memory taken as it
        // ended, and threw its answer away.
        const left = [...read.seen.values()].some(({ lines }) => lines[id]?.outcome === "running");
        const pass = line.purpose === "memory" || line.purpose === "consolidation";
        if (left && by !== writer && line.purpose === "pen") why.add("a pen of another window");
        else if (left && by !== writer && pass && line.outcome === "discarded") why.add("a pass of another window that found its memory taken");
        else this.wrong(`${said} counts for ${counted.cost}, and is kept at ${line.cost}`);
      } else if (by !== writer && line.purpose === "pen") why.add("a pen of another window");
      else if (by !== writer && (this.turns.get(id)?.wrote ?? made) < read.order && !wasThere) why.add("a line not there yet");
      else this.wrong(`${said} is missing from it`);
    }
    for (const [id, line] of [...hers].flatMap(([id, lines]) => lines.map((line) => [id, line] as const))) {
      const { cleared = null, landed, by } = this.calls.get(id) ?? { landed: 0, by: null };
      const said = `${where}: ${short(id)} (${line.purpose}) is in excess in it`;
      // Refused her next write, as another cleared the key she writes under, she would have let it go.
      if (cleared && cleared.by !== writer) {
        if (this.clearedOf.some((clear) => clear.of === writer && clear.by !== writer && clear.order > read.order)) this.wrong(`${said}, though ${cleared.by.name} cleared the key she writes under`);
        else why.add("a clear by another window");
      } else if (landed === null && by === writer) why.add("a line never kept");
      else if (line.outcome === "stopped" && line.server_at === null && !onTime.has(id)) why.add("a call under way, old by her clock");
      else this.wrong(said);
    }
    return [...why];
  }
}
