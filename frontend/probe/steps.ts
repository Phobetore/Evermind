/** The probe's buttons, one a step. A step that calls a model is a `ModelStep` of the guard: its
 *  spends are priced before anything leaves. Any other runs at once, or at a second click when it
 *  changes what is kept (`twice`). `input`: what is typed beside its button, when it takes one. */
import { balances, budget, setCeiling, typeBalance, type ModelStep } from "./guard";
import { measureSteps } from "./measures";
import { empty, fabricate } from "./store";
import { openings } from "./windows";

export type PlainStep = {
  name: string;
  twice?: boolean;
  input?: string;
  /** "number" for a field that takes a number only; any text otherwise. */
  inputKind?: "number";
  /** Its record goes to the console only: kept, it would be a key left behind it. */
  consoleOnly?: boolean;
  run: (input?: string) => Promise<Record<string, unknown>>;
};
export type Step = PlainStep | ModelStep;

export const isModelStep = (step: Step): step is ModelStep => "spends" in step;

/** A number typed in, or null for nothing, or what is not one. */
const typedNumber = (input?: string): number | null => {
  const n = input === undefined || input.trim() === "" ? NaN : Number(input);
  return Number.isFinite(n) && n >= 0 ? n : null;
};

export function baseSteps(): Step[] {
  return [
    {
      name: "Balance",
      // Only where the host says none: read on the platform's own console.
      input: "Balance, if the host gives none",
      inputKind: "number",
      run: async (input?: string) => {
        if (typedNumber(input) !== null) typeBalance(typedNumber(input));
        const { said, typed } = await balances();
        const set = await budget();
        const balance = said ?? typed;
        return { said, typed, budget: set, spent: set && balance !== null ? set.start - balance : null };
      },
    },
    {
      name: "Set ceiling",
      twice: true,
      input: "Ceiling, in Energy",
      inputKind: "number",
      run: async (input?: string) => {
        const ceiling = typedNumber(input);
        if (ceiling === null) throw new Error("No ceiling was typed.");
        const set = await setCeiling(ceiling);
        if (!set) throw new Error("No balance to start from.");
        return { budget: set };
      },
    },
    { name: "Openings", run: async () => ({ openings: await openings() }) },
    { name: "Fabricate 20 cards", run: () => fabricate("first") },
    { name: "Fabricate the rest", run: () => fabricate("rest") },
    { name: "Empty the store", twice: true, consoleOnly: true, run: () => empty() },
  ];
}

/** Every button of the page, in order: the first ones, then the measures. */
export const allSteps = (): Step[] => [...baseSteps(), ...measureSteps()];
