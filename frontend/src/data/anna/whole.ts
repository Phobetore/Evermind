/** A model's text, whole: the rule of the server's providers, which the cases of
 *  backend/tests/cases/service_rules.json hold to the same answers.
 *
 *  A host that writes each piece of a model's text on its own can send an emoji in two halves,
 *  "\ud83d" at the end of one piece and "\ude00" at the start of the next. A high half that ends a
 *  piece is held until the next one says whether its low half follows; a half that has no pair
 *  becomes U+FFFD; a high half still held when the text ends is dropped with it. */

const isHigh = (unit: number) => unit >= 0xd800 && unit <= 0xdbff;
const isLow = (unit: number) => unit >= 0xdc00 && unit <= 0xdfff;
const SURROGATE = /[\ud800-\udfff]/;

/** The text with each half of a character that has no pair turned into U+FFFD. */
export function wellFormed(text: string): string {
  if (!SURROGATE.test(text)) return text;
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (isHigh(unit) && i + 1 < text.length && isLow(text.charCodeAt(i + 1))) {
      out += text[i] + text[i + 1];
      i++;
    } else if (isHigh(unit) || isLow(unit)) {
      out += "�";
    } else {
      out += text[i];
    }
  }
  return out;
}

/** One for each text that arrives in pieces: a reply, a completion's stream. */
export class WholeCharacters {
  /** A high half that ended the last piece, waiting for the next. */
  held = "";

  take(piece: string): string {
    let text = this.held + piece;
    this.held = "";
    if (!SURROGATE.test(text)) return text;
    if (isHigh(text.charCodeAt(text.length - 1))) {
      this.held = text.slice(-1);
      text = text.slice(0, -1);
    }
    return wellFormed(text);
  }
}
