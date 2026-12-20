import { describe, expect, test } from "vitest";
import {
  ceilingTokens, closedWindowSpeaksOf, closeOpenAction, cutAiId, cutAtCeilingOf, describeCeiling, describeCut, isCutAtCeiling,
  isCutForRepeat, isCutShort, thoughtUnderCeilingOf, unansweredMarks, whyUnanswered,
} from "./cutShort";
import { translate } from "@/i18n/translate";
import type { TurnFailure } from "@/types";

test("the version on screen is one the server says was cut short", () => {
  expect(isCutShort({ meta: { interrupted: [1] }, active_index: 1 })).toBe(true);
  expect(isCutShort({ meta: { interrupted: [0, 2] }, active_index: 2 })).toBe(true);
});

test("another version was, or none", () => {
  expect(isCutShort({ meta: { interrupted: [1] }, active_index: 0 })).toBe(false);
  expect(isCutShort({ meta: { interrupted: [] }, active_index: 0 })).toBe(false);
  expect(isCutShort({ meta: {}, active_index: 0 })).toBe(false);
});

test("what is not a list is no mark", () => {
  expect(isCutShort({ meta: { interrupted: false }, active_index: 0 })).toBe(false);
  expect(isCutShort({ meta: { interrupted: "yes" }, active_index: 0 })).toBe(false);
});

const t = (key: string, vars?: Record<string, string | number>) =>
  vars ? `${key} ${JSON.stringify(vars)}` : key;

test.each([[true], [-1], ["x"], [[]], [[null]], [{}], [null]])("a mark that is %j says nothing of any version", (held) => {
  const message = { meta: { interrupted: held, ceiling: held, cut: held, repeated: held }, active_index: 0 };
  expect([isCutShort(message), isCutAtCeiling(message), isCutForRepeat(message)]).toEqual([false, false, false]);
  expect([ceilingTokens(message), cutAiId(message), describeCut(message, t)]).toEqual([null, null, null]);
  // Nor one whose version has it in place of its own mark.
  const within = { meta: { ceiling: { "0": held }, cut: { "0": held }, repeated: { "0": held } }, active_index: 0 };
  expect([ceilingTokens(within), cutAiId(within)]).toEqual([null, null]);
  expect(isCutForRepeat(within)).toBe(held !== null && typeof held === "object" && !Array.isArray(held));
});

describe("why the last message has no reply", () => {
  const why = (unanswered: unknown, role: "user" | "assistant" = "user") => whyUnanswered({ role, meta: { unanswered } });
  test("is the failure it says, when it says one", () => {
    const failure = { kind: "model_empty", message: "Nothing.", reason: "stop" };
    expect(why(failure)).toEqual(failure);
    expect(why({ kind: "branch_end" })).toEqual({ kind: "branch_end", message: "" });
    // Words that are no text are never drawn.
    expect(why({ kind: "model_error", message: { a: 1 } })).toEqual({ kind: "model_error", message: "" });
  });
  test("is not known, when what it says is no failure", () => {
    for (const held of [true, -1, "x", [], [null], {}, { kind: 3 }]) expect(why(held), JSON.stringify(held)).toBe(true);
  });
  test("is nothing, when it waits for none", () => {
    for (const held of [undefined, null, false]) expect(why(held)).toBeNull();
    expect(why(true, "assistant")).toBeNull();
    expect(whyUnanswered(undefined)).toBeNull();
  });
});

test("a version the connection's max tokens cut says so, with the number when it is known", () => {
  expect(describeCeiling({ meta: { ceiling: { "1": 1024 } }, active_index: 1 }, t))
    .toBe('chat.message.cutAtCeiling {"tokens":1024}');
  expect(describeCeiling({ meta: { ceiling: { "0": null } }, active_index: 0 }, t))
    .toBe("chat.message.cutAtCeilingUnset");
});

test("another version was cut by it, or none, or one that was stopped", () => {
  expect(describeCeiling({ meta: { ceiling: { "1": 1024 } }, active_index: 0 }, t)).toBeNull();
  expect(describeCeiling({ meta: {}, active_index: 0 }, t)).toBeNull();
  expect(describeCeiling({ meta: { interrupted: [0] }, active_index: 0 }, t)).toBeNull();
  expect(describeCeiling({ meta: { ceiling: [0] }, active_index: 0 }, t)).toBeNull();
  expect(describeCeiling({ meta: { ceiling: { "0": "many" } }, active_index: 0 }, t))
    .toBe("chat.message.cutAtCeilingUnset");
});

test.each(["en", "fr", "de", "es"] as const)("in %s, the line names the number", (locale) => {
  const line = describeCeiling({ meta: { ceiling: { "0": 4096 } }, active_index: 0 },
    (k, vars) => translate(locale, k, vars))!;
  expect(line).toMatch(/4[\s.,  ]?096/);
  expect(line).not.toContain("chat.message");
  const unset = describeCeiling({ meta: { ceiling: { "0": null } }, active_index: 0 },
    (k, vars) => translate(locale, k, vars))!;
  expect(unset).not.toContain("chat.message");
});

test("whether the version on screen was cut by the max tokens, for a reply that is no longer the last", () => {
  expect(isCutAtCeiling({ meta: { ceiling: { "1": 1024 } }, active_index: 1 })).toBe(true);
  expect(isCutAtCeiling({ meta: { ceiling: { "0": null } }, active_index: 0 })).toBe(true);
  expect(isCutAtCeiling({ meta: { ceiling: { "1": 1024 } }, active_index: 0 })).toBe(false);
  expect(isCutAtCeiling({ meta: { interrupted: [0] }, active_index: 0 })).toBe(false);
  expect(isCutAtCeiling({ meta: { ceiling: [0] }, active_index: 0 })).toBe(false);
});

test.each(["en", "fr", "de", "es"] as const)("in %s, an older cut reply has a short mark of its own", (locale) => {
  const mark = translate(locale, "chat.message.cutAtCeilingShort");
  expect(mark).not.toContain("chat.message");
  expect(mark).not.toBe(translate(locale, "chat.message.interrupted"));
});

test("the figure a version was cut at, when the line has one", () => {
  expect(ceilingTokens({ meta: { ceiling: { "1": 1024 } }, active_index: 1 })).toBe(1024);
  expect(ceilingTokens({ meta: { ceiling: { "0": null } }, active_index: 0 })).toBeNull();
  expect(ceilingTokens({ meta: { ceiling: { "0": "many" } }, active_index: 0 })).toBeNull();
  expect(ceilingTokens({ meta: { ceiling: { "1": 1024 } }, active_index: 0 })).toBeNull();
  expect(ceilingTokens({ meta: {}, active_index: 0 })).toBeNull();
});

/** The last reply's line under it, with the cause the server stored beside the mark. */
const cutBy = (cause: Record<string, unknown>, ceiling: number | null = null) =>
  ({ meta: { ceiling: { "0": ceiling }, cut: { "0": cause } }, active_index: 0 });

test("a reply cut at the ceiling its ai keeps says the figure, and offers to continue or to let Evermind set it", () => {
  expect(describeCut(cutBy({ mode: "fixed", length: "medium", thought: false }, 1024), t)).toEqual({
    text: 'chat.message.cutAtCeiling {"tokens":1024}', actions: ["extend", "letEvermind"],
  });
  // Its thinking took the room under that figure, which the line already says: a reply written
  // again with the ceiling lifted is what helps, in one touch.
  expect(describeCut(cutBy({ mode: "fixed", length: "medium", thought: true }, 1024), t)).toEqual({
    text: 'chat.message.cutAtCeiling {"tokens":1024}', actions: ["extend", "letEvermindRetry"],
  });
});

test.each(["short", "medium", "long"] as const)("a reply that filled the room kept for a %s reply says so", (length) => {
  const said = describeCut(cutBy({ mode: "auto", length, thought: false }), t);
  expect(said).toEqual({
    text: `chat.message.cutRoom.${length}`,
    // Already long: nothing longer to ask for here.
    actions: length === "long" ? ["extend"] : ["extend", "longHere"],
  });
});

test("a reply whose thinking took the room says so, and offers to try again", () => {
  for (const mode of ["auto", "unsent"]) {
    expect(describeCut(cutBy({ mode, length: "short", thought: true }), t))
      .toEqual({ text: "chat.message.cutThought", actions: ["extend", "retry"] });
  }
});

test("a reply cut where its ai sends no ceiling says the server's most, and offers to continue", () => {
  expect(describeCut(cutBy({ mode: "unsent", length: "long", thought: false }), t))
    .toEqual({ text: "chat.message.cutAtCeilingUnset", actions: ["extend"] });
});

test("a reply with no cause stored says what it says today, the lift offered for a figure alone", () => {
  expect(describeCut({ meta: { ceiling: { "0": 1024 } }, active_index: 0 }, t))
    .toEqual({ text: 'chat.message.cutAtCeiling {"tokens":1024}', actions: ["letEvermind"] });
  expect(describeCut({ meta: { ceiling: { "0": null } }, active_index: 0 }, t))
    .toEqual({ text: "chat.message.cutAtCeilingUnset", actions: [] });
  // Another version's cause, or one this page cannot read, is no cause of this one.
  expect(describeCut({ meta: { ceiling: { "1": null }, cut: { "0": { mode: "auto", length: "short", thought: false } } }, active_index: 1 }, t))
    .toEqual({ text: "chat.message.cutAtCeilingUnset", actions: [] });
  expect(describeCut({ meta: { ceiling: { "0": null }, cut: { "0": { mode: "later", length: "short" } } }, active_index: 0 }, t))
    .toEqual({ text: "chat.message.cutAtCeilingUnset", actions: [] });
  expect(describeCut({ meta: { ceiling: { "0": null }, cut: { "0": { mode: "auto", length: "huge", thought: false } } }, active_index: 0 }, t))
    .toEqual({ text: "chat.message.cutAtCeilingUnset", actions: [] });
});

test("a version nothing cut has no line", () => {
  expect(describeCut({ meta: {}, active_index: 0 }, t)).toBeNull();
  expect(describeCut({ meta: { interrupted: [0] }, active_index: 0 }, t)).toBeNull();
  expect(describeCut({ meta: { ceiling: { "1": 1024 }, cut: { "1": { mode: "fixed", length: "short", thought: false } } }, active_index: 0 }, t)).toBeNull();
});

test.each(["en", "fr", "de", "es"] as const)("in %s, each cause has its words", (locale) => {
  const tr = (k: string, vars?: Record<string, string | number>) => translate(locale, k, vars);
  const causes = [
    { mode: "auto", length: "short", thought: false }, { mode: "auto", length: "medium", thought: false },
    { mode: "auto", length: "long", thought: false }, { mode: "auto", length: "short", thought: true },
  ];
  const lines = causes.map((cause) => describeCut(cutBy(cause), tr)!.text);
  for (const line of lines) expect(line).not.toContain("chat.message");
  expect(new Set(lines).size).toBe(lines.length);
  for (const key of ["extend", "retry", "longHere", "longHereDone"]) {
    expect(tr(`chat.message.${key}`)).not.toContain("chat.message");
  }
});

describe("a reply that repeats itself", () => {
  const stopped = (index: string, active: number, more: Record<string, unknown> = {}) =>
    ({ meta: { repeated: { [index]: { model_id: "a", sent: "She waits." } }, ...more }, active_index: active });

  test("was stopped for it when the server marks the version on screen", () => {
    expect(isCutForRepeat(stopped("1", 1))).toBe(true);
    expect(isCutForRepeat(stopped("1", 0))).toBe(false);
    expect(isCutForRepeat({ meta: {}, active_index: 0 })).toBe(false);
    expect(isCutForRepeat({ meta: { repeated: [0] }, active_index: 0 })).toBe(false);
    expect(isCutForRepeat({ meta: { ceiling: { "0": 1024 } }, active_index: 0 })).toBe(false);
  });

  test("stopped for it, says so and offers to write it again, never to continue it", () => {
    expect(describeCut(stopped("0", 0), t)).toEqual({ text: "chat.message.cutRepeat", actions: ["retry"] });
    // Another version was stopped: this one says nothing.
    expect(describeCut(stopped("1", 0), t)).toBeNull();
  });

  test("cut at its ceiling, says its words repeat, never that it was stopped, and offers to write it again", () => {
    // Nothing stopped it: the whole loop ran up to the ceiling and is on screen.
    const cut = cutBy({ mode: "fixed", length: "medium", thought: false }, 1024);
    expect(describeCut(cut, t, true)).toEqual({ text: "chat.message.repeats", actions: ["retry"] });
    // Cut before the cause was stored beside the mark, or where no ceiling was sent: the same.
    expect(describeCut({ meta: { ceiling: { "0": 1024 } }, active_index: 0 }, t, true))
      .toEqual({ text: "chat.message.repeats", actions: ["retry"] });
    expect(describeCut({ meta: { ceiling: { "0": null } }, active_index: 0 }, t, true))
      .toEqual({ text: "chat.message.repeats", actions: ["retry"] });
    expect(describeCut(cut, t, false)!.actions).toContain("extend");
    // Whole, it has no line: only Continue goes, which the page takes away.
    expect(describeCut({ meta: {}, active_index: 0 }, t, true)).toBeNull();
  });

  test("stopped for it and marked at its ceiling too, says it was stopped", () => {
    expect(describeCut(stopped("0", 0, { ceiling: { "0": 1024 } }), t, true))
      .toEqual({ text: "chat.message.cutRepeat", actions: ["retry"] });
  });

  test.each(["en", "fr", "de", "es"] as const)("in %s, has its words, a short mark of its own", (locale) => {
    const tr = (k: string) => translate(locale, k);
    expect(tr("chat.message.cutRepeat")).not.toContain("chat.message");
    const mark = tr("chat.message.cutRepeatShort");
    expect(mark).not.toContain("chat.message");
    expect(new Set([mark, tr("chat.message.cutAtCeilingShort"), tr("chat.message.interrupted")]).size).toBe(3);
  });

  test.each(["en", "fr", "de", "es"] as const)("in %s, one that ran to its ceiling has words of its own", (locale) => {
    const tr = (k: string) => translate(locale, k);
    const line = tr("chat.message.repeats");
    expect(line).not.toContain("chat.message");
    expect(line).not.toBe(tr("chat.message.cutRepeat"));
  });

  test("one that ran to its ceiling says that its words repeat and what helps, not that it was stopped", () => {
    expect(translate("en", "chat.message.repeats"))
      .toBe("This reply repeats itself: better to write it again than to continue it.");
    expect(translate("fr", "chat.message.repeats"))
      .toBe("Cette réponse se répète : mieux vaut la réécrire que la prolonger.");
  });
});

test("the ceiling that can be lifted is the one that cut the version on screen", () => {
  const fixed = (id: string, tokens: number) => ({ id, reply_cap: { mode: "fixed", tokens } });
  const cut = { ceiling: { "0": 300, "1": 300 }, cut: { "0": { mode: "fixed", length: "medium", thought: false, model_id: "a" } } };
  expect(cutAiId({ meta: cut, active_index: 0 })).toBe("a");
  expect(cutAtCeilingOf({ meta: cut, active_index: 0 }, fixed("a", 300))).toBe(true);
  // Another AI answers now, with a ceiling of its own.
  expect(cutAtCeilingOf({ meta: cut, active_index: 0 }, fixed("b", 300))).toBe(false);
  // The same AI, whose ceiling changed since, or was lifted.
  expect(cutAtCeilingOf({ meta: cut, active_index: 0 }, fixed("a", 800))).toBe(false);
  expect(cutAtCeilingOf({ meta: cut, active_index: 0 }, { id: "a", reply_cap: { mode: "auto", tokens: null } })).toBe(false);
  // A cut stored before it named its AI: judged on the ceiling alone.
  expect(cutAiId({ meta: cut, active_index: 1 })).toBe(null);
  expect(cutAtCeilingOf({ meta: cut, active_index: 1 }, fixed("b", 300))).toBe(true);
  // Cut where no ceiling was sent: nothing of the AI's to lift.
  expect(cutAtCeilingOf({ meta: { ceiling: { "0": null } }, active_index: 0 }, fixed("a", 300))).toBe(false);
});

test("a closed window's end speaks of the newest reply cut short, or of the message it left as it was", () => {
  const cut = { id: "m2", meta: { interrupted: [0] }, active_index: 0 };
  const whole = { id: "m2", meta: {}, active_index: 0 };
  expect(closedWindowSpeaksOf(undefined, cut)).toBe(true);
  // The person's message with no reply, or the reply no new version nor more was written of.
  expect(closedWindowSpeaksOf("m2", whole)).toBe(true);
  // Taken away since, or another version on screen: it says nothing of what is shown.
  expect(closedWindowSpeaksOf(undefined, whole)).toBe(false);
  expect(closedWindowSpeaksOf(undefined, { ...cut, active_index: 1 })).toBe(false);
  expect(closedWindowSpeaksOf("m4", whole)).toBe(false);
  expect(closedWindowSpeaksOf("m4", cut)).toBe(false);
  expect(closedWindowSpeaksOf("m2", undefined)).toBe(false);
});

describe("a reply that only thought", () => {
  const fixed = (id: string, tokens: number) => ({ id, reply_cap: { mode: "fixed", tokens } });
  const thought = (ceiling: TurnFailure["ceiling"]) =>
    ({ kind: "model_only_thought", message: "The model only thought.", ...(ceiling ? { ceiling } : {}) });

  test("was under the ceiling the ai answering keeps by hand, at the same figure", () => {
    const under = thought({ mode: "fixed", tokens: 400, model_id: "a" });
    expect(thoughtUnderCeilingOf(under, fixed("a", 400))).toBe(true);
    // Another AI answers now, or this one's ceiling changed or was lifted since.
    expect(thoughtUnderCeilingOf(under, fixed("b", 400))).toBe(false);
    expect(thoughtUnderCeilingOf(under, fixed("a", 600))).toBe(false);
    expect(thoughtUnderCeilingOf(under, { id: "a", reply_cap: { mode: "auto", tokens: null } })).toBe(false);
  });

  test("was not under one set by hand when Evermind set it, none was sent, or the server did not say", () => {
    expect(thoughtUnderCeilingOf(thought({ mode: "auto", tokens: 400, model_id: "a" }), fixed("a", 400))).toBe(false);
    expect(thoughtUnderCeilingOf(thought({ mode: "unsent", tokens: null, model_id: "a" }), fixed("a", 400))).toBe(false);
    expect(thoughtUnderCeilingOf(thought(undefined), fixed("a", 400))).toBe(false);
    expect(thoughtUnderCeilingOf({ kind: "model_withheld", message: "", ceiling: { mode: "fixed", tokens: 400, model_id: "a" } }, fixed("a", 400)))
      .toBe(false);
  });
});

describe("a message of the person's left without its reply", () => {
  const message = (id: string, role: "user" | "assistant", unanswered?: unknown) =>
    ({ id, role, meta: unanswered === undefined ? {} : { unanswered } });

  test("is marked while another of theirs follows it and no reply does", () => {
    const failed = { kind: "model_only_thought", message: "" };
    expect(unansweredMarks([message("r", "assistant"), message("a", "user", failed), message("b", "user", true)]))
      .toEqual(new Set(["a"]));
  });

  test("is not once a reply follows, nor the last, which the note under the story speaks for", () => {
    expect(unansweredMarks([message("a", "user", true), message("b", "user"), message("r", "assistant")]))
      .toEqual(new Set());
    expect(unansweredMarks([message("r", "assistant"), message("a", "user", true)])).toEqual(new Set());
    expect(unansweredMarks([message("a", "user"), message("b", "user")])).toEqual(new Set());
  });
});

describe("an action left open where a reply was cut", () => {
  test("is closed in its last paragraph, after the spaces at its end", () => {
    expect(closeOpenAction("She sits.\n\n*She turns to the door ")).toBe("She sits.\n\n*She turns to the door*");
    expect(closeOpenAction("*She nods.* And then *she turns\n")).toBe("*She nods.* And then *she turns*");
    // A single line break is still the same paragraph.
    expect(closeOpenAction("*She turns\nto the door")).toBe("*She turns\nto the door*");
  });

  test("an action opened with no word after it yet is dropped, not doubled", () => {
    expect(closeOpenAction("She sits. *")).toBe("She sits.");
    expect(closeOpenAction("She sits. * ")).toBe("She sits.");
    expect(closeOpenAction("*")).toBe("");
    expect(closeOpenAction("She sits.\n\n***")).toBe("She sits.");
    // Bold opened alone inside an action: the action before it is still open and is closed.
    expect(closeOpenAction("*She turns **")).toBe("*She turns*");
  });

  test("bold left open inside an open action is closed with it", () => {
    expect(closeOpenAction("*She turns **slow")).toBe("*She turns **slow***");
    expect(closeOpenAction("**Bold *she")).toBe("**Bold *she***");
    expect(closeOpenAction("*She **nods** and turns")).toBe("*She **nods** and turns*");
  });

  test("an action closed, bold, or opened in an earlier paragraph is left alone", () => {
    expect(closeOpenAction("*She nods.* Fine.")).toBe("*She nods.* Fine.");
    expect(closeOpenAction("*She nods.* **Fine**, she says")).toBe("*She nods.* **Fine**, she says");
    expect(closeOpenAction("*She turns\n\nto the door")).toBe("*She turns\n\nto the door");
    expect(closeOpenAction("A star \\* is no action")).toBe("A star \\* is no action");
  });

  test("a text with nothing open stays as it is, spaces at its end and all", () => {
    expect(closeOpenAction("")).toBe("");
    expect(closeOpenAction("*She nods.*  \n")).toBe("*She nods.*  \n");
  });
});
