import { expect, test } from "vitest";
import { personaPlayed } from "./persona";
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
