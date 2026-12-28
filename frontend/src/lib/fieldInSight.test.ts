import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { focusInPlace, keepFieldInSight } from "./fieldInSight";

// What a phone does cannot be had here: the page is a stand-in, and the rules are when the ask is made
// and of what. That it brings the field out from under the keyboard is e2e/keyboard-open.spec.ts's.

type Listener = (event: { target: unknown }) => void;

/** A page that hears one kind of event, with the focus where the last one put it. */
function pageOf(coarse = true) {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(pointer: coarse)" && coarse }));
  const listeners = new Set<Listener>();
  const page = {
    activeElement: null as unknown,
    addEventListener: (_: "focusin", heard: Listener) => void listeners.add(heard),
    removeEventListener: (_: "focusin", heard: Listener) => void listeners.delete(heard),
  };
  const stop = keepFieldInSight(page as unknown as Document);
  const focus = (target: unknown) => {
    page.activeElement = target;
    for (const heard of listeners) heard({ target });
  };
  return { page, focus, stop, listeners };
}

const asked: string[] = [];
const box = (name: string) => ({ scrollIntoView: (how: unknown) => asked.push(`${name} ${JSON.stringify(how)}`) });
const field = (name: string, tagName: string, type?: string, form: unknown = null) =>
  ({ ...box(name), tagName, type, closest: (selector: string) => (selector === "[data-chat-input]" ? form : null) });

beforeEach(() => {
  asked.length = 0;
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const NEAREST = '{"block":"nearest"}';

test("a field touched is brought in sight once its keyboard has had the time to open, and once more", () => {
  const { focus } = pageOf();
  focus(field("name", "INPUT", "text"));
  vi.advanceTimersByTime(300);
  expect(asked, "before the keyboard is up, there is nothing to come out of").toEqual([]);
  vi.advanceTimersByTime(100);
  expect(asked).toEqual([`name ${NEAREST}`]);
  vi.advanceTimersByTime(2_000);
  expect(asked, "a slow phone's keyboard comes later").toEqual([`name ${NEAREST}`, `name ${NEAREST}`]);
});

test("the box a message is typed in comes with its whole form, whose last row says how the reply is written", () => {
  const { focus } = pageOf();
  focus(field("box", "TEXTAREA", "textarea", box("form")));
  vi.advanceTimersByTime(1_000);
  expect(asked).toEqual([`form ${NEAREST}`, `form ${NEAREST}`]);
});

test("a field left meanwhile is not brought back, and the next one is asked for alone", () => {
  const { focus, page } = pageOf();
  focus(field("first", "INPUT", "text"));
  vi.advanceTimersByTime(200);
  page.activeElement = null;
  vi.advanceTimersByTime(1_000);
  expect(asked).toEqual([]);
  focus(field("first", "INPUT", "text"));
  vi.advanceTimersByTime(200);
  focus(field("second", "TEXTAREA", "textarea"));
  vi.advanceTimersByTime(1_000);
  expect(asked).toEqual([`second ${NEAREST}`, `second ${NEAREST}`]);
});

test.each([
  ["a mouse, which opens no keyboard", false, field("name", "INPUT", "text")],
  ["a box to tick", true, field("tick", "INPUT", "checkbox")],
  ["a slider", true, field("slider", "INPUT", "range")],
  ["a button", true, field("button", "BUTTON", "submit")],
  ["a list of choices, which the phone opens in a window of its own", true, field("choice", "SELECT", "select-one")],
])("nothing moves for %s", (_, coarse, target) => {
  const { focus } = pageOf(coarse);
  focus(target);
  vi.advanceTimersByTime(1_000);
  expect(asked).toEqual([]);
});

test("a field the page takes the focus to without moving stays where it is, until it is touched", () => {
  const { focus } = pageOf();
  const password = field("password", "INPUT", "password");
  const how: unknown[] = [];
  focusInPlace({ focus: (options: unknown) => (how.push(options), focus(password)) } as unknown as HTMLElement);
  vi.advanceTimersByTime(1_000);
  expect(how, "the browser is asked not to move either").toEqual([{ preventScroll: true }]);
  expect(asked).toEqual([]);
  focus(password);
  vi.advanceTimersByTime(1_000);
  expect(asked).toHaveLength(2);
});

test("it hears nothing more once it is stopped, what it was about to ask included", () => {
  const { focus, stop, listeners } = pageOf();
  focus(field("name", "INPUT", "text"));
  stop();
  vi.advanceTimersByTime(1_000);
  expect(asked).toEqual([]);
  expect(listeners.size).toBe(0);
});
