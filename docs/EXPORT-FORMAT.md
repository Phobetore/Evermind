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
a phone can write it; a line too long to share one has a part to itself, which may then be longer by a
few hundred bytes: a reader bounds the lines, not the parts. All the parts are the
export: a reader takes them together, in any order, and refuses an export that lacks one. The same
file given twice is read once.

Each part is text in UTF-8, with no byte order mark, one JSON value per line. It is compressed
with gzip when the browser can do it, in one stream with nothing after it, and plain otherwise: a
reader knows a compressed part by its first two bytes, `1f 8b`. A line is never cut between two
parts.

**A line ends at `\n` and at nothing else.** A text may hold U+2028, U+2029 or U+0085 as they
are, which JSON does not escape and which some languages take for the end of a line, as
Python's `splitlines()` does: a reader that cuts there breaks the line.

**A line holds at most 67,108,864 bytes**, 64 MiB, its `\n` not counted. It is what the browser edition
puts in a part, and a line is never cut: it writes none longer. A reader measures a line before keeping
it, stops at that length, and says that the file is damaged. Read and checked, a line takes up to some
fifteen times its weight in memory: the bound keeps that to a gigabyte.

Most lines are far from it. **But for a message, a fact and a character, a line holds at most
1,048,576 bytes**, the room of four values of that edition's storage, whose platform holds 262,144 bytes
in one: it is read from three at the most, a conversation from its
own and its memory's, whose summary is in it twice when it was all written by the person. Those three
are long by their texts, and it is what is outside them that is bounded, as a list or a number takes a
reader many times what it weighs: 1,048,576 bytes for a message or a fact, and 4,194,304 for a
character, which are some 26,000 entries of a lorebook. A reader stops at these too, as the line comes
and before it makes anything of it. So a line begins with its `kind`, as the browser edition writes it:
one that does not is held to the shorter bound.

**What would need a longer line is not in the files, nothing of it, and the rest is.** The browser edition
knows it before the first line of that thing, names it to the person once the files are ready, and says
what to do. Only two things can be so:

- a character, which that edition cuts into as many values as it takes. Where it is imported, a card's
  file is read up to 15 MiB, and the text a PNG holds up to 60 MiB once inflated. As it is kept, its root
  holds 250,000 bytes of fields, one entry of its lorebook 200,000 and one greeting as much as a message;
  nothing bounds how many entries, greetings and notes by language there are, but the room of the storage.
  Its conversations are left out with it, as their lines would name what the files do not hold;
- a conversation, for one message whose versions are too long together: one weighs 200,000 bytes at most, so
  that takes more than three hundred of them.

The line of the settings is in every export, and is never left out: one too long stops the export, and there
is no file. Only a storage written by hand has one, with thousands of ways that say nothing but their ids.

### The first line

```json
{"format":"evermind-export","version":1,"export":"…","store":"…","edition":"anna","created_at":"2026-12-05T21:04:09+00:00","part":1}
```

| Field | Type | What it says |
|---|---|---|
| `format` | always `evermind-export` | by which a reader knows the file |
| `version` | whole number from 1 | the version of this format |
| `export` | id | drawn for this export, the same in all its parts |
| `store` | id | the person's storage in the browser edition, drawn at their first export and kept, by which a second import knows what has come already. A storage too full to keep it draws another at each export |
| `edition` | always `anna` | the edition that wrote it, which is the browser's |
| `created_at` | date | when, by the platform's clock |
| `part` | whole number from 1 | which part this is |

A reader looks at `version` before anything else: the first line of a later version may hold
other fields.

### The last line

```json
{"kind":"end","part":3,"last":true,"records":812,"counts":{"settings":1,"image":40,"persona":2,"character":31,"conversation":18,"message":4210,"fact":390,"summary":77}}
```

| Field | Type | What it says |
|---|---|---|
| `part` | whole number from 1 | the same as in the first line |
| `last` | true or false | whether this is the last part |
| `records` | whole number | how many lines there are in this part between its first and its last |
| `counts` | object | in the last part, and only there: how many lines of each kind there are in the whole export, all eight named, 0 included |

A part that does not end on this line is cut short. An export with no `last` part, or with a
number missing before it, lacks a part.

## The lines

Every line between those two has a `kind`, which the tables below leave out. The browser
edition writes them in this order: the settings; each persona; each character; each
conversation, followed by its messages, its facts and its summaries. An image comes before
the first line that names it, and only once, even when several lines do. A reader takes the
lines in whatever order they come, but for one thing:

**The facts of a conversation come in the order they were added, and a reader keeps it.** Two
facts of the same message, written in the same second, are told apart by nothing else, and that
order is the one they are listed and sent to the model in. The same goes inside a line: the
entries of a lorebook and the ways of `custom` are in their own order.

**Every field is always written**, at its default too, but in the two places that say
otherwise: a line that lacks one is damaged, as is one that has the same key twice in an object,
or a value out of the bounds told here, which are those a self-hosted Evermind gives the same
field. The default is what a field holds when nobody ever set it; a dash means that there is
always a value. "Goes to" names the table and the column an import writes the value to.

The types are these:

- a **text** is any text but half a character (a lone surrogate), which no database can store:
  the exporter writes U+FFFD in its place. Its characters are code points: an emoji of one code
  point is one character;
- an **id** is a text that is not empty, and says nothing more. The id of an image is the
  SHA-256 of its bytes, in 64 lowercase hexadecimal digits;
- a **whole number** goes from 0 to 9,007,199,254,740,991 (2^53 - 1, the largest that JSON and
  JavaScript both hold exactly). Only `insertion_order` may be negative, as far the other way.
  Positions count the messages of a conversation from 0;
- a **number** is never `NaN` nor an infinity, which some JSON writers let through and no page
  can read back. This holds at any depth of `meta` too;
- a **date** is a moment there is, from the year 1 on, in UTC and to the second, always as
  `2026-12-05T21:04:09+00:00`.

The browser edition has always written its dates in that form. Its exporter rewrites what could
still come in another, so that none is ever in a file:

- the platform's clock, which dates the export, says `2026-12-05T21:04:09.354102`, in UTC
  without naming it: it is written in this form;
- so is a date of a damaged record that still tells a moment;
- a date such a record lacks, which the edition reads as an empty text, or one that tells no
  moment, is written `1970-01-01T00:00:00+00:00`. It is always the same, so that the item keeps
  its print from one export to the next, and never `null` for a `forgotten_at` that was there,
  which would give a forgotten fact back.

### `settings`

One line.

| Field | Type | Default | Goes to |
|---|---|---|---|
| `global_instructions` | text | `""` | the setting of that name, when there is none yet |
| `auto_memory` | true or false | `true` | nothing: the setting already there stays |
| `play_styles` | object | `{"overrides":{},"custom":[]}` | the setting of that name, beside the ways already there |
| `default_play_style` | id of a way | `"balanced"` | nothing: it says what a conversation plays whose own way is gone |
| `default_persona` | id of a persona, or `null` | `null` | `personas.is_default`, when there is no persona yet |

### The `play_styles` of the settings

| Field | Type | Default | Goes to |
|---|---|---|---|
| `overrides` | object | `{}` | a way of the person's own, when an imported conversation plays it |
| `custom` | list of objects | `[]` | the ways of the person's own |

`overrides` holds, by the id of a built-in way (`light`, `balanced`, `immersive`,
`maximum`), what the person changed of it: the nine fields that follow `name` in the next
table, each left out when it was not changed. `custom` holds the ways they made, whole. No two
ways have the same id, the built-in ones included.

### A way of playing

| Field | Type | Default | Goes to |
|---|---|---|---|
| `id` | id | — | a new id |
| `name` | text of 1 to 60 characters: counted without the spaces at its ends, which are dropped | — | its name |
| `history_limit` | whole number: 0 for the whole story | `24` | the same field |
| `reply_length` | `short`, `medium` or `long` | `"medium"` | the same field |
| `reply_room` | whole number from 1, or `null`: left to the model | `1024` | the same field |
| `facts_cap` | whole number, or `null`: no cap | `2000` | the same field |
| `max_facts` | whole number from 1, or `null`: no cap | `60` | the same field |
| `lore_cap` | whole number, or `null`: no cap | `800` | the same field |
| `lore_share` | number from 0 to 1, or `null`: no share | `null` | the same field |
| `passage_cap` | whole number, or `null`: no cap | `1500` | the same field |
| `passage_share` | number from 0 to 1, or `null`: no share | `null` | the same field |

### `image`

| Field | Type | Default | Goes to |
|---|---|---|---|
| `id` | id of an image | — | nothing: the file is checked against it |
| `type` | `image/png`, `image/jpeg` or `image/webp`: the one its bytes begin as | — | the extension of the file |
| `data` | text: the image's bytes, in base64 as RFC 4648 writes it (`+` and `/`, padded with `=`, no space nor line end) | — | a file of the `media` folder, under a new name |

An image is the copy the browser edition keeps, which is smaller than the picture the person
chose: the platform has no room for the original. One whose bytes do not begin as those of its type
do, or that has none, is not in the file: what names it says `null`, as of one that was missing.

### `persona`

| Field | Type | Default | Goes to |
|---|---|---|---|
| `id` | id | — | `personas.id`, a new one |
| `name` | text of 1 to 200 characters | — | `personas.name` |
| `description` | text | `""` | `personas.description` |
| `avatar` | id of an image, or `null` | `null` | `personas.avatar_path` |
| `created_at` | date | — | `personas.created_at` |
| `updated_at` | date | — | `personas.updated_at` |

### `character`

| Field | Type | Default | Goes to |
|---|---|---|---|
| `id` | id | — | `characters.id`, a new one |
| `card_kind` | `character` or `scenario` | `"character"` | `characters.kind` (`kind` is the line's) |
| `name` | text of 1 to 200 characters | — | `characters.name` |
| `nickname` | text of 200 characters at most | `""` | `characters.nickname` |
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
| `creator_notes_multilingual` | texts by language | `{}` | `characters.creator_notes_multilingual` |
| `tags` | list of texts | `[]` | `characters.tags` |
| `creator` | text | `""` | `characters.creator` |
| `character_version` | text | `""` | `characters.character_version` |
| `character_note` | text | `""` | `characters.character_note` |
| `character_note_depth` | whole number | `4` | `characters.character_note_depth` |
| `character_note_role` | `system`, `user` or `assistant` | `"system"` | `characters.character_note_role` |
| `card_rules` | `1` or `2`: the second, the rules community cards are written for | `1` | `characters.card_rules` |
| `is_favorite` | true or false | `false` | `characters.is_favorite` |
| `avatar` | id of an image, or `null` | `null` | `characters.avatar_path` |
| `lore_entries` | list of objects: in the order of the lorebook | `[]` | `lore_entries.character_id`, for the rows of the next table |
| `card` | object, or `null`: the file it was read from | `null` | `character_cards.character_id`, for the row of the table after |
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
| `origin` | whole number, or `null`: the rank of the entry of the card's file it came from, never the same for two entries | `null` | `lore_entries.origin` |
| `comment` | text | `""` | `lore_entries.comment` |
| `constant` | true or false | `false` | `lore_entries.constant` |
| `selective` | true or false | `false` | `lore_entries.selective` |
| `secondary_keys` | list of texts | `[]` | `lore_entries.secondary_keys` |
| `selective_logic` | whole number from 0 to 3 | `0` | `lore_entries.selective_logic` |
| `insertion_order` | whole number, negative or not | `100` | `lore_entries.insertion_order` |
| `position` | whole number from 0 to 7 | `1` | `lore_entries.position` |
| `depth` | whole number | `4` | `lore_entries.depth` |
| `role` | `system`, `user` or `assistant` | `"system"` | `lore_entries.role` |
| `whole_words` | true or false | `true` | `lore_entries.whole_words` |
| `exclude_recursion` | true or false | `false` | `lore_entries.exclude_recursion` |
| `prevent_recursion` | true or false | `false` | `lore_entries.prevent_recursion` |

The numbers are SillyTavern's. `selective_logic` says how the `secondary_keys` of a `selective`
entry count, once one of its `keys` was found: 0, one of them at the least must be there; 1, one
at the least must not; 2, none may be; 3, all must be. `position` says where the entry goes: 0
before the character's definition, 1 after it; 2 above the author's note, 3 below it; 4 among the
messages, `depth` from the end; 5 before the example dialogues, 6 after them; 7 only where a
macro asks for it. Evermind plays 0 and 4 as they say, never plays 7, and plays every other as 1.

### The `card` of a character

| Field | Type | Default | Goes to |
|---|---|---|---|
| `text` | text of 2 characters or more: the card's JSON, as its file held it | — | `character_cards.text` |
| `format` | `png` or `json` | — | `character_cards.format` |
| `read` | object: what was read from it | — | `character_cards.read` |
| `other_text` | text, or `null`: the other card a PNG held, when it read differently | `null` | `character_cards.other_text` |
| `read_at` | date | — | `character_cards.read_at` |

`read` is a card as the file gave it, before the person changed anything: the fields of the
character from `name` to `card_rules`, its `lore_entries`, and its `kind`, `character` or
`scenario`.

### `conversation`

| Field | Type | Default | Goes to |
|---|---|---|---|
| `id` | id | — | `conversations.id`, a new one, and `conversations.drawn_as` as it is |
| `character` | id of a character | — | `conversations.character_id` |
| `persona` | id of a persona, or `null` | `null` | `conversations.persona_id` |
| `title` | text | `""` | `conversations.title` |
| `author_note` | text | `""` | `conversations.author_note` |
| `forked_from` | id of a conversation, or `null`: the one it branched from | `null` | `conversations.forked_from` |
| `wallpaper` | id of an image, or `null` | `null` | `conversations.wallpaper_path`, empty for `null` |
| `wallpaper_opacity` | number from 0 to 1 | `0.25` | `conversations.wallpaper_opacity` |
| `backdrop` | `auto`, `none` or `image` | `"auto"` | `conversations.backdrop` |
| `backdrop_strength` | number from 0 to 1, or `null`: the device's | `null` | `conversations.backdrop_strength` |
| `play_style` | id of a way | `"balanced"` | `conversations.play_style` |
| `play_overrides` | object, or `null`: what it changes of its way | `null` | `conversations.play_overrides` |
| `host_model` | text, or `null`: the platform's model it was set to | `null` | nothing: it names no AI of a self-hosted Evermind |
| `memory` | object: how far its memory has read, and its summary | — | the table after next |
| `created_at` | date | — | `conversations.created_at` |
| `updated_at` | date | — | `conversations.updated_at` |
| `incomplete` | true or false | `false` | nothing: the import says so before it writes |
| `versions_lost` | true or false | `false` | nothing: the import says so before it writes |

`incomplete` is true when messages, versions, facts or summaries were missing from the browser's
storage. `versions_lost` says that versions were among them: each is an empty text in its message.

### The `play_overrides` of a conversation

| Field | Type | Default | Goes to |
|---|---|---|---|
| `history_limit` | whole number, or `null`: 0 for the whole story | `null` | the same field |
| `reply_length` | `short`, `medium` or `long`, or `null` | `null` | the same field |
| `reminders` | `essential`, `normal`, `rich` or `all`, or `null` | `null` | the same field |

A field may be left out here, which means what `null` does: the way's own value.

### The `memory` of a conversation

| Field | Type | Default | Goes to |
|---|---|---|---|
| `position` | whole number: the message it has read to | `0` | `conversations.memory_position` |
| `summary` | text | `""` | `conversations.summary` |
| `summary_own` | text: what the person wrote of it | `""` | `conversations.summary_own` |

### `message`

| Field | Type | Default | Goes to |
|---|---|---|---|
| `conversation` | id of a conversation | — | `messages.conversation_id` |
| `id` | id | — | `messages.id`, a new one |
| `role` | `user` or `assistant` | — | `messages.role` |
| `position` | whole number | — | `messages.position` |
| `variants` | list of texts, one at the least: every version, whole | — | `messages.variants` |
| `active_index` | rank in `variants`: the version shown, the first being 0 | `0` | `messages.active_index` |
| `meta` | object | `{}` | `messages.meta` |
| `created_at` | date | — | `messages.created_at` |

Positions follow one another from the first message, with no two the same. There is a gap where
messages were missing from the browser's storage, whose conversation is then `incomplete`: a
reader keeps the positions as they are, since the facts and the summaries name them.

`meta` is written as the browser edition keeps it, and a key this page does not name is kept
too. A mark of one version names it by its rank in `variants`.

| In `meta` | What it says |
|---|---|
| `greeting` | `true` on the message that opens the story |
| `mode` | `narrate` or `ooc`, on a message of the person's that their character does not say |
| `unanswered` | the message waits for its reply: `true`, or why none came (`kind`, `message`, and `reason` and `resource` when known), which an import writes as `true`: it speaks of a model of the platform, not of the AI that would answer where it arrives. `{"kind":"branch_end"}` is no failure, and is kept: a branch ends there |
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
| `content` | text: of any length, as the 2,000 characters a person may type do not bind what the memory writes | — | `memories.content` |
| `source_position` | whole number: the message it came from | `0` | `memories.source_position` |
| `is_pinned` | true or false | `false` | `memories.is_pinned` |
| `source` | `auto` or `user`: the memory, or the person | `"auto"` | `memories.source` |
| `created_at` | date | — | `memories.created_at` |
| `previous_content` | text, or `null`: what it said before its last correction | `null` | `memories.previous_content` |
| `corrected_at` | whole number, or `null`: the message the memory had read to when it made that correction | `null` | `memories.corrected_at` |
| `outdated_at` | whole number, or `null`: the message from which it no longer holds | `null` | `memories.outdated_at` |
| `forgotten_at` | date, or `null`: when the person forgot it | `null` | `memories.forgotten_at` |
| `earlier_corrections` | list of pairs of a whole number and a text: each correction before the last, the oldest first, as the message and what the fact said before | `[]` | `memories.earlier_corrections` |

### `summary`

One line for each summary the memory can go back to when the story is cut, at most one for each
position of a conversation.

| Field | Type | Default | Goes to |
|---|---|---|---|
| `conversation` | id of a conversation | — | `memory_summaries.conversation_id` |
| `position` | whole number: the message it had read to | — | `memory_summaries.position` |
| `summary` | text | — | `memory_summaries.summary` |
| `typed` | `0`, `1` or `2`: written by the memory, by the person, or by the person and maybe of later messages | `0` | `memory_summaries.typed` |
| `own` | text: what the person wrote of it | `""` | `memory_summaries.own` |

## What stays behind

Kept by the browser edition, and not in the file:

- **a reply still being written** (`t/…`), and how the last turn failed. What was already in
  the story is in the file;
- **a card the assistant is still writing** (`t/assist/…`, `ta/…`): it is not a character yet;
- **what the device keeps** (`dev/all`): a message typed and not sent, the language, the
  display of each screen. A self-hosted Evermind keeps these in each browser too;
- **what the page learned of the platform's models** (`hm/…`): it says nothing of another AI;
- **what was spent** (`spend/…`), and what of it was cleared (`meta/spending`): a self-hosted
  Evermind writes nothing of a file to its own Spending;
- **a card marked for deletion** (`deleting`), with its conversations, and any conversation
  whose card is gone: the edition no longer shows them;
- **the marks of a memory pass** (`running`, `failed`, `left`, `misses`), and the changes of the story it
  has still to take into account (`edits`, `edit_n`, `edits_floor`, `edits_seen`): the file has the
  memory as the next reply would find it, taken back beside its story for the file alone. The one
  in the browser's storage stays as it is, where an export writes nothing but the name it gives it
  (`store`) and the mark it tells the platform's time by;
- **the moment a reply was last written again** (`rewritten_at`): a self-hosted Evermind reads
  it from the calls it made, and it made none. Its list places such a conversation by its last
  message;
- **the id a page gave a conversation as it asked for it** (`client_id`), which only tells a
  request sent twice;
- **the setting `update_check`**, which does nothing in the browser edition;
- **what is worked out again**: a portrait's small copy (`thumb`), the excerpt of a card
  (`excerpt`, `excerpt_rule`), the prints of its file (`hash`, `size`, `print`);
- **what would need a line longer than a reader takes**, whole, as told [above](#one-file-or-several-parts):
  a character with its conversations, or a conversation;
- **how the storage is laid out**: pages, slices, leaves and their names (`pages`, `tail`,
  `recent`, `last_position`, `away`, `k`, `sliced`, `set`, `count`), its own marks (`meta/…`),
  and the ids of lorebook entries. What those pieces hold is in the file, put back together.

The browser edition keeps no vectors.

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

What a storage has lost is not put back, and what is left of it is written so that it plays:

- a **memory that names messages past the last one** is brought back to it: what it has read to,
  where each fact is from, when it was corrected or found out of date, and its summaries, of which
  the newest then stands at the last message. Every fact stays. Left past the end, the memory would
  not read the messages to come. A gap in the positions stays as it is;
- the **summary a memory has read to**, when its line is missing, is written again from the
  conversation, which holds it too;
- a **backdrop** that is `image` with no image is `auto`, at the device's strength;
- a conversation that says it branched **from itself** branched from none;
- an **entry of a lorebook** with no text, or with no keyword and not `constant`, is left out, as it
  is when a character is saved.

## The version

`version` goes up by one with **any** change to what is written, an added field included. A
reader takes every version up to its own, refuses a later one and says so, and never skips a
field it does not know: what it skipped would be lost with no one told. So a field that a
line of version 1 does not name is refused, and does not travel without a new version.

## The ids, and what they name

An id is a name inside the file and nothing more. A reader never writes one as it is: it gives
each character, persona, conversation, message, fact and way an id of its own, and every field
that names one follows. That of a conversation is also kept beside its new one, where nothing is
looked up by it: the random choices of its card (`{{random::…}}`, `{{pick::…}}`, `{{roll::…}}`) are
drawn by it, so that its character goes on as the story tells of them.

No two lines of one kind have the same id, nor two ways, nor two messages or two summaries of a
conversation the same position, and there is one line of `settings`. A line that names a
`character` or a `conversation` has it in the file. The browser edition never writes a file
where this does not hold: such a file is **damaged**, and refused whole.

What else a line names may be absent, and is read so:

- a **persona**, in a conversation or in `default_persona`: as `null`;
- an **image**: as `null`;
- a **way**, in a conversation: as the way `default_play_style` names, and as `balanced` when
  that one is gone too;
- a **fact**, in `meta.context.fact_ids`: it is named no more;
- the conversation of **`forked_from`**, the one exception: it may have been deleted since, and
  neither be in the file nor have been imported before. The id is then kept as it came. Nothing
  is looked up by it, and it still says that the conversation is a branch.

## A second import

Importing again from the same `store` brings what is new or has changed, and nothing else. A
self-hosted Evermind remembers the print of each character, persona, conversation and way it
imported. One whose print is the same is left out, even if it was deleted there since. One
whose print differs comes **as a copy**, beside what is there. A conversation that comes is tied to
the character, the persona and the way that came before when they have not changed, and brings them
again when they were deleted there since. An import never changes nor deletes anything.

The print is the SHA-256 of the lines of the item, in the order of the file, each rewritten as
JSON with its keys sorted, no spaces, only ASCII characters, every number with no fraction as a
whole number (`1`, never `1.0`), and a `\n` at its end: the line of a character or of a
persona, the line of a conversation followed by its messages, facts and summaries, the object
of a way in `play_styles.custom`. A built-in way that comes as one of the person's own has that of
an object of its `id` and its nine fields, as they play. `updated_at` would not do: the browser
edition does not move it when a message is edited, a version chosen or a fact forgotten.

The settings already there stay as they are. The global instructions come only where there are
none, and the ways the person made are added. A built-in way that does not play there as it did in
the browser edition, changed on either side, comes as a way of their own when an imported
conversation plays it, so that the conversation goes on as it was. A conversation without a
persona played the default one of its edition, and is given it; with no default there either, it
plays the default persona of where it arrives.

## Importing over the API

These routes are behind the access password, and refuse another site's pages, as every route
under `/api/` does.

| Route | What it does |
|---|---|
| `POST /api/imports` | takes the files; answers 202 and `{"id": "…"}` once they are all there |
| `GET /api/imports/{id}` | says where the import is |
| `POST /api/imports/{id}/confirm` | has an import that is `ready` written; answers 202 and where it is, as the route above does |
| `DELETE /api/imports/{id}` | gives it up, as long as it was not confirmed; answers 204 once nothing is left of it |
| `GET /api/imports` | lists the imports that were done, the last one first |
| `GET /api/imports/place?size=…` | says whether files of that many bytes would be taken now: 204, or the refusal they would meet. It takes nothing |

Nothing is written before the confirmation, and then all of it is, or nothing: an import that
fails or is given up, at any moment, leaves the database and the images as they were. The person
goes on playing meanwhile, and what they change before they confirm is kept.

### Sending the files

The body is a form (`multipart/form-data`) with the parts of the export, each in a field named
`files`, in any order. One text field may come with them, `labels`: the names of the built-in ways
in the page's language, as a JSON object by their ids, such as `{"balanced": "Balanced (Anna)"}`.
A built-in way that comes as one of the person's own takes that name, its first 60 characters, or an
English one when there is none or it cannot be stored. There are 1,000 files at the most, and
`labels` has 64 KiB at the most.

One import is under way at a time, from the first byte of its files to its end. The answer that
another one is, or that the disk has no room, comes before the body is read. A browser does not
read it before it has sent everything, though, and on a slow link it finds its connection closed
instead: a page asks `GET /api/imports/place` first, with the sum of the sizes of its files. A page
that lost its import, reloaded for one, learns the id of the one there is there too, and knows it for
its own by its `total`: another device may have taken the place meanwhile.

A body that stops coming, its connection closed or silent for a minute, leaves nothing, and the
next is taken at once. Each file is written once, in the data folder (`imports/`), and never in the
system's temporary folder.

### Where an import is

```json
{"id": "9f…", "state": "ready", "read": 70866661, "total": 70866661, "preview": {…}, "done": null, "error": null}
```

| `state` | What it means |
|---|---|
| `checking` | its files are read, and what they bring is made ready. `read` goes up to `total`, in bytes of the files, and stays there a moment before the next state |
| `ready` | it waits for a yes or a no, with its `preview`, for 30 minutes |
| `writing` | it was confirmed, and goes into the database. It can no longer be given up |
| `done` | it was written: `done` says when, and what came |
| `failed` | it was not written, and `error` says why, as the body of an error answer: `{"error": "…", "kind": "import_damaged", "params": {…}}`, with no `params` when there are none |
| `cancelled` | it was given up, by a person or by the server's stop |

The three last are ends, told for half an hour, the last 20 of them. Every field is always there, `null` where it has
nothing to say; `preview` stays once it is there. An import belongs to the server: a page that goes
away ends nothing. The server's stop ends it, unless its writing was at its very end, and nobody
knows its id after: it is **404** (`not_found`, `resource` `import`), and it was done if, and only
if, it is in the list.

`done` is the import as the list has it:

```json
{"id": "9f…", "exported_at": "2026-12-05T21:04:09+00:00", "imported_at": "2026-12-19T22:41:07+00:00",
 "counts": {"characters": 31, "personas": 2, "conversations": 18, "ways": 3, "messages": 4210, "facts": 390, "images": 40}}
```

`counts` is how many of each kind came, copies included, and what was left out not.

### What a `preview` says

Numbers, dates and names, never sentences. A name is on one line and has 80 characters at the most,
here as in an error:

| Field | What it says |
|---|---|
| `exported_at` | when the files were made |
| `last_import` | the last import done from the same storage: its `exported_at`, `imported_at` and `counts`, or `null` |
| `characters`, `personas`, `conversations`, `ways` | each `{"new": 2, "same": 0, "copies": 0}`: how many come for the first time, how many came before and have not changed, which do not come, and how many have changed, which come as copies. A built-in way counts when a conversation plays it and it comes as one of the person's own |
| `messages`, `facts`, `images` | how many come, with what comes of the above |
| `images_missing` | how many are named and are not in the files |
| `incomplete` | `{"characters": {"count": 1, "named": [{"name": "…"}]}, "conversations": {"count": 1, "named": [{"name": "…", "character": "…", "versions_lost": true}]}}`: what the files say has pieces missing, 20 named at the most. `name` is a title, empty when there is none |
| `played_as` | `{"persona": "…", "conversations": 3}`: how many conversations that come have no persona, with no default there, and are played here as the one marked here; or `null` |
| `settings_kept` | by name, the settings of the files that are not taken, as those here stay, and only those that differ: `global_instructions`, `auto_memory`, `default_play_style` and `default_persona` are 1, `built_in_ways` how many were changed there and are played by nothing that comes |
| `settings_taken` | by name, those that are, as there is none here: `global_instructions`, `default_persona` |
| `bytes` | how much comes, its images included |

### What can go wrong

Every refusal and every failure has one of these names in its `kind`. Its `params` hold what a
sentence is made of, and never a text of the person's but a name. The answer to `POST
/api/imports` is one of the first five, and so is that of `GET /api/imports/place`; the others, but for `import_moved_on`, are the `error` of an
import that `failed`.

| `kind` | When | `params` |
|---|---|---|
| `import_running` | 409: another import is not finished | `id`: that one's, to ask where it is or give it up. None while its files are still coming |
| `import_not_received` | 400, or 408 after a silence: the files did not all arrive, or the body is no such form | none |
| `import_no_room` | 400, or at any moment after: the disk has no room for it. 128 MiB are always left free | `to_free`: how many bytes are lacking, once it is known, which is when it is about to be ready or to be written |
| `import_no_memory` | 400, or at any moment after: the computer has not enough memory for it | none |
| `import_failed` | 400, or at any moment after: the disk or the database refused, or Evermind is at fault. Its log says more | none |
| `import_moved_on` | 409, to a `confirm` or a `DELETE`: the import waits for neither, as it is still checked, was given up, or was confirmed already. Ask where it is. A `confirm` said twice is not one: it is answered as the first | none |
| `import_not_evermind` | a file is no export | `file`: which of those sent, from 1 |
| `import_newer` | a file is of a later version of this format | `version`: that version; `file` |
| `import_mixed` | the files are parts of different exports | `file`: the first that is not of the export the first file is of |
| `import_parts_missing` | not all the parts were sent | `missing`: their numbers, as `"2, 4-6"`; `count`: how many they are; `more`: 1 when there may be others after those |
| `import_part_cut` | a part stops before its end, as a download cut short does | `part`: its number |
| `import_damaged` | a part holds what no exporter writes | see below |
| `import_expired` | nobody confirmed it for 30 minutes. A `confirm` that comes after is answered by it, as 409 | none |
| `import_stale` | something it was made ready from has gone or changed here before it was confirmed: a character, a persona or a way that its conversations are tied to. Sent again, it brings it too | none |
| `import_unsure` | the database could not say whether it was written. The next start of the server settles it, and the list then has it or not | none |

`import_damaged` says where, with as many of these as are known:

- `file`: which of the files sent, from 1, when its first line or its sum cannot be read; or
  `part`: the number of the part;
- `files`, beside `part`: that part was sent more than once and not twice the same: which of the
  files sent, as `"1, 4"`. One of them is to go;
- `what`: the kind of the line that could not be read: `settings`, `image`, `persona`, `character`,
  `conversation`, `message`, `fact` or `summary`. For an image, what it is the image of;
- `name`: the name of that persona or character, or the title of that conversation, which is the one
  it belongs to for a message, a fact or a summary;
- `character`, when that conversation has no title: the name of the character it is with.

### What it leaves beside the database

`evermind.before-import.db`, in the data folder, is the database as it was when the last import that
changed something was confirmed, without the images. It weighs as much as the database, and nothing
needs it: [UPGRADING.md](UPGRADING.md#from-313x-to-3140) says how to go back to it. Each import that
changes something makes its own, in its own folder, which takes the place of the one before once the
import is written, and not if it fails or is given up.

Everything else an import makes is in `imports/`, in a folder of its own, and goes with its end. What a
stop of the server left there is settled at its next start. So is the copy of an import that was
written while another program held the one before open: the import is `done` all the same.
