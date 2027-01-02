import { ConfirmProvider } from "@/components/ui/Confirm";
import { I18nProvider } from "@/i18n/I18nProvider";
import type { Energy } from "@/types";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { agreedAsItLeaves, isHeavy, useEnergyAsk, type Takes } from "./useEnergyAsk";

const energy = (likely: number, most = likely): Energy => ({ likely, most });

test("an action is asked about over 20, by what the page says of it, and not at 20", () => {
  expect(isHeavy(energy(20))).toBe(false);
  expect(isHeavy(energy(20.01))).toBe(true);
  // The most it may take is no more than the host's way to weigh it.
  expect(isHeavy(energy(3, 45))).toBe(false);
  expect(isHeavy(null)).toBe(false);
});

describe("an action agreed to", () => {
  /** What is known of it each time it is looked at, and the amounts the person was asked about, yes to each but the last `no`. */
  async function agreed(known: readonly Takes[], { no = false } = {}) {
    const asked: (number | null | "unknown")[] = [];
    let looked = 0;
    const went = await agreedAsItLeaves(
      async () => known[Math.min(looked++, known.length - 1)],
      async (takes) => {
        asked.push(takes === null || takes === "unknown" ? takes : takes.likely);
        return !(no && looked === known.length);
      },
    );
    return { asked, went };
  }

  test("leaves as it was agreed to where it takes as much by then, or less, or no more than is written of it", async () => {
    expect(await agreed([energy(25)])).toEqual({ asked: [25], went: true });
    expect(await agreed([energy(25), energy(22)])).toEqual({ asked: [25], went: true });
    // Both are written 25.
    expect(await agreed([energy(24.2), energy(24.9)])).toEqual({ asked: [24.2], went: true });
  });

  test("is asked about again where the page says more by then, as often as it does, and a no to any is a no", async () => {
    expect(await agreed([energy(24.9), energy(25.1), energy(31), energy(31)])).toEqual({ asked: [24.9, 25.1, 31], went: true });
    expect(await agreed([energy(25), energy(60)], { no: true })).toEqual({ asked: [25, 60], went: false });
    // It asked nothing of a model, and does by then.
    expect(await agreed([null, energy(25), energy(25)])).toEqual({ asked: [null, 25], went: true });
    expect(await agreed([null, null])).toEqual({ asked: [null], went: true });
  });

  test("with nobody able to say what it takes leaves once that is agreed to, and is asked about where nobody can any more", async () => {
    expect(await agreed(["unknown", energy(60)])).toEqual({ asked: ["unknown"], went: true });
    expect(await agreed([energy(25), "unknown"])).toEqual({ asked: [25, "unknown"], went: true });
  });
});

test("an edition that says nothing of Energy never asks", async () => {
  let agreed: ReturnType<typeof useEnergyAsk> | undefined;
  const Page = () => {
    agreed = useEnergyAsk();
    return null;
  };
  renderToString(createElement(I18nProvider, { initialLocale: "en", children: createElement(ConfirmProvider, null, createElement(Page)) }));
  await expect(agreed!(energy(500))).resolves.toBe(true);
});
