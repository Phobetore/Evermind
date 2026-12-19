# The export file

Everything a person has in the browser edition goes into one file, or a few, that a
self-hosted Evermind imports: their characters with their lorebooks and the card files
they came from, their personas, their conversations with every version of every message,
what each conversation remembers, their ways of playing, their settings, and the images.
This page says what each line of that file holds and what becomes of it.

The file is described here, typed in `frontend/src/data/exportFormat.ts` for the edition
that writes it, and checked by `backend/app/models/export_format.py` on the server that
reads it. One sample, `backend/tests/exports/v1-every-field-*.evermind`, holds every kind
of line and every field, and is read by the tests of both sides, which also hold this page
to the fields, their defaults and the columns they go to.

## One file, or several parts

An export is one file named `evermind-2026-12-05.evermind`, or several parts named
`evermind-2026-12-05-1of3.evermind`. A part is closed before its lines pass 64 MiB, so that
a phone can write it; a line longer than that has a part to itself. All the parts are the
export: a reader takes them together, in any order, and refuses an export that lacks one.

Each part is text in UTF-8, one JSON value per line, each line ended by `\n`. It is
compressed with gzip when the browser can do it, and plain otherwise: a reader knows a
compressed part by its first two bytes, `1f 8b`. A line is never cut between two parts.

**A line holds at most 1,691,290,944 bytes**, its `\n` not counted. The figure is the
largest line the browser edition can write. Its platform holds 262,144 bytes in one value,
and the longest line is that of a message: 200,000 bytes at most where its story keeps it,
which can name up to 6,451 other values holding the versions it has no room for. A card kept
whole is cut into as many values as it takes, and is held to the same figure. A reader stops
at that length, and says that the file is damaged.

### The first line

```json
{"format":"evermind-export","version":1,"export":"…","store":"…","edition":"anna","created_at":"2026-12-05T21:04:09+00:00","part":1}
```

| Field | What it says |
|---|---|
| `format` | always `evermind-export` |
| `version` | the version of this format, a whole number |
| `export` | an id drawn for this export, the same in all its parts |
| `store` | an id of the person's storage in the browser edition, drawn at their first export and kept, by which a second import knows what has come already |
| `edition` | which edition wrote it: `anna`, the browser edition |
| `created_at` | when, by the platform's clock |
| `part` | which part this is, from 1 |

### The last line

```json
{"kind":"end","part":3,"last":true,"records":812,"counts":{"settings":1,"image":40,"persona":2,"character":31,"conversation":18,"message":4210,"fact":390,"summary":77}}
```

| Field | What it says |
|---|---|
| `part` | the same number as in the first line |
| `last` | whether this is the last part |
| `records` | how many lines there are in this part between its first and its last |
| `counts` | in the last part, and only there: how many lines of each kind there are in the whole export, all eight named, 0 included |

A part that does not end on this line is cut short. An export with no `last` part, or with a
number missing before it, lacks a part.

## The lines

Every line between those two has a `kind`, which the tables below leave out. The browser
edition writes them in this order: the settings; each persona; each character; each
conversation, followed by its messages, its facts and its summaries. An image comes before
the first line that names it, and only once, even when several lines do. A conversation
comes before the lines that belong to it. A reader depends on nothing else of the order.

**Every field is always written**, at its default too, but in the two places that say
otherwise: a line that lacks one is damaged, as is one whose value is out of the bounds a
self-hosted Evermind gives the same field. The default is what a field holds when nobody
ever set it; a dash means that there is always a value. "Goes to" names the table and the
column an import writes the value to.

Dates are in UTC, to the second, as `2026-12-05T21:04:09+00:00`. Texts are any text but half
a character (a lone surrogate), which no database can store. Positions count the messages of
a conversation from 0.

### `settings`

One line.

| Field | Type | Default | Goes to |
|---|---|---|---|
| `global_instructions` | text | `""` | the setting of that name, when there is none yet |
| `auto_memory` | true or false | `true` | nothing: the setting already there stays |
| `play_styles` | `{ overrides, custom }` | `{"overrides":{},"custom":[]}` | the setting of that name, beside the ways already there |
| `default_play_style` | id of a way | `"balanced"` | nothing: it says what a conversation plays whose own way is gone |
| `default_persona` | id, or `null` | `null` | `personas.is_default`, when there is no persona yet |

`overrides` holds, by the id of a built-in way (`light`, `balanced`, `immersive`,
`maximum`), what the person changed of it: the nine fields that follow `name` in the next
table, each left out when it was not changed. `custom` is the list of the ways they made,
whole.

### A way of playing

| Field | Type | Default | Goes to |
|---|---|---|---|
| `id` | id | — | a new id |
| `name` | text, 1 to 60 characters | — | its name |
| `history_limit` | whole number, 0 for the whole story | `24` | the same field |
| `reply_length` | `short`, `medium` or `long` | `"medium"` | the same field |
| `reply_room` | whole number from 1, or `null`: left to the model | `1024` | the same field |
| `facts_cap` | whole number, or `null`: no cap | `2000` | the same field |
| `max_facts` | whole number from 1, or `null`: no cap | `60` | the same field |
| `lore_cap` | whole number, or `null`: no cap | `800` | the same field |
| `lore_share` | from 0 to 1, or `null`: no share | `null` | the same field |
| `passage_cap` | whole number, or `null`: no cap | `1500` | the same field |
| `passage_share` | from 0 to 1, or `null`: no share | `null` | the same field |

### `image`

| Field | Type | Default | Goes to |
|---|---|---|---|
| `id` | the SHA-256 of the image's bytes, in 64 lowercase hexadecimal digits | — | nothing: the file is checked against it |
| `type` | `image/png`, `image/jpeg` or `image/webp` | — | the extension of the file |
| `data` | the image's bytes, in base64 | — | a file of the `media` folder, under a new name |

An image is the copy the browser edition keeps, which is smaller than the picture the person
chose: the platform has no room for the original.

### `persona`

| Field | Type | Default | Goes to |
|---|---|---|---|
| `id` | id | — | `personas.id`, a new one |
| `name` | text, 1 to 200 characters | — | `personas.name` |
| `description` | text | `""` | `personas.description` |
| `avatar` | id of an image, or `null` | `null` | `personas.avatar_path` |
| `created_at` | date | — | `personas.created_at` |
| `updated_at` | date | — | `personas.updated_at` |

### `character`

| Field | Type | Default | Goes to |
|---|---|---|---|
| `id` | id | — | `characters.id`, a new one |
| `card_kind` | `character` or `scenario` | `"character"` | `characters.kind` (`kind` is the line's) |
| `name` | text, 1 to 200 characters | — | `characters.name` |
| `nickname` | text, 200 characters at most | `""` | `characters.nickname` |
| `tagline` | text | `""` | `characters.tagline` |
| `description` | text | `""` | `characters.description` |
| `personality` | text | `""` | `characters.personality` |
| `scenario` | text | `""` | `characters.scenario` |
| `greeting` | text | `""` | `characters.greeting` |
| `alternate_greetings` | list of texts | `[]` | `characters.alternate_greetings` |
| `example_dialogues` | text | `""` | `characters.example_dialogues` |
| `system_prompt` | text | `""` | `characters.system_prompt` |
| `post_history_instructions` | text | `""` | `characters.post_history_instructions` |
| `creator_notes` | text | `""` | `characters.creator_notes` |
| `creator_notes_multilingual` | a text by language | `{}` | `characters.creator_notes_multilingual` |
| `tags` | list of texts | `[]` | `characters.tags` |
| `creator` | text | `""` | `characters.creator` |
| `character_version` | text | `""` | `characters.character_version` |
| `character_note` | text | `""` | `characters.character_note` |
| `character_note_depth` | whole number | `4` | `characters.character_note_depth` |
| `character_note_role` | `system`, `user` or `assistant` | `"system"` | `characters.character_note_role` |
| `card_rules` | `1`, or `2` for the rules community cards are written for | `1` | `characters.card_rules` |
| `is_favorite` | true or false | `false` | `characters.is_favorite` |
| `avatar` | id of an image, or `null` | `null` | `characters.avatar_path` |
| `lore_entries` | list of entries, in the order of the lorebook | `[]` | `lore_entries.character_id`, for the rows of the next table |
| `card` | the file it was read from, or `null` | `null` | `character_cards.character_id`, for the row of the table after |
| `created_at` | date | — | `characters.created_at` |
| `updated_at` | date | — | `characters.updated_at` |
| `incomplete` | true or false | `false` | nothing: the import says so before it writes |

`incomplete` is true when a part of the card was missing from the browser's storage: the line
then holds what was found.

### An entry of `lore_entries`

| Field | Type | Default | Goes to |
|---|---|---|---|
| `keys` | list of texts | — | `lore_entries.keys` |
| `content` | text | — | `lore_entries.content` |
| `enabled` | true or false | `true` | `lore_entries.enabled` |
| `origin` | rank of the entry of the card's file it came from, or `null`; never the same for two entries | `null` | `lore_entries.origin` |
| `comment` | text | `""` | `lore_entries.comment` |
| `constant` | true or false | `false` | `lore_entries.constant` |
| `selective` | true or false | `false` | `lore_entries.selective` |
| `secondary_keys` | list of texts | `[]` | `lore_entries.secondary_keys` |
| `selective_logic` | 0 to 3 | `0` | `lore_entries.selective_logic` |
| `insertion_order` | whole number | `100` | `lore_entries.insertion_order` |
| `position` | 0 to 7 | `1` | `lore_entries.position` |
| `depth` | whole number | `4` | `lore_entries.depth` |
| `role` | `system`, `user` or `assistant` | `"system"` | `lore_entries.role` |
| `whole_words` | true or false | `true` | `lore_entries.whole_words` |
| `exclude_recursion` | true or false | `false` | `lore_entries.exclude_recursion` |
| `prevent_recursion` | true or false | `false` | `lore_entries.prevent_recursion` |

### The `card` of a character

| Field | Type | Default | Goes to |
|---|---|---|---|
| `text` | the card's JSON, as its file held it | — | `character_cards.text` |
| `format` | `png` or `json` | — | `character_cards.format` |
| `read` | what was read from it | — | `character_cards.read` |
| `other_text` | the other card a PNG held, when it read differently, or `null` | `null` | `character_cards.other_text` |
| `read_at` | date | — | `character_cards.read_at` |

`read` is a card as the file gave it, before the person changed anything: the fields of the
character from `name` to `card_rules`, its `lore_entries`, and its `kind`, `character` or
`scenario`.

### `conversation`

| Field | Type | Default | Goes to |
|---|---|---|---|
| `id` | id | — | `conversations.id`, a new one |
| `character` | id of a character | — | `conversations.character_id` |
| `persona` | id of a persona, or `null` | `null` | `conversations.persona_id` |
| `title` | text | `""` | `conversations.title` |
| `author_note` | text | `""` | `conversations.author_note` |
| `forked_from` | id of the conversation it branched from, or `null` | `null` | `conversations.forked_from` |
| `wallpaper` | id of an image, or `null` | `null` | `conversations.wallpaper_path`, empty for `null` |
| `wallpaper_opacity` | from 0 to 1 | `0.25` | `conversations.wallpaper_opacity` |
| `backdrop` | `auto`, `none` or `image` | `"auto"` | `conversations.backdrop` |
| `backdrop_strength` | from 0 to 1, or `null`: the device's | `null` | `conversations.backdrop_strength` |
| `play_style` | id of a way | `"balanced"` | `conversations.play_style` |
| `play_overrides` | what it changes of its way, or `null` | `null` | `conversations.play_overrides` |
| `host_model` | name of the platform's model it was set to, or `null` | `null` | nothing: it names no AI of a self-hosted Evermind |
| `memory` | how far its memory has read, and its summary | — | the table after next |
| `created_at` | date | — | `conversations.created_at` |
| `updated_at` | date | — | `conversations.updated_at` |
| `incomplete` | true or false | `false` | nothing: the import says so before it writes |
| `versions_lost` | true or false | `false` | nothing: the import says so before it writes |

`incomplete` is true when messages, versions or facts were missing from the browser's storage.
`versions_lost` says that versions were among them: each is an empty text in its message.

### The `play_overrides` of a conversation

| Field | Type | Default | Goes to |
|---|---|---|---|
| `history_limit` | whole number, 0 for the whole story | `null` | the same field |
| `reply_length` | `short`, `medium` or `long` | `null` | the same field |
| `reminders` | `essential`, `normal`, `rich` or `all` | `null` | the same field |

A field may be left out here, which means what `null` does: the way's own value.

### The `memory` of a conversation

| Field | Type | Default | Goes to |
|---|---|---|---|
| `position` | the message it has read to | `0` | `conversations.memory_position` |
| `summary` | text | `""` | `conversations.summary` |
| `summary_own` | what the person wrote of it | `""` | `conversations.summary_own` |

### `message`

| Field | Type | Default | Goes to |
|---|---|---|---|
| `conversation` | id of a conversation | — | `messages.conversation_id` |
| `id` | id | — | `messages.id`, a new one |
| `role` | `user` or `assistant` | — | `messages.role` |
| `position` | whole number | — | `messages.position` |
| `variants` | list of texts, one at the least: every version, whole | — | `messages.variants` |
| `active_index` | rank in `variants` of the version shown | `0` | `messages.active_index` |
| `meta` | object | `{}` | `messages.meta` |
| `created_at` | date | — | `messages.created_at` |

`meta` is written as the browser edition keeps it, and a key this page does not name is kept
too. A mark of one version names it by its rank in `variants`.

| In `meta` | What it says |
|---|---|
| `greeting` | `true` on the message that opens the story |
| `mode` | `narrate` or `ooc`, on a message of the person's that their character does not say |
| `unanswered` | the message waits for its reply: `true`, or why none came (`kind`, `message`, and `reason` and `resource` when known). `{"kind":"branch_end"}` is no failure: a branch ends there |
| `client_id` | what the page called the message as it sent it. An import leaves it out |
| `perf` | how long the reply took |
| `context` | what its prompt was made of. `fact_ids` names the facts it was sent with, which an import names by their new ids |
| `usage` | the tokens the platform counted, the model asked for and the model served |
| `truncated` | how much of the prompt the model read, when it did not read it all, for the version it names |
| `interrupted` | the ranks of the versions cut short by a stop or a failure |
| `ceiling` | by rank, the most tokens a version cut at its ceiling was allowed |
| `cut` | by rank, how that ceiling was set, and whether the model's thinking took the room |
| `repeated` | by rank, a version stopped for repeating itself: the model, and the part of it a model is sent again |

### `fact`

| Field | Type | Default | Goes to |
|---|---|---|---|
| `conversation` | id of a conversation | — | `memories.conversation_id` |
| `id` | id | — | `memories.id`, a new one |
| `content` | text, of any length: the 2,000 characters a person may type do not bind what the memory writes | — | `memories.content` |
| `source_position` | the message it came from | `0` | `memories.source_position` |
| `is_pinned` | true or false | `false` | `memories.is_pinned` |
| `source` | `auto`, or `user` when the person wrote it | `"auto"` | `memories.source` |
| `created_at` | date | — | `memories.created_at` |
| `previous_content` | what it said before its last correction, or `null` | `null` | `memories.previous_content` |
| `corrected_at` | the message the memory had read to when it made that correction, or `null` | `null` | `memories.corrected_at` |
| `outdated_at` | the message from which it no longer holds, or `null` | `null` | `memories.outdated_at` |
| `forgotten_at` | the date the person forgot it, or `null` | `null` | `memories.forgotten_at` |
| `earlier_corrections` | the corrections before the last, oldest first, each `[message, what it said before]` | `[]` | `memories.earlier_corrections` |

### `summary`

One line for each summary the memory can go back to when the story is cut.

| Field | Type | Default | Goes to |
|---|---|---|---|
| `conversation` | id of a conversation | — | `memory_summaries.conversation_id` |
| `position` | the message it had read to | — | `memory_summaries.position` |
| `summary` | text | — | `memory_summaries.summary` |
| `typed` | `0` written by the memory, `1` by the person, `2` by the person and maybe of later messages | `0` | `memory_summaries.typed` |
| `own` | what the person wrote of it | `""` | `memory_summaries.own` |

## What stays behind

Kept by the browser edition, and not in the file:

- **a reply still being written** (`t/…`), and how the last turn failed. What was already in
  the story is in the file;
- **a card the assistant is still writing** (`t/assist/…`, `ta/…`): it is not a character yet;
- **what the device keeps** (`dev/all`): a message typed and not sent, the language, the
  display of each screen. A self-hosted Evermind keeps these in each browser too;
- **what the page learned of the platform's models** (`hm/…`): it says nothing of another AI;
- **a card marked for deletion** (`deleting`), with its conversations, and any conversation
  whose card is gone: the edition no longer shows them;
- **the marks of a memory pass** (`running`, `failed`, `left`), and the changes of the story it
  has still to take into account (`edits`, `edit_n`, `edits_floor`, `edits_seen`): the memory is
  brought up to date with its story before it is written;
- **the moment a reply was last written again** (`rewritten_at`): a self-hosted Evermind reads
  it from the calls it made, and it made none. Its list places such a conversation by its last
  message;
- **the id a page gave a conversation as it asked for it** (`client_id`), which only tells a
  request sent twice;
- **the setting `update_check`**, which does nothing in the browser edition;
- **what is worked out again**: a portrait's small copy (`thumb`), the excerpt of a card
  (`excerpt`, `excerpt_rule`), the prints of its file (`hash`, `print`);
- **how the storage is laid out**: pages, slices, leaves and their names (`pages`, `tail`,
  `recent`, `last_position`, `away`, `k`, `sliced`, `set`, `count`), its own marks (`meta/…`),
  and the ids of lorebook entries. What those pieces hold is in the file, put back together.

The browser edition keeps no account of what was spent, and no vectors.

## What a self-hosted Evermind fills in

These columns have no field in the file:

- `characters.avatar_thumb_path` and `characters.avatar_backdrop_path`, empty: the page makes
  the small copies of a portrait;
- `characters.excerpt` and `characters.excerpt_rule`: worked out when the cards are listed;
- `lore_entries.id`, `lore_entries.created_at` and `lore_entries.updated_at`: new ids, and the
  moment of the import;
- `conversations.model_id` and `conversations.model_lost`, null: the conversation is answered
  by the default AI. `conversations.connection_id`, null: no longer read;
- `conversations.revision`: counted by the database as the messages are written;
- `messages.embedding` and `memories.embedding`, null: the vectors of the semantic memory are
  worked out after the import.

Nothing is written to its AIs, its services, its access or its spending.

## The version

`version` goes up by one with **any** change to what is written, an added field included. A
reader takes every version up to its own, refuses a later one and says so, and never skips a
field it does not know: what it skipped would be lost with no one told. So a field that a
line of version 1 does not name is refused, and does not travel without a new version.

## The ids

An id is a name inside the file and nothing more. A reader never writes one as it is: it gives
each character, persona, conversation, message, fact and way an id of its own, and every field
that names one follows. `forked_from` is the one exception: the conversation it names may have
been deleted since, and neither be in the file nor have been imported before. The id is then
kept as it came. Nothing is looked up by it, and it still says that the conversation is a
branch.

A field that names an image absent from the file is read as `null`.

## A second import

Importing again from the same `store` brings what is new or has changed, and nothing else. A
self-hosted Evermind remembers the print of each character, persona, conversation and way it
imported. One whose print is the same is left out, even if it was deleted there since. One
whose print differs comes **as a copy**, beside what is there. An import never changes nor
deletes anything.

The print is the SHA-256 of the lines of the item, in the order of the file, each rewritten as
JSON with its keys sorted, no spaces, only ASCII characters, and a `\n` at its end: the line of
a character or of a persona, the line of a conversation followed by its messages, facts and
summaries, the object of a way in `play_styles.custom`. `updated_at` would not do: the browser
edition does not move it when a message is edited, a version chosen or a fact forgotten.

The settings already there stay as they are. The global instructions come only where there are
none, the ways the person made are added, and a built-in way they had changed comes as a way
of their own when an imported conversation plays it. A conversation without a persona played
the default one of its edition, and is given it; with no default there either, it plays the
default persona of where it arrives.

## Importing over the API

These routes are behind the access password, and refuse another site's pages, as every route
under `/api/` does. One import runs at a time.

| Route | What it does |
|---|---|
| `POST /api/imports` | takes the parts (multipart, `files`) and the names of the built-in ways in the page's language (`labels`, JSON, optional); answers 202 and `{ id }`, or 409 while another import runs |
| `GET /api/imports/{id}` | says where it is: `state` is `checking`, `ready`, `writing`, `done`, `failed` or `cancelled`, with `read` and `total`, and the `preview`, what was `done`, or the `error` |
| `POST /api/imports/{id}/confirm` | writes an import that is `ready`, all of it or nothing; answers 202 |
| `DELETE /api/imports/{id}` | gives it up, as long as it is not writing; answers 204 |
| `GET /api/imports` | the imports already done |

Nothing is written before the confirmation. An import that fails leaves the database and the
images as they were.
