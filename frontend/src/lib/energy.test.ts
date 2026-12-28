import { describe, expect, it } from "vitest";
import { translatorFor } from "@/i18n/variant";
import { energyNumber, energyText } from "./energy";

// What an action will take is said before it is asked for: never less than what it is foreseen to take.
describe("an amount of Energy said ahead", () => {
  it("is rounded up to two figures", () => {
    const said: [number, string][] = [
      [0.1787, "0.18"], [0.125, "0.13"], [0.13, "0.13"], [0.1301, "0.14"], [0.14, "0.14"], [0.28, "0.28"], [0.55, "0.55"], [0.07, "0.07"], [0.0451, "0.046"], [0.29, "0.29"], [0.57, "0.57"],
      [0.995, "1.00"], [1.01, "1.10"], [1.234, "1.30"], [9.91, "10"], [21.64, "22"], [58.49, "59"], [120.5, "130"],
    ];
    for (const [value, text] of said) expect(energyNumber(value, "en"), String(value)).toBe(text);
  });

  it("is never less than a hundredth, and nothing is nothing", () => {
    expect(energyNumber(0.0001, "en")).toBe("0.01");
    expect(energyNumber(0.0099, "en")).toBe("0.01");
    expect(energyNumber(0, "en")).toBe("0");
  });

  it("is never under what it says, whatever the amount", () => {
    for (let n = 1; n < 4_000; n++) {
      const value = n / 997;
      const said = Number(energyNumber(value, "en"));
      expect(said, String(value)).toBeGreaterThanOrEqual(value);
      if (value > 0.01) expect(said, String(value)).toBeLessThanOrEqual(value * 1.1 + 1e-9);
    }
  });

  it("is written as its language writes a number, with the name of its unit", () => {
    expect(energyNumber(0.1787, "fr")).toBe("0,18");
    expect(energyText(0.1787, "fr", translatorFor("fr", "anna"))).toBe("0,18\u00a0Energy");
    expect(energyText(0.1787, "en", translatorFor("en", "anna"))).toBe("0.18\u00a0Energy");
  });
});
