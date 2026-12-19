import { useReducer, useState } from "react";
import { Board, type Row } from "./board";
import { allSteps } from "./steps";

/** A row's state as it is shown: a word, and for a model step waiting for its Confirm, its worst
 *  cost, worked out here from the catalogue's prices. */
const stateOf = (row: Row) =>
  row.state === "confirm" && row.worst !== undefined ? `confirm: worst ${row.worst.toFixed(2)} Energy` : row.state;

/** The probe's page: one row a step, its name, its state, and its button. In English only, for
 *  whoever measures: what a step finds goes to the console, after `[probe]`, and under probe/runs/. */
export function ProbePage() {
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const [board] = useState(() => new Board(allSteps(), redraw));
  const [typed, setTyped] = useState<Record<string, string>>({});
  return (
    <section className="mx-auto w-full max-w-xl px-4 py-6">
      <h1 className="mb-1 text-lg font-semibold">Probe</h1>
      <p className="mb-4 text-sm opacity-70">What each step finds goes to the console, after [probe].</p>
      <ul className="flex flex-col gap-3">
        {board.rows.map((row) => (
          <li key={row.name} className="flex flex-wrap items-center gap-2 border-b border-ink-700 pb-2">
            <span className="min-w-0 flex-1 font-medium">{row.name}</span>
            <span className="text-sm text-mist" data-state={row.state}>{stateOf(row)}</span>
            {row.input && (
              <input
                aria-label={row.input}
                placeholder={row.input}
                inputMode={row.kind === "number" ? "decimal" : "text"}
                // A model's name or an id is typed as it is: nothing changed by the phone's keyboard.
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                className="w-full min-h-11 w-full rounded border border-ink-600 bg-transparent px-2 py-1 text-sm"
                value={typed[row.name] ?? ""}
                onChange={(event) => setTyped((was) => ({ ...was, [row.name]: event.target.value }))}
              />
            )}
            <button
              type="button"
              className="min-h-11 rounded border border-ink-600 px-3 py-1 text-sm disabled:opacity-40"
              disabled={row.state === "running"}
              onClick={() => void board.press(row.name, typed[row.name])}
            >
              {row.state === "confirm" ? "Confirm" : "Run"}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
