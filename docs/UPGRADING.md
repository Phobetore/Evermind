# Upgrading Evermind

One section per release that asks for more than a restart. Your characters,
conversations, memory and settings are kept every time: an upgrade replaces the
program, and your data lives somewhere of its own (the `data` folder, or the
`evermind-data` volume under Docker).

If you are installing for the first time, you want [INSTALL.md](../INSTALL.md)
instead. Coming from further back, read every section from your version up.

## From 3.14.1 to 3.14.2

This update asks for a restart and a reload of your pages. The database does not
change. Nearly all of it is for a phone or a tablet: on a computer's screen, nothing
looks different.

- **The keyboard no longer covers the box you type in.** On a phone it opened over
  the box, which came back into sight only at the first letter. The page now gets
  shorter with the keyboard: the character's name, the last words of the story and the
  box all stay on the screen. A field at the foot of a form comes up over it too.
- **Nothing is drawn under the notch, the status bar or the bar at the bottom** of a
  phone that gives Evermind its whole screen, held upright or on its side.
- **Touching the word Tags, or the empty part of its box, no longer takes a tag away.**
  It did, without a word. It now puts you in the line where you type one.
- **Every button, slider and box is large enough for a finger**, on a tablet as on the
  smallest phone. The small cross that empties a search is one of them.
- **In the list of conversations, "scenario", "branch" and "draft" are written out on a
  phone**, where there was only an icon. On the smallest phones, a card's kind is no
  longer cut in the middle of its word, and Cancel stays in the message you are changing.

## From 3.14.0 to 3.14.1

This update asks for a restart and a reload of your pages. The database does not
change.

- **The card assistant says when the AI answered with a message instead of a card**,
  often to refuse: you read what it wrote, and what to do, where the page said that
  the answer could not be read and to try again.
- **The pen keeps an action you left open in one piece.** Where you had typed
  `*I walk to the door and`, the AI could open the action again, close it right
  there or never close it, and part of it lost its italics.
- **Continue does the same for a reply that stopped inside an action**: what the AI adds
  joins the action it had begun, in the same italics, and what is said after it stays out
  of them.
- **The character's name no longer flashes at the head of a reply being written.** Some
  AIs begin with it and a colon, as in a script: it was there until the reply was
  finished, then went away.
- **A message sent while another reply is being written says why it did not go**: at
  once, until that reply is over, then that it is still to be sent. That could come
  late, or be gone before you read it.

For a program that calls the API: in `GET /api/characters/assist/{id}`, a model
that answered in words, with no card, is now the `error` of `kind`
`model_no_card`, where it was `model_unreadable`, with what it wrote in `said`:
cut past 1,500 characters, to show as plain text. And while a reply is written,
`GET /api/conversations/{id}/turn` and its stream leave out the character's name
at its head, as the message kept does.

## From 3.13.x to 3.14.0

This update asks for a restart and a reload of your pages. The database changes
when Evermind starts, and a copy of it is kept first, as
`evermind.before-3.14.0.db` in the data folder. Read this to know what changes.

- **What you have in the browser edition can come home.** That edition prepares
  it as a file, or a few, at the bottom of its Settings, under **Take your
  stories with you**: your characters, your personas, your conversations with
  every version of every message, their memory, your ways to play and the
  images. This one takes it in the same place, under **Import what you have on
  Anna**. You read what a file brings before anything is written. A character too
  large for a file, as one with more than some 26,000 lorebook entries can be, stays
  behind with its conversations: that edition names it, and says what to do.
- **An import only adds.** Nothing you have here is changed or deleted. Your
  settings stay as they are, but for what you have none of: your general
  instructions, and a default persona when you have no persona at all. It is
  written whole or not at all, so one that fails, or that you give up, leaves
  everything as it was.
- **An imported conversation is answered by your default AI**, and plays the way
  it did there. A way you had changed there comes as one of your own. If you use
  semantic memory, the vectors of what came are worked out afterwards, beside
  what you do, which can take a while for a long story.
- **Import again whenever you like**: only what is new in the browser edition, or
  has changed there, comes. What has changed comes as a copy, beside the one you
  have. What you deleted here does not come back, unless it has changed there, or
  a conversation that comes is with that character, that persona or that way.
- **While an import is written, a message you send waits for it**, a few seconds
  for tens of thousands of messages. While it is checked, nothing waits.
- **Evermind keeps your database as it was when you confirmed your last
  import**, as `evermind.before-import.db` in the data folder. Only an import
  that was written, and that changed something, replaces that copy: one that
  fails, or that you give up, leaves you the one you had. It takes as much room
  as the whole database, and holds your stories and your API keys, but no
  images. Delete it whenever you like: nothing needs it.
- **To undo your last import**, stop Evermind. In the data folder, see first
  that `evermind.before-import.db` is there: without it there is nothing to go
  back to. Then delete `evermind.db`, and `evermind.db-wal` and
  `evermind.db-shm` if there are any, rename `evermind.before-import.db` to
  `evermind.db`, and start Evermind again.
  With Docker, run this instead, from the folder that holds your
  `docker-compose.yml`:

  ```bash
  docker compose down
  docker compose run --rm --no-deps --entrypoint sh evermind -c 'cd /data && mv evermind.before-import.db evermind.db && rm -f evermind.db-wal evermind.db-shm'
  docker compose up -d
  ```

  What you did since you confirmed that import is lost. The images it brought
  stay in the `media` folder, where nothing shows them any more. Imported again,
  the file brings everything anew.
- **A day whose calls had no known price says so under its bar**, in Spending,
  where it said "$0". A day with both says the amount, and how many calls had no
  price.
- **In a line opened in Spending, the number of calls goes to a line of its own**
  when the amount is long, as on a phone.
- **In Spending, "How it is counted" says the estimated share as part of the
  computed amounts** ("estimated, among the computed amounts"), which it is: it is
  not added to the others.
- **The panel of a conversation reads what the conversation has cost again** when
  a reply ends without saying it, where it went on showing the amount from before
  that reply.
- **To go back to 3.13.x, start it on the same database and reload your pages.**
  What you imported stays, and plays there; only a card that draws lots, with
  `{{random}}`, `{{pick}}` or `{{roll}}`, may draw others in a conversation that
  came. When you come back to 3.14.0, it still knows what came: what has not
  changed does not come twice.
- **No request sent to an AI changes.**
- **For a program that calls the API:** `POST /api/imports` takes the files and
  answers the id of their import, `GET /api/imports/{id}` says where it is and
  what it brings, `POST /api/imports/{id}/confirm` writes it, `DELETE
  /api/imports/{id}` gives it up, `GET /api/imports` lists those that were done,
  and `GET /api/imports/place?size=…` says whether one would be taken now.
  [EXPORT-FORMAT.md](EXPORT-FORMAT.md#importing-over-the-api) describes them,
  with every way an import can end, and the file itself.
  In `GET /api/spending`, each point of `series` ends with a fourth number: how
  many of its calls had no price. The first three do not change.

## From 3.13.0 to 3.13.1

This update asks for a restart and a reload of your pages, nothing more: the
database does not change. Read it to know what changes.

- **Reload Evermind on every device that had it open**, a phone above all.
- **No request sent to an AI changes**, but for the first reply of a model
  whose name you type: Evermind now knows from the start how much it reads at
  once, so that reply can be sent more of a long story.
- **The estimates count what a service rereads from its cache.** From one reply
  to the next, most of a story has not changed, and many services charge that
  part much less. The estimates priced all of it as new text, and could say
  twice what your replies were then charged. They now count the part that came
  from the cache, where the service says it and lists a price for it, so they
  come down. It starts with the first replies that follow the update, one length
  of reply at a time: what your medium replies show says nothing of the long
  ones, as each way to play sends a story of its own.
- **A long story comes down less.** Once a story is longer than what a way
  rereads, its beginning changes at every reply, and no cache holds more than
  the card: the estimate counts no more than that. The figures in Settings are
  always of such a story. An estimate that says "up to" counts no cache at all:
  it is the most it can cost.
- **The first reply of a story can cost more than the estimate says**, and so
  can the first one after you change the way to play or the AI: it does when the
  service has not seen that beginning lately. The estimate is of the replies
  that go on from it, so a first reply that found less in the cache than they do
  does not move it; but when it is all Evermind has seen at that length, the
  estimate says what it was charged until the next reply. A reply that finds the
  cache empty for another reason, after a long pause or once the memory has
  added to what is sent, does count: that comes back.
- **A way you have not played since the update may be priced too high** beside
  one you have, and so may an AI: the window of the ways to play and the one of
  the AIs say so under their list. It counts no cache until its next replies
  show one; for as much of the story read, it is never priced over a way with
  longer replies that has shown its own. An AI whose service says nothing of its
  cache goes on counting none, and the windows do not wait for it.
- **What your replies were charged is followed apart for what they read and for
  what they wrote.** One ratio stood for both, and on a long story, nearly all
  of it reading, it could push the estimate the wrong way. When your replies do
  not tell the two apart, the one ratio still serves.
- **An AI whose service says what a reply cost, but nothing of its cache, is
  priced too low once a story is long**, as in 3.13.0. While the whole story is
  sent, its replies are charged less than its price because of a cache nobody
  tells Evermind about, and the estimates follow. Once the story is longer than
  what its way rereads, that cache holds only the card, and a reply can cost
  nearly twice what is said, until enough of the AI's last hundred replies are of
  such a story.
- **An AI's page and its line in My AIs say so**, under the estimate: "As
  long as the AI rereads the whole story, about 72% of what it rereads is
  charged less, going by your last medium replies." It is said from 5%, for the
  way offered to new conversations.
- **The browser edition learns nothing of a cache** as long as the platform it
  runs on says nothing of one. Nothing changes there.
- **What does not change**: the amounts in Spending and what a hundred replies
  cost once measured, which are what you were charged; and every estimate of an
  AI whose service reports neither what a reply cost nor its cache. A price you
  type has no price for the cache, so nothing is taken off for it.
- **My AIs opens fast again** with an AI whose service reports what each reply
  cost. 3.13.0 read every such call again for each AI on every visit: nearly
  three seconds with 8 AIs and 10,000 calls, a few milliseconds now.
- **A model whose name you type has its price as soon as it is added**, when its
  service lists one. It had none until its first reply.
- **To go back to 3.13.0, start it on the same database and reload your pages**:
  it does not read what was learned of the cache, and leaves it there.
- **For a program that calls the API:** what each AI carries, in `GET
  /api/models` and wherever the API answers one.
  - `price.paid` has `read` and `written` beside `ratio` and `n`, which do not
    change: what the same replies were charged over what the price the AI shows
    makes of what they read, cache included, and of what they wrote. Both are
    `ratio` when the replies do not tell the two apart.
  - `price.read_cache` is the price of what is read from the cache, in dollars
    per million tokens; `null` when the service lists none, or when a price is
    typed.
  - `reply_cached` is `{"short", "medium", "long"}`: for the replies of that
    length, the share, from 0 to 1, of what a cache could hold that came from
    it, as a moving average that leans on the last eight; `null` until one has
    said it. A cache can hold all that is sent while every message is, and the
    card alone once the oldest are left out.
  - `cache_silent` is `{"short", "medium", "long"}`: whether the service
    answered at that length without a word of its cache. While it stays silent,
    `reply_cached` stays `null` at that length.
  - The `context` a reply keeps has `way`, the id of the way it was played
    under.
  - No migration, and no new setting.

## From 3.12.x to 3.13.0

This update asks for a restart and a reload of your pages, nothing more: the
database does not change. Read it to know what changes.

- **Reload Evermind on every device that had it open**, a phone above all.
- **The window that starts a story asks for your name** when you have no
  persona yet. It is optional, and the window says that without one the
  character will call you "User". A name typed there becomes your persona,
  marked as the default, and later stories start with it, with no question. Once
  you have a persona the window shows the list of personas, as before.
- **A conversation can change persona.** In its panel, where it says who you
  are playing, choose another persona: from the next reply on, the AI calls you
  by that name and reads its description. All your messages in that conversation
  are shown under the new name, the earlier ones too. It changes no word already
  written: a message, a fact or the summary may still say the earlier name. The
  memory reads the turns it has not yet read under the new name, and does not
  go back over those it has read. The choice waits while a reply is being
  written.
- **The home page tells its three buttons apart on a phone**: Favorites,
  Library and Import show their word under their icon. When the interface is not
  in English, the library says that its cards are written in English, and they
  are not translated.
- **A file imported again asks first.** When the text of a card file is one
  Evermind has already read, the window says which card it made of it and when,
  and offers "Open the one I have" or "Import a copy". The other files of the
  same drop go in without a question. A card with no kept file, made in the
  form, is never found this way.
- **A card is exported from its page**, as JSON or PNG, and the page says when a
  file leaves something out. A JSON file cut short or a PNG whose card is
  spoiled is now said to be damaged, rather than to be no card.
- **Searches ignore accents and letter case.** "frere" finds "Frère Anselme",
  "coeur" finds "cœur", "strasse" finds "Straße", and a curly apostrophe is a
  straight one. It holds for the cards of the home page (name, tagline,
  description, tags), for conversations, and for the facts.
- **The list of conversations searches the messages too.** Titles and card
  names are found as you type; once the typing pauses, the messages are read,
  and a conversation one of whose messages holds the words shows it, with the
  words around them in bold, and opens at that message, the words marked. Only
  the version of a message that is shown is read, and at most 30 conversations
  are found.
- **A long story is gone through from the menu in its header**: "Go to the
  start", and a search in that story, which moves from result to result. Only a
  window of the story is drawn, a hundred messages at a time, with a button for
  the messages before and the messages after. A conversation's address followed
  by `?at=` and a message's position opens the story at that message, lit for a
  moment. Positions are counted from 0: `?at=0` is the first message, `?at=12`
  the thirteenth. A position the story does not have opens it at its end. A
  conversation opened with no `?at=` arrives at its end, as before.
- **The facts' panel has a field once there are more than 20 facts**, which finds
  one whatever its accents, and says when none holds the words.
- **The facts' panel speaks of messages.** A fact says the message it comes
  from, "message 12", counted from the start of the story, where it said
  "t.12"; a fact you corrected says the message it was corrected at.
- **Titles.** An automatic title is never cut inside a word: the whole sentences
  that fit in 60 characters, else the words before the last space and an
  ellipsis; a first sentence of fewer than 15 characters ("Hi.") is not the
  title by itself. It holds for conversations to come: the titles already
  written are not redone. A branch takes its origin's title followed by a number,
  "(2)", "(3)", the first number that no conversation of the same story holds. It
  takes the place of the number the origin's title ends on, if it has one: a
  branch of "The ball (2)" is "The ball (3)", not "The ball (2) (2)".
- **A branch that ends on your message says so**, under the story: "This branch
  stops at your message." and a button to ask for the reply, which is not asked
  for by itself.
- **Deleting says what goes.** A conversation's window counts its messages and
  its memory (the facts in force, and its summary); "Delete from here" says how
  many messages follow, and that the memory goes back to what it knew then; a
  card's window counts its conversations.
- **A conversation on a narrow screen**: where the column is narrow for the
  size of the text, the avatar and the name go above a message and its text
  takes the whole width. Where the header is narrow (a screen of about 350
  pixels or less, or very large text), the display button "Aa" is a choice of
  the menu in the header, so that the character's name has room. In the list of
  conversations, a narrow row puts the name and the title under the avatar.
- **The card form under very large text**: on a small phone the page no longer
  slides sideways, and a long tag, keyword or label takes several lines there
  rather than be cut. The home page's search field says what it searches in two
  words, read whole on the same phone.
- **In a conversation, the list of AIs prices each AI on this story as it
  stands**, as the list of ways has since 3.12.0, and says so. An AI no reply
  has measured yet is priced on an assumed length of reply, which it says too.
- **The card's "Scene anchor" is now called "The card's scenario"**, in the
  panel. In the card form, "End-of-context instructions" is now "Instructions
  sent last", and "Custom system prompt" has a name of its own in French,
  German and Spanish. A lorebook entry's places "Before the definition", "After
  the definition" and "At a depth" are now "Before the card", "After the card"
  and "In the conversation". An entry keeps the place it has, and under a place
  that only SillyTavern has the form says what becomes of it: sent after the
  card, or, for a named place, not sent.
- **A request sent to an AI changes in two ways: the name you choose, and the
  lorebook entry you are writing.** A persona is sent as it always was, its name
  and, if it has one, its description; what changes is that Evermind now asks
  for a name where a story begins, and lets a conversation change its persona.
  With no persona, the AI still reads "User". The card assistant is told of the
  entry you are typing and have not added, by its keywords as for those of the
  lorebook, or while it has none by its content, its first 300 characters
  followed by "…" when it is longer, so that it covers other
  subjects; an entry it writes all the same under one of those keywords is not
  added, and with nothing typed its request is the one it was. Nothing else of
  what is sent moves: no prompt, no rule, no field.
- **To go back to 3.12.x, start it on the same database**: nothing in it
  changed. A persona made by the start window is a persona like any other. A
  3.12.x page does not know the mark of a branch that ends on your message (see
  below): it shows that message as one whose reply failed, and Retry asks for
  the reply.
- **For a program that calls the API:**
  - `PATCH /api/conversations/{id}` takes `persona_id`: the id of the persona
    to play as from the next reply on. `null` sent on purpose is no persona of its
    own: the conversation then plays as the persona marked as the default, else
    as "User". Left out, the persona is unchanged. An id that no persona has
    answers `404` (`not_found`, resource `persona`) with nothing of the request
    written. One deleted while the request is being served answers the same, but
    a `summary` sent with it may already be saved.
  - `POST /api/characters/same-card` takes `{"text": "<the card file's text>"}`
    (at least 2 characters; a missing or shorter text answers `422`) and answers
    the characters whose kept card file is exactly that text, the oldest first:
    `[{"id", "name", "created_at"}]`, an empty list when there is none.
  - `GET /api/conversations/search?q=<words>` answers the conversations one of
    whose messages holds the words in one piece, in the version shown, whatever
    the case and the accents, in the order of `GET /api/conversations`: `[{"id",
    "position", "excerpt"}]`, each conversation once, at its newest such message.
    `position` is that message's, from 0, as `?at=` takes it; `excerpt` is the
    words with what surrounds them, on one line: at most 160 characters of the
    message, without its asterisks, and a "…" at each end where it is cut. Words
    of fewer than 2 characters (spaces off) find nothing, and no more than 30
    conversations are answered. A request the client drops stops reading.
  - `GET /api/characters/search?q=` folds accents and case as the page does.
  - `POST /api/characters/assist` reads `lore_draft` in `existing`: the lorebook
    entry being written, `{"keys": ["..."], "content": "..."}`, either of which
    may be missing. An entry the AI writes that has one of its keys, whatever the
    case and the accents, is left out of the card's draft. The entry being written
    is not given back there, nor counted as a lorebook. With no key, the AI is
    sent the first 300 characters of its content and "…" if there are more.
    Missing or empty, it changes nothing.
  - Each conversation of `GET /api/conversations` carries `fact_count`: its facts
    in force, those neither forgotten nor set aside as out of date.
  - A branch made on a message of the person's carries, on that message,
    `meta.unanswered` as `{"kind": "branch_end"}` until a reply exists, where it
    used to carry nothing.
  - The title of any branch is its origin's, without the " (n)" it ends on if it
    has one, followed by " (n)", `n` the first number from 2 that gives a title
    no conversation of the same story holds. It is empty when the origin has
    none.
  - No migration, and no new setting.

## From 3.11.x to 3.12.0

This update asks for a restart and a reload of your pages, nothing more: the
database does not change. Read it to know what changes.

- **Reload Evermind on every device that had it open**, a phone above all.
- **No request sent to an AI changes.**
- **The estimates follow what an AI's replies were charged.** Once its service
  has reported the cost of at least 5 of an AI's last 100 replies, Evermind
  compares what those replies were charged, a key of your own included, with
  what the price the AI shows makes of them, and multiplies every estimate of
  that AI by the ratio. When the two are 15% or more apart, its page and its
  line in My AIs say so. On OpenRouter, where the host that answers may charge
  more than the price it lists, the estimates of an AI you play can go up. A
  price you type is the price shown, and the ratio is worked out against it.
- **The reply lengths assumed** until an AI's own replies have measured them
  are 110, 400 and 850 tokens for short, medium and long replies (170, 450 and
  1,100 before): what a model writes when asked for at most 100, 250 and 500
  words, as 3.11.0 asks. A length not yet measured for an AI follows the nearest
  one that was: what it writes is scaled, and the thinking of a model that
  reasons is counted once, as measured. It is never priced under a shorter
  length measured, nor over a longer one.
- **The prices of the ways to play.** In a conversation, the list of ways to
  play (under the typing area) prices each way on what it would send of this
  story now, and says that the price grows with the story. In Settings and on a
  way's page, a way that rereads the whole story, as Maximum does, says "up to":
  what it costs once the story fills all the AI reads. The other ways say the
  story they are priced on, one of the messages they reread.
- **Spending writes small amounts with two significant figures**: under ten
  cents, $0.031 rather than $0.03, and "less than $0.0001" only under a
  hundredth of a cent.
- **The speed test counts the thinking and says what it cost.** It sends the
  same request. It says when the first word came, how much of that wait was
  thinking, and a rate that counts the thinking with what was written, then what
  the call cost; it was already counted in Spending. Above it, an AI's page says
  how long a reply most often takes in play: the median of its last 20 replies
  that ended whole, once there are 5 (a continuation is not one).
- **"Export (CSV)", on the Spending page, saves a file a spreadsheet opens.** It
  starts with a byte order mark, so that accents read right; numbers take this
  device's decimal mark (the browser's, not that of Evermind's language), with
  commas between the columns beside a decimal point and semicolons beside a
  decimal comma; and times are this device's, as `2026-11-30 21:04:05`. The
  columns and their order do not change. A program that reads the file should
  use the address with no parameter, which answers byte for byte as before.
- **Adding an AI** shows, under the key field of OpenRouter, OpenAI, Anthropic,
  Groq and Mistral, a link to the page of the service's site where an account
  makes its keys. It opens in another tab when you follow it; Evermind itself
  asks that site nothing. A service whose list gives no price says so. **In
  Docker**, when a server on this computer does not answer at `localhost`,
  Evermind says that `localhost` is the container, and a button tries the same
  address at `host.docker.internal`.
- **OpenAI's list leaves out models that cannot chat.** When you add an AI on
  OpenAI, the list no longer offers a model whose name holds `realtime`,
  `computer-use`, `codex`, `davinci`, `babbage`, `instruct`, `-pro` or
  `gpt-live`: OpenAI serves them through other doors than the one Evermind
  talks to, and an AI made from one failed at every reply. An AI you already
  made from one is not touched. To use such a model all the same, choose "Type
  the model's name by hand" and write its name.
- **A conversation open on two devices keeps up.** A page in sight that follows
  no reply asks every 5 seconds how its turn stands, and follows a reply begun
  on the other device; a hidden page asks nothing. A device signed out from
  another one, or by a new password, says why on its login page.
- **To go back to 3.11.x, start it on the same database**: nothing in it
  changed.
- **For a program that calls the API:**
  - `POST /api/models/{id}/benchmark` also answers `total_seconds`, from the
    request to the end of the reply; `thinking_seconds`, from the model's first
    thought to its first word (from the request, when its server counted a
    thinking it did not send), `0` when it did not think; `thought_tokens`, the
    thinking as its server counted it, else as estimated from what of it
    arrived; and `cost`, what the call cost in dollars, a key of your own
    included, `null` when it is not known, or when the AI is at home with no
    price typed.
    `first_token_seconds` and `tokens` keep their meaning: the first word
    written, and the tokens written. `tokens_per_s` now counts the thinking with
    what was written, from the model's first thought or word to the end (from
    the request, when its server counted a thinking it did not send); it counted
    the written tokens alone, from the first word.
  - Each AI, in `GET /api/models` and wherever the API answers one, carries
    `price.paid`, `speed` and `thinking_tokens`. Only replies to the model the
    AI names now count.
    `price.paid` is `{"ratio", "n"}` once at least 5 of its last 100 replies
    that ended whole with a known cost had that cost reported by their service,
    and its price shows both what it reads and what it writes: `n` of them, and
    `ratio`, what they were charged (`cost` plus what a key of your own was
    billed, `cost_upstream`) over what the price the AI shows now makes of their
    tokens; `null` before.
    `speed` is `{"seconds", "n"}`: the median time of its last 20 replies that
    ended whole, first ones or written again, once there are 5; `null` before.
    `thinking_tokens` is what its thinking takes a reply on average, for a model
    that reasons, counted inside each of `reply_tokens`; `null` until a reply
    has measured it.
  - `GET /api/spending/export.csv` takes `sheet=1`, the file the page saves: a
    byte order mark first; `decimal=point` (the default, with `,` between the
    columns) or `decimal=comma` (`;` between, and a comma in numbers); and
    `started_at`, `ended_at` and `reconciled_at` in the zone of `tz` (else
    `tzo`, else UTC), to the second. Without `sheet`, the file is the one a
    program reads, byte for byte as before, `decimal` alone changing nothing:
    instants in UTC as they are kept, decimal points, commas between. Any other
    `decimal` answers `422`.
  - A probe (`POST /api/connections/probe`) that fails as `unreachable` on an
    address of this computer (`localhost`, `127.0.0.1`, `[::1]`), while Evermind
    runs in a container, carries `"params": {"in_container": 1}`: a number, as
    the page reads only the numbers of `params`.

## From 3.10.x to 3.11.0

This update asks for a restart and a reload of your pages. The database changes
when Evermind starts, and a copy of it is kept first, as
`evermind.before-3.11.0.db` in the data folder.

- **A call that ran into its ceiling says so.** Each call Evermind notes now
  keeps whether the model stopped because it reached the most it may write
  (a reply, a continuation, the pen, the memory or the card assistant alike).
  In the file exported from Spending, such a call's `outcome` is `cut` rather
  than `whole`; the file has no new column. Amounts do not change: a call cut
  short was paid like any other.
- **Calls noted before this update stay `whole`.** Evermind did not keep that
  mark before, and cannot tell those calls apart afterwards.
- **The list of conversations shows the moment it is ordered by.** A branch
  made a moment ago is at the top and says so, rather than the time of the last
  message it copied. A reply redone or continued moves its conversation to the
  top too. Each conversation of `GET /api/conversations` carries `active_at`,
  that moment.
- **What a reply is asked for changes.** The length a way of playing asks for
  is now read last, as the most words a reply may have (100, 250 or 500),
  just before the reminder of who to play, and Balanced has a line of its
  own. A continuation is told the most words it may add, by the same length
  (60, 150 or 300). Rule 13 of the default rules no longer speaks of length:
  it asks the model to keep the person and tense of the opening, and one
  style of quotation marks. A card that brings its own system prompt keeps it
  as it is. Replies come out much shorter than before.
- **For a program that calls the API:**
  - `POST /api/conversations/{id}/impersonate` takes an optional body,
    `{"draft": "<what is typed>"}`. The pen then goes on from those words and
    answers `{"text": ...}` with only what follows them, for the caller to
    join. No body, or an empty `draft`, writes a whole message, with the same
    request as before.
  - `POST /api/conversations` takes `opening`, the rank on the card of the
    opening shown when the conversation was started: 0 its greeting, n its
    n-th alternate. The first message starts on it, the others kept beside it.
    Left out, or one the card does not have, it starts on the first, as before.
  - While a reply is being written, `GET /api/conversations/{id}/turn` also
    says `thinking`, whether the model has begun to reason, and `seconds`,
    since the turn began; `.../turn/stream` sends `{"thinking": true}` once,
    when it does. Nothing of what the model thinks is sent.
  - A turn that failed as `model_only_thought` carries `ceiling`: the way the
    AI's ceiling was set (`mode`), the figure sent (`tokens`) and the AI
    (`model_id`). One that failed as `unreachable` carries `local`, whether
    the service is on this computer or its network. Both are in the turn's
    `outcome` and in the `meta.unanswered` of the message left without a
    reply. A reply now removes `meta.unanswered` from every message of the
    person since the last reply, not only from the last one.
- **To go back to 3.10.0, start it on the same database**: it ignores the new
  mark, and its own calls are noted without it.

## From 3.9.1 to 3.10.0

This update asks for a restart and a reload of your pages. The database changes
when Evermind starts, and a copy of it is kept first, as
`evermind.before-3.10.0.db` in the data folder.

- **For a program that calls the API:** `DELETE /api/memories/{id}` now forgets
  a fact rather than erasing it (still 204). `GET
  /api/conversations/{id}/memories?forgotten=1` lists the forgotten facts, the
  newest first, each with its `forgotten_at`, and `POST
  /api/memories/{id}/restore` gives one back. The list without `forgotten`
  holds only the facts in force, as before. `PATCH /api/memories/{id}` on a
  fact forgotten or found out of date answers 404, as for one erased before,
  and so does `DELETE` on one found out of date.
  `POST /api/conversations/{id}/memories/extract` also answers
  `facts_corrected`: the facts the pass corrected, as they read now.
- **To go back to 3.9.1, start it on the same database**: it shows again the
  facts you forgot, and those the automatic memory found out of date.

## From 3.9.0 to 3.9.1

This update asks for a restart and a reload of your pages. The database changes
when Evermind starts, and a copy of it is kept first, as
`evermind.before-3.9.1.db` in the data folder.

- **Amounts on OpenRouter were counted twice in 3.9.0.** On an ordinary call,
  OpenRouter says what it charged you and, beside it, what it paid the provider
  that ran the model, an amount already inside its charge. 3.9.0 added the two,
  so every amount on Spending, on an AI's page, a character's page, the panel of
  a conversation and in My AIs ("what your last 100 replies really cost") was
  about twice what OpenRouter charged. The second amount now counts only on a
  call made with a key of your own at the provider, where the provider bills
  that key itself and OpenRouter charges only its fee.
- **The calls already noted are mended at start-up**, and every amount shows
  what was charged. A call completed from OpenRouter's record of it (a reply
  stopped before OpenRouter said its cost) keeps its provider's part only when
  that part is larger than OpenRouter's own charge, as it is on a key of your
  own. Other services, and prices Evermind computed, never had the second
  amount and do not change.
- **A file exported from Spending under 3.9.0** has both amounts per call, in
  `cost` and `cost_upstream`. On a row whose `cost_upstream` equals its `cost`,
  or is smaller, `cost` alone is what was charged; a sum of both columns counts
  those calls twice. Export again from 3.9.1 for a file where adding `cost` and
  `cost_upstream` gives what you paid.
- **To go back to 3.9.0, start it on the same database**: it reads the mended
  amounts as they are. `evermind.before-3.9.1.db` keeps the amounts as 3.9.0
  counted them.
- **Who billed a part on your own key** is named only when one provider billed
  all of it; when several did, Spending says the amount without a name.
- **Facts a model writes as plain text are kept.** Some models, now and then,
  write the facts of the automatic memory as bare lines of text rather than in
  the form Evermind asks for. Those facts were dropped without a word; they are
  now kept, by the automatic memory, by Remember and by Condense.
- **A memory answer that cannot be used no longer counts its turns as read.**
  When every fact an answer names is unreadable, the conversation's memory says
  that the model's answer could not be read, the summary stays as it was, and
  the next pass reads the same turns again. An answer that finds nothing new is
  still a success.
- **What was lost stays lost.** Facts dropped before this update, in turns that
  already count as read, are not recovered by it. Remember reads only the turns
  after them.
- **No request sent to an AI changes.**

## From 3.8.x to 3.9.0

This update asks for a restart and a reload of your pages. The database changes
when Evermind starts, and a copy of it is kept first, as
`evermind.before-3.9.0.db` in the data folder. Read this to know what changes.

- **Reload Evermind on every device that had it open**, a phone above all.
- **To go back to 3.8.x, start it on the same database**: it ignores the
  spending table.
- **A "Spending" page**, from Settings (under "My AIs"), an AI's page, the panel
  of a conversation and a character's page: what your AIs really cost, by
  period, by AI, by character, by conversation and by use. Never under the
  typing area.
- **It counts from the update.** Nothing was noted before, and the page says so
  ("Evermind has been counting since ...").
- **Every call counts**: replies, replies made again, continuations, "Write mine
  for me", automatic memory, the card assistant and speed tests, stopped or cut
  short ones included. A call refused at once, or that never reached the server,
  costs nothing.
- **An AI at home is free**: a server of a family that loads its own models (Ollama,
  LM Studio, llama.cpp, KoboldCpp) at a private address, unless you typed a price
  for it; a price it lists itself does not make it money. A server at home of no
  known family (an OpenAI-compatible gateway at a private address) may forward to
  a paid service: it counts as "price not given", not under "Free", until you type
  a price.
- **Stopping the server** (Ctrl+C or Ctrl+Break) ends a reply or
  a card being written as a stop does: what arrived is kept, cut short, and counted.
- **In My AIs and on an AI's page**, the estimate "per 100 messages" gives way
  to what your last 100 messages really cost, once 20 replies have a known
  price. The two lists of a conversation keep the estimate.
- **A price typed later** fills in the earlier calls of that AI that had none,
  and says how many ("Also applied to your 12 earlier calls, which had no
  price."). An amount a service reported is never changed.
- **Deleting a conversation or a character does not delete what it cost.** The
  window says so, and offers a tick, "Do not keep its name there". Clearing the history is
  a gesture of its own, on the Spending page ("Clear the history…"), all of it
  or what is before a date. "Export (CSV)" saves the calls of the period shown
  as a file, one per line: the only place where calls are listed one by one. The
  file holds the titles of your conversations (a title is the first words you
  typed) and the names of your characters: mind where you send it.
- **On OpenRouter**, after a call whose cost OpenRouter did not report (stopped,
  cut off, or not counted), Evermind asks OpenRouter what that call cost, with the key
  you gave it for that service: at 20 seconds, again at 2 minutes if the record
  is not there yet, and once more at start-up if it is still missing within the
  hour (a read, not a reply). Nothing is sent anywhere else.
- **A reply asks for one request less** on a phone: the end of a turn now carries
  what the page used to read again.
- **No request sent to an AI changes.** What each AI is sent is the same as in
  3.8.0.
- **Going back.** The previous release starts on the migrated database: it
  ignores the spending table and plays as before. Only the Spending page and the
  counting stop, and the calls made meanwhile are not counted when you come back
  to 3.9.0. `evermind.before-3.9.0.db` is only useful to undo the migration
  itself, and what you did since the update is lost with it: see
  [Going back after an update](../INSTALL.md#going-back-after-an-update).
- **For a script that calls the API**: `/api/spending` (sums by period), its
  `/detail`, `/total`, `/export.csv`, `DELETE /api/spending` (`before`, `dry_run`)
  and `POST /api/spending/forget` are new, and a malformed day, zone or offset, an
  offset out of range, a day outside 2000–2100, a period that ends before it
  starts, or more than one of `model`, `card` and `conversation` on `/total`,
  answers `422` (`bad_period`); a
  zone Python does not know falls back to the offset, else UTC. `DELETE` of a conversation or a character takes
  `?forget_name=1`. `POST /api/characters` takes `assist_jobs`. `GET /api/models`
  gives each AI a `per100`, `PUT /api/models/{id}` answers `repriced`, and
  `GET /api/conversations/{id}/turn` carries `glance` and `spent` once a turn
  has ended, `null` again once anything has been written through the API since the
  turn ended (the turn's own requests apart), or a memory pass or a condensation has
  ended. In `/api/spending`, `previous` is `{cost, unpriced_calls}`, `null` from the
  start and for days that end before counting began; `outside_replies` also gives
  `unpriced_calls` and `free_calls`; each line of `cards` and `conversations` gives
  the tokens in and out of its calls with no price, before `free_only`. A
  character's `/detail` lists its 12 dearest conversations, each with `free_only`,
  then `conversations_rest`; an AI's says `priceable` only when calls of the period
  had no price. The body of a request
  to an AI does not change; after a call whose cost OpenRouter did not report
  (stopped, cut off, or not counted), OpenRouter receives `GET /generation?id=…` with your key.

- **A search or a filter that finds nothing says so**, with what was looked for
  and a button that shows every card again, instead of the page of a first
  start. A word that is a card's tag, or begins one, finds the card.
- **A card saved from a form opened before a save made elsewhere is not
  written**: the form says the card was changed elsewhere and offers to see the
  saved version or to save yours. What you typed stays until you choose.
- **Back asks before it leaves a card's form you changed.** On a phone, Back
  closes the panel of a conversation before it leaves the conversation.
- **Also for a script**: `PUT /api/characters/{id}` takes `unchanged_since`,
  optional, the `updated_at` of the card as it was read. When the card's is
  another one, nothing is written and the answer is `409` (`card_changed`). Left
  out or `null`, the save is written as before.

## From 3.7.x to 3.8.0

This update asks for a restart and a reload of your pages. The database changes
when Evermind starts, and a copy of it is kept first, as
`evermind.before-3.8.0.db` in the data folder. Read this to know what changes.

- **Reload Evermind on every device that had it open**, a phone above all.
- **To go back to the previous release, put back `evermind.before-3.8.0.db`**,
  as [Going back after an update](../INSTALL.md#going-back-after-an-update)
  says. What you did since the update is lost. See "Going back" below for the
  other way.
- **Your conversations play as before.** Your three settings of today ("Reply
  length", "Recent messages sent to the model" and "Passage recall") become a
  way to play. It is **Balanced** if you never touched them (the figures are the
  same), and **My settings** otherwise, which keeps your exact values. Each
  existing conversation plays it, and it is offered to the new ones. Each AI is
  sent the same request as before, but for three things (see "Three things
  change without your choosing them" below).
- **The way to play is chosen apart from the AI**, under the typing area, next
  to the name of the AI: one tap for the list of ways, one tap to choose. The
  choice holds for that conversation only, and it can be adjusted for that
  conversation alone. Changing the way offered to new conversations does not
  touch the ones that exist.
- **Four ways to play**: Light, Balanced, Immersive and Maximum. You can
  change them (in Settings, **Ways to play**), go back to their original values,
  and make copies of your own. The ceilings of 200 messages reread and of 4,000
  tokens of old passages are gone: the only limit is the model's.
- **Evermind says what the AI reads.** At the top of the list of ways, in the
  conversation, and under **What the AI reads** on a way's page in Settings:
  the pages sent, the messages reread, and when the AI's reading capacity is
  full. The small context bar in
  the header of a conversation, on a computer, is gone, and so is its speed in
  tokens per second; the speed test stays on the AI's page.
- **Under a reply cut short**, its reason and the button that mends it: the AI's
  ceiling ("Let Evermind set it"), the room of its length ("Long replies here"),
  or its thinking ("Try again"). An AI that read only the end of the story (Ollama
  and LM Studio cut a story that is too long without saying so) is now noticed,
  with "Shrink and try again". A server that refuses a story that is too long
  teaches Evermind its limit, and Evermind shrinks it and asks once more by
  itself.
- **Estimates "per 100 messages"** show where you choose an AI or a way to play:
  My AIs, an AI's page, the list to add one, the ways to play, and the two lists
  of a conversation. Never under the typing area.
- **An AI that is sent no reply ceiling** keeps 1,024 tokens for its reply,
  whatever the way, as before. Under a way with long replies, a notice offers
  "Keep the room long replies need".
- **Three things change without your choosing them: Evermind counts better.**
  It asks the server how many tokens it counted (one field more in each request
  to an OpenAI-compatible server, `stream_options`; a server that refuses it is
  asked again without) and trusts the answer: once an AI has answered, what
  Evermind sends it is measured the way its server counts, no longer by
  Evermind's own estimate. On a story that already fills what the AI reads,
  more or fewer messages are then reread than before: fewer when the server
  counts more tokens than Evermind estimated (the story was then longer than
  the AI could read), more when it counts fewer. Until it has measured an AI,
  Evermind keeps a wider margin under what the AI reads: 6% of it, 3% once
  measured, and never under the 200 tokens it was before. And for an AI that
  reasons, the room kept for its thinking is no longer always 3,072 tokens:
  once a reply has measured its thinking, it is twice what that took on
  average, and never under 1,024 tokens. On Anthropic, which must be sent a
  ceiling, the ceiling sent follows it. The facts and the lorebook of a
  community card, which take a share of what is left, follow.
- **Going back.** Besides putting the copy back, the previous release also
  starts on the migrated database. It finds your three old settings as they were
  the day of the update, and knows nothing of the ways to play. **Coming back to
  this release** replays nothing: the ways are there. A conversation started
  meanwhile in the previous release plays Balanced here, whatever your settings
  were then. What you changed there in the three old settings is not carried
  back either: the ways keep the values they had.
- **A page open before the update** must be reloaded. Meanwhile it cannot save
  the three old settings (it says "reload this page"), and its conversations
  answer as usual.
- **For a script that calls the API**: `GET /api/settings` no longer carries
  `reply_length`, `history_limit` or `passage_budget`, and writing them answers
  `410` (`page_outdated`). The ways are read and written under `/api/ways`. A
  conversation carries `play_style` and `play_overrides`. The body of a request
  to an OpenAI-compatible server carries `stream_options`.

## From 3.6.x to 3.7.0

This update asks for a restart and a reload of your pages. The database changes
when Evermind starts, and a copy of it is kept first, as
`evermind.before-3.7.0.db` in the data folder. Read this to know what changes.

- **Reload Evermind on every device that had it open**, a phone above all.
- **To go back to the previous release, put back `evermind.before-3.7.0.db`**,
  as [Going back after an update](../INSTALL.md#going-back-after-an-update)
  says. What you did since the update is lost. See "Going back" below for the
  other way.
- **None of your settings moves.** Each connection becomes an AI, with its name,
  its model, its reading capacity (the old "Context") and its reply ceiling (the
  old "Max response") as they were. Each AI is sent exactly the request it was
  sent before, for replies, the pen, automatic memory and the card assistant,
  and Evermind keeps the same room for it.
  **One thing changes without your choosing it.** An AI whose name would be its
  service's chip name, or another AI's name (a connection called "OpenRouter",
  as the old form suggested), takes the name of its model ("aurore-large"), so
  that two AIs are not mistaken for each other. A name you chose ("Living-room
  PC") stays as it is. If it meets a name taken from a model, the model's one
  gets "(2)". In a rare case, a name so numbered can meet a name you chose that
  already ends in the same number ("brume (2)"): two AIs then show the same
  name, and the AI's page renames either.
- **Two connections on the same server with the same key become one service.**
  The key is kept once, and changing it changes it for all its AIs. Known
  services take their chip's name ("OpenRouter", "LM Studio"...). Two keys on one
  server make "OpenRouter" and "OpenRouter (2)". Two connections are joined only
  when their API type is the same and their address (a final "/" apart) and
  their key are written exactly the same. One server written two ways (with
  capital letters, or as `localhost` and as `127.0.0.1`) gives two services,
  each with its key and its AIs, and nothing is lost.
- **Your conversations keep their AI**, including those that named none: they
  are fixed on the one that answered them. **This too changes without your
  choosing it**: they no longer follow a change of the default AI made later. A
  new conversation takes the default AI of the moment it is created. When an AI
  is removed, its conversations are fixed on the default AI of that moment, and
  say so once.
- **Evermind now reads what each server says**: the whole list of its models
  (not only the first 8), how much each reads at once, the longest reply it can
  write, its price and whether it thinks before it writes. It reads this when
  you add an AI, after each AI's first reply every time Evermind starts, then at
  most once a day, and when you open the AI's page. Reading changes no setting.
  When a number you typed long ago works against you, "My AIs" says so, with a
  button ("Follow the server", "Let Evermind set it") and "Keep everything as it
  is".
- **An AI that thinks** is recognised the first time it thinks. This is kept,
  and counts for its ceiling when that ceiling is "Set by Evermind". The AIs
  brought over keep their value. Under a reply cut short by a ceiling you set by
  hand, a button, "Let Evermind set it", lifts it for that AI. A service that
  refuses for lack of credit (OpenRouter then counts on the longest reply the
  model can write) says so, and offers to top up or to give the AI a ceiling.
- **The AIs you add after the update** have a reply ceiling "Set by Evermind":
  the room your "Reply length" asks for (512, 1,024 or 2,048 tokens), and no
  ceiling for an AI that thinks. Their reading capacity is "Follow the server".
  Evermind never keeps for the reply more than half of what the AI reads at
  once: on a local server that does not say the size it loads, the card and the
  story keep their room.
- **Under the typing area**, the help sentence gives way to the name of the AI
  that answers: one tap for the list (each AI with its price), one tap to
  choose. With a keyboard, the shortcuts sentence stays at its right. "Draft
  restored" and the pen's error show just above the area for a few seconds; the
  advice of a pen that only thought stays under the area until the next try, as
  before. The choice of the model leaves the conversation's panel.
- **A reading capacity or a reply ceiling has no maximum any more.** A value
  above what the server announces is kept, with a sentence.
- **Going back.** Besides putting the copy back, the previous release also
  starts on the migrated database, for one release. It finds its connections
  with their figures of the day of the update, under their service's name. The
  AIs added since are not there (a service added there is a connection with no
  model), nor are merged connections (their conversations move to the default
  connection there), and conversations created since answer with its default
  connection. Its "Delete" on a connection that carries AIs shows a general
  error, and nothing is removed. **Coming back to this release** replays
  nothing. A connection created meanwhile is a service with no AI, its key kept
  ("Already connected · no AI in your list"), and recognised as OpenRouter,
  OpenAI and so on when its address is a chip's. A conversation created meanwhile
  follows the default AI. What the previous release changed on a connection's
  **model, context, ceiling or settings**, or on a **conversation's model**, is
  not seen here. What it changed on a **name, address, key or API type** is seen,
  and holds for all that service's AIs; an address changed there is read here as
  a new address, and its family with it.
- **A page open before the update** must be reloaded. Meanwhile the model choice
  in its panel looks empty (nothing was removed). Its list shows the services,
  and choosing one gives the conversation (or the assistant) an AI of that
  service: the one with the same id for a service brought over, else the
  service's default. It cannot create, save or delete a connection that carries
  AIs, nor measure the speed: each refusal says so ("reload this page"), and
  nothing is lost.
- **For a script that calls the API**: AIs live under `/api/models`, and a
  service (`/api/connections`) is now only a server's address, key and type.
  `POST /api/connections` answers `410` (`page_outdated`): a service is created
  with its AIs by `POST /api/models`. `PUT /api/connections/{id}` with the whole
  old body answers `422`: send only the service's own fields. `GET
  /api/connections` no longer carries `model`, `context_size` or `max_tokens`.
  Conversations carry `model_id` (`connection_id` stays only as an alias for a
  page from before).

## From 3.5.x to 3.6.0

This update asks for a restart and a reload of your pages. The database gains
new columns when Evermind starts, and a copy of it is kept first. Read this to
know what changes.

- **Reload Evermind on every device that had it open.**
- **Every conversation without a backdrop of its own shows the character's
  picture** behind the text, at 20 %, sharp. This is the only setting that
  changes without your choosing it. The "Aa" button or Settings, under
  "Display", turns it off for that device. The panel of a conversation
  ("No backdrop") turns it off for that conversation only.
- **Your existing backdrops stay.** Same picture, same strength. They gain a
  plate behind the messages. That is the only difference you will see.
- **The strength slider under a conversation** is now the "Aa" sheet, which also
  sets the size of the text.
- **The text size** is 100 % on each device until you change it. At 100 % the
  messages keep their size. A new "Aa" button sits in the header. On a computer,
  the back button (32 px before) and the panel button (36 px before) become
  44 px squares, as they already were on a touch screen. The portrait's button
  becomes 44 px too; the portrait inside it keeps 36 px. The input and the
  editor of a message go from 15.7 to 16 px. An empty
  input is one line again (about 44 px, not 88), grows with its text up to six
  lines, then scrolls. Its resize handle is gone. A very long word or an address
  wraps in a message. Changing the text size keeps the place you were reading.
  On a very narrow screen (under 320 px, as very large system text gives on
  Chrome for Android), the portrait in the header goes, and the short card opens
  from the panel. The input then takes its own line.
- **On a phone, the home page cards** are taller and show the description and
  all the tags. The computer's tile keeps its shape. A card without a tagline
  now shows the start of its description there too, as on a phone.
- **The home page loads faster.** The list of characters carries only what a
  card shows: about 1.8 MB compressed before, about 40 KB after, measured on 300
  characters the size of the community's. Only the pictures near the screen
  load (small, on a phone; the computer keeps its pictures whole). Search still
  finds every word of a description. Those words arrive a moment after the
  others.
- **A conversation loads less.** Its round portraits, and those of the list of
  conversations, read the small copy of the picture instead of the whole file.
  The card's page reads the larger copy.
- **The first time an older card shows**, its whole picture is loaded once (your
  browser usually has it already). Then your device makes two smaller copies and
  sends them, one card at a time, never while a reply is being written. Each
  portrait takes about 50 KB and 150 KB. This happens once for all your devices.
  The sending goes on when you leave the home page for a conversation, between
  two replies.
- **Nothing else changes**: not your characters, conversations or generation
  settings.
- **A page open before the update** must be reloaded. If it sets the strength of
  a backdrop, the new strength is the one that counts.

## From 3.4.x to 3.5.0

This update asks for a restart and a reload of your pages, nothing more. Read it
to know what changes.

- **Reload Evermind on every device that had it open**, a phone above all.
- **Evermind has a mark of its own**, a half mask, in the tab, in the sidebar
  and on the login page. A shortcut already on a phone's home screen may keep
  the old picture until you add it again.
- **The page of a card** starts with its author's presentation, laid out
  (headings, colours, tables, links, pictures written in the card), in the
  interface's language when the card offers several. Then comes the greeting in
  full, with its variants. Then, folded, "What the model reads". The description
  is no longer shown first, under "About". The `<style>` blocks, fixed
  positions, negative margins, animations and scripts of a card do not get
  through. A bare web address, a footnote (`[^1]`), a checkbox (`- [ ]`) and a
  reference link (`[text][r]`) stay as the text written.
  A heading longer than 120 characters, there or in "What the model reads", is
  shown as a paragraph, at the size of the text around it.
- **Pictures from other sites** are asked for only when you tap, and only for
  that visit, and the site is not told where the request comes from. Pictures
  over `http` never show. A link that holds a picture asks before it opens. A
  text too long to lay out (more than 100,000 characters) is shown plainly, and
  in parts past 200,000 characters. A picture written in the card that is too
  large for a phone's memory (more than 4,096 × 4,096 pixels, or more than 256
  MB decoded with the ones before it) is replaced by a placeholder that says so.
  A link whose text shows one site and leads to another asks first. If the
  layout code does not arrive, the presentation is shown without its layout,
  with a button to reload.
- **The summary opened from a conversation** shows the presentation in plain
  words. A card without a presentation keeps its description, shown as the model
  reads it, as the scene in the conversation's panel does.
- **The markers of a card read as words** wherever its tagline or its
  presentation is shown.
- **Every page is served with a content security policy**, plus
  `Referrer-Policy: same-origin`, `X-Content-Type-Options: nosniff` and
  `X-DNS-Prefetch-Control: off`, so that no link's name is looked up in advance.
  A proxy that sets its own policy: both apply. A browser extension that injects
  code into the page may be blocked. Evermind stays openable inside a frame of
  another page.
- **A message of more than 100,000 characters, or too loaded with marks to be
  read in time**, in a conversation, is shown without Markdown layout. That is
  the case of a huge greeting, or of one written to freeze the page: a few
  thousand `>`, `-` or brackets. Past 200,000 characters it is shown in parts.
  An ordinary message does not change: a paragraph of one line with 1,200
  actions between asterisks (31,000 characters) goes through, and so does a
  message of 400 paragraphs. In a message, `[r]: address` and `[text][r]` now
  read as written: the definition is no longer hidden. Nothing else changes in
  the conversation.
- **A very long tagline or tag** no longer widens the home page, the library or
  the form. The tagline is cut to its lines, a tag to the width of its chip, and
  its first 2,000 characters show on hover. The whole tag stays in the card and
  in its form.
- **Nothing changes in the data.** There is no migration. The presentation is
  kept as written; only how it is shown changes.

## From 3.3.x to 3.4.0

This update asks for a restart and a reload of your pages, nothing more. Read it
to know what changes.

- **Reload Evermind on every device that had it open**, a phone above all. A
  page left open from 3.3.x does not know the import report or the new settings
  of a card. It sends back what it read, so a character it saves loses nothing.
  An entry it adds takes the default settings. A character it creates or
  imports stays on the old rules, with no card kept. Its banner then offers to
  read the card again from the portrait.
- **The first start copies your database** to `evermind.before-3.4.0.db`, next
  to it, and then adds what the update needs. Nothing in it is removed.
- **To go back to 3.3.x, put that copy back**, as
  [Going back after an update](../INSTALL.md#going-back-after-an-update) says.
  Never start 3.3.x on the updated database: it starts without a word, but a
  character saved from it loses the settings of its entries and its entries that
  are always on, yet keeps its rules and its card: back on 3.4.0, its entries
  behave differently and its export leaves out the card's own.
- **Your characters give the same prompt as before, word for word.** Each one
  stays on the old rules (`card_rules` 1) until you accept, in its form, to read
  its card again or to move to the new rules. Its lorebook keeps its order: each
  entry gets an order equal to its place today.
- **A character you create or import from now on follows the new rules.**
  - A key of one word matches whole words: `ring` no longer fires on "bring".
  - Entries can call other entries.
  - The lorebook may use a quarter of the prompt, where it had 800 tokens. That
    is more once the prompt passes 3,200 tokens, and less below that.
  - Entries have an order and a place: before or after the character, or at a
    depth.
  - Example dialogue is cut on `<START>`, and kept block by block.
  - The card's own instructions replace the role reminder. The safeguards stay.
  - A character can have a nickname and a character note.
  - The lorebook looks at the last 6 messages, each under the name of who wrote
    it (SillyTavern looks at 2).
  - A character note and the entries set at a depth are placed at that depth
    inside one of your turns, marked as not written by you. Their role (system,
    you, character) is kept and exported, but not followed: Evermind never adds a
    message to the story.
  - Markers such as `{{roll}}` are replaced, and random choices are fixed for
    each conversation. This applies to what the card and the character write,
    not to what you write.
- **The starter library installed after the update follows the new rules.** Its
  six cards have examples cut on `<START>`, and the entries of "The Elmswood
  Vigil" come in the order the card gives them. A card already installed does
  not change.
- **A card is read more completely.** `ccv3` is read before `chara`, so a file
  you import again may give more than it did. Compressed blocks (`zTXt`,
  `iTXt`) are read, up to 60 MB of text, a limit of memory. A keyword in
  capitals, the flat Pygmalion shape and the `creatorcomment` of a V1 card are
  read. An entry that is always on, with no keyword, is kept. Duplicate tags are
  removed. A setting that is badly formed takes its default value and no longer
  stops the import. Evermind shows a report of what it read and asks two
  questions.
- **The card you imported is kept whole.** The file is stored with the
  character, with what Evermind read of it (and, for a PNG that holds two
  different cards, the second one). The database grows by about twice the size of
  the file for each such character. The list of characters does not get heavier.
- **Export starts from that card.** What Evermind does not know goes out
  unchanged, value for value: entries it never received too, each at its place.
  What you changed is written over it, and only that. A PNG holds `chara` and
  `ccv3`. When the portrait is a PNG, its image goes out as it is, with its other
  blocks, and is no longer reduced to 1,536 px. A V3 card goes out as V3 JSON.
  A V1 card goes out as V2, with the keys of its root. A character made in
  Evermind goes out with the settings of its entries and the V1 copies at its
  root. One imported from a PNG before the update, and not yet read again,
  is exported from the card in its portrait. Evermind warns you when a file it
  exports is past 15 MB, since it will not take it back (a PNG holds the card
  twice), and when the images joined to a V3 card are not in the file.
- **The form shows more.** A character on the new rules shows its nickname,
  character note, presentation by language, and the settings of each entry.
  One on the old rules shows a banner: read the card again and move to the new
  rules, or only keep the card for export. A field you emptied, an entry you
  deleted and an entry you changed are never undone.
- **A new conversation with a character on the new rules** has the markers of
  its greeting replaced once, when it is created, as `{{char}}` already was.

## From 3.0.x to 3.1.0

From 3.0.0 or 3.0.1, every step of
[the 3.0.2 section](#from-300-or-301-to-302) below applies too.

- **If you built the image yourself, for semantic memory, or run a downloaded
  ZIP, do not run the command that Settings shows in 3.0.x.** It would replace a
  built image with the published one, which has no semantic memory, and a ZIP's
  folder has nothing for its `git pull` to update: on Windows, the old version
  then starts again. Follow [Updating](../INSTALL.md#updating) instead; for an
  image, that also builds semantic memory back into one already replaced. From
  3.1.0 on, Settings links to those steps rather than showing a command.
- **With semantic memory in Docker, the first start downloads its model once
  more** (about 470 MB), into the data volume this time, under `huggingface`,
  where every later container finds it.
- **Reload Evermind on every device that had it open**, a phone above all. A page
  left open from 3.0.x goes on running until then and misreads some of the new
  answers: after a Regenerate that worked, it may say "The reply did not
  arrive.", and its **Retry** makes yet another version.
- **Every device signs in once more**, if you set a password: the sessions kept
  by 3.0.x end with the update. A device then stays signed in until it is signed
  out in **Settings** or the password changes. There is no 30-day limit any more:
  a lost phone stays signed in until **Sign out every device**, or a new password.
- **Without a password, Evermind only answers to an address or `localhost`.**
  `EVERMIND_ALLOWED_HOSTS` is gone, and a line left in `.env` is ignored. Opened
  by any name, the computer's own and `.local` ones included, it says "Without a
  password, Evermind does not answer to this name". Open it by its address
  (`http://192.168.1.42:3000`), or set a password: with one, any name works.
- **Behind a reverse proxy, `FORWARDED_ALLOW_IPS` names the proxy to believe.**
  Evermind used to believe `X-Forwarded-For` and `X-Forwarded-Proto` from
  127.0.0.1, and now only from the addresses that new setting lists, none by
  default. Without it, the session cookie is never `Secure`, and every device
  behind the proxy shares one count of wrong passwords. The proxy must also pass
  `Host` on unchanged: HTTPS no longer makes up for a changed one.
  [DEVELOPING.md](DEVELOPING.md#serving-under-a-path-prefix) has an nginx example,
  and [SECURITY.md](../SECURITY.md#behind-a-reverse-proxy) says which address to
  name, or when to leave it empty. `EVERMIND_ROOT_PATH` is gone: a proxy that
  removes the path needs nothing more.
- **From the source, some ways of starting Evermind went.** `scripts/dev.sh` and
  `scripts/dev.ps1`: [DEVELOPING.md](DEVELOPING.md#running-it) has the two
  commands instead. `-SkipBuild` and `--skip-build`: run `python -m app` from
  `backend` with the environment's own Python. The `--host`, `--port`,
  `--data-dir`, `--env-file` and `--root-path` options of `python -m app`: put
  `BIND`, `PORT` or `EVERMIND_DATA_DIR` in `.env`. A `.env` saved as UTF-32, or
  as UTF-16 without a byte order mark, stops the start: save it as UTF-8. On
  Windows, a start on the network prints the firewall rule other devices need
  every time, rather than looking for it.
- **A few controls went, and what they did is done elsewhere.** **Summarize**,
  in the side panel: **Remember** writes the summary along with the facts. The
  **Default persona** and **Default connection** lists in Settings: tick **Use by
  default in new conversations** on a persona, or **Default connection** on a
  connection; what the lists named stays the default. **Retry** on a message that
  did not go: it stays in the box, and **Send** sends it. The choice of greeting
  when a conversation starts: the arrows on the first message go through them.
- **A conversation without a persona of its own keeps the one 3.0.x played it
  as**: one begun before you made a persona, begun with **No persona**, or
  played as a persona you deleted since. That is the persona ticked **Use by
  default in new conversations**, or your oldest if none was, and the
  conversation now shows it. Its first message may still say "User", or the name
  of the persona you deleted.
- **The memory follows the story back.** Removing messages takes it back to the
  last memory pass before them, and so does regenerating, continuing or swiping
  the last reply once the memory has read it; what you wrote, pinned or typed
  stays. A summary carried over from 3.0.x counts as one you typed: a cut keeps
  it, partly stale, until a memory pass writes the next one. After that, a cut
  back past where its memory had read before the update goes back to that
  summary when more than 40 turns are left; with fewer, the next pass reads them
  all and writes it again. A story you cut back under 3.0.x, behind what its
  memory had read, keeps its old summary and the model's facts from the removed
  turns (clear them in the side panel if they no longer fit); unless it has grown
  back that far since, its memory reads its last 40 turns again.
- **When you edit a card, lorebook changes wait for Save**, like the rest of the
  form, and **Cancel** drops them.
- **Lorebook entries match whatever the case, and follow the order the card lists
  them in.** Case-sensitive keys and priorities are gone, so an entry whose key
  is a common word, such as a sexton named Will, now also wakes on "will": check
  the cards you imported.
- **A long conversation shows its newest hundred messages.** **Show earlier
  messages** brings back a hundred more each time.
- **The check for a newer release goes from your browser**, each time Settings
  opens, rather than from Evermind once a day. GitHub sees what it sees of any
  browser that asks it something, the address you opened Evermind at included.
  The checkbox under **About** turns it off.
- **Pictures that are replaced or removed stay on disk**, in the `media` folder
  of your data, as those of a deleted card, persona or conversation already did.
- **A save waits for a busy database** for up to 30 seconds, where it used to
  fail after 5 with an error. Stopping Evermind waits for such a save too.
- **For a script that calls the API**:
  - Gone: `POST /api/characters/import` and `GET /api/characters/{id}/export`
    (cards are read and written in the browser now),
    `POST /api/library/{filename}/install`, the lorebook routes (a character's
    `lore_entries`, in its `GET`, `POST` or `PUT`, is its whole lorebook),
    `POST /api/conversations/{id}/summarize`, `POST /api/connections/{id}/test`
    and `/benchmark`, `GET /api/connections/{id}/models`, and `/docs`, `/redoc`
    and `/openapi.json`.
  - `POST /api/chat` answers in JSON once the message is saved.
    `GET /api/conversations/{id}/turn` no longer has `mode` or
    `ended_recently`: it gives the `message_id` and `text` of the reply being
    written, or, when there is none, an `outcome` that says how the last turn
    failed or added nothing (`kind`, `message`, `mode`), or is `null`.
    `.../turn/stream` sends the reply so far as `{"text": ...}`, each piece
    after it as `{"delta": ...}`, then `{"end": true}`, which is all it sends
    when no reply is being written. The reply is then read from the
    conversation, and the `outcome` from `.../turn`.
    `DELETE /api/messages/{id}` always removes the messages after it too.
    `POST /api/connections/test` and `/benchmark` take the connection as the
    form holds it, with `id` to use its saved key, and `PUT /api/connections/{id}`
    takes the whole connection.
  - `PATCH /api/messages/{id}` with `content` and `active_index` writes the
    words into that version and shows it, where it wrote them into the version
    shown before switching. `POST /api/conversations` and
    `POST /api/messages/{id}/branch` take a `client_id`: asked again under the
    same one, while Evermind runs, they answer with what the first made.
    `GET /api/conversations/{id}` says whether a memory pass is running
    (`memory_running`), and leaves the messages out with `messages=false`.
  - A model's failure is a `502` with `error` and `kind` only, `error` being what
    its server said, the address it could not reach, or how the connection
    broke. `model_http_error` is now `model_error`; `model_timeout` and
    `model_network_error` are `model_connection_lost`, or `unreachable` when no
    connection could be made; `model_unexpected_response` is `model_unreadable`;
    `model_empty_retried` is `model_empty`; and `model_unknown_type` is gone. The
    connection test and the benchmark fail that way too, instead of answering
    `200` with `"ok": false`.
  - A turn that cannot be had is refused by `POST /api/chat` with an error
    status before anything is saved, `400` `no_connection` among them. A memory
    pass that keeps nothing answers `409` (`memory_busy`, `too_few_facts`,
    `facts_changed` or `conversation_changed`) rather than `200` with `skipped`,
    and one without a connection `400` rather than `502`. A sign-in over 4096
    bytes, or without its length, is `413` `too_large`, and a `422` no longer
    repeats what was sent. A text holding half of an emoji (a lone surrogate,
    such as an unpaired `\ud83d` escape) is a `422` naming its field, wherever
    it sits in that field, the form sent to the card assistant (`existing`)
    included, where several routes answered `500`.
  - `GET /api/characters` takes no filter, and lorebook entries have no
    `case_sensitive` or `priority`. `POST /api/conversations` takes no
    `greeting_index`, its `PATCH` no `persona_id`, and the settings have no
    `default_persona_id` or `default_connection_id`. A conversation has no
    `forked_at_position`, and it and the state of its turn carry `revision`. A
    message's `meta.interrupted` lists its versions cut short instead of being
    `true`, `meta.unanswered` can hold how the model failed instead of `true`,
    and `meta.streaming` and `meta.finish_reason` are gone. A fact has no `kind`
    and gains `previous_content` and `corrected_at`; adding one the model
    already holds makes it yours (`201`, not `400` `fact_exists`), and so does
    changing its text, while a text left blank is `400` `fact_empty`.
    `avatar_url` and `wallpaper_url` are relative, `api/media/<file>`.
    `GET /api/library` gives each card whole, as `card`, beside `filename` and
    `has_avatar`, and `GET /api/connections` reports the oldest connection as
    `is_default` when none is marked. `GET /api/update` answers only `current`,
    `kind` and `command`.
- **A copy of the database is kept** as `evermind.before-3.1.0.db`, beside it.
  To go back to 3.0.x, see
  [Going back after an update](../INSTALL.md#going-back-after-an-update). An
  `evermind.before-3.0.2.db` from the update before is older still: the
  database from before 3.0.2.

## From 3.0.0 or 3.0.1 to 3.0.2

- **With Docker, download `docker-compose.yml` again before updating.** The
  upgrade command, `docker compose up -d --pull always`, does not replace it, and
  the old file can leave Evermind without a password. This matters most when the
  password holds `$` or ` #`. It needs Compose 2.30 or later.
- **Remove quotes around values in `.env`.** Values are read as written, so the
  quotes would now be part of the value.
- **With Docker, a password set in the shell or with `--env-file` no longer reaches
  the container.** Put it in the `.env` beside `docker-compose.yml`.
- **OpenAI and Anthropic connections leave temperature, top_p and the penalties to
  the model.** The first start empties those four settings on every connection to
  Anthropic and to api.openai.com, because the newest models refuse some of them.
  Max response (tokens) is emptied on the OpenAI ones too and kept on the
  Anthropic ones, but where it was under 4096 it becomes 4096, since Claude's
  thinking counts in it, and the Context (tokens) grows by the same difference so
  that the story keeps its room. You can set any of them again on the
  connection. Other connections are not touched.
- **A copy of the database is kept.** If the update changes the database, it is
  first copied beside the original as `evermind.before-3.0.2.db`. To go back, see
  [Going back after an update](../INSTALL.md#going-back-after-an-update).
- **From the source, Python must use SQLite 3.35 or newer.** The python.org ones
  do. If yours is older, Evermind says so at start and changes nothing.

## From 2.x to 3.0

Evermind used to be two programs, an interface and an API, each on a port of its
own. It is one now. The interface and the API answer together on a single port
(3000 unless you changed `PORT`), the Docker install is one container instead of
two, and the access password was rebuilt so that each device keeps its own
sign-in.

Nothing in your data is lost by this. The first start adds two small tables to
the database for the sign-in sessions and leaves everything else as it was. A
Docker install does need the steps below, though, because the file that
describes it has changed.

Follow the part that matches how you run Evermind, then read
[For everyone](#for-everyone).

### With Docker

1. Open a terminal in the folder that holds your `docker-compose.yml`, and stop
   Evermind:

   ```bash
   docker compose down
   ```

   Do this first, before you touch the file. Docker decides what to stop from
   the file in front of it, and the new one describes a single container. Replace
   it while the old Evermind is running and the old interface container is left
   holding port 3000, so the new one cannot start: "port is already allocated".
   Do not add `-v` to this command: that option deletes your data.

2. Download the new
   **[docker-compose.yml](https://github.com/Phobetore/Evermind/releases/latest/download/docker-compose.yml)**
   and put it over the old one, in the same folder. Keep your `.env` where it is:
   it works as it was.

   If you run Evermind from a copy of the project, because you build the image
   yourself, there is nothing to download: `git pull` brings the new file. Do
   it after the step above: pulling is what replaces the old file.

   One exception. If it has a line such as `EVERMIND_VERSION=2.1.6`, delete it,
   or set it to `latest`. The new image starts at 3.0.0 and has no 2.x versions
   to pin to, and a pin to a 3.x version would hold you there.

3. Start it:

   ```bash
   docker compose up -d
   ```

   That downloads the new image, which takes under a minute, and Evermind comes
   back where it was: **http://localhost:3000**, or the port you set in `PORT`.

   If you built the image yourself (`SEMANTIC=true` in `.env`, started with
   `--build`), run `docker compose up -d --build` instead, in the copy of the
   project you have just updated, since it compiles the folder it is in. The
   plain command starts the published image, which has no semantic memory. The
   new file keeps the `SEMANTIC` build argument, so your `.env` still decides.

Your conversations are there at the first start. The new file mounts the same
`evermind-data` volume the old one used.

If you replaced the file before stopping the old one and ran into that "port is
already allocated" error, `docker compose up -d --remove-orphans` stops the
old interface container and starts the new one in one go.

Until you replace the file, an old `docker-compose.yml` keeps running the 2.x
images your machine already holds. It can no longer fetch them: the two images
it names, `evermind-backend` and `evermind-frontend`, received no fix after
2.1.6 and were removed from the registry on 26 November 2026. `docker compose
pull`, and a start with `--pull always`, now fail on them; a plain
`docker compose up -d` still starts what is there. The steps above are what
switches it.

Once you have switched, nothing uses those two images any more. This gives the
disk space back:

```bash
docker image rm ghcr.io/phobetore/evermind-backend ghcr.io/phobetore/evermind-frontend
```

### From the source

This is for Evermind started with `scripts\prod.ps1` or `./scripts/prod.sh`.

1. Stop Evermind (Ctrl+C in the window it runs in).
2. Get the new version. If you cloned the project, that is `git pull`. If you
   downloaded a ZIP, unzip the new one and copy the `data` folder and your `.env`
   from the old folder into it.
3. Check your Node.js. Building the interface now needs **Node.js 22.12 or
   newer**, where 2.x was content with 20. `node --version` tells you which you
   have; [nodejs.org](https://nodejs.org) has the current one. Python is
   unchanged.
4. Run the script you always run, with `-Lan` (or `--lan`) if you play from other
   devices. It installs what changed and builds the new interface, so this first
   start takes a few minutes. Then open **http://localhost:3000**.

On Windows, if you start Evermind with the `.sh` scripts (from WSL or Git Bash)
in a copy you cloned, run this once after pulling:

```bash
git checkout -- scripts/*.sh
```

Git may have saved those files with Windows line endings, and bash then refuses
to run them (`env: 'bash\r': No such file or directory`). This release adds the
setting that keeps them as bash needs them, and the command writes them again
under it. The `.ps1` scripts and a ZIP download are not affected.

A `frontend/.next` folder left over from 2.x is harmless. Delete it if you like.

### For everyone

- **The password is asked once more on every device.** Only if you set one with
  `EVERMIND_GATE_PASSWORD`. Sign-ins are kept by the server now, one per device,
  so the ones from 2.x do not carry over. Each device types the password again
  and then stays signed in for 30 days after its last visit. **Settings** has
  **Sign out of this device** and **Sign out every device**, and changing or
  removing the password signs everyone out. An accent counts the same however it
  was typed, so an é from a phone keyboard matches the one saved in `.env` by
  another editor.
- **Without a password, Evermind only answers to names it knows.** A website
  could otherwise point a name of its own at your computer and read your
  conversations through your browser. Opened by an address
  (`http://192.168.1.42:3000`), by `localhost` (or a name ending in
  `.localhost`) or by the computer's own name, also with `.local` after it (when
  the name has a domain, as in `nas.home.lan`, its first part works too, `nas`
  and `nas.local`), nothing changes. Opened by any other name, an install
  without a password now says "Evermind does not answer to this address" (the
  API's own words are "Unknown host name"). List the name in
  `EVERMIND_ALLOWED_HOSTS` in your `.env`, separated by commas, or set a
  password: with one, any name works. With Docker, the computer's own name
  counts as unknown too, because the container cannot see it, so list it as
  well and run `docker compose up -d` again.
- **A reverse proxy has to keep the address the browser used.** Evermind now
  turns away the changes that a page of another origin sends. Behind a proxy
  that changes the `Host` header, the interface's own changes look like that
  too. Pass `Host` on unchanged, which always works
  ([DEVELOPING.md](DEVELOPING.md#serving-under-a-path-prefix) shows how).
  Serving it over HTTPS is the second safety net, but Safari before 16.4 sends
  no Fetch Metadata even over HTTPS.
- **Bookmarks still work.** The address is the same, and the old links such as
  `/chat/<id>` or `/settings` redirect to their new form (`/#/chat/<id>`), so
  the ones on your phone keep opening the right place.
- **There is one port, `PORT`.** From the source, the API used to listen on its
  own, on 8000. Anything of yours that called it there directly, a script for
  instance, now uses the same address as the interface.
  `EVERMIND_BACKEND_PORT` is only for development now (`python -m app --dev`), and
  `EVERMIND_BACKEND_URL` is not read at all any more. If either is in your
  `.env`, you can delete the line.
- **Your `.env` is read as written.** From the source, Evermind reads it itself
  now, the same file in the same place, wherever it is started from, and a value
  set in the environment still wins over the file. With Docker, the container
  gets the lines of the `.env` beside `docker-compose.yml`, and nothing else: a
  password set in the shell or with `--env-file` no longer reaches it, while
  `BIND` and `PORT` set there still apply. Keep the password in that `.env`.
  See [From 3.0.0 or 3.0.1 to 3.0.2](#from-300-or-301-to-302) for the quotes.
