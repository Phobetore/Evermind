import type { Persona } from "@/types";

/** What the model reads for the player when no persona is played (prompting/engine.py, engine/chat.ts). */
export const NO_PERSONA_NAME = "User";

/** The persona a conversation is played as, found as the server finds it: its own while it exists,
 *  else the one marked as the default, else none. */
export function personaPlayed(personas: readonly Persona[], own: string | null): Persona | null {
  return personas.find((persona) => persona.id === own) ?? personas.find((persona) => persona.is_default) ?? null;
}
