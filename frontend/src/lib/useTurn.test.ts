import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Asking } from "@/data";
import type { Outlook, TurnState } from "@/types";
import { DataError } from "@/data";
import { endOf, glancing, LiveText, NOT_ARRIVED, NOT_SENT, saidHere, shownAtPress, stillRefused, waitingLine, type Outcome } from "./useTurn";

test("what a model thinks before its reply is not shown, nor the tag that opens it while it arrives", () => {
  const words = new LiveText();
  words.set("<thi");
  expect(words.get()).toBe("");
  words.add("nk>The player wants");
  expect(words.get()).toBe("");
  words.add(" the door.</think>\n\nThe door opens.");
  expect(words.get()).toBe("The door opens.");
  // Kept, as the server keeps it in the reply it saves.
  words.add(" <think>Again");
  expect(words.get()).toBe("The door opens. <think>Again");
  words.set("<3");
  expect(words.get()).toBe("<3");
});

test("a model that writes its thinking into the reply is known to think until it ends", () => {
  const words = new LiveText();
  expect(words.reasoning()).toBe(false);
  words.set("<thi");
  expect(words.reasoning()).toBe(true);
  words.add("nk>The player wants");
  expect(words.reasoning()).toBe(true);
  words.add(" the door.</think>");
  expect(words.reasoning()).toBe(false);
  words.set("The door opens.");
  expect(words.reasoning()).toBe(false);
});

test("the wait for a first word says why, and counts the seconds from the third", () => {
  const said = (key: string, values?: Record<string, unknown>) => `${key} ${JSON.stringify(values)}`;
  expect(waitingLine(true, 2_999, "Maëlle", said)).toBe('chat.stream.thinking {"name":"Maëlle"}');
  expect(waitingLine(true, 3_000, "Maëlle", said)).toBe('chat.stream.thinkingFor {"name":"Maëlle","seconds":3}');
  expect(waitingLine(true, 41_900, "Maëlle", said)).toBe('chat.stream.thinkingFor {"name":"Maëlle","seconds":41}');
  expect(waitingLine(false, 1_000, "Maëlle", said)).toBe('chat.stream.preparing {"name":"Maëlle"}');
  expect(waitingLine(false, 12_000, "Maëlle", said)).toBe('chat.stream.preparingFor {"name":"Maëlle","seconds":12}');
});

test("a reply asked for again is shown as prepared from the press in the browser edition alone, and never a message sent", () => {
  for (const mode of ["regenerate", "continue"] as const) {
    expect(shownAtPress("anna", mode)).toBe(true);
    expect(shownAtPress("http", mode)).toBe(false);
  }
  expect(shownAtPress("anna", "send")).toBe(false);
});

const glance = { way: { name: "Immersive" } } as unknown as Outlook["current"];
const spent = { total: 0.0021, currency: "USD", calls: 1, unpriced_calls: 0, free: false };
const ended = { running: false, outcome: null, revision: 4, glance, spent } satisfies TurnState;

test("a turn seen from start to end hands the page what its end carries", () => {
  expect(endOf(ended, true)).toEqual({ seen: true, glance, spent });
});

test("a turn found over, as the page opens or its answer lost, hands nothing: the page reads", () => {
  expect(endOf(ended, false)).toEqual({ seen: false, glance: null, spent: null });
});

test("a turn seen to end that does not carry what it cost is told apart from one found over", () => {
  // As the browser edition's, when it cannot tell.
  expect(endOf({ running: false, outcome: null, revision: 4 }, true)).toEqual({ seen: true, glance: null, spent: null });
});

test("how a turn ended is said where it was asked for, and a closed window's end wherever the story is shown next", () => {
  const cut = { error: "words", kind: "model_cut", mode: "send" as const } as unknown as Outcome;
  const closed = { error: "words", kind: "window_closed", mode: "send" as const } as unknown as Outcome;
  expect(saidHere(cut, true)).toBe(true);
  expect(saidHere(cut, false)).toBe(false);
  expect(saidHere(null, false)).toBe(true);
  // The page that asked for it is gone: no other is left to say it.
  expect(saidHere(closed, false)).toBe(true);
});

describe("what the page goes on saying of a turn it was refused", () => {
  const running = new DataError("A reply is still being written.", { kind: "turn_running", status: 409 });
  const lost = new DataError("No answer in time.", { kind: "network" });
  const full = new DataError("The storage is full.", { kind: "storage_full" });

  test("that another reply is being written, for as long as it is", () => {
    expect(stillRefused(running, { running: true, inBox: true, onItsWay: false })).toBe(running);
  });

  test("then that the message in the box is still to be sent, whether or not the page saw that reply", () => {
    expect(stillRefused(running, { running: false, inBox: true, onItsWay: false })).toBe(NOT_SENT);
    // Another version asked for, or more of a reply: nothing is left to say.
    expect(stillRefused(running, { running: false, inBox: false, onItsWay: false })).toBeNull();
  });

  test("a message whose answer was lost, by where it is; any other refusal as it was", () => {
    for (const refusal of [lost, NOT_SENT, NOT_ARRIVED]) {
      expect(stillRefused(refusal, { running: true, inBox: true, onItsWay: true })).toBe(NOT_ARRIVED);
      expect(stillRefused(refusal, { running: false, inBox: true, onItsWay: false })).toBe(NOT_SENT);
      expect(stillRefused(refusal, { running: false, inBox: false, onItsWay: false })).toBeNull();
    }
    expect(stillRefused(full, { running: false, inBox: true, onItsWay: false })).toBe(full);
    expect(stillRefused(null, { running: false, inBox: true, onItsWay: false })).toBeNull();
  });
});

describe("a page in sight that follows nothing glances at the turn", () => {
  const still: TurnState = { running: false, outcome: null, revision: 4 };
  const begun: TurnState = { running: true, message_id: "m2", text: "", revision: 5, thinking: true, seconds: 2 };
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test("every five seconds while it is in sight, and never while it is hidden", async () => {
    const page = { visibilityState: "visible" as DocumentVisibilityState };
    const ask = vi.fn(async () => still);
    const seen = vi.fn();
    const stop = glancing(() => true, ask, seen, page);

    await vi.advanceTimersByTimeAsync(4_999);
    expect(ask).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(seen).toHaveBeenLastCalledWith(still);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ask).toHaveBeenCalledTimes(2);

    page.visibilityState = "hidden";
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ask).toHaveBeenCalledTimes(2);
    page.visibilityState = "visible";
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ask).toHaveBeenCalledTimes(3);

    stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ask).toHaveBeenCalledTimes(3);
  });

  test("not while a turn is followed or a message is on its way, and what it sees is handed on", async () => {
    const page = { visibilityState: "visible" as DocumentVisibilityState };
    let following = true;
    const ask = vi.fn(async () => begun);
    const seen = vi.fn();
    const stop = glancing(() => !following, ask, seen, page);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(ask).toHaveBeenCalledTimes(0);
    following = false;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ask).toHaveBeenCalledTimes(1);
    // A turn begun elsewhere, with its thinking and its seconds, for the page to follow.
    expect(seen).toHaveBeenCalledWith(begun);
    stop();
  });

  test("a glance that fails says nothing, and the next comes at its time, not sooner", async () => {
    const page = { visibilityState: "visible" as DocumentVisibilityState };
    const ask = vi.fn(async (): Promise<TurnState> => {
      throw new Error("no network");
    });
    const seen = vi.fn();
    const stop = glancing(() => true, ask, seen, page);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(ask).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(ask).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(ask).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ask).toHaveBeenCalledTimes(4);
    expect(seen).not.toHaveBeenCalled();
    stop();
  });

  test("a slow glance is not asked twice, and its answer is dropped once the page asks for itself or hides", async () => {
    const page = { visibilityState: "visible" as DocumentVisibilityState };
    let idle = true;
    const answers: ((state: TurnState) => void)[] = [];
    const signals: AbortSignal[] = [];
    const ask = vi.fn((asking: Asking) => {
      signals.push(asking.signal!);
      return new Promise<TurnState>((answer) => answers.push(answer));
    });
    const seen = vi.fn();
    const stop = glancing(() => idle, ask, seen, page);

    // Unanswered over three of its turns: one question, not three.
    await vi.advanceTimersByTimeAsync(15_000);
    expect(ask).toHaveBeenCalledTimes(1);
    // A message sent here meanwhile: the page follows that itself.
    idle = false;
    answers[0](still);
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).not.toHaveBeenCalled();

    idle = true;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ask).toHaveBeenCalledTimes(2);
    page.visibilityState = "hidden";
    answers[1](begun);
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).not.toHaveBeenCalled();

    // Left while a glance is on its way: it is given up.
    page.visibilityState = "visible";
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ask).toHaveBeenCalledTimes(3);
    stop();
    expect(signals[2].aborted).toBe(true);
    answers[2](begun);
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).not.toHaveBeenCalled();
  });
});
