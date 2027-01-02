import { expect, test, vi } from "vitest";
import { AT_ONCE, portraitQueue } from "./wholePortraits";

/** The queue on a source whose answers the test gives, one by one. */
function harness() {
  const asked: string[] = [];
  const answers = new Map<string, { give: (url: string | null) => void; fail: () => void }>();
  const queue = portraitQueue((name) => {
    asked.push(name);
    return new Promise((give, refuse) => answers.set(name, { give, fail: () => refuse(new Error("no answer")) }));
  });
  /** A card of the page, `away` px from the screen. */
  const card = (name: string, away = 0) => {
    const seat = { name, far: away, away: () => seat.far, show: vi.fn<(url: string) => void>() };
    return { seat, show: seat.show, leave: queue.want(seat) };
  };
  const settle = async (name: string, url: string | null | "fails") => {
    if (url === "fails") answers.get(name)!.fail();
    else answers.get(name)!.give(url);
    await new Promise((done) => setTimeout(done));
  };
  return { queue, asked, card, settle };
}

test("two are read at a time, and each is given to its own card", async () => {
  const { asked, card, settle } = harness();
  const cards = ["a", "b", "c", "d"].map((name) => card(name));
  expect(AT_ONCE).toBe(2);
  expect(asked).toEqual(["a", "b"]);
  await settle("b", "data:b");
  expect(asked).toEqual(["a", "b", "c"]);
  for (const name of ["a", "c", "d"]) await settle(name, `data:${name}`);
  expect(cards.map(({ show }) => show.mock.calls)).toEqual([[["data:a"]], [["data:b"]], [["data:c"]], [["data:d"]]]);
});

test("the next one read is the nearest to the screen then, not the first that asked", async () => {
  const { asked, card, settle } = harness();
  for (const name of ["a", "b"]) card(name);
  const far = card("far", 400);
  card("near", 30);
  card("seen", 0);
  await settle("a", "data:a");
  expect(asked.at(-1)).toBe("seen");
  // The page scrolls meanwhile.
  far.seat.far = 0;
  await settle("b", "data:b");
  expect(asked.at(-1)).toBe("far");
});

test("a card that leaves before its turn is never read, and one that leaves during it is shown nothing and read once", async () => {
  const { queue, asked, card, settle } = harness();
  const a = card("a");
  card("b");
  const c = card("c");
  c.leave();
  a.leave();
  await settle("a", "data:a");
  await settle("b", "data:b");
  expect(asked).toEqual(["a", "b"]);
  expect(a.show).not.toHaveBeenCalled();
  // What was read is there when its card comes back.
  expect(queue.known("a")).toBe("data:a");
  const back = card("a");
  expect(back.show).toHaveBeenCalledExactlyOnceWith("data:a");
  expect(asked).toEqual(["a", "b"]);
});

test("two cards that show one portrait read it once", async () => {
  const { asked, card, settle } = harness();
  const both = [card("a"), card("a")];
  expect(asked).toEqual(["a"]);
  await settle("a", "data:a");
  for (const { show } of both) expect(show).toHaveBeenCalledExactlyOnceWith("data:a");
});

test("a read that fails shows nothing, lets the next one go, and is made again only when its card comes back", async () => {
  const { queue, asked, card, settle } = harness();
  const a = card("a");
  for (const name of ["b", "c"]) card(name);
  await settle("a", "fails");
  expect(a.show).not.toHaveBeenCalled();
  expect(queue.known("a")).toBeNull();
  for (const name of ["b", "c"]) await settle(name, `data:${name}`);
  expect(asked).toEqual(["a", "b", "c"]);
  card("a");
  expect(asked).toEqual(["a", "b", "c", "a"]);
});

test("a portrait that is not there shows nothing and is not asked for again", async () => {
  const { asked, card, settle } = harness();
  const a = card("a");
  await settle("a", null);
  expect(a.show).not.toHaveBeenCalled();
  expect(card("a").show).not.toHaveBeenCalled();
  expect(asked).toEqual(["a"]);
});
