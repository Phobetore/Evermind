/** An amount of Energy as `lib/spending.ts` writes it, with the mark that ends its clause. */
const AMOUNT = /(\d(?:[\d.,\u202f]*\d)?)\u00a0(Energy(?:\u202f?[;:!?]|[.,…])?)/;

/** A sentence that says amounts. The unit of Energy is a word: an amount and its unit stay together while a
 *  line can hold both, go to the next one together, and part at their space where none can, as under the
 *  largest text on a small phone, never inside the word. One that says none is its words alone. */
export function Said({ children }: { children: string }) {
  // Split on an expression with two groups: the words, the number, the unit, the words…
  const parts = children.split(AMOUNT);
  if (parts.length === 1) return children;
  return (
    <span>
      {parts.map((part, i) => (i % 3 === 0 ? part : i % 3 === 1 && <span key={i} className="inline-block max-w-full">{`${part} ${parts[i + 1]}`}</span>))}
    </span>
  );
}
