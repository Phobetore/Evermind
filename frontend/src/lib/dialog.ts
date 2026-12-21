/** For a window's own `close` event. The browser closes a dialog by itself at the second Escape, or back
 *  gesture, that follows one it was asked to ignore: still drawn, the window would no longer keep the page
 *  behind it out of reach. It is opened again, then asked to close as a first Escape does; one that stays
 *  has the focus back on what is at work in it. */
export function closedByBrowser(shown: HTMLDialogElement | null, onClose: () => void): void {
  // Closed as it goes away; or, in development, opened a second time already.
  if (!shown || shown.open) return;
  shown.showModal();
  shown.querySelector<HTMLElement>("[aria-busy=true]")?.focus();
  onClose();
}
