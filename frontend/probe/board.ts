/** The state of the probe's buttons, apart from React so that a test can press them. Each row shows
 *  a step's name and its state, and the worst cost a model step waits to have confirmed: never a
 *  word the host sent, which goes to the console with the rest of what the step found. */
import { ask, confirm, type Asked } from "./guard";
import { note } from "./log";
import { isModelStep, type Step } from "./steps";

export type State = "ready" | "running" | "confirm" | "done" | "failed";
/** `kind`: what the field beside the button takes, for the keyboard a phone shows: a number, or any
 *  text (a model's name, a conversation's id, JSON). */
export type Row = { name: string; state: State; worst?: number; input?: string; kind?: "number" | "text"; twice: boolean };

/** What a failure is, for the console: its name, its code, its message. */
const failure = (error: unknown) => ({
  name: (error as { name?: unknown } | null)?.name ?? null,
  code: (error as { code?: unknown } | null)?.code ?? null,
  message: error instanceof Error ? error.message : String(error),
});

export class Board {
  rows: Row[];
  private readonly steps: Step[];
  private readonly changed: () => void;
  /** The first click of a step that waits for its second: its verdict, for a model step. */
  private readonly waiting = new Map<string, Asked | true>();

  constructor(steps: Step[], changed: () => void) {
    this.steps = steps;
    this.changed = changed;
    this.rows = steps.map((step) => ({
      name: step.name, state: "ready", twice: isModelStep(step) || Boolean(step.twice),
      ...(step.input ? { input: step.input, kind: ("inputKind" in step && step.inputKind) || "text" } : {}),
    }));
  }

  private set(name: string, state: State, worst?: number): void {
    this.rows = this.rows.map((row) => {
      if (row.name !== name) return row;
      const { worst: _was, ...rest } = row;
      void _was;
      return { ...rest, state, ...(worst === undefined ? {} : { worst }) };
    });
    this.changed();
  }

  /** A click on the step's button; `input`, what is typed beside it. A step running is left alone. */
  async press(name: string, input?: string): Promise<void> {
    const step = this.steps.find((s) => s.name === name);
    const row = this.rows.find((r) => r.name === name);
    if (!step || !row || row.state === "running") return;
    const waiting = this.waiting.get(name);
    this.waiting.delete(name);
    if (isModelStep(step)) {
      if (waiting && waiting !== true) return this.confirmed(waiting);
      this.set(name, "running");
      // What is typed is priced now: the Confirm runs with it, whatever is typed in between.
      const asked = await ask(step, input);
      const { verdict } = asked;
      if (!verdict.go) {
        this.set(name, "failed");
        await note({ step: name, state: "refused", ...verdict });
        return;
      }
      this.waiting.set(name, asked);
      this.set(name, "confirm", verdict.shown);
      await note({ step: name, state: "asked", ...verdict });
      return;
    }
    if (step.twice && !waiting) {
      this.waiting.set(name, true);
      return this.set(name, "confirm");
    }
    this.set(name, "running");
    const keep = !step.consoleOnly;
    try {
      const result = await step.run(input);
      this.set(name, "done");
      await note({ step: name, state: "done", result }, { keep });
    } catch (error) {
      this.set(name, "failed");
      await note({ step: name, state: "failed", error: failure(error) }, { keep });
    }
  }

  private async confirmed(asked: Asked): Promise<void> {
    const name = asked.step.name;
    this.set(name, "running");
    try {
      const { verdict, result, after } = await confirm(asked);
      if (!verdict.go) {
        this.set(name, "failed");
        await note({ step: name, state: "refused", ...verdict });
        return;
      }
      this.set(name, "done");
      await note({
        step: name, state: "done", worst: verdict.worst, shown: verdict.shown, before: verdict.balance, after,
        spent: after === null || after === undefined ? null : verdict.spent + verdict.balance - after, result,
      });
    } catch (error) {
      this.set(name, "failed");
      await note({ step: name, state: "failed", error: failure(error) });
    }
  }
}
