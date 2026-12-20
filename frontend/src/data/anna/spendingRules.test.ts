import { afterEach, describe, expect, test, vi } from "vitest";
import type { SpendingDetailOfCard, SpendingDetailOfModel, SpendingDetailOfUse } from "@/types";
import {
  claimOf, clearOf, csvOf, dayOf, detailOf, forgetOf, periodOf, sinceOf, staleOf, summaryOf, totalOf, type Things,
} from "./spendingRules";
import { ENERGY, type Line } from "./spendLines";

// What the recorded cases (cases.test.ts) cannot say: what a server has no word for, and what its
// exact amounts do not show.

const DAY = "2026-11-25";
const EVER = { at: "2026-01-01T00:00:00.000+00:00", day: "2026-01-01" };
const NONE: Things = { characters: new Map(), conversations: new Map(), models: new Map() };

let made = 0;
const line = (some: Partial<Line> = {}): Line => ({
  id: `call-${++made}`, started_at: `${DAY}T10:00:00.000+00:00`, server_at: null, ended_at: null, day: DAY, purpose: "reply", attempt: 0,
  outcome: "whole", conversation_id: "convo-1", conversation_title: "At the inn", card_id: "card-1", card_name: "Serana", card_kind: "character",
  job_id: null, message_id: null, variant: null, model_id: "model-1", model_name: "Aurore", model_asked: "model-1", model_served: null,
  tokens_in: 1_000, tokens_out: 100, tokens_reasoning: null, tokens_source: "server", price_in: 129, price_out: 405, price_source: "read",
  cost: 0.25, cost_source: "computed", currency: ENERGY, cut: false, usage_raw: null, ...some,
});
const summary = (lines: Line[], first = DAY, last = DAY) => summaryOf(lines, NONE, periodOf(first, last, EVER), null);
const THERE: Things = { ...NONE, models: new Map([["model-1", { name: "Aurore", service_name: "Anna", model: null }]]) };
const ofModel = (lines: Line[], things = THERE) => detailOf(lines, things, "model", "model-1", periodOf(DAY, DAY, EVER)) as SpendingDetailOfModel;

const zoneBefore = process.env.TZ;
afterEach(() => {
  if (zoneBefore === undefined) delete process.env.TZ;
  else process.env.TZ = zoneBefore;
});

describe("a day", () => {
  test("a line is of the day its device was on, wherever it is read", () => {
    // Half past eleven at night in Paris, half past seven the next morning in Tokyo, where it was made.
    const late = line({ started_at: "2026-11-24T22:30:00.000+00:00", day: "2026-11-25" });
    expect(dayOf(late.started_at, "Europe/Paris")).toBe("2026-11-24");
    expect(summary([late], "2026-11-24").series.points).toEqual([["2026-11-24", 0, 0, 0], ["2026-11-25", 0.25, 0, 0]]);
    expect([summary([late], "2026-11-24", "2026-11-24").calls, summary([late]).calls]).toEqual([0, 1]);
    expect(totalOf([late], { days: 30, today: "2026-12-24" }).calls).toBe(1);
    expect(totalOf([late], { days: 30, today: "2026-12-25" }).calls).toBe(0);
  });

  test("the period of 'since the start' begins on the day counting began", () => {
    const since = sinceOf([line({ started_at: "2026-11-20T23:30:00.000+00:00" })], "2026-11-23T10:00:00.000+00:00", "2026-11-25T20:00:00.000+00:00", "Europe/Paris");
    expect(since).toEqual({ at: "2026-11-20T23:30:00.000+00:00", day: "2026-11-21" });
    expect(periodOf(null, DAY, since)).toMatchObject({ covers: ["2026-11-21", DAY], days: 5, previous: null });
  });

  test.each([[""], ["Etc/Unknown"], ["Mars/Base"]])("a zone no calendar knows, %j, gives the day of the device's own clock", (zone) => {
    process.env.TZ = "America/Los_Angeles";
    expect(dayOf("2026-11-25T07:59:59.999+00:00", zone)).toBe("2026-11-24");
    expect(dayOf("2026-11-25T08:00:00.000+00:00", zone)).toBe("2026-11-25");
  });
});

describe("a line of a list", () => {
  test("the name of a thing that is gone is the one its latest call copied, in whatever order they are read", () => {
    const old = line({ started_at: `${DAY}T08:00:00.000+00:00`, conversation_title: "Before", card_name: "Old", card_kind: "scenario", model_name: "First" });
    const recent = line({ started_at: `${DAY}T09:00:00.000+00:00`, conversation_title: "After", card_name: "New", model_name: "Second" });
    for (const lines of [[old, recent], [recent, old]]) {
      const { cards, conversations, models } = summary(lines);
      expect(cards[0].slice(0, 3)).toEqual(["card-1", "New", "character"]);
      expect(conversations[0].slice(0, 3)).toEqual(["convo-1", "After", "New"]);
      expect(models[0][1]).toBe("Second");
      expect(summary(lines.map((each) => ({ ...each, cost: 0 }))).free[0][1]).toBe("Second");
    }
  });

  test("the models come by all each cost, not by its latest call", () => {
    const { models } = summary([
      line({ model_id: "dear", cost: 8, started_at: `${DAY}T08:00:00.000+00:00` }), line({ model_id: "dear", cost: 0.25 }),
      line({ model_id: "cheap", cost: 0.5 }),
    ]);
    expect(models.map(([id, , , cost]) => [id, cost])).toEqual([["dear", 8.25], ["cheap", 0.5]]);
  });

  test("lines are ranked by what was spent, not by what is shown of it", () => {
    // Both are 0.250001 once rounded: the dearer one comes first, though called less.
    const less = { conversation_id: "less", card_id: "less", model_id: "less", purpose: "pen" as const };
    const more = { conversation_id: "more", card_id: "more", model_id: "more" };
    const got = summary([line({ ...less, cost: 0.1250003 }), line({ ...less, cost: 0.1250003 }), line({ ...more, cost: 0.2500009 })]);
    for (const list of [got.conversations, got.cards, got.models]) expect(list.map(([id]) => id)).toEqual(["more", "less"]);
    expect(got.uses.map(([use, cost]) => [use, cost])).toEqual([["reply", 0.250001], ["pen", 0.250001]]);
  });

  test("lines that cost the same keep their places in whatever order their calls are read", () => {
    // Added up one way three tenths, two and one are 0.6, and the other way its last bit more.
    const read = [0.1, 0.2, 0.3].map((cost, n) => line({ cost, conversation_id: "a", card_id: "a", model_id: "a", purpose: "pen", started_at: `${DAY}T1${n}:00:00.000+00:00` }));
    const other = [0.3, 0.2, 0.1].map((cost) => line({ cost, conversation_id: "b", card_id: "b", model_id: "b", started_at: `${DAY}T10:00:00.000+00:00` }));
    for (const lines of [[...read, ...other], [...other, ...read].reverse()]) {
      const got = summary(lines);
      // The latest first, or, of the uses, the first by its name.
      for (const list of [got.conversations, got.cards, got.models]) expect(list.map(([id]) => id)).toEqual(["a", "b"]);
      expect(got.uses.map(([use, cost]) => [use, cost])).toEqual([["pen", 0.6], ["reply", 0.6]]);
    }
  });

  test("models alike in all come by their id, paid for or free", () => {
    const ids = ["b", "\u{1F600}", "\uFF5E", "a", "ab"];
    const { models, free } = summary(ids.flatMap((model_id) => [line({ model_id }), line({ model_id, cost: 0 })]));
    for (const list of [models, free]) expect(list.map(([id]) => id)).toEqual(["a", "ab", "b", "\uFF5E", "\u{1F600}"]);
  });

  test("a list is cut at its 50 dearest", () => {
    const lines = Array.from({ length: 60 }, (_, n) => line({ conversation_id: `c-${n}`, card_id: `c-${n}`, cost: n + 1 }));
    const got = summary(lines);
    for (const [list, rest] of [[got.conversations, got.conversations_rest], [got.cards, got.cards_rest]] as const) {
      expect([list.length, list[0][0], list[49][0], rest]).toEqual([50, "c-59", "c-10", [10, 55, 10, 0]]);
    }
  });
});

describe("a line opened", () => {
  test("every reply a model served counts toward its measured figure, whatever was asked for", () => {
    const replies = Array.from({ length: 20 }, (_, n) => line({ model_asked: n % 2 ? "maker/other" : "model-1", model_served: "model-1" }));
    expect(ofModel(replies).per100).toEqual({ cost: 25, n: 20, typed: false });
    expect(ofModel(replies.slice(1)).per100).toBeNull();
  });

  test("a model with no price has none to be typed", () => {
    expect(ofModel([line({ cost: null, cost_source: "none", price_in: null, price_out: null, price_source: null })])).toMatchObject({ unpriced_calls: 1, priceable: false });
  });

  test("the models of a line come by all each cost, not by its latest call", () => {
    const { models } = detailOf([
      line({ model_id: "dear", cost: 8, started_at: `${DAY}T08:00:00.000+00:00` }), line({ model_id: "dear", cost: 0.25 }),
      line({ model_id: "cheap", cost: 0.5 }),
    ], NONE, "use", "reply", periodOf(DAY, DAY, EVER)) as SpendingDetailOfUse;
    expect(models.map(([id, , cost]) => [id, cost])).toEqual([["dear", 8.25], ["cheap", 0.5]]);
  });

  test("its list is cut at its 12 dearest", () => {
    const lines = Array.from({ length: 15 }, (_, n) => line({ conversation_id: `c-${n}`, card_id: `c-${n}`, cost: n + 1 }));
    const { cards, cards_rest } = ofModel(lines);
    expect([cards.length, cards[0][0], cards[11][0], cards_rest]).toEqual([12, "c-14", "c-3", [3, 6, 3, 0]]);
    const hers = detailOf(lines.map((each) => ({ ...each, card_id: "card-1" })), NONE, "card", "card-1", periodOf(DAY, DAY, EVER)) as SpendingDetailOfCard;
    expect([hers.conversations.length, hers.conversations_rest]).toEqual([12, [3, 6, 3, 0]]);
  });

  test("the name of a thing that is gone is the one its latest call copied, in whatever order they are read", () => {
    const old = line({ started_at: `${DAY}T08:00:00.000+00:00`, conversation_title: "Before", card_name: "Old", card_kind: "scenario", model_name: "First" });
    const recent = line({ started_at: `${DAY}T09:00:00.000+00:00`, conversation_title: "After", card_name: "New", model_name: "Second" });
    const open = (lines: Line[], cut: "model" | "card" | "conversation", key: string) => detailOf(lines, NONE, cut, key, periodOf(DAY, DAY, EVER));
    for (const lines of [[old, recent], [recent, old]]) {
      expect(open(lines, "model", "model-1")).toMatchObject({ name: "Second", deleted: true });
      expect(open(lines, "card", "card-1")).toMatchObject({ name: "New", kind: "character", models: [["model-1", "Second", 0.5, 2, 0, false]] });
      expect(open(lines, "conversation", "convo-1")).toMatchObject({ title: "After", card_name: "New" });
    }
  });
});

describe("a call left running", () => {
  const HOUR = 3_600_000;
  // The host writes its time with no zone, and here its clock is two hours behind the device's.
  const running = line({ outcome: "running", server_at: `${DAY}T08:00:00.354102`, ended_at: null, tokens_out: 0, cost: null, cost_source: "none" });
  const began = Date.UTC(2026, 10, 25, 8, 0, 0, 354);
  const device = Date.parse(running.started_at);

  test("is old by the host's time, whatever the device's clock says", () => {
    for (const clock of [device - 24 * HOUR, device, device + 24 * HOUR]) {
      expect(staleOf(running, began + HOUR - 1, clock)).toBe(running);
      expect(staleOf(running, began + HOUR, clock)).toMatchObject({ outcome: "stopped", ended_at: running.started_at, cost: 0.129, cost_source: "computed" });
    }
  });

  test("is not called old while the host's time is not known", () => {
    expect(staleOf(running, null, device + 24 * HOUR)).toBe(running);
  });

  test("is old by the device's clock when the host's time was not told as it began", () => {
    const untold = { ...running, server_at: null };
    expect(staleOf(untold, began + 24 * HOUR, device + HOUR - 1)).toBe(untold);
    expect(staleOf(untold, null, device + HOUR).outcome).toBe("stopped");
  });

  test("is counted, opened, exported and cleared once it is old", () => {
    const old = staleOf({ ...running, price_in: 250 }, began + HOUR, device);
    expect(summary([old])).toMatchObject({ calls: 1, total: 0.25, sources: { estimated: 0.25 } });
    expect(ofModel([old]).calls).toBe(1);
    expect(csvOf([old], null, null)).toContain(",stopped,");
    expect(clearOf([old], null).gone.calls).toBe(1);
  });
});

/** The times a file gives these instants in a zone. */
const timesIn = (zone: string, instants: string[]) =>
  csvOf(instants.map((started_at) => line({ started_at })), null, null, { zone, comma: false }).split("\r\n").slice(1, -1).map((row) => row.split(",")[1]);

test("the times of a file are those of the zone's calendar, through each change of its clocks", () => {
  // Their changes: at an hour, by half an hour, at a minute past midnight, and over a day that never was.
  for (const [zone, change] of [
    ["Europe/Paris", "2026-10-25T01:00Z"], ["America/New_York", "2026-03-08T07:00Z"], ["Australia/Lord_Howe", "2026-10-03T15:30Z"],
    ["America/St_Johns", "2011-03-13T03:31Z"], ["Pacific/Apia", "2011-12-30T10:00Z"], ["Asia/Kathmandu", "2026-06-01T00:00Z"],
  ]) {
    const instants = Array.from({ length: 400 }, (_, n) => new Date(Date.parse(change) + (n - 200) * 577_357).toISOString().replace("Z", "+00:00"));
    // This language writes a time as a sheet reads it.
    const calendar = new Intl.DateTimeFormat("sv-SE", { timeZone: zone, dateStyle: "short", timeStyle: "medium" });
    expect(timesIn(zone, instants)).toEqual(instants.map((instant) => calendar.format(new Date(instant))));
  }
});

test("a file asks the calendar twice for a day at most, however many calls it has, but on the day the clocks change", () => {
  const asked = vi.spyOn(Intl.DateTimeFormat.prototype, "formatToParts");
  timesIn("Europe/Rome", Array.from({ length: 1_000 }, (_, n) => new Date(Date.UTC(2026, 10, 2, 0, n * 4)).toISOString().replace("Z", "+00:00")));
  // Two days, and the morning of a third.
  expect(asked.mock.calls.length).toBeLessThanOrEqual(6);
  asked.mockRestore();
});

test("the times of a file are the device's own when no calendar knows its zone", () => {
  process.env.TZ = "America/Los_Angeles";
  expect(csvOf([line()], null, null, { zone: "Etc/Unknown", comma: false })).toContain(`,${DAY} 02:00:00,`);
});

test("what forgets, claims, clears or reads old leaves the lines it was given as they are", () => {
  const given = [line({ outcome: "running" }), line({ purpose: "card", card_id: null, card_name: null, job_id: "job-1" })].map((each) => Object.freeze(each));
  const lines = Object.freeze(given);
  const before = structuredClone(lines);
  forgetOf(lines, NONE, "conversation", "convo-1");
  claimOf(lines, ["job-1"], "card-9", "Mira", "character");
  clearOf(lines, null);
  staleOf(lines[0], null, Date.parse("2027-01-01T00:00:00.000+00:00"));
  csvOf(lines, null, null);
  expect(lines).toEqual(before);
});

test("every amount is in Energy", () => {
  expect(summary([line()])).toMatchObject({ currency: "energy", total: 0.25 });
  expect(totalOf([line()], { days: "all", today: DAY })).toMatchObject({ currency: "energy", total: 0.25 });
});
