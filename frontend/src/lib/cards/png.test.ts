import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import { afterEach, describe, expect, test, vi } from "vitest";
import { readCardBytes } from "./index";
import { chunks, pngTexts, withCards } from "./png";

// A PNG of one pixel, without any card.
const PNG = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="),
  (c) => c.charCodeAt(0),
);

const fixture = (name: string) => readFileSync(new URL(`fixtures/${name}`, import.meta.url), "utf8");
const utf8 = (text: string) => new TextEncoder().encode(text);
const base64 = (text: string) => {
  let binary = "";
  for (const byte of utf8(text)) binary += String.fromCharCode(byte);
  return btoa(binary);
};
const join = (...parts: Uint8Array[]) => {
  const all = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }
  return all;
};

async function deflate(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** A chunk of the given type, its length and CRC as a PNG has them. */
function chunk(type: string, body: Uint8Array) {
  const typed = join(utf8(type), body);
  const out = new Uint8Array(typed.length + 8);
  const view = new DataView(out.buffer);
  view.setUint32(0, body.length);
  out.set(typed, 4);
  view.setUint32(typed.length + 4, crc32(typed));
  return out;
}

const tEXt = (keyword: string, text: string) => chunk("tEXt", join(utf8(keyword), new Uint8Array([0]), utf8(text)));
const zTXt = (keyword: string, compressed: Uint8Array) =>
  chunk("zTXt", join(utf8(keyword), new Uint8Array([0, 0]), compressed));
const iTXt = (keyword: string, compressed: Uint8Array) =>
  chunk("iTXt", join(utf8(keyword), new Uint8Array([0, 1, 0]), utf8("en"), new Uint8Array([0, 0]), compressed));

/** The PNG with these chunks before its end. */
const withChunks = (...chunks: Uint8Array[]) => join(PNG.subarray(0, -12), ...chunks, PNG.subarray(-12));

const read = async (png: Uint8Array) => (await readCardBytes(png, "card.png")).read;
const kindOf = (png: Uint8Array) => readCardBytes(png, "card.png").catch((error) => error.kind);

const RISU_V3 = fixture("risu-v3.json");
const BACKFILL = fixture("risu-v2-backfill.json");

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the chunks of a PNG", () => {
  test("ccv3 is read before chara", async () => {
    const poorer = JSON.stringify({ spec: "chara_card_v2", data: { name: "Arisen of the Gate" } });
    const card = await read(withChunks(tEXt("chara", base64(poorer)), tEXt("ccv3", base64(RISU_V3))));
    expect(card.character).toMatchObject({ nickname: "Ari", description: "The guardian of a gate between two worlds." });
    expect(card.original).toMatchObject({ text: RISU_V3, format: "png" });
  });

  test("chara is read when ccv3 is not a card", async () => {
    const card = await read(withChunks(tEXt("ccv3", base64("[1]")), tEXt("chara", base64(BACKFILL))));
    expect(card.character.name).toBe("Arisen of the Gate");
    expect(card.original).toEqual({ text: BACKFILL, format: "png", other_text: null });
  });

  test("a card in a zTXt chunk reads", async () => {
    const card = await read(withChunks(zTXt("chara", await deflate(utf8(base64(BACKFILL))))));
    expect(card.character.name).toBe("Arisen of the Gate");
    expect(card.original.text).toBe(BACKFILL);
  });

  test("a card whose compressed text is longer than a slice reads whole", async () => {
    // Random bytes do not compress: this card stays many slices long once deflated.
    const noise = JSON.stringify({
      spec: "chara_card_v2", data: { name: "Noisy", extensions: { noise: randomBytes(300 * 1024).toString("base64") } },
    });
    const long = deflateSync(utf8(base64(noise)));
    expect(long.length).toBeGreaterThan(3 * 16384);
    const noisy = await read(withChunks(zTXt("chara", long)));
    expect(noisy.original.text).toBe(noise);

    // Stored without compression and padded so that the body ends exactly on the second slice.
    const padded = (pad: number) => JSON.stringify({ spec: "chara_card_v2", data: { name: "Edge", extensions: { pad: "x".repeat(pad) } } });
    let pad = 0;
    for (let tries = 0; deflateSync(utf8(padded(pad)), { level: 0 }).length !== 2 * 16384; tries++) {
      expect(tries).toBeLessThan(10);
      pad += 2 * 16384 - deflateSync(utf8(padded(pad)), { level: 0 }).length;
    }
    const edge = await read(withChunks(zTXt("chara", deflateSync(utf8(padded(pad)), { level: 0 }))));
    expect(edge.original.text).toBe(padded(pad));
  });

  test("a card in a compressed iTXt chunk reads", async () => {
    // Not base64 this time: the JSON itself, as a writer of iTXt might put it.
    const card = await read(withChunks(iTXt("ccv3", await deflate(utf8(RISU_V3)))));
    expect(card.character.nickname).toBe("Ari");
    expect(card.original.text).toBe(RISU_V3);
  });

  test("a keyword is found whatever its case", async () => {
    expect((await read(withChunks(tEXt("Chara", base64(BACKFILL))))).character.name).toBe("Arisen of the Gate");
    // A keyword met twice, whatever its case: the first occurrence is the one read.
    const named = (name: string) => base64(JSON.stringify({ spec: "chara_card_v2", data: { name } }));
    expect((await read(withChunks(tEXt("chara", named("A")), tEXt("Chara", named("B"))))).character.name).toBe("A");
    // Even when the first one is refused, the later one is not read in its place.
    expect(await kindOf(withChunks(zTXt("chara", utf8("no zlib stream")), tEXt("chara", named("B"))))).toBe("png_card_damaged");
  });

  test("a chara chunk that holds a V3 card reads as V3", async () => {
    const card = await read(withChunks(tEXt("chara", base64(RISU_V3))));
    expect(card.character).toMatchObject({ nickname: "Ari", creator_notes_multilingual: { en: "A guardian.", ko: "문지기." } });
    expect(card.report.kept.map((line) => line.key)).toContain("groupGreetings");
  });

  test("a PNG with no card says so", async () => {
    expect(await kindOf(PNG)).toBe("png_without_card");
    expect(await kindOf(withChunks(tEXt("chara", base64('"Vane"'))))).toBe("png_without_card");
    expect(await kindOf(withChunks(tEXt("comment", base64(BACKFILL))))).toBe("png_without_card");
  });

  test("a card chunk that does not decode or does not read is a damaged card, not no card", async () => {
    const whole = base64(BACKFILL);
    // Cut on a group of four and off one: the first decodes to half a JSON, the second does not decode.
    for (const cut of [Math.floor(whole.length / 8) * 4, Math.floor(whole.length / 8) * 4 + 1]) {
      expect(await kindOf(withChunks(tEXt("chara", whole.slice(0, cut)))), String(cut)).toBe("png_card_damaged");
    }
    expect(await kindOf(withChunks(tEXt("ccv3", "not base64!")))).toBe("png_card_damaged");
    // A compressed chunk whose stream is broken, or whose text is no JSON once inflated.
    expect(await kindOf(withChunks(zTXt("chara", utf8("no zlib stream"))))).toBe("png_card_damaged");
    expect(await kindOf(withChunks(iTXt("ccv3", (await deflate(utf8(RISU_V3))).subarray(0, 40))))).toBe("png_card_damaged");
    // One damaged, the other no card: damaged all the same.
    expect(await kindOf(withChunks(tEXt("ccv3", base64("[1]")), tEXt("chara", whole.slice(0, 200))))).toBe("png_card_damaged");
    // A card that reads beside a damaged one is read.
    expect((await read(withChunks(tEXt("ccv3", whole.slice(0, 200)), tEXt("chara", whole)))).character.name).toBe("Arisen of the Gate");
  });

  test("an iTXt card chunk whose header does not end is a damaged card, another keyword no card", async () => {
    // Keyword, flag and method, then a language tag, or a translated keyword, with no null after it.
    const headers = [utf8("en"), join(utf8("en"), new Uint8Array([0]), utf8("Ccv3"))];
    for (const header of headers) {
      const unended = (keyword: string) => chunk("iTXt", join(utf8(keyword), new Uint8Array([0, 0, 0]), header));
      expect(await kindOf(withChunks(unended("ccv3")))).toBe("png_card_damaged");
      expect(await kindOf(withChunks(unended("chara")))).toBe("png_card_damaged");
      expect(await kindOf(withChunks(unended("comment")))).toBe("png_without_card");
    }
  });

  test("a file that stops inside its card chunk, as a download cut short, is a damaged card", async () => {
    const whole = base64(BACKFILL);
    const png = withChunks(tEXt("chara", whole));
    const card = [...chunks(png)].find((c) => c.type === "tEXt")!;
    // Cut in the text, and in the CRC alone: the chunk does not end where its length says.
    for (const cut of [card.at + 200, card.at + 12 + card.data.length - 2]) {
      expect(await kindOf(png.subarray(0, cut)), String(cut)).toBe("png_card_damaged");
    }
    for (const writer of [zTXt, iTXt]) {
      const compressed = withChunks(writer("ccv3", await deflate(utf8(RISU_V3))));
      const at = [...chunks(compressed)].find((c) => c.type !== "IHDR" && c.type !== "IDAT")!.at;
      expect(await kindOf(compressed.subarray(0, at + 40)), writer.name).toBe("png_card_damaged");
    }
    // A whole card before the cut one is read: the first of a keyword is the one read.
    expect((await read(join(withChunks(tEXt("chara", whole)).subarray(0, -12), tEXt("chara", whole).subarray(0, 100)))).character.name)
      .toBe("Arisen of the Gate");
    // Cut before its keyword is there, or in the image before any card: no card can be told.
    expect(await kindOf(png.subarray(0, card.at + 10))).toBe("png_without_card");
    const image = [...chunks(png)].find((c) => c.type === "IDAT")!;
    expect(await kindOf(png.subarray(0, image.at + 10))).toBe("png_without_card");
    // Another keyword cut short is no card either.
    const comment = withChunks(tEXt("comment", whole));
    expect(await kindOf(comment.subarray(0, comment.length - 12 - 100))).toBe("png_without_card");
  });

  test("a compressed chunk that inflates past the bound is refused, and nothing else is decompressed", async () => {
    let made = 0;
    const written: number[] = [];
    const Inflate = globalThis.DecompressionStream;
    // The real stream behind one that notes the size of every piece written to it: a browser
    // inflates a whole piece before the first read, so no piece may be more than a slice.
    vi.stubGlobal("DecompressionStream", class {
      readonly readable: ReadableStream<Uint8Array>;
      readonly writable: WritableStream<BufferSource>;
      constructor(format: CompressionFormat) {
        made++;
        const inflate = new Inflate(format);
        const writer = inflate.writable.getWriter();
        this.readable = inflate.readable;
        this.writable = new WritableStream({
          write(piece) {
            written.push(piece.byteLength);
            return writer.write(piece);
          },
          close: () => writer.close(),
          abort: (reason) => writer.abort(reason),
        });
      }
    });
    const cancel = vi.spyOn(ReadableStreamDefaultReader.prototype, "cancel");
    // Large enough to be written in several slices.
    const zeros = await deflate(new Uint8Array(64 * 1024 * 1024));
    expect(zeros.length).toBeGreaterThan(3 * 16384);
    const other = await deflate(utf8("a comment that is never inflated"));
    const png = withChunks(zTXt("comment", other), zTXt("chara", zeros));

    const texts = await pngTexts(png, 1024 * 1024);
    expect(texts.has("chara")).toBe(false);
    expect(cancel).toHaveBeenCalled();
    expect(made).toBe(1);
    expect(written.length).toBeGreaterThan(0);
    expect(Math.max(...written)).toBeLessThanOrEqual(16384);
    expect(texts.get("comment")).toBe(String.fromCharCode(...other));
  });

  test("a card chunk given up at the bound is told as a card too large, not as no card", async () => {
    // deflateSync: a stream of 61 MB of zeros, in well under a megabyte.
    const zeros = deflateSync(new Uint8Array(61 * 1024 * 1024));
    expect(await kindOf(withChunks(zTXt("chara", zeros)))).toBe("card_too_large");
    // A card beside it is read all the same.
    expect((await read(withChunks(zTXt("ccv3", zeros), tEXt("chara", base64(BACKFILL))))).character.name).toBe("Arisen of the Gate");
    expect(await kindOf(withChunks(tEXt("comment", "no card")))).toBe("png_without_card");
    // A time of its own: each read inflates up to the bound, sixty megabytes in thousands of small
    // pieces, a fraction of a second on a quiet machine and tens of seconds on a busy one.
  }, 60_000);

  test("a PNG with two cards that read differently keeps the other one", async () => {
    const other = BACKFILL.replace('"name": "Arisen of the Gate"', '"name": "Arisen, retold"');
    const card = await read(withChunks(tEXt("ccv3", base64(RISU_V3)), tEXt("chara", base64(other))));
    expect(card.character.name).toBe("Arisen of the Gate");
    expect(card.original).toEqual({ text: RISU_V3, format: "png", other_text: other });
    expect(card.report.kept).toContainEqual({ key: "otherChunk" });
  });

  test("a V2 backfill that differs only by its decorators is no other card", async () => {
    const card = await read(withChunks(tEXt("ccv3", base64(RISU_V3)), tEXt("chara", base64(BACKFILL))));
    expect(card.original).toEqual({ text: RISU_V3, format: "png", other_text: null });
    expect(card.report.kept.map((line) => line.key)).not.toContain("otherChunk");

    // The warning the V3 specification suggests for its V2 copy, added to the notes or in their place.
    const warning = "This character card is Character Card V3, but it is loaded as a Character Card V2. "
      + "Please use a Character Card V3 compatible application to use this character card properly.";
    const notes = "A guardian, written by hand for the tests.";
    for (const backfillNotes of [`${warning}\n\n${notes}`, `${notes}\n${warning}`, warning]) {
      const backfill = BACKFILL.replace(`"creator_notes": "${notes}"`, `"creator_notes": ${JSON.stringify(backfillNotes)}`);
      expect(backfill).not.toBe(BACKFILL);
      const warned = await read(withChunks(tEXt("ccv3", base64(RISU_V3)), tEXt("chara", base64(backfill))));
      expect(warned.original.other_text).toBeNull();
    }
    // Notes that say something else are another card all the same.
    const retold = BACKFILL.replace(`"creator_notes": "${notes}"`, `"creator_notes": "${warning} A keeper, retold."`);
    const other = await read(withChunks(tEXt("ccv3", base64(RISU_V3)), tEXt("chara", base64(retold))));
    expect(other.original.other_text).toBe(retold);
  });
});

describe("the cards written into a PNG", () => {
  test("the two cards replace every old card chunk, compressed or not, and nothing else", async () => {
    const asset = tEXt("chara-ext-asset_:0", base64("an image"));
    const png = withChunks(zTXt("chara", await deflate(utf8(base64(BACKFILL)))), tEXt("CCV3", base64(RISU_V3)), asset);
    const out = new Uint8Array(await withCards(png as Uint8Array<ArrayBuffer>, { v: 2 }, { v: 3 }).arrayBuffer());

    const before = [...chunks(png)];
    const after = [...chunks(out)];
    expect(after.map((c) => c.type)).toEqual(["IHDR", "IDAT", "tEXt", "tEXt", "tEXt", "IEND"]);
    // The image is the same, byte for byte.
    for (const type of ["IHDR", "IDAT"]) {
      expect(after.find((c) => c.type === type)!.data).toEqual(before.find((c) => c.type === type)!.data);
    }
    expect(out.subarray(after[2].at, after[2].at + asset.length)).toEqual(asset);
    const texts = await pngTexts(out);
    expect([...texts.keys()]).toEqual(["chara-ext-asset_:0", "chara", "ccv3"]);
    const card = (keyword: string) => JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(texts.get(keyword)!), (c) => c.charCodeAt(0))));
    expect(card("chara")).toEqual({ v: 2 });
    expect(card("ccv3")).toEqual({ v: 3 });
  });
});
