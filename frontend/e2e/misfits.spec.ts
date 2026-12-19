import { expect, test, type Page } from "@playwright/test";
import { misfits } from "./fixtures";

/** The layout check itself, on pages small enough to know what it must say: a box that scrolls
 *  along an axis hides nothing along that axis, what is past its edge is reached by scrolling; a box
 *  that clips along an axis hides what it has no room for. */

const TALL = `<div style="height: 400px"></div>`;
const WIDE = `<div style="width: 600px; height: 1px"></div>`;

/** Words in a box 200 by 100, with what else the box holds, and what the check says of them. The
 *  two lines of words have no margin: alone they fill well under half the box's height, whatever
 *  the font the machine draws them in. */
async function inBox(page: Page, overflow: string, more: string) {
  await page.setContent(`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><style>p { margin: 0 }</style><body style="margin: 0">
    <div id="box" style="width: 200px; height: 100px; ${overflow}"><p>Seen first</p>${more}<p>Further on</p></div>
  </body>`);
  return misfits(page, "#box", { words: true });
}

test("what a box scrolls down to is not taken for hidden", async ({ page }) => {
  expect(await inBox(page, "overflow-y: auto", TALL)).toEqual([]);
  expect(await inBox(page, "overflow: scroll", TALL)).toEqual([]);
});

test("what a box cuts off is hidden by it", async ({ page }) => {
  expect(await inBox(page, "overflow: hidden", TALL)).toContain(`the words "Seen first" are hidden by their box`);
  expect(await inBox(page, "overflow: clip", TALL)).toContain(`the words "Further on" are hidden by their box`);
});

test("a box that scrolls one way and clips the other hides only across the way it clips", async ({ page }) => {
  // Down it scrolls, what is under its edge is reached; sideways it cuts, what is past its side is not.
  expect(await inBox(page, "overflow-x: hidden; overflow-y: auto", TALL)).toEqual([]);
  expect(await inBox(page, "overflow-x: hidden; overflow-y: auto", WIDE)).toContain(`the words "Seen first" are hidden by their box`);
  // And the other way round.
  expect(await inBox(page, "overflow-x: auto; overflow-y: hidden", WIDE)).toEqual([]);
  expect(await inBox(page, "overflow-x: auto; overflow-y: hidden", TALL)).toContain(`the words "Seen first" are hidden by their box`);
});
