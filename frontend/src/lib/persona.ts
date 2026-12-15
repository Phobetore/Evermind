import type { Persona } from "@/types";

/** What the model reads for the player when no persona is played (prompting/engine.py, engine/chat.ts). */
export const NO_PERSONA_NAME = "User";

/** The persona a conversation is played as, found as the server finds it: its own while it exists,
 *  else the one marked as the default, else none (null). Undefined while the personas are not known. */
export function personaPlayed(personas: readonly Persona[] | null, own: string | null): Persona | null | undefined {
  if (!personas) return undefined;
  return personas.find((persona) => persona.id === own) ?? personas.find((persona) => persona.is_default) ?? null;
}

/** The name a conversation's screens give the player where its card says {{user}}: the one the model
 *  reads, so that the screen and the story agree. Until the personas are known, or if they cannot be
 *  had, `unknown`, a word of the interface: "User" would be a name the story may never say. */
export function nameRead(persona: Persona | null | undefined, unknown: string): string {
  return persona === undefined ? unknown : (persona?.name ?? NO_PERSONA_NAME);
}
