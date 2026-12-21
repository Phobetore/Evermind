import { codePoints } from "./text";

/** Tokens for `chars` characters, without a tokenizer: about 3.5 characters a token. */
export const tokensOfChars = (chars: number): number => (chars <= 0 ? 0 : Math.trunc(chars / 3.5) + 1);

/** Rough token count of a text, its characters counted in code points as Python counts them, so
 *  that a text full of emoji costs the same. */
export function estimateTokens(text: string): number {
  return text ? tokensOfChars(codePoints(text)) : 0;
}
