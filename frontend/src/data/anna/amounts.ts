/** A sum as a key keeps it: the number nearest it, and what that number leaves out. The two are exactly
 *  what was added, so that the sums of several keys come to the sum of all their amounts. */
export type Exact = readonly [sum: number, rest: number];
export const NOTHING: Exact = [0, 0];

/** Amounts added up as SQLite adds them, by the way of Kahan, Babuska and Neumaier: what each addition
 *  drops is kept apart, and given back at the end. A plain sum drops the last bit of an amount now and
 *  then, so that 0.1, 0.2 and 0.3 come to more read one way than the other; and an amount half way
 *  between two millionths, as a price with decimals makes them, is then shown as the wrong one.
 *
 *  Nothing of what was dropped is lost in its turn while the whole, times the number of amounts, stays
 *  under ten million billion times the smallest of them: a year of calls is far from it. The sum is then
 *  the true one rounded once, to the number nearest it, and the same in whatever order the amounts are
 *  read. */
export class Sum {
  private whole = 0;
  private dropped = 0;

  add(amount: number): void {
    const next = this.whole + amount;
    this.dropped += Math.abs(this.whole) > Math.abs(amount) ? this.whole - next + amount : amount - next + this.whole;
    this.whole = next;
  }

  addExact([sum, rest]: Exact): void {
    this.add(sum);
    if (rest !== 0) this.add(rest);
  }

  get total(): number {
    return this.whole + this.dropped;
  }

  get exact(): Exact {
    const sum = this.total;
    return [sum, this.whole - sum + this.dropped];
  }
}

export function sumUp(amounts: Iterable<number>): number {
  const sum = new Sum();
  for (const amount of amounts) sum.add(amount);
  return sum.total;
}
