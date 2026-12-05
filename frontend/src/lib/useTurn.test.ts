import { expect, test } from "vitest";
import type { Outlook, TurnState } from "@/types";
import { endOf, LiveText, waitingLine } from "./useTurn";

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

const glance = { way: { name: "Immersive" } } as unknown as Outlook["current"];
const spent = { total: 0.0021, currency: "USD", calls: 1, unpriced_calls: 0, free: false };
const ended = { running: false, outcome: null, revision: 4, glance, spent } satisfies TurnState;

test("a turn seen from start to end hands the page what its end carries", () => {
  expect(endOf(ended, true)).toEqual({ glance, spent });
});

test("a turn found over, as the page opens or its answer lost, hands nothing: the page reads", () => {
  expect(endOf(ended, false)).toEqual({ glance: null, spent: null });
  // A server that carries nothing at its end, as the browser edition.
  expect(endOf({ running: false, outcome: null, revision: 4 }, true)).toEqual({ glance: null, spent: null });
});
