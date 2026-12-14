import { expect, test } from "vitest";
import { nameRead, personaPlayed } from "./persona";
import type { Persona } from "@/types";

const persona = (id: string, is_default = false): Persona => ({
  id, name: id, description: "", avatar_url: null, is_default, created_at: "", updated_at: "",
});

const alex = persona("alex", true);
const morgan = persona("morgan");

test("a conversation is played as its own persona, the marked one aside", () => {
  expect(personaPlayed([alex, morgan], "morgan")).toBe(morgan);
});

test("with none of its own, or one gone, it is played as the marked one, as the server plays it", () => {
  expect(personaPlayed([alex, morgan], null)).toBe(alex);
  expect(personaPlayed([alex, morgan], "gone")).toBe(alex);
});

test("with none marked and none of its own, it is played as none", () => {
  expect(personaPlayed([morgan], null)).toBeNull();
  expect(personaPlayed([], "gone")).toBeNull();
});

test("until the personas come, whom a conversation is played as is not known, which is not none", () => {
  expect(personaPlayed(null, "morgan")).toBeUndefined();
  expect(personaPlayed(null, null)).toBeUndefined();
});

test("the player is named as the model reads it once that is known, and by the interface's word until then", () => {
  expect(nameRead(morgan, "you")).toBe("morgan");
  expect(nameRead(null, "you")).toBe("User");
  expect(nameRead(undefined, "you")).toBe("you");
});
