import { afterEach, describe, expect, test, vi } from "vitest";
import { FakeHost, FakeStore } from "./fake/store";
import { openWindow } from "./fake/window";
import { fakePrepare } from "./fake/media";
import { MAX_VALUE, id32, sizeOf } from "./kv";
import { MAX_UPLOAD, asFile, checkImage, fit, fromDataUrl, prepare, type Prepared } from "./media";

describe("the pure parts", () => {
  test("fit keeps the proportions and never enlarges", () => {
    expect(fit(2000, 1000, 1000)).toEqual({ width: 1000, height: 500 });
    expect(fit(1000, 3000, 750)).toEqual({ width: 250, height: 750 });
    expect(fit(400, 300, 768)).toEqual({ width: 400, height: 300 });
    // A very thin image keeps at least one pixel on its short side.
    expect(fit(10_000, 3, 100)).toEqual({ width: 100, height: 1 });
  });

  test("a data: address gives back its bytes and its type", () => {
    const plain = fromDataUrl("data:image/webp;base64,AAEC/w==");
    expect(plain.type).toBe("image/webp");
    expect([...plain.bytes]).toEqual([0, 1, 2, 255]);
    const escaped = fromDataUrl("data:text/plain,a%20b");
    expect(escaped.type).toBe("text/plain");
    expect(new TextDecoder().decode(escaped.bytes)).toBe("a b");
    expect(() => fromDataUrl("https://example.com/a.png")).toThrow();
  });

  test("an escaped binary body gives back its bytes, not text", () => {
    expect([...fromDataUrl("data:image/png,%89PNG").bytes]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect([...fromDataUrl("data:image/png,%00%ff%FF").bytes]).toEqual([0, 255, 255]);
    // A character that is not escaped is written as UTF-8, and a lone % stays what it is.
    expect([...fromDataUrl("data:text/plain,é%").bytes]).toEqual([0xc3, 0xa9, 0x25]);
  });

  test("a base64 body that cannot be decoded is refused like an address that is not a data: one", async () => {
    const refusal = { name: "DataError", kind: "unsupported_image", status: 400 };
    expect(() => fromDataUrl("https://example.com/a.png")).toThrow(expect.objectContaining(refusal));
    // Characters outside the alphabet, then a length no base64 text has.
    for (const url of ["data:image/png;base64,@@@", "data:image/png;base64,AAAAA"]) {
      expect(() => fromDataUrl(url)).toThrow(expect.objectContaining(refusal));
      // The one caller that is handed an address it did not make.
      await expect(asFile(url)).rejects.toMatchObject(refusal);
    }
  });

  test("a file over 15 MiB, or of another type than PNG, JPEG or WebP, is refused with the server's two kinds", async () => {
    const big = new File([new Uint8Array(MAX_UPLOAD + 1)], "big.png", { type: "image/png" });
    const gif = new File(["x"], "a.gif", { type: "image/gif" });
    const noType = new File(["x"], "a");
    for (const make of [prepare, fakePrepare]) {
      await expect(make(big, "avatar")).rejects.toMatchObject({ name: "DataError", kind: "file_too_large", status: 413 });
      await expect(make(gif, "backdrop")).rejects.toMatchObject({ name: "DataError", kind: "unsupported_image", status: 400 });
      await expect(make(noType, "avatar")).rejects.toMatchObject({ kind: "unsupported_image" });
    }
    // Exactly 15 MiB passes the check, as the server's `>` does.
    expect(() => checkImage(new File([new Uint8Array(MAX_UPLOAD)], "ok.webp", { type: "image/webp" }))).not.toThrow();
  });
});

describe("what is kept", () => {
  async function windowOn(store: FakeStore) {
    await openWindow(store);
    const media = await import("./media");
    const { keys } = await import("./schema");
    return { media, keys };
  }

  test("a copy has a name of its own, and a source that is gone gives null", async () => {
    const store = new FakeStore();
    const { media, keys } = await windowOn(store);
    const { storage } = new FakeHost(store);
    const value = { type: "image/webp", data: "AAEC" };
    await storage.set({ key: keys.media("a".repeat(32)), value });

    const copy = await media.copyOf({ media: "a".repeat(32), thumb: "data:image/webp;base64,AA==" });
    expect(copy).toEqual({ value, thumb: "data:image/webp;base64,AA==" });
    // Nothing is written, nor named, by the copy itself: its name is drawn where it is written.
    expect((await storage.list({ prefix: "media/" })).items.map((item) => item.key)).toEqual([keys.media("a".repeat(32))]);
    const written: [string, unknown][] = [];
    const stored = await media.placed(copy!, async (key, kept) => void written.push([key, kept]));
    expect(stored.media).toMatch(/^[0-9a-f]{32}$/);
    expect(stored.media).not.toBe("a".repeat(32));
    expect(stored.thumb).toBe("data:image/webp;base64,AA==");
    expect(written).toEqual([[keys.media(stored.media), value]]);

    expect(await media.copyOf({ media: "b".repeat(32) })).toBeNull();

    expect(await media.whole("a".repeat(32))).toBe("data:image/webp;base64,AAEC");
    expect(await media.whole("b".repeat(32))).toBeNull();
  });

  test("two images never get the same name", async () => {
    const { media } = await windowOn(new FakeStore());
    const image = await fakePrepare(new File(["x"], "a.png", { type: "image/png" }), "avatar");
    // The stand-in names nothing either, as the real `prepare`.
    expect(Object.keys(image).sort()).toEqual(["thumb", "value"]);
    const names = new Set<string>();
    const keys = new Set<string>();
    for (let i = 0; i < 10_000; i++) {
      // The same prepared image placed again and again, as at every attempt of one change.
      names.add((await media.placed(image, async (key) => void keys.add(key))).media);
    }
    expect(names.size).toBe(10_000);
    expect(keys.size).toBe(10_000);

    // What `placed` takes its names from needs no canvas and no storage, and that is what keeps
    // two real images apart.
    const drawn = new Set<string>();
    for (let i = 0; i < 10_000; i++) drawn.add(id32());
    expect(drawn.size).toBe(10_000);
    expect([...drawn].every((name) => /^[0-9a-f]{32}$/.test(name))).toBe(true);
  });
});

// Node has no canvas, and what a real one draws is proved in a browser. What is held here is what
// the canvas is asked, in which order, and what is kept or refused of what it gives.
describe("what a canvas is asked", () => {
  afterEach(() => vi.unstubAllGlobals());

  type Asked = { type: string; width: number; height: number; quality: number; background: string | null };

  /** A canvas for node. It draws nothing: the picture it gives weighs what `weigh` says for the
   *  size and the quality asked. Without `makesWebp` it answers a request for WebP with PNG, as a
   *  browser that cannot make WebP does. Gives back what was asked of it, in order; `background`
   *  is the colour laid over the whole canvas before the image was drawn on it. */
  function canvasFor(
    image: { width: number; height: number },
    weigh: (width: number, height: number, quality: number) => number,
    makesWebp = true,
  ): Asked[] {
    const asked: Asked[] = [];
    vi.stubGlobal("createImageBitmap", async () => ({ ...image, close: () => undefined }));
    vi.stubGlobal("document", {
      createElement: () => {
        let background: string | null = null;
        let drawn = false;
        const context = {
          imageSmoothingQuality: "low",
          fillStyle: "#000000",
          fillRect(x: number, y: number, width: number, height: number): void {
            const whole = x === 0 && y === 0 && width === canvas.width && height === canvas.height;
            if (whole && !drawn) background = context.fillStyle;
          },
          drawImage(): void {
            drawn = true;
          },
        };
        const canvas = {
          width: 0,
          height: 0,
          getContext: () => context,
          toDataURL(type: string, quality: number): string {
            if (type === "image/webp" && !makesWebp) return "data:image/png;base64,AAAA";
            asked.push({ type, width: canvas.width, height: canvas.height, quality, background });
            const bytes = Math.round(weigh(canvas.width, canvas.height, quality));
            return `data:${type};base64,${btoa("\0".repeat(bytes))}`;
          },
        };
        return canvas;
      },
    });
    return asked;
  }

  const png = () => new File(["x"], "a.png", { type: "image/png" });
  /** The bytes of the picture that is kept: what the limit of 180,000 counts. */
  const kept = (prepared: Prepared) => atob(prepared.value.data).length;
  const webp = (width: number, height: number, quality: number): Asked => ({
    type: "image/webp",
    width,
    height,
    quality,
    background: null,
  });
  const tooLarge = { name: "DataError", kind: "value_too_large", resource: "portrait" };
  /** A portrait's thumbnail is asked at 160 px or under, after the image itself. */
  const itself = (asked: Asked[]) => asked.filter(({ width }) => width > 160);
  const thumbnails = (asked: Asked[]) => asked.filter(({ width }) => width <= 160);

  test("an image over 180 Ko is made smaller by steps of 15 % until it is kept under 180 Ko", async () => {
    // A picture that weighs its surface times its quality: 235,930 bytes at the 768 px of a portrait.
    const asked = canvasFor({ width: 2000, height: 1000 }, (width, height, quality) => width * height * quality);
    const prepared = await prepare(png(), "avatar");
    expect(itself(asked)).toEqual([webp(768, 384, 0.8), webp(653, 326, 0.8)]);
    expect(prepared.value.type).toBe("image/webp");
    expect(kept(prepared)).toBe(Math.round(653 * 326 * 0.8));
    expect(kept(prepared)).toBeLessThanOrEqual(180_000);
    // Named by nothing yet: the change that writes it draws its name.
    expect(Object.keys(prepared).sort()).toEqual(["thumb", "value"]);
  });

  test("an image still too heavy at 60 % of its size is made less sharp, and nothing is asked twice", async () => {
    // Two and a half times heavier: over 180 Ko at every size, and under it at the third quality.
    const asked = canvasFor({ width: 2000, height: 1000 }, (width, height, quality) => 2.5 * width * height * quality);
    const prepared = await prepare(png(), "avatar");
    expect(itself(asked)).toEqual([
      webp(768, 384, 0.8),
      webp(653, 326, 0.8),
      webp(555, 277, 0.8),
      webp(472, 236, 0.8),
      webp(472, 236, 0.7),
      webp(472, 236, 0.6),
    ]);
    expect(kept(prepared)).toBe(Math.round(2.5 * 472 * 236 * 0.6));
    expect(kept(prepared)).toBeLessThanOrEqual(180_000);
  });

  test("an image too heavy at every size and every quality is refused as too large, portrait or backdrop", async () => {
    const sizes = {
      avatar: [[768, 384], [653, 326], [555, 277], [472, 236]],
      backdrop: [[1600, 800], [1360, 680], [1156, 578], [983, 491]],
    };
    for (const kind of ["avatar", "backdrop"] as const) {
      const asked = canvasFor({ width: 2000, height: 1000 }, () => 180_001);
      await expect(prepare(png(), kind)).rejects.toMatchObject(tooLarge);
      // Four sizes, then the three qualities under 0.8 at the last of them: seven, each asked once.
      const [last] = sizes[kind].slice(-1);
      expect(asked).toEqual([
        ...sizes[kind].map(([width, height]) => webp(width, height, 0.8)),
        ...[0.7, 0.6, 0.5].map((quality) => webp(last[0], last[1], quality)),
      ]);
    }
  });

  test("a picture of exactly 180,000 bytes is kept as it is, in a value the storage takes", async () => {
    const asked = canvasFor({ width: 2000, height: 1000 }, () => 180_000);
    const prepared = await prepare(png(), "backdrop");
    expect(asked).toEqual([webp(1600, 800, 0.8)]);
    expect(kept(prepared)).toBe(180_000);
    // Base64 makes it a third bigger: still under what one value may hold.
    expect(sizeOf(prepared.value)).toBeGreaterThan(240_000);
    expect(sizeOf(prepared.value)).toBeLessThanOrEqual(MAX_VALUE);
  });

  test("a backdrop is made 1600 px wide at most, whatever its height, and has no thumbnail", async () => {
    let asked = canvasFor({ width: 4000, height: 3000 }, () => 1_000);
    const wide = await prepare(png(), "backdrop");
    expect(asked).toEqual([webp(1600, 1200, 0.8)]);
    expect(Object.keys(wide)).toEqual(["value"]);
    // Only the width is held: a backdrop that is narrow and tall keeps its size.
    asked = canvasFor({ width: 1000, height: 5000 }, () => 1_000);
    await prepare(png(), "backdrop");
    expect(asked).toEqual([webp(1000, 5000, 0.8)]);
  });

  test("the thumbnail of a portrait is 160 px, then less sharp, then smaller, until its address is 12,000 characters at most", async () => {
    // A light picture: the thumbnail is the first one asked.
    let asked = canvasFor({ width: 800, height: 600 }, () => 1_000);
    let thumb = (await prepare(png(), "avatar")).thumb!;
    expect(thumbnails(asked)).toEqual([webp(160, 120, 0.8)]);
    expect(thumb).toBe(`data:image/webp;base64,${btoa("\0".repeat(1_000))}`);

    // Ten bytes a pixel: no quality is enough at 160 px.
    asked = canvasFor({ width: 300, height: 150 }, (width, height, quality) => 10 * width * height * quality);
    thumb = (await prepare(png(), "avatar")).thumb!;
    expect(thumb.startsWith("data:image/webp;base64,")).toBe(true);
    expect(thumb.length).toBeLessThanOrEqual(12_000);
    const tries = thumbnails(asked);
    expect(tries[0]).toEqual(webp(160, 80, 0.8));
    // Less and less sharp at 160 px first, and smaller only after.
    const sharpness = tries.filter(({ width }) => width === 160).map(({ quality }) => quality);
    expect(sharpness.length).toBeGreaterThan(1);
    expect(sharpness).toEqual([...sharpness].sort((a, b) => b - a));
    expect(tries.map(({ width }) => width)).toEqual(tries.map(({ width }) => width).sort((a, b) => b - a));
    expect(tries[tries.length - 1].width).toBeLessThan(160);
  });

  test("a thumbnail that no size makes small enough is refused, never kept oversized", async () => {
    // Light enough for the image itself, too heavy for any thumbnail.
    const asked = canvasFor({ width: 300, height: 150 }, () => 20_000);
    await expect(prepare(png(), "avatar")).rejects.toMatchObject(tooLarge);
    const last = asked[asked.length - 1];
    expect(Math.max(last.width, last.height)).toBeLessThanOrEqual(16);
  });

  test("where the browser makes no WebP, the image and its thumbnail are JPEG, drawn over #0f0d12", async () => {
    let asked = canvasFor({ width: 800, height: 600 }, () => 1_000, false);
    const prepared = await prepare(png(), "avatar");
    expect(prepared.value.type).toBe("image/jpeg");
    expect(prepared.thumb!.startsWith("data:image/jpeg;base64,")).toBe(true);
    expect(asked).toEqual([
      { type: "image/jpeg", width: 768, height: 576, quality: 0.8, background: "#0f0d12" },
      { type: "image/jpeg", width: 160, height: 120, quality: 0.8, background: "#0f0d12" },
    ]);

    // WebP keeps what is transparent: nothing is laid under it.
    asked = canvasFor({ width: 800, height: 600 }, () => 1_000);
    expect((await prepare(png(), "avatar")).value.type).toBe("image/webp");
    expect(asked).toEqual([webp(768, 576, 0.8), webp(160, 120, 0.8)]);
  });
});
