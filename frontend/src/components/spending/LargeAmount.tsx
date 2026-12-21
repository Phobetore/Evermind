import { inEnergy } from "@/lib/spending";

/** An amount drawn large, first in its box, which is its container. One of Energy is longer than one of
 *  money, its unit being a word: under the largest text on a small phone it is drawn smaller, as the
 *  longest word beside it must hold on a line, and its unit goes to the next line, as what is drawn
 *  after it may, rather than past the screen. */
export function LargeAmount({ said, currency }: { said: string; currency: string }) {
  if (!inEnergy(currency)) return said;
  return (
    <>
      <span className="@max-[10rem]:text-lg">{said.replace("\u00a0", " ")}</span>
      <wbr />
    </>
  );
}
