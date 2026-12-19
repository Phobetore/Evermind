import { expect, test, type Page } from "@playwright/test";
import { STORE } from "./keys";
import { makeCard, makeConversation, seed } from "./fixtures";

/** What `prepare` makes of a picture with the browser's canvas, which the tests under node do not
 *  have: an image fits one value of the storage, a backdrop is not wider than a screen needs, a
 *  thumbnail fits in a card's root. */

/** A picture handed to the store from the page, as a portrait of this card or as the backdrop of
 *  this conversation: of noise, which no encoder can make small; of one colour, which any can; or
 *  clear. Gives the size of the file sent and what the store answered. */
function upload(page: Page, target: { avatar?: string; backdrop?: string }, width: number, height: number, drawn: "noise" | "flat" | "clear") {
  return seed(page, async ({ data }, { target, width, height, drawn }) => {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d")!;
    if (drawn === "flat") {
      context.fillStyle = "#3a6ea5";
      context.fillRect(0, 0, width, height);
    } else if (drawn === "noise") {
      const pixels = context.createImageData(width, height);
      let seed = 11;
      for (let i = 0; i < pixels.data.length; i++) {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        pixels.data[i] = i % 4 === 3 ? 255 : (seed >> 16) & 0xff;
      }
      context.putImageData(pixels, 0, 0);
    }
    const blob = await new Promise<Blob>((done) => canvas.toBlob((b) => done(b!), "image/png"));
    const file = new File([blob], "picture.png", { type: "image/png" });
    const answered = target.avatar
      ? await data.characters.uploadAvatar(target.avatar, file)
      : await data.conversations.setWallpaper(target.backdrop!, file);
    return { sent: blob.size, answered: answered as unknown as Record<string, unknown> };
  }, { target, width, height, drawn });
}

/** The images the store keeps, as the page reads them back: type, bytes and size in pixels. */
function keptImages(page: Page) {
  return page.evaluate(async (key) => {
    const { entries } = JSON.parse(localStorage.getItem(key)!) as { entries: [string, { value: { type: string; data: string } }][] };
    return Promise.all(entries.filter(([name]) => name.startsWith("media/")).map(async ([, { value }]) => {
      // Decoded here: the platform's policy refuses `fetch` on a data: address, in this page too.
      const bytes = Uint8Array.from(atob(value.data), (char) => char.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: value.type }));
      const out = { type: value.type, bytes: atob(value.data).length, width: bitmap.width, height: bitmap.height };
      bitmap.close();
      return out;
    }));
  }, STORE);
}

test("an image over 180 KB is kept under 180 KB", async ({ page }) => {
  const card = await makeCard(page);
  const { sent } = await upload(page, { avatar: card.id }, 1200, 1200, "noise");
  expect(sent, "the picture sent is over what one value may hold").toBeGreaterThan(180_000);

  const [image] = await keptImages(page);
  expect(image.bytes).toBeLessThanOrEqual(180_000);
  expect(Math.max(image.width, image.height)).toBeLessThanOrEqual(768);
});

test("a backdrop is kept at most 1600 px wide", async ({ page }) => {
  const convo = await makeConversation(page);
  await upload(page, { backdrop: convo.id }, 2400, 600, "flat");

  const [image] = await keptImages(page);
  expect(image.width).toBeLessThanOrEqual(1600);
  // Its proportions kept.
  expect(image.width / image.height).toBeCloseTo(4, 1);
});

test("the thumbnail of a portrait has an address of at most 12,000 characters", async ({ page }) => {
  const card = await makeCard(page);
  // Small already: drawn smaller, noise blurs into something easy to compress.
  const { answered } = await upload(page, { avatar: card.id }, 200, 200, "noise");
  expect(answered.avatar_url).toMatch(/^data:image\//);

  const [tile] = await seed(page, ({ data }) => data.characters.tiles());
  expect(tile.avatar_thumb_url).toMatch(/^data:image\//);
  expect(tile.avatar_thumb_url!.length).toBeLessThanOrEqual(12_000);
});

test("where the browser makes no WebP, an image is kept as JPEG over #0f0d12", async ({ page }) => {
  // A browser that does not write WebP hands back a PNG when asked for one, as the standard says.
  await page.addInitScript(() => {
    const toDataURL = HTMLCanvasElement.prototype.toDataURL;
    HTMLCanvasElement.prototype.toDataURL = function (type?: string, quality?: number) {
      return toDataURL.call(this, type === "image/webp" ? "image/png" : type, quality);
    };
  });
  const card = await makeCard(page);
  await upload(page, { avatar: card.id }, 400, 400, "clear");

  const [image] = await keptImages(page);
  expect(image.type).toBe("image/jpeg");
  // A transparent picture comes out as the page's own darkest colour, not black.
  const pixel = await page.evaluate(async (key) => {
    const { entries } = JSON.parse(localStorage.getItem(key)!) as { entries: [string, { value: { type: string; data: string } }][] };
    const [, { value }] = entries.find(([name]) => name.startsWith("media/"))!;
    const bytes = Uint8Array.from(atob(value.data), (char) => char.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: value.type }));
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext("2d")!;
    context.drawImage(bitmap, 0, 0);
    return [...context.getImageData(bitmap.width >> 1, bitmap.height >> 1, 1, 1).data.slice(0, 3)];
  }, STORE);
  const [r, g, b] = pixel;
  for (const [got, wanted] of [[r, 0x0f], [g, 0x0d], [b, 0x12]]) expect(Math.abs(got - wanted)).toBeLessThanOrEqual(3);
});
