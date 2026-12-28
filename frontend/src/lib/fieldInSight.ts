/** A phone's keyboard opens over the page. Where the page is told (interactive-widget, index.html) it gets
 *  shorter and nothing is hidden. An iPhone does not tell it, and neither does the frame the browser edition
 *  lives in: a field low on the screen is then covered until its first letter is typed. So a field touched is
 *  asked back in sight once its keyboard is up, which the browser does through every box around it, the frame
 *  of another site included. One that is in sight already does not move. */

/** When a keyboard is up: on most phones, then on a slow one. */
const KEYBOARD_UP_MS = [350, 800];

/** The inputs nothing is typed in. */
const NOT_TYPED = /^(button|checkbox|color|file|hidden|image|radio|range|reset|submit)$/;

type Field = HTMLInputElement | HTMLTextAreaElement;
const isTyped = (el: Element | null): el is Field =>
  !!el && (el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && !NOT_TYPED.test((el as HTMLInputElement).type)));

let inPlace = false;
/** Puts the focus in a field that stays where it is, for a page that has something to be read above it. */
export function focusInPlace(field: HTMLElement): void {
  // Heard while it is given.
  inPlace = true;
  field.focus({ preventScroll: true });
  inPlace = false;
}

/** One listener for the whole page, whatever it draws later; the function that stops it. */
export function keepFieldInSight(page: Document = document): () => void {
  let waiting: ReturnType<typeof setTimeout>[] = [];
  const forget = () => {
    for (const timer of waiting) clearTimeout(timer);
    waiting = [];
  };
  const touched = (event: FocusEvent) => {
    forget();
    const field = event.target as Element | null;
    if (inPlace || !isTyped(field) || !matchMedia("(pointer: coarse)").matches) return;
    waiting = KEYBOARD_UP_MS.map((after) => setTimeout(() => {
      if (page.activeElement !== field) return;
      // The box a message is typed in, with the row under it: how the reply is written is read there.
      (field.closest("[data-chat-input]") ?? field).scrollIntoView({ block: "nearest" });
    }, after));
  };
  page.addEventListener("focusin", touched);
  return () => {
    forget();
    page.removeEventListener("focusin", touched);
  };
}
