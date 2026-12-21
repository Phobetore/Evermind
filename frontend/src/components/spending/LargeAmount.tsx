import { inEnergy } from "@/lib/spending";
import type { CSSProperties } from "react";

/** The figures of an amount, with a sign written against them ("$1,234.56"), but not a unit after a space. */
const FIGURES = /\S*\d(?:[\d.,'’\u00a0\u202f]*\d)?\S*/;

/** How wide a character of the figures is drawn, in em, at most: a digit or a sign of the display font, then
 *  a separator, then a space between groups. A little over the widest of each, so that the estimate is never
 *  short of what is drawn. */
const WIDE = 0.64;
const SEPARATOR = 0.21;
const SPACE = 0.17;

/** How many em the figures take on one line, at most. */
function emsOf(figures: string): number {
  let ems = 0;
  for (const character of figures) ems += /[.,'’]/.test(character) ? SEPARATOR : /\s/.test(character) ? SPACE : WIDE;
  return Math.round(ems * 100) / 100;
}

/** The figures on one line, whatever the screen: at the size of the words around them while their box holds
 *  them, drawn smaller where it would not. Broken, "1 234 567," and "89" read as two amounts. */
function Figures({ figures }: { figures: string }) {
  const style: CSSProperties = { fontSize: `min(1em, calc(100cqi / ${emsOf(figures)}))` };
  return <span style={style}>{figures}</span>;
}

/** The words of an amount, its figures kept whole. */
function Whole({ said }: { said: string }) {
  const found = FIGURES.exec(said);
  if (!found) return said;
  const end = found.index + found[0].length;
  return <>{said.slice(0, found.index)}<Figures figures={found[0]} />{said.slice(end)}</>;
}

/** An amount drawn large, first in its box, which is its container. One of Energy is longer than one of
 *  money, its unit being a word: under the largest text on a small phone it is drawn smaller, as the
 *  longest word beside it must hold on a line, and its unit goes to the next line, as what is drawn
 *  after it may, rather than past the screen. */
export function LargeAmount({ said, currency }: { said: string; currency: string }) {
  if (!inEnergy(currency)) return <Whole said={said} />;
  return (
    <>
      <span className="@max-[10rem]:text-lg"><Whole said={said.replace("\u00a0", " ")} /></span>
      <wbr />
    </>
  );
}
