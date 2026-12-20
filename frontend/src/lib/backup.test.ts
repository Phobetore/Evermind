import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ExportProgress, PreparedExport } from "@/data";
import { translate } from "@/i18n/translate";

const downloaded: [Blob, string][] = [];
vi.mock("@/lib/utils", () => ({ downloadBlob: (blob: Blob, filename: string) => void downloaded.push([blob, filename]) }));

// The module keeps the export for the life of the page: each test starts a page.
async function load() {
  vi.resetModules();
  return import("./backup");
}

const BEGAN = new Date(2026, 10, 12, 14, 32);
beforeEach(() => {
  downloaded.splice(0);
  vi.useFakeTimers({ toFake: ["Date", "performance"], now: BEGAN });
});
afterEach(() => void vi.useRealTimers());

const none = { settings: 1, image: 0, persona: 0, character: 0, conversation: 0, message: 0, fact: 0, summary: 0 };

/** An export in `count` parts, with nothing to say of it. */
const prepared = (count = 1): PreparedExport => ({
  counts: none, incomplete: { characters: [], conversations: [] }, unread: { personas: [], characters: [], conversations: [] },
  too_large: { characters: [], conversations: [], with_character: [] }, images_missing: 0, writing: [],
  parts: Array.from({ length: count }, (_, n) => ({ blob: new Blob([`part ${n + 1}`]), filename: `${n + 1}.evermind`, bytes: 6 })),
});

/** What the page keeps of them where it draws from: nothing of what they hold. */
const told = ({ parts, ...report }: PreparedExport) => ({ ...report, parts: parts.map(({ filename, bytes }) => ({ filename, bytes })) });

/** What makes the files, answered by the test. As the edition's own does, it rejects with the reason of
 *  the signal when it is stopped, unless it is `deaf`. */
function stand({ deaf = false } = {}) {
  const asked: { tell: (at: ExportProgress) => void; signal: AbortSignal; give: (files: PreparedExport) => void; fail: (error: unknown) => void }[] = [];
  return {
    asked,
    prepare: (tell: (at: ExportProgress) => void, signal: AbortSignal) => new Promise<PreparedExport>((give, fail) => {
      if (!deaf) signal.addEventListener("abort", () => fail(signal.reason));
      asked.push({ tell, signal, give, fail });
    }),
  };
}

const settled = () => new Promise((resolve) => setTimeout(resolve));
const at = (done: number, total: number): ExportProgress => ({ done, total, stage: "conversations" });

describe("the export of a page", () => {
  test("goes from the start to its files, telling whoever looks at each step", async () => {
    const { getBackup, prepareBackup, subscribeBackup } = await load();
    const steps: string[] = [];
    const leave = subscribeBackup(() => void steps.push(getBackup().step));
    const backup = stand();
    expect(getBackup()).toEqual({ step: "start" });
    prepareBackup(backup);
    expect(getBackup()).toEqual({ step: "reading", at: null });
    backup.asked[0].tell(at(3, 12));
    expect(getBackup()).toEqual({ step: "reading", at: at(3, 12) });
    const files = prepared();
    vi.setSystemTime(BEGAN.getTime() + 900_000);
    backup.asked[0].give(files);
    await settled();
    // Dated from when it began: what was written since may have been written after it was read.
    expect(getBackup()).toEqual({ step: "ready", files: told(files), since: BEGAN, asked: [] });
    expect(steps).toEqual(["reading", "reading", "ready"]);
    leave();
  });

  test("goes on with nobody looking, and is there for whoever looks next", async () => {
    const { getBackup, prepareBackup, subscribeBackup } = await load();
    const leave = subscribeBackup(() => {});
    const backup = stand();
    prepareBackup(backup);
    leave();
    expect(backup.asked[0].signal.aborted).toBe(false);
    backup.asked[0].tell(at(5, 12));
    expect(getBackup()).toEqual({ step: "reading", at: at(5, 12) });
    backup.asked[0].give(prepared());
    await settled();
    expect(getBackup().step).toBe("ready");
  });

  test("is one at a time: asked twice, it is made once", async () => {
    const { prepareBackup } = await load();
    const backup = stand();
    prepareBackup(backup);
    prepareBackup(backup);
    expect(backup.asked).toHaveLength(1);
    expect(backup.asked[0].signal.aborted).toBe(false);
  });

  test("stopped, goes back to the start without a word, whatever it fails with", async () => {
    const { getBackup, prepareBackup, stopBackup } = await load();
    const backup = stand({ deaf: true });
    prepareBackup(backup);
    stopBackup();
    expect(backup.asked[0].signal.aborted).toBe(true);
    expect(getBackup()).toEqual({ step: "start" });
    backup.asked[0].fail(new Error("the storage gave no answer"));
    await settled();
    expect(getBackup()).toEqual({ step: "start" });
  });

  test("stopped as it ended, or while it was told of, shows nothing of it", async () => {
    const { getBackup, prepareBackup, stopBackup } = await load();
    const backup = stand({ deaf: true });
    prepareBackup(backup);
    stopBackup();
    backup.asked[0].tell(at(4, 12));
    expect(getBackup()).toEqual({ step: "start" });
    backup.asked[0].give(prepared());
    await settled();
    expect(getBackup()).toEqual({ step: "start" });
  });

  test("one stopped takes nothing from the one prepared after it", async () => {
    const { getBackup, prepareBackup, stopBackup } = await load();
    const backup = stand({ deaf: true });
    prepareBackup(backup);
    stopBackup();
    prepareBackup(backup);
    expect(backup.asked).toHaveLength(2);
    backup.asked[0].tell(at(9, 12));
    backup.asked[0].fail(new Error("late"));
    await settled();
    expect(getBackup()).toEqual({ step: "reading", at: null });
    expect(backup.asked[1].signal.aborted).toBe(false);
  });

  test("that fails says with what, and can be prepared again", async () => {
    const { getBackup, prepareBackup } = await load();
    const backup = stand();
    const error = new Error("no answer");
    prepareBackup(backup);
    backup.asked[0].fail(error);
    await settled();
    expect(getBackup()).toEqual({ step: "failed", error });
    prepareBackup(backup);
    expect(getBackup()).toEqual({ step: "reading", at: null });
  });

  // An edition that throws before it gives a promise.
  test("that fails at once is a failure too", async () => {
    const { getBackup, prepareBackup } = await load();
    const error = new Error("at once");
    prepareBackup({ prepare: () => { throw error; } });
    await settled();
    expect(getBackup()).toEqual({ step: "failed", error });
  });
});

describe("the files of a page", () => {
  async function ready(count: number) {
    const page = await load();
    const backup = stand();
    const files = prepared(count);
    page.prepareBackup(backup);
    backup.asked[0].give(files);
    await settled();
    return { ...page, backup, files };
  }

  test("none is downloaded by itself; each is on the tap that asks for it, and marked", async () => {
    const { getBackup, downloadPart, files } = await ready(3);
    expect(downloaded).toEqual([]);
    downloadPart(1);
    expect(downloaded).toEqual([[files.parts[1].blob, "2.evermind"]]);
    expect(getBackup()).toMatchObject({ step: "ready", files: told(files), asked: [1] });
    downloadPart(0);
    expect(getBackup()).toMatchObject({ asked: [1, 0] });
    // Asked for again, as a download that was refused is: it is downloaded again, and marked once.
    downloadPart(1);
    expect(downloaded).toHaveLength(3);
    expect(getBackup()).toMatchObject({ asked: [1, 0] });
  });

  test("a double tap downloads one file, and a tap after it another", async () => {
    const { downloadPart } = await ready(2);
    downloadPart(0);
    vi.advanceTimersByTime(450);
    downloadPart(0);
    expect(downloaded).toHaveLength(1);
    // Another part is another tap, however soon.
    downloadPart(1);
    expect(downloaded.map(([, name]) => name)).toEqual(["1.evermind", "2.evermind"]);
    vi.advanceTimersByTime(550);
    downloadPart(1);
    expect(downloaded).toHaveLength(3);
  });

  test("are let go after a question: on those never asked for while there are some, then on them all", async () => {
    const questions = async (count: number, taps: number[]) => {
      const { getBackup, downloadPart, askedBefore } = await ready(count);
      const question = () => {
        const now = getBackup();
        if (now.step !== "ready") throw new Error(now.step);
        const { key, count } = askedBefore(now);
        return `${key} ${count}`;
      };
      const asked = [question()];
      for (const part of taps) {
        vi.advanceTimersByTime(600);
        downloadPart(part);
        asked.push(question());
      }
      return asked;
    };
    expect(await questions(3, [1, 1, 0, 2, 2])).toEqual(["lost 3", "lost 2", "lost 2", "lost 1", "look 3", "look 3"]);
    expect(await questions(1, [0])).toEqual(["lostFile 1", "look 1"]);
    // The question itself is of all of them, whether some were asked for or none.
    const { getBackup, downloadPart, whatIsAsked } = await ready(3);
    const t = (key: string, vars?: Record<string, string | number>) => translate("en", key, vars);
    const asked = () => {
      const now = getBackup();
      if (now.step !== "ready") throw new Error(now.step);
      return [whatIsAsked(now, "drop", t), whatIsAsked(now, "again", t).question];
    };
    expect(asked()).toEqual([
      { question: "Remove these files?", details: "3 parts have not been downloaded yet, and will be gone. Your stories stay as they are." },
      "Prepare the export again?",
    ]);
    downloadPart(1);
    downloadPart(0);
    expect(asked()[0]).toEqual({
      question: "Remove these files?", details: "1 part has not been downloaded yet, and will be gone. Your stories stay as they are.",
    });
  });

  test("what they hold is never in what the page draws from, which a screen keeps after they are let go", async () => {
    const { getBackup } = await ready(2);
    expect(JSON.stringify(getBackup(), (_, value: unknown) => (value instanceof Blob ? "a file" : value))).not.toContain("a file");
  });

  test("are let go when the person is done with them, and when others are prepared", async () => {
    const { getBackup, dropBackup, prepareBackup, backup } = await ready(1);
    dropBackup();
    expect(getBackup()).toEqual({ step: "start" });
    prepareBackup(backup);
    backup.asked[1].give(prepared());
    await settled();
    prepareBackup(backup);
    // Before the others are there: two exports at once would weigh twice on a phone.
    expect(getBackup()).toEqual({ step: "reading", at: null });
  });

  test("a part asked for with no file ready is nothing", async () => {
    const { downloadPart, dropBackup, getBackup } = await ready(1);
    downloadPart(4);
    dropBackup();
    downloadPart(0);
    expect(downloaded).toEqual([]);
    expect(getBackup()).toEqual({ step: "start" });
  });
});
