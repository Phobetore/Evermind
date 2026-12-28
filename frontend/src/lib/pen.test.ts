import { describe, expect, it } from "vitest";
import { penned, penStart, type PenStart } from "./pen";

/** What the pen writes where it adds something, which every test but one expects. */
function written(start: PenStart, text: string): { box: string; suggestion: string } {
  const result = penned(start, text);
  if (result === null) throw new Error("the pen added nothing");
  return result;
}

describe("the pen", () => {
  it("goes on from what is typed, with the space that goes between", () => {
    const start = penStart("*Je pose la lanterne.*", "", null);
    expect(start).toEqual({ head: null, draft: "*Je pose la lanterne.*" });
    expect(penned(start, "Puis je recule.")).toEqual({
      box: "*Je pose la lanterne.* Puis je recule.",
      suggestion: " Puis je recule.",
    });
  });

  it("leaves out what the model says again of what is typed", () => {
    const start = penStart("Je pose la lanterne sur la table", "", null);
    expect(written(start, "Je pose la lanterne sur la table et je recule.").box)
      .toBe("Je pose la lanterne sur la table et je recule.");
  });

  it("goes on with an action left open as one action, which the model opens again, closes too early or never closes", () => {
    const start = penStart("*Je pose la lanterne sur le quai et", "", null);
    const whole = "*Je pose la lanterne sur le quai et je regarde la mer.* Déjà ?";
    for (const text of [
      "je regarde la mer.* Déjà ?", "je regarde la mer. Déjà ?", "*je regarde la mer.* Déjà ?", "* je regarde la mer. Déjà ?",
      "*Je pose la lanterne sur le quai et* je regarde la mer. Déjà ?",
    ]) {
      const { box, suggestion } = written(start, text);
      expect(box, text).toBe(whole);
      // What was typed is found again when the pen is pressed again.
      expect(penStart(box, suggestion, null), text).toEqual(start);
    }
  });

  it("adds nothing when the model only says again what is typed, and the box stays as it was", () => {
    const start = penStart("Je pose la lanterne sur la table", "", null);
    expect(penned(start, "Je pose la lanterne sur la table")).toBeNull();
    expect(penned(start, "  Je pose la lanterne sur la table \n")).toBeNull();
    // Nothing typed: what the model wrote is all there is, as before.
    expect(penned(penStart("", "", null), "*Je souris.*")).not.toBeNull();
  });

  it("writes no space after one that is typed", () => {
    expect(written(penStart("Je dis ", "", null), "bonjour.").box).toBe("Je dis bonjour.");
  });

  it("replaces only its own suggestion when pressed again", () => {
    const first = written(penStart("Je dis", "", null), "bonjour.");
    const again = penStart(first.box, first.suggestion, null);
    expect(again).toEqual({ head: null, draft: "Je dis" });
    expect(written(again, "adieu.").box).toBe("Je dis adieu.");
  });

  it("goes on from nothing in a box of spaces, as from an empty one", () => {
    expect(penStart(" \n ", "", null)).toEqual({ head: null, draft: "" });
    expect(penned(penStart(" \n ", "", null), "*Je souris.*")).toEqual({ box: "*Je souris.*", suggestion: "*Je souris.*" });
  });

  it("keeps what was typed and changed after a suggestion, which is the start now", () => {
    expect(penStart("Je dis bonjour, puis", " bonjour.", null)).toEqual({ head: null, draft: "Je dis bonjour, puis" });
  });

  it("takes a message on its way for no start, and writes under it", () => {
    const start = penStart("Passe donc.", "", "Passe donc.");
    expect(start).toEqual({ head: "Passe donc.", draft: "" });
    const first = written(start, "*Je souris.*");
    expect(first.box).toBe("Passe donc.\n*Je souris.*");
    expect(written(penStart(first.box, first.suggestion, "Passe donc."), "*Je ris.*").box).toBe("Passe donc.\n*Je ris.*");
    // What is typed under it is the start of the next.
    expect(written(penStart("Passe donc.\nEt je", "", "Passe donc."), "m'assieds.").box).toBe("Passe donc.\nEt je m'assieds.");
  });

  it("reads a box that only begins with the words of a message on its way as typed", () => {
    expect(penStart("Passe donc. Et viens.", "", "Passe donc.")).toEqual({ head: null, draft: "Passe donc. Et viens." });
  });
});
