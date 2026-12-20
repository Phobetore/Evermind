import { afterEach, describe, expect, test, vi } from "vitest";
import { SHOWN_TEXT_BOUND, cardText, clockTime, downloadBlob, fileSize, firstCodePoints, isolated, mediumPortrait, namesFit, previewMacros, smallPortrait } from "./utils";

describe("a card's text for people", () => {
  test("a card's own text is shown as its rules have it", () => {
    const text = "{{// x}}<USER> {{random:a,b}} {{char}}";
    // The old rules put in the two names and nothing else, as the engine does.
    expect(cardText(text, 1, "Ilse", "Tom")).toBe("{{// x}}<USER> {{random:a,b}} Ilse");
    expect(cardText(text, 2, "Ilse", "Tom")).toBe("Tom a / b Ilse");
  });

  test("names are not put in where they would make the text too long", () => {
    const name = "n".repeat(200);
    const timed = (run: () => void) => {
      const start = performance.now();
      run();
      expect(performance.now() - start).toBeLessThan(50);
    };

    // 400 000 characters and a name of 200 for each of 80 000 markers: 16.4 million.
    const tags = "<BOT>".repeat(80_000);
    timed(() => expect(previewMacros(tags, name, "Tom")).toBe(tags));
    timed(() => expect(cardText(tags, 2, name, "Tom")).toBe(tags));

    const markers = "{{char}}".repeat(80_000);
    timed(() => expect(cardText(markers, 1, name, "Tom")).toBe(markers));
    timed(() => expect(cardText(markers, 2, name, "Tom")).toBe(markers));

    // Each comma of a choice is shown as " / ": 6 million characters and 12 million more.
    const commas = "{{random:" + ",".repeat(6_000_000) + "}}";
    timed(() => expect(namesFit(commas, "", "")).toBe(false));
    timed(() => expect(previewMacros(commas, "", "")).toBe(commas));
    // A long run is counted to its last separator: a third of the bound in commas fits, one more not.
    const third = ",".repeat(SHOWN_TEXT_BOUND / 3);
    expect(namesFit(third, "", "")).toBe(true);
    expect(namesFit(third + ":", "", "")).toBe(false);
    // And the markers around a run still count: 62 characters, two names and sixty separators.
    const around = "<" + ",".repeat(20) + ":".repeat(20) + "<" + ",:".repeat(10);
    expect(around.length).toBe(62);
    const exact = "n".repeat((SHOWN_TEXT_BOUND - 62 - 120) / 2);
    expect(namesFit(around, exact, "Tom")).toBe(true);
    expect(namesFit(around, exact + "n", "Tom")).toBe(false);

    // An ordinary text stays far below the bound: a hundred thousand characters, ten thousand "<"
    // and ten thousand commas among them.
    const ordinary = ("<," + "x".repeat(8)).repeat(10_000);
    expect(ordinary.length).toBe(100_000);
    expect(namesFit(ordinary, name, "Tom")).toBe(true);

    // A name that holds markers is put in, and its markers after it: each marker counts for more.
    const nickname = "{{user}}".repeat(25);
    expect(nickname.length).toBe(200);
    const many = "<BOT>".repeat(70_000);
    expect(namesFit(many, nickname, name)).toBe(false);
    expect(previewMacros(many, nickname, name)).toBe(many);
    expect(cardText(many, 2, nickname, name)).toBe(many);

    expect(namesFit("<BOT> waits", "{{user}} the keeper", "Tom")).toBe(true);
    expect(previewMacros("<BOT> waits", "{{user}} the keeper", "Tom")).toBe("Tom the keeper waits");
  });

  test("the start of a text is cut between characters", () => {
    const text = "a".repeat(1_999) + "😀" + "b";
    expect(firstCodePoints(text, 2_000)).toBe("a".repeat(1_999) + "😀");

    const long = "x".repeat(15 * 1024 * 1024);
    // repeat() builds the string in pieces, which the first read joins: that is not the cut's time.
    expect(long.indexOf("y")).toBe(-1);
    const start = performance.now();
    const cut = firstCodePoints(long, 2_000);
    expect(performance.now() - start).toBeLessThan(5);
    expect([...cut]).toHaveLength(2_000);

    expect(firstCodePoints("short 😀", 2_000)).toBe("short 😀");
  });
});

describe("the copy of a portrait", () => {
  const whole = "api/media/face.png";
  test("a small picture reads the 480 copy, and the whole picture until it exists", () => {
    expect(smallPortrait({ avatar_url: whole, avatar_thumb_url: "api/media/face-480.webp" })).toBe("api/media/face-480.webp");
    expect(smallPortrait({ avatar_url: whole, avatar_thumb_url: null })).toBe(whole);
    expect(smallPortrait({ avatar_url: null, avatar_thumb_url: null })).toBeNull();
  });

  test("a larger picture reads the 960 copy, and the whole picture until it exists", () => {
    expect(mediumPortrait({ avatar_url: whole, avatar_backdrop_url: "api/media/face-960.webp" })).toBe("api/media/face-960.webp");
    expect(mediumPortrait({ avatar_url: whole, avatar_backdrop_url: null })).toBe(whole);
    expect(mediumPortrait({ avatar_url: null, avatar_backdrop_url: null })).toBeNull();
  });
});

describe("a name in a sentence", () => {
  test("is isolated, so that one written right to left keeps the sentence's order around it", () => {
    expect(isolated("ليلى")).toBe("\u2068ليلى\u2069");
    expect(`Spent with ${isolated("ليلى")} since the start: $1.20`.endsWith(": $1.20")).toBe(true);
  });

  test("an empty name stays empty: nothing is drawn around nothing", () => {
    expect(isolated("")).toBe("");
  });
});

describe("a file given to the person", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  test("its address outlasts the click, long enough for a device that asks before it reads the file", () => {
    vi.useFakeTimers();
    const link = { href: "", download: "", click: vi.fn() };
    vi.stubGlobal("document", { createElement: () => link });
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:a");
    const revoked = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    downloadBlob(new Blob(["words"]), "a.evermind");
    expect(link).toMatchObject({ href: "blob:a", download: "a.evermind" });
    expect(link.click).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(30_000);
    expect(revoked).not.toHaveBeenCalled();
    // Given back in the end: an address keeps its file in memory.
    vi.advanceTimersByTime(60_000);
    expect(revoked.mock.calls).toEqual([["blob:a"]]);
  });

  test("its size is told as the language writes it, on one line", () => {
    expect(fileSize(1_240_000, "fr")).toBe("1,2\u202fMo");
    expect(fileSize(1_240_000, "en")).toBe("1.2\u00a0MB");
    expect(fileSize(1_240_000, "de")).toBe("1,2\u00a0MB");
    expect(fileSize(1_240_000, "es")).toBe("1,2\u00a0MB");
    expect(fileSize(64 * 1024 * 1024, "en")).toBe("67.1\u00a0MB");
    expect(fileSize(12_300, "fr")).toBe("12\u202fko");
    // Never "0", nor a thousand of the smaller unit.
    expect(fileSize(120, "en")).toBe("1\u00a0kB");
    expect(fileSize(999_900, "en")).toBe("1\u00a0MB");
    // Nor a thousand of the one after.
    expect(fileSize(999_900_000, "en")).toBe("999.9\u00a0MB");
    expect(fileSize(999_950_000, "en")).toBe("1\u00a0GB");
    expect(fileSize(1_834_000_000, "fr")).toBe("1,8\u202fGo");
    expect(fileSize(1_834_000_000, "de")).toBe("1,8\u00a0GB");
    expect(fileSize(12_340_000_000, "es")).toBe("12,3\u00a0GB");
  });
});

test("a moment is told by its hour, and with its day when that is not today", () => {
  const at = new Date(2026, 10, 12, 14, 5);
  const told = (locale: string, today: Date) => clockTime(at, locale, today).replace(/[\u202f\u00a0]/g, " ");
  expect(told("fr", new Date(2026, 10, 12, 23, 59))).toBe("14:05");
  expect(told("en", new Date(2026, 10, 12, 0, 1))).toBe("2:05 PM");
  expect(told("fr", new Date(2026, 10, 13, 0, 1))).toBe("12 novembre à 14:05");
  expect(told("de", new Date(2026, 10, 13, 0, 1))).toBe("12. November um 14:05");
  // The same day of another month is another day.
  // Joined one way or the other, by the browser's own tables.
  expect(told("es", new Date(2026, 11, 12, 14, 5))).toMatch(/^12 de noviembre(,| a las) 14:05$/);
});
