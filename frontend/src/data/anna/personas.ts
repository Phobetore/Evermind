/** Personas: one root each, `per/{id}`, and the default named once, in `set/app`, so that two
 *  windows marking two personas can never leave two marked. */
import type { Persona } from "@/types";
import type { DataSource } from "../contract";
import { DataError } from "../errors";
import type { PersonaInput } from "../types";
import { flagField, isId, nameField, stamp, textField } from "./characters";
import { checkWritable, refused } from "./input";
import * as kv from "./kv";
import { placed, prepare, unnamed, whole as wholeImage, type Stored } from "./media";
import { keys } from "./schema";
import type { App } from "./settings";

/** `per/{id}`. Each field is named, though a root written by hand may lack any but the first two:
 *  an export says of each where it goes. */
export type PersonaRoot = {
  id: string;
  name: string;
  description?: string;
  avatar?: Stored | null;
  created_at?: string;
  updated_at?: string;
};

/** As for a card: room under a value for the list of writes `kv` adds. */
const MAX_PERSONA = 250_000;

const notFound = () => new DataError("Persona not found.", { kind: "not_found", resource: "persona", status: 404 });
const tooLarge = (resource: "persona" | "portrait") =>
  new DataError("Too large to be kept.", { kind: "value_too_large", resource });

/** A root over what one persona may weigh is refused, saying what is too large, before anything is
 *  written: left to the storage, the refusal would name nothing. */
function fits(root: PersonaRoot): PersonaRoot {
  if (kv.sizeOf(root) > MAX_PERSONA) throw tooLarge("persona");
  return root;
}

/** `PersonaIn` when `partial` is false, `PersonaUpdate` when it is true: only what is given there,
 *  a null saying nothing. */
export function checkedPersona(input: unknown, partial: boolean): Partial<PersonaInput> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw refused("Input should be a valid dictionary");
  }
  checkWritable(input);
  const given = (name: keyof PersonaInput) => {
    const value = (input as Record<string, unknown>)[name];
    return value !== undefined && !(partial && value === null);
  };
  const read = input as Record<string, unknown>;
  const out: Partial<PersonaInput> = {};
  if (given("name")) out.name = nameField(read.name);
  else if (!partial) throw refused("Field required");
  if (given("description")) out.description = textField(read.description);
  else if (!partial) out.description = "";
  if (given("is_default")) out.is_default = flagField(read.is_default);
  else if (!partial) out.is_default = false;
  return out;
}

const textOf = (value: unknown) => (typeof value === "string" ? value : "");

/** A persona as the interface reads it: a name and a description always, never null. */
async function shown(value: PersonaRoot, isDefault: boolean, whole: boolean): Promise<Persona> {
  const avatar = value.avatar ?? null;
  let avatarUrl: string | null = null;
  if (avatar) avatarUrl = (whole ? await wholeImage(avatar.media) : null) ?? avatar.thumb ?? null;
  return {
    id: value.id,
    name: textOf(value.name),
    description: textOf(value.description),
    avatar_url: avatarUrl,
    is_default: isDefault,
    created_at: textOf(value.created_at),
    updated_at: textOf(value.updated_at),
  };
}

/** The default as `set/app` names it now. One that names no persona is no default. */
async function marked(): Promise<string | null> {
  return (await kv.read<App>(keys.settings))?.value.default_persona ?? null;
}

const mark = (id: string) =>
  kv.update<App>(keys.settings, (app) => (app && app.default_persona !== id ? { ...app, default_persona: id } : undefined));

const unmark = (id: string) =>
  kv.update<App>(keys.settings, (app) => (app && app.default_persona === id ? { ...app, default_persona: null } : undefined));

async function list(): Promise<Persona[]> {
  const [roots, isDefault] = await Promise.all([kv.readAll<PersonaRoot>("per/"), marked()]);
  const out = await Promise.all(roots.map(({ value }) => shown(value, value.id === isDefault, false)));
  return out.sort(personaOrder);
}

/** The default first, then the oldest first, as the server's ORDER BY. */
export function personaOrder(a: Pick<Persona, "is_default" | "created_at">, b: Pick<Persona, "is_default" | "created_at">): number {
  return Number(b.is_default) - Number(a.is_default) || (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0);
}

async function create(input: PersonaInput): Promise<Persona> {
  const fields = checkedPersona(input, false);
  const id = kv.id32();
  const now = stamp();
  // As the server: the first persona ever made is the default, counted before anything is written.
  const others = (await kv.listKeys("per/")).length;
  const isDefault = fields.is_default === true || others === 0;
  // Measured before the mark: a persona refused for its size takes no mark either.
  const root = fits({
    id, name: fields.name!, description: fields.description ?? "", avatar: null, created_at: now, updated_at: now,
  });
  // The mark first: a creation stopped after it names a persona that is not there, which reads as
  // no default; stopped the other way round, a persona asked for as the default would not be.
  if (isDefault) await mark(id);
  const made = await kv.update<PersonaRoot>(keys.persona(id), (current) => (current ? undefined : root), { create: true });
  return shown(made.after!, isDefault, true);
}

async function update(id: string, input: Partial<PersonaInput>): Promise<Persona> {
  if (!isId(id)) throw notFound();
  const fields = checkedPersona(input, true);
  const now = stamp();
  const done = await kv.update<PersonaRoot>(keys.persona(id), (current) => {
    if (!current) throw notFound();
    const next: PersonaRoot = { ...current, updated_at: now };
    if (fields.name !== undefined) next.name = fields.name;
    if (fields.description !== undefined) next.description = fields.description;
    return fits(next);
  });
  // Marking one takes the mark from the others; unmarking leaves none, and nobody else is promoted.
  let app: App | null = null;
  if (fields.is_default === true) app = (await mark(id)).after;
  else if (fields.is_default === false) app = (await unmark(id)).after;
  const isDefault = (app ? app.default_persona : await marked()) === id;
  return shown(done.after!, isDefault, true);
}

/** The mark first, then the persona, then its image. Conversations played as it go on with no
 *  persona: their reads find nothing under its id. */
async function remove(id: string): Promise<void> {
  if (!isId(id)) throw notFound();
  const found = await kv.read<PersonaRoot>(keys.persona(id));
  if (!found) throw notFound();
  await unmark(id);
  if (!(await kv.remove(keys.persona(id)))) throw notFound();
  const image = found.value.avatar?.media;
  if (image) kv.later(() => kv.remove(keys.media(image)));
}

async function uploadAvatar(id: string, file: File): Promise<Persona> {
  // The file is checked first, as the server checks it before it looks for the persona.
  const image = await prepare(file, "avatar");
  if (!isId(id)) throw notFound();
  const now = stamp();
  const done = await kv.update<PersonaRoot>(keys.persona(id), async (current, leaf) => {
    if (!current) throw notFound();
    // Weighed before the image is written; its name is drawn as it is written, anew at every attempt.
    const next: PersonaRoot = { ...current, avatar: unnamed(image), updated_at: now };
    if (kv.sizeOf(next) > MAX_PERSONA) throw tooLarge("portrait");
    next.avatar = await placed(image, leaf);
    return next;
  });
  const old = done.before?.avatar?.media;
  if (done.changed && old && old !== done.after?.avatar?.media) kv.later(() => kv.remove(keys.media(old)));
  return shown(done.after!, (await marked()) === id, true);
}

export const personas: DataSource["personas"] = { list, create, update, remove, uploadAvatar };
