import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { translate } from "@/i18n/translate";
import {
  amountText, daysOf, decimalOfDevice, duringText, keepPeriod, keptByThePage, keptPeriod, localDate, measuredText, moneyText, pagesOf, rangeOf,
  servicesOf, spendingShown, zoneOfDevice,
} from "./spending";
import { per100 } from "./money";
import { dayMonth } from "./utils";
import { ENERGY } from "@/data/anna/spendLines";
import { data as http } from "@/data/http";

// Every day here is a day in Paris, set before anything reads a date: the clocks go back there on
// 25 October 2026, and a call at 23:30 is the next day in UTC.
const zoneBefore = vi.hoisted(() => {
  const before = process.env.TZ;
  process.env.TZ = "Europe/Paris";
  return before;
});

const kept = new Map<string, string>();
let broken = false;
vi.mock("@/data", () => ({
  data: {
    device: {
      get: (key: string) => {
        if (broken) throw new Error("storage is not allowed");
        return kept.get(key) ?? null;
      },
      set: (key: string, value: string) => {
        if (broken) throw new Error("storage is not allowed");
        kept.set(key, value);
      },
    },
  },
}));

const en = (key: string, vars?: Record<string, string | number>) => translate("en", key, vars);
const fr = (key: string, vars?: Record<string, string | number>) => translate("fr", key, vars);
// Intl's own space between the figure and the sign.
const NBSP = " ";

/** An afternoon of that day in Paris. */
const day = (year: number, month: number, date: number) => new Date(year, month - 1, date, 15);

afterAll(() => {
  if (zoneBefore === undefined) delete process.env.TZ;
  else process.env.TZ = zoneBefore;
});

describe("periods across a month end, a year end and the clock change", () => {
  test("a period is a range of the device's days, today included", () => {
    expect(rangeOf("month", day(2027, 1, 1))).toEqual({ from: "2027-01-01", to: "2027-01-01" });
    expect(rangeOf("last", day(2027, 1, 1))).toEqual({ from: "2026-12-01", to: "2026-12-31" });
    expect(rangeOf("7", day(2027, 1, 1))).toEqual({ from: "2026-12-26", to: "2027-01-01" });
    expect(rangeOf("month", day(2026, 3, 31))).toEqual({ from: "2026-03-01", to: "2026-03-31" });
    expect(rangeOf("last", day(2026, 3, 31))).toEqual({ from: "2026-02-01", to: "2026-02-28" });
    expect(rangeOf("30", day(2026, 3, 31))).toEqual({ from: "2026-03-02", to: "2026-03-31" });
    expect(rangeOf("7", day(2026, 10, 26))).toEqual({ from: "2026-10-20", to: "2026-10-26" });
    expect(rangeOf("all", day(2026, 10, 26))).toEqual({ to: "2026-10-26" });
  });

  test("a period counts its days, the one the clocks go back included once", () => {
    expect(daysOf(rangeOf("month", day(2027, 1, 1)) as { from: string; to: string })).toBe(1);
    expect(daysOf(rangeOf("month", day(2026, 3, 31)) as { from: string; to: string })).toBe(31);
    expect(daysOf(rangeOf("7", day(2026, 10, 26)) as { from: string; to: string })).toBe(7);
    expect(daysOf(rangeOf("30", day(2026, 11, 10)) as { from: string; to: string })).toBe(30);
    expect(daysOf(rangeOf("last", day(2026, 11, 10)) as { from: string; to: string })).toBe(31);
  });

  test("a moment is the day it is on the device, and the device says its zone", () => {
    expect(localDate(new Date("2026-11-24T23:30:00Z"))).toBe("2026-11-25");
    expect(localDate(new Date("2026-11-24T22:30:00Z"))).toBe("2026-11-24");
    vi.useFakeTimers({ now: new Date("2026-07-01T12:00:00Z") });
    try {
      expect(zoneOfDevice()).toEqual({ tz: "Europe/Paris", tzo: 120 });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the row rule", () => {
  const money = (cost: number, unpriced: number) => ({ cost, unpriced, currency: "USD" });

  test("an amount, the calls it could not price, or neither", () => {
    expect(moneyText(money(0.1, 184), "line", "en", en)).toBe("$0.10 + 184 calls without a price");
    expect(moneyText(money(0, 184), "line", "en", en)).toBe("price not given");
    expect(moneyText(money(0.004, 0), "line", "en", en)).toBe("$0.004");
    expect(moneyText(money(0, 0), "total", "en", en)).toBe("$0");
    expect(moneyText(money(0, 0), "line", "en", en)).toBe("nothing");
    expect(moneyText(money(0.1, 1), "line", "en", en)).toBe("$0.10 + 1 call without a price");
    expect(moneyText(money(0.1, 184), "line", "fr", fr)).toBe(`0,10${NBSP}$ + 184 appels sans prix`);
  });

  test("an amount from ten cents has two decimals, and the sign alone in each language", () => {
    expect(amountText(18.424, "USD", "en", en)).toBe("$18.42");
    expect(amountText(18.424, "USD", "fr", fr)).toBe(`18,42${NBSP}$`);
    expect(amountText(18.424, "USD", "es", en)).toBe(`18,42${NBSP}$`);
    expect(amountText(1234.5, "USD", "en", en)).toBe("$1,234.50");
    expect(amountText(0.1, "USD", "en", en)).toBe("$0.10");
    expect(amountText(0, "USD", "en", en)).toBe("$0");
  });

  test("an amount of Energy is named where no sentence of the page is on Energy, as in the self-hosted edition", () => {
    expect(amountText(1.5, ENERGY, "en", (key) => key)).toBe(`1.50${NBSP}Energy`);
  });

  test("an amount of Energy is written in Energy, never as a currency, by the same figures", () => {
    const said = (cost: number, locale: string, t = en) => amountText(cost, ENERGY, locale, t);
    expect([18.424, 1234.5, 0.1, 0, 0.0324].map((cost) => said(cost, "en")))
      .toEqual(["18.42", "1,234.50", "0.10", "0", "0.032"].map((amount) => `${amount}${NBSP}Energy`));
    expect([0.303354, 0.00004].map((cost) => said(cost, "fr", fr))).toEqual([`0,30${NBSP}Energy`, `moins de 0,0001${NBSP}Energy`]);
    expect(moneyText({ cost: 2, unpriced: 0, currency: ENERGY }, "total", "fr", fr)).toBe(`2,00${NBSP}Energy`);
  });

  test("under ten cents, two significant figures: what a cheap model really cost", () => {
    expect(amountText(0.0042, "USD", "en", en)).toBe("$0.0042");
    expect(amountText(0.0042, "USD", "fr", fr)).toBe(`0,0042${NBSP}$`);
    expect(amountText(0.031, "USD", "fr", fr)).toBe(`0,031${NBSP}$`);
    expect(amountText(0.0324, "USD", "en", en)).toBe("$0.032");
    expect(amountText(0.005, "USD", "en", en)).toBe("$0.005");
    expect(amountText(0.05, "USD", "en", en)).toBe("$0.05");
    // Rounded to two figures, it is ten cents: written as from ten cents.
    expect(amountText(0.0996, "USD", "en", en)).toBe("$0.10");
    expect(amountText(0.0001, "USD", "en", en)).toBe("$0.0001");
  });

  test("under a hundredth of a cent, less than that, in the sentence that says it", () => {
    expect(amountText(0.00004, "USD", "en", en)).toBe("less than $0.0001");
    expect(amountText(0.00004, "USD", "fr", fr)).toBe(`moins de 0,0001${NBSP}$`);
  });

  test("each amount of a period is rounded on its own: its lines and its total part by their roundings alone", () => {
    const text = (cost: number) => amountText(cost, "USD", "en", en);
    const shown = (said: string) => Number(said.replace("$", ""));
    // Half the unit of the last figure written: how far rounding may have moved an amount.
    const half = (said: string) => 0.5 * 10 ** -(said.split(".")[1]?.length ?? 0);
    const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
    // Two conversations, then six more at 0.002: each line to two figures as the total is, the
    // nearest, never a floor nor "less than". Written all to the same decimals they would add up
    // to the figure, but the total would be "$0.0408", three figures, and over ten cents no longer
    // to the cent.
    for (const [lines, said, total] of [
      [[0.0324, 0.0084], ["$0.032", "$0.0084"], "$0.041"],
      [[0.0324, 0.0084, ...Array(6).fill(0.002)], ["$0.032", "$0.0084", ...Array(6).fill("$0.002")], "$0.053"],
    ] as const) {
      expect(lines.map(text)).toEqual(said);
      expect(text(sum([...lines]))).toBe(total);
      const gap = Math.abs(sum(said.map(shown)) - shown(total));
      expect(gap).toBeGreaterThan(0);
      expect(gap).toBeLessThanOrEqual(half(total) + sum(said.map(half)));
    }
  });
});

describe("the period said in words", () => {
  const since = "2026-10-06T07:00:00.000+00:00";

  test("the days, the month, or since when", () => {
    expect(duringText("all", since, "en", en, day(2026, 11, 25))).toBe("since October 6");
    expect(duringText("all", since, "fr", fr, day(2026, 11, 25))).toBe("depuis le 6 octobre");
    expect(duringText("last", since, "en", en, day(2027, 1, 3))).toBe("in December 2026");
    expect(duringText("month", since, "en", en, day(2026, 11, 25))).toBe("in November");
    expect(duringText("last", since, "fr", fr, day(2026, 11, 25))).toBe("en octobre");
    expect(duringText("7", since, "en", en, day(2026, 11, 25))).toBe("in the last 7 days");
    expect(duringText("30", since, "fr", fr, day(2026, 11, 25))).toBe("ces 30 derniers jours");
    expect(duringText("all", since, "en", en, day(2027, 2, 1))).toBe("since October 6, 2026");
  });

  test("a day is the device's, and a bare date is that day wherever the device is", () => {
    expect(dayMonth("2026-11-24T23:30:00.000+00:00", "en", day(2026, 11, 25))).toBe("November 25");
    expect(dayMonth("2026-11-24", "fr", day(2026, 11, 25))).toBe("24 novembre");
    expect(dayMonth("2025-11-24", "de", day(2026, 11, 25))).toBe("24. November 2025");
    expect(dayMonth("not a day", "en")).toBe("");
  });
});

describe("the tokens of a line", () => {
  test("one token is said in the singular, in each language", () => {
    const one = (locale: "fr" | "en" | "de" | "es") =>
      ["in", "out", "cached", "reasoning"].map((k) => translate(locale, `spending.detail.${k}`, { count: 1 }));
    expect(one("fr")).toEqual([
      "Lu : 1 token", "Écrit : 1 token", "dont 1 relu depuis le cache", "dont 1 de réflexion",
    ]);
    // French says zero in the singular too.
    expect(translate("fr", "spending.detail.out", { count: 0 })).toBe("Écrit : 0 token");
    expect(one("en")).toEqual([
      "Read: 1 token", "Written: 1 token", "of which 1 read from the cache", "of which 1 thinking",
    ]);
    expect(one("de")).toEqual([
      "Gelesen: 1 Token", "Geschrieben: 1 Token", "davon 1 aus dem Cache gelesen", "davon 1 zum Nachdenken",
    ]);
    expect(one("es")).toEqual([
      "Leído: 1 token", "Escrito: 1 token", "de los cuales 1 leído de la caché", "de los cuales 1 de razonamiento",
    ]);
    expect(translate("en", "spending.detail.in", { count: 12345 })).toBe("Read: 12,345 tokens");
  });

  test("a count of calls is grouped as the language groups it", () => {
    const counts = ["spending.calls", "spending.retried", "spending.freeCalls", "spending.free.replies",
      "spending.rest", "spending.cleared"];
    for (const key of counts) expect(translate("en", key, { count: 1214 })).toContain("1,214");
    expect(translate("en", "spending.money.withUnpriced", { money: "$1.00", count: 1214 }))
      .toBe("$1.00 + 1,214 calls without a price");
    expect(translate("en", "spending.clear.count", { count: 1214, first: "November 20", last: "December 14" }))
      .toMatch(/^1,214 calls, from November 20 to December 14\./);
    expect(translate("de", "spending.calls", { count: 1214 })).toContain("1.214");
  });
});

describe("the measured figure", () => {
  test("what a hundred replies cost, from how many, and whose price", () => {
    expect(measuredText({ cost: 4.9, n: 100, typed: false }, "USD", "en", en))
      .toBe("$4.90 per 100 messages, from your last 100 replies");
    expect(measuredText({ cost: 4.9, n: 100, typed: true }, "USD", "en", en))
      .toBe("$4.90 per 100 messages, from your last 100 replies, with your price");
    expect(measuredText({ cost: 0.0123, n: 34, typed: false }, "USD", "fr", fr))
      .toBe(`0,012${NBSP}$ les 100 messages, d'après vos 34 dernières réponses`);
  });

  test("the self-hosted edition writes dollars as before, as an estimate writes them", () => {
    for (const cost of [0, 0.00002, 0.0123, 0.5, 4.96, 9.96, 10, 18.4, 1234]) {
      for (const [locale, t] of [["en", en], ["fr", fr]] as const) {
        expect(measuredText({ cost, n: 34, typed: false }, "USD", locale, t), `${cost} ${locale}`)
          .toBe(t("money.measured", { amount: per100(cost, locale), count: 34 }));
      }
    }
  });

  test("in Energy, two significant figures too: two decimals at least under ten, none from ten", () => {
    const said = (cost: number) => measuredText({ cost, n: 34, typed: false }, ENERGY, "en", en);
    expect([0.0123, 4.96, 9.96, 30.3354, 1234].map(said)).toEqual(["0.012", "5.00", "10", "30", "1,200"].map(
      (amount) => `${amount}${NBSP}Energy per 100 messages, from your last 34 replies`));
    expect(measuredText({ cost: 30.3354, n: 1, typed: false }, ENERGY, "fr", fr))
      .toBe(`30${NBSP}Energy les 100 messages, d'après votre dernière réponse`);
  });
});

describe("the period kept on this device", () => {
  beforeEach(() => {
    kept.clear();
    broken = false;
  });
  afterEach(() => {
    broken = false;
  });

  test("the one chosen comes back, and anything else is 30 days", () => {
    expect(keptPeriod()).toBe("30");
    keepPeriod("month");
    expect(keptPeriod()).toBe("month");
    expect(kept.get("evermind:spending:period")).toBe("month");
    kept.set("evermind:spending:period", "fortnight");
    expect(keptPeriod()).toBe("30");
  });

  test("a store that cannot keep anything keeps nothing, and breaks nothing", () => {
    broken = true;
    expect(() => keepPeriod("7")).not.toThrow();
    expect(keptPeriod()).toBe("30");
  });
});

describe("where what was spent is kept", () => {
  test("by the server, in the self-hosted edition, whose screens wait for nothing more; by the page in the browser's", () => {
    expect(http.edition).toBe("http");
    expect(keptByThePage(http)).toBe(false);
    expect(keptByThePage({ edition: "anna" })).toBe(true);
  });
});

describe("the one guard", () => {
  test("Spending is shown only by a source that has it", () => {
    expect(spendingShown({})).toBe(false);
    expect(spendingShown({ spending: {} as never })).toBe(true);
  });
});

describe("the file a spreadsheet opens", () => {
  test("takes the device's decimal mark: a comma, or a point for any other", () => {
    for (const [mark, decimal] of [[".", "point"], [",", "comma"], ["٫", "point"], ["", "point"]] as const) {
      const parts = vi.spyOn(Intl.NumberFormat.prototype, "formatToParts").mockReturnValue(
        [{ type: "integer", value: "1" }, ...(mark ? [{ type: "decimal" as const, value: mark }] : []), { type: "fraction", value: "5" }]);
      try {
        expect(decimalOfDevice(), mark).toBe(decimal);
      } finally {
        parts.mockRestore();
      }
    }
  });
});

describe("the AIs by service", () => {
  type Row = Parameters<typeof servicesOf>[0][number];
  const row = (id: string, service: string, cost: number, upstream: number, by: string | null, unpriced: number): Row =>
    [id, id, service, cost, upstream, by, 3, 2, 1000, 100, unpriced, false];

  test("each service sums its own, the dearest first, and an AI with no price comes after those with one", () => {
    const groups = servicesOf([
      row("gateway", "Home", 0, 0, null, 12),
      row("sylve", "OpenRouter", 1.43, 0, null, 0),
      row("byok", "OpenRouter", 0, 0.01, "Anthropic", 0),
      row("half", "Home", 0.2, 0, null, 3),
      row("aurore", "Lumen", 0.0042, 0, null, 0),
    ]);
    expect(groups.map((g) => [g.name, g.cost, g.unpriced])).toEqual([
      ["OpenRouter", 1.44, 0], ["Home", 0.2, 15], ["Lumen", 0.0042, 0],
    ]);
    expect(groups[1].lines.map((l) => l[0])).toEqual(["half", "gateway"]);
    expect(groups[0].upstream).toEqual([{ name: "Anthropic", cost: 0.01 }]);
    expect(groups[1].upstream).toEqual([]);
  });

  test("an upstream part no single provider billed is said without a name, apart from those named", () => {
    const groups = servicesOf([
      row("byok", "OpenRouter", 0.001, 0.01, "Anthropic", 0),
      row("mixed", "OpenRouter", 0.002, 0.02, null, 0),
      row("other", "OpenRouter", 0.001, 0.005, "Anthropic", 0),
      row("again", "OpenRouter", 0.001, 0.001, null, 0),
    ]);
    expect(groups[0].upstream).toEqual([{ name: "Anthropic", cost: 0.015 }, { name: null, cost: 0.021 }]);
  });

  test("a page is 500 tokens read, rounded", () => {
    expect(pagesOf(250_000)).toBe(500);
    expect(pagesOf(749)).toBe(1);
    expect(pagesOf(100)).toBe(0);
  });
});
