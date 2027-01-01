import { ConfirmProvider } from "@/components/ui/Confirm";
import { I18nProvider } from "@/i18n/I18nProvider";
import type { Energy } from "@/types";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { expect, test } from "vitest";
import { isHeavy, useEnergyAsk } from "./useEnergyAsk";

const energy = (likely: number, most = likely): Energy => ({ likely, most });

test("an action is asked about over 20, by what the page says of it, and not at 20", () => {
  expect(isHeavy(energy(20))).toBe(false);
  expect(isHeavy(energy(20.01))).toBe(true);
  // The most it may take is no more than the host's way to weigh it.
  expect(isHeavy(energy(3, 45))).toBe(false);
  expect(isHeavy(null)).toBe(false);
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
