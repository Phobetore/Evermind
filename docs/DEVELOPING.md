# Developing Evermind

Technical notes for people working on the code. If you only want to *use*
Evermind, read [INSTALL.md](../INSTALL.md) instead.

## Layout

```
backend/   FastAPI + SQLite (aiosqlite, plain SQL migrations)
  app/__main__.py  python -m app: reads .env, checks the port, starts the server
  app/server.py    how that server reads a request: a capped head, a deadline
  app/ui.py        serves the built interface wherever no route answers, and
                   redirects the old paths
  app/gate.py      a middleware: the access password (one session per device),
                   the refusal of writes from other origins, the host names
  app/log_file.py  copies the warnings and errors the server logs to evermind.log
  app/prompting/   prompt engine ({{char}}/{{user}} macros, context budget, RP rules)
                   embeddings.py + retrieval.py: optional semantic memory
  app/providers/   LLM connectors (openai-compatible, anthropic), normalized SSE
  app/services/    chat_service: one turn = one streamed call (send / regenerate / continue)
                   memory_service: fact extraction, rolling summary, consolidation
                   imports: an export of the browser edition taken in, in four steps:
                   import_receiving, importer (read), import_staging, import_writing
  migrations/      NNN_name.sql, applied in filename order
frontend/  Vite + React 19 + Tailwind v4, a single-page app routed by hash
  src/pages/       one page per route
  src/router.tsx   the routes, which live after the "#" of the address
  src/data/        contract.ts: what the interface asks of its data source
                   http/: the calls to the server, and what the browser keeps
                   anna/: the browser edition's, which does in the page what the server does
                   index.ts: `data`, the one door to the edition built
  src/engine/      the prompt engine's copy in TypeScript (see "Recorded cases")
  src/lib/cards.ts Character Card V2 codec (JSON + PNG "chara" chunk), in the browser
  src/components/  layout/Access.tsx keeps the pages behind the access password
  src/i18n/        homemade i18n: JSON dictionaries + useT() hook (en, fr, de, es)
  e2e/             Playwright tests, run against the real server
  e2e-anna/        the browser edition's, run with no server
  probe/           a page that measures the platform, in its own build only
integrations/anna/ the browser edition's package for the Anna platform: manifest,
           the platform's limits, and what lays out and checks the package
library/   starter cards shipped with the repo
data/      SQLite database + uploaded media + evermind.log (created at first run,
           never committed); evermind.before-import.db, the database before the last
           import; imports/, what an import under way has made ready
```

## Running it

```bash
# production: build the interface, then one server for the interface and the API
powershell -ExecutionPolicy Bypass -File scripts/prod.ps1 [-Lan]   # Windows
./scripts/prod.sh [--lan]                                          # macOS / Linux

# development, with hot reload, in two terminals
cd backend && .venv/Scripts/python -m app --dev   # the API, restarted on every change
cd frontend && npm run dev                        # the interface (npm run dev:lan: on the network)
```

The environment's Python is `.venv/Scripts/python` on Windows, as written here,
and `.venv/bin/python` elsewhere. `-ExecutionPolicy Bypass` runs the script where
a stock Windows refuses scripts, without changing its policy. The scripts create
`backend/.venv` when it has no working pip, install the dependencies again when
`backend/pyproject.toml` or `frontend/package-lock.json` has changed (the backend
without its test tools: `pip install -e "backend[dev]"` once, to run the tests),
ask `python -m app --check` whether the port is free before the interface is
installed or built, build it (Vite 8 needs **Node.js 22.12 or newer**), and start
`python -m app`, which is all a restart without the build needs, from `backend/`.

`python -m app [--lan] [--dev] [--check] [--no-env-file]` is how Evermind starts,
from the scripts, the container and the end-to-end suite alike. It reads `.env` at
the repository root, values as written, quotes included (one saved by Notepad or
PowerShell reads the same as a plain one), and **the environment wins** over the
file. `BIND` (default `127.0.0.1`) and `PORT` (default `3000`) say where to
listen, `--lan` is `BIND=0.0.0.0`, and the data folder is `EVERMIND_DATA_DIR`. It
first checks that the port is free: `--check` stops there and prints the port.
`--no-env-file` leaves `.env` out (the container and the end-to-end suite use
it). Outside a container it then prints its addresses and, when it listens beyond
this computer, warns if no password is set and, on Windows, prints the firewall
rule other devices need. It runs uvicorn with Evermind's own HTTP protocol,
`app/server.py`: h11, which holds at most 16 KB of an unfinished request head,
with a 20 s deadline on a client that keeps the server waiting. Uvicorn started
by hand picks httptools instead, and has neither limit.

**In production there is one process and one port.** FastAPI answers `/api/` and
serves the built interface (`frontend/dist`, or `EVERMIND_UI_DIR`) for everything
else. Its routes live after the `#` (`/#/chat/<id>`), so one page answers every
route and the same build works wherever it is put; the paths of the 2.x interface
(`/chat/<id>`, `/characters/...`, `/personas`, `/settings`, `/login`) redirect to
their hash form. Files under `/assets/` carry a hash in their name and are cached
for good; `index.html` is always revalidated, which is how a phone picks up a new
build.

**In development there are two.** `python -m app --dev` serves the API alone, on
the loopback, on `EVERMIND_BACKEND_PORT` (default `8000`, unused outside this
mode), and restarts whenever `backend/app` changes. Vite serves the interface on
`PORT` and relays `/api` to the API with the browser's own `Host`
(`changeOrigin: false`), which the API compares with a write's `Origin`. With
`npm run dev:lan`, Vite listens on the network and the API stays behind it
(`python -m app --dev --lan` then warns if no password is set).

The backend deliberately runs a **single uvicorn worker**: the replies being
written, the memory-maintenance lock, the import under way and the count of wrong
passwords are per-process, so multiple workers would race.

No real model to hand? `python scripts/mock_llm.py` serves an OpenAI-compatible
endpoint on `http://localhost:5599/v1` that streams placeholder roleplay text,
plus valid JSON for the memory and card-assistant prompts.

## Tests

```bash
cd backend && .venv/Scripts/python -m pytest
cd backend && .venv/Scripts/python -m ruff check app tests
cd frontend && npx tsc --noEmit
cd frontend && npm run lint
cd frontend && npm test                         # Vitest, no browser
cd frontend && npm run build
cd frontend && npm run test:e2e                 # a real browser, both sizes
```

CI runs all of them. The backend suite covers the whole API through mocked
providers, so it never needs a model or a network, and no test reads your `.env`
or the password in your environment. A test of it that has run for two
minutes says where it waits, among the dots, and goes on: the stack of each
thread (`faulthandler_timeout`), then its name and what each of its asynchronous
tasks awaits (`backend/tests/hangs.py`).

An export being read must not weigh on the memory, however long it is
(`tests/test_import_reading.py`). The suite reads one of 20,000 lines; before a
change to the reading is merged, read 300,000, which takes half a minute:

```bash
cd backend && IMPORT_LINES=300000 .venv/Scripts/python -m pytest tests/test_import_reading.py -k long_export
```

Nor must a large storage lose anything on its way here. Before a change to the export of the browser
edition, or to the import, is merged, play one: 300 conversations, 60,000 messages, one of them of 300
versions, a thousand facts and 400 pictures, written by that edition's own code, exported in parts,
imported over the API, then read on both sides and compared, each card, each story and each picture by
a print. It takes a minute, and some 320 MB of the temporary folder, which it gives back whether it
passes or fails; killed, it leaves them there (`evermind-large-…`), and the next run takes them away.
With less than 1 GB free there it does not begin. It needs `frontend/node_modules`.

```bash
cd backend && IMPORT_LARGE=1 .venv/Scripts/python -m pytest tests/test_import_large.py
```

`npm run test:e2e` builds the interface into `frontend/dist-e2e`, never
`frontend/dist`, so a run cannot replace the interface of an Evermind you are
using. Playwright then starts a mock model and two `python -m app` servers from
`backend/.venv`, one behind an access password, each on a port and a data
directory of its own. None reads `.env`, and the suite removes `EVERMIND_*`,
`BIND`, `PORT`, `SEMANTIC`, `FORWARDED_ALLOW_IPS` and the proxy variables from
what they inherit; the rest of your environment, `PATH` for one, still reaches
them. It needs the browser once: `npx playwright install chromium`.
`npm run test:e2e:ui` opens Playwright's runner.

The whole suite takes about an hour. CI runs it in four parts at once, each on
clean data (`npm run test:e2e -- --shard=2/4` runs the second here), so a spec
file never leans on what another file made: a test creates what it needs.

The servers listen on this computer's network address, as for a phone (an
insecure context), so the first run may make Windows ask whether Python may
accept connections. Answer **Allow access**. Cancel, or closing the prompt, makes
Windows create rules that block `python.exe`, and a block rule beats every allow
rule, the port rule Evermind prints included. An Evermind started from the source
runs as that same `python.exe`, so a phone could no longer reach it until those
rules are deleted (`wf.msc`, Inbound Rules).

Each test in `e2e/` is written against a fault that typecheck and build cannot
see, such as a button off the side of a phone or an API the browser withholds
outside a secure context, and should be checked to fail when that fault is put
back: a test that passes either way reads like cover. A test that clicks a
message's button with `force` waits for the page to settle first
(`page.waitForLoadState("networkidle")`): the persona's name is drawn late, and
can move the buttons from under the click.

The browser edition's store has a storm (`frontend/src/data/anna/storm.test.ts`):
three windows on one fake host, operations drawn from a seed, answers lost,
windows stopped dead, and what must hold checked at the end. It plays the replies
too: windows send (now and then a message sent again under its id), ask for new
versions and more of a reply, stop, open a conversation and follow its reply,
choose a version, ask the memory to remember or condense, press the pen, and have a
card written; they open Spending over a period and what a conversation has cost,
clear it, delete with and without the name, at times on a full storage, and save a
card after its drafts; some replies start to repeat themselves, some that are
asked to go on first say their end again, and some stop inside an action, which more of them
goes on with in each of the ways a model does, with another window looking on; windows close or
reload in the middle of a reply, phones sleep, two tabs share a window, each device keeps its
own clock, set again now and then, and odd seeds give some windows slow links. Once
everything settled, a fresh window opens each conversation, as a person coming back
would, and the storm checks that each reply is kept once and stays, that no turn is
paid twice or two at once, that a refused message keeps nothing, that no memory tells
of words the story no longer says, that no turn or lease is left taken, that no two
passes are paid at once, that every call to a model has its mark, that a live turn is
never taken over, that what another window is shown never goes back, that a reply
that repeats itself is kept with the first time of its repeat and says it was
stopped, that more of a reply never says that reply's end twice, that each action is
shown and kept in one piece, that no window is shown the character's name a model put at
the head of its reply, and no reply keeps it, that a reply follows the line it answers
and leaves no message before it waiting, that the list counts the facts each
conversation's panel shows, that a search finds what the stories say, that a
card is found by the file it was read from, and that a stop is never refused for a race.
Three things of a turn are let through. A window may take a turn over some fifteen seconds
before the minute is up, as it knows the host's time within half the time it took to
measure it (`CLOCK_RTT_MAX_MS`). A reply that stops on the first letters of the
character's name keeps them, in an action too. And a reply rewritten by hand while more of
it came may hold a lone asterisk between the two, where the model closed at once an action
the person had taken away.

It checks too that each call to a model leaves one line of Spending, ended once, with
the sums that go with it. A call can be left without one, as when its page closed before
it could write it: the storm works out why for that call, or fails, and
`frontend/src/data/anna/fake/books.ts` says each rule and what it lets through.

`npm test` plays 80 seeds, in under a minute. Before a change to the store or to
the replies is merged, play 5,000, with slow links on odd seeds and then with fast
links everywhere. 5,000 seeds take about forty minutes here, and a run stops
at twenty, so each 5,000 is played in four parts of 1,250: `STORM_FROM` names the
first seed of a part.

```bash
cd frontend
for from in 1 1251 2501 3751; do STORM_FROM=$from STORM_SEEDS=1250 npx vitest run src/data/anna/storm.test.ts; done
for from in 1 1251 2501 3751; do STORM_FROM=$from STORM_SEEDS=1250 STORM_LINKS=fast npx vitest run src/data/anna/storm.test.ts; done
```

A run cut at twenty minutes is no pass: it fails on "every seed asked for was
played", and says how many it played. A seed that fails is played again alone
with `STORM_FROM=<seed> STORM_SEEDS=1`; the same seed always plays the same
storm. A run of 80 seeds or more ends by saying how many conversations had a
memory pass land between the two writes of a cut, how many replies were sent,
taken over by another page, stopped for repeating themselves, continued after
saying their end again or shown to another window as they said it, or gone on with
inside an action, how many passes of the memory were paid, how many calls a clear took
from Spending, how many condensations reached a model, and how many conversations a
window still held the cost of, with a call of its own added at an amount the host
said, and how many turns are at what the host said they took, those stopped by the
person among them, and fails if no seed did each of these. In one seed of three the
platform is an older one, whose turns do not say what they took. It says beside them
how many calls have no line, or one left running, and why, and how many were ended
twice at once.

## The browser edition

The same interface, built for the Anna platform: its "server" lives in the page
(`frontend/src/data/anna/`) and keeps everything in the platform's key-value
storage, at most 262,144 bytes per value. It has no server of its own, and no
services, keys, access password or update check: the platform brings its own
models and accounts, and updates the app itself. Which edition a build is gets
chosen once, in `vite.config.ts`, and the other one's code never reaches
the bundle. The language files are shared: the browser edition's bundle has them
whole, and the self-hosted build leaves out, as it reads them, what that edition
alone says, which nobody there would ever read (about 28 kB; `withoutAnnaWords` in
`vite.config.ts`): the common sentences it says in its own words (`@anna`), and the
block `anna` at the head of each file, whose sentences have no common one beside
them: what an action takes of the person's Energy, what is left of it, and the
updates of the memory.

```bash
cd frontend && npm run build:anna               # into frontend/dist-anna
cd frontend && npm run test:e2e:anna            # a real browser, no server
```

`npm run test:e2e:anna` builds the edition into `frontend/dist-anna-e2e`, then a
fake of the platform's SDK (`vite.fake-sdk.config.ts`, from `frontend/e2e-anna/`)
at the address the page imports it from, and serves the folder with
`vite preview` on `E2E_ANNA_PORT` (3097 by default). The fake keeps the store in
the page's `localStorage`, so a reload finds it, and every test has a browser
context, so a store, of its own: the files run side by side, in a quarter of an hour.
A test sets up its data through the edition's own store, in `seed.html` on the
same origin (`seed` in `e2e-anna/fixtures.ts`), never by clicking. CI runs the
suite in two parts at once, under the check "Anna edition".

The preview serves every page with the platform's security policy
(`integrations/anna/platform.json`), except `frame.html`, which stands for the
platform's own page: it opens the edition in a frame with the sandbox measured on
the platform. `e2e-anna/platform.spec.ts` holds the edition there: no refusal of
the policy over a tour of its screens; in the frame, it opens, asks in its own
dialog and downloads a card; its fonts and starter portraits are drawn; and its
code never reads or writes the browser's storage or cookies, which an app's frame
shared with the platform and its other apps until each had an origin of its own.
The fake SDK answers as the real one does where that once broke the edition: its
storage answers any name, `then` among them, so nothing may hand it through a
promise, and a turn's stream comes from its session's handle (`attach`).

A story is played there as on a server: it starts on the opening shown, its persona
changes in the panel, it is branched, searched, remembered and played by the same
ways, and the same screens show it. What this edition has not is not drawn at all,
rather than drawn with nothing behind it: its source has no `data.connections`,
`data.access` nor `data.updates`, which each screen asks for first.
`src/i18n/browserEdition.test.ts` names the sentences that edition never shows, by
what keeps each away, and fails on any other that speaks of My AIs, a server, one AI
among several, a price, a payment or credits; `e2e-anna/languages.spec.ts` opens the
screens in the four languages, at 390 and 320 px, and holds them to the same words. Only
the sentences of Spending named in `OF_ENERGY` (`src/i18n/edition.fixture.ts`) may say a
price, of Energy, and none of them names money or credits. A
wording of its own whose common sentence says none of those words is named in the first,
with what that sentence says wrong: whichever is taken away, a test fails.

It writes its replies through the platform's agent sessions. A turn takes its
conversation's root in the store (`t/{id}`), opens a session for its prompt and
stores it before the turn is sent, reads the reply as it streams, and writes the
words so far into the root as it beats. A window closed or reloaded in the middle
leaves the host writing on: the next window, or the same one reloaded, reads the
rest back from the host (the run's status, its frames, then the session's
history) and never asks the model twice. What can no longer be read back is kept
as far as it had come, marked cut short; when nothing had, the root names the message the turn
left as it was, and the page says so for as long as that message is the newest. The root carries
the words as they came, how long the turn has run and whether its model reasons: every window
works out the same text from them, so that the character's name at the head of a reply is never
shown (nor kept), that more of a reply is held back until what it says again of that reply is
known, and that a reply that repeats itself, stopped at the host where it is seen to, is never
shown looping by the window that takes it over. The rules are the
server's, recorded in `backend/tests/cases/service_rules.json` and answered by
`frontend/src/engine/service.ts`. Regenerate keeps every version; continue,
stop, edit and send again, the pen and the card assistant all work, and so does
the memory: a pass once eight replies are unread, Remember and Condense by hand, each under
a lease in the store, so that two passes are never paid at once. A memory pass is
a plain call to the platform's models, and a card and the pen plain streams: a
card whose window goes keeps the fields that were complete. A card's answer is read
and ends as on a server, what follows a part that cannot be read kept and the entry
being typed left to the person, by the rules recorded in
`backend/tests/cases/card_draft.json` and answered by `frontend/src/engine/cardJob.ts`.
What the device keeps of a card under way shares one value of the store with the
drafts (`dev/all`, 200 kB for them all), so the lorebook it was told of is kept as a
short hash of each entry's keywords. The pen goes on from
what is typed, has the server's room and its stop, and its stream is closed at the
first repeat, or where it begins the character's line, which this host cannot be
asked to stop at.

What a turn teaches of its model is kept under the name of the one served (`hm/{name}`) and
read by the next turn, as a server reads its AI's row. That a model reasons is learned, however the
turn ends, from what the platform says as the turn begins, from the `<think>` it wrote, or from the
thinking the platform counts, which an older one does not of a session's turn. Only a whole reply
says which model was served. With none kept, or one cut short or stopped for repeating itself, the next turn is built
for the model an earlier reply names, or for the one asked for: that one is taught it too, or the
next turn would send the same ceiling, for the thinking to fill again. A pen, a card and a memory
pass keep nothing that names their model, so they always teach both the one served and the one
their next ask is built for. The platform counts a token of thinking for a model it kept from it: fewer than
sixteen are none (`thoughtOf` in `src/data/anna/model.ts`). The host counts the thinking only when it can: a room that ran out
before a word was written shows it too. A server sends a model that reasons no ceiling. Here every
call carries one, as the platform weighs a request by the most it may write, one with no ceiling
by the most its model can, and takes what that costs. A reply has its way's room, or what its
prompt keeps for it when the way sets none, and, for a model known to reason, what its thinking
was measured to take, up to what the window leaves; the pen of such a model has a reply's. One
whose thinking filled that room and wrote nothing is given twice as much at the next try, up to
half the window, or each try would fail and be paid for alike (`thoughtThrough`). Once it has
filled that half too, the page no longer says to try again, which would take as much for the same
end (`model_thinks_too_long`). A card
is given what the window leaves such a model, up to the most a plain call may write
(`COMPLETE_MAX`), and a pass the room of its second ask: either, refused for its price before a
word, is asked once more in its ordinary room. A reply and the pen are not: they were sent no more
than that. No ceiling is past what the platform's list says its model writes at once.

An automatic pass is paid for by a person who did not ask for it, so five things hold it that no
server needs. None leaves that the page had not said as its reply was asked for (`sayToCome` in
`src/data/anna/pass.ts`): one that becomes due behind its back waits for the next reply. One that
runs out of its room is not asked a second time, as a Remember is: the next has the room it
lacked, and says what that may take. The lease says that its call has left (`asked`): one whose
page closes, or loses the storage, before it writes what came of it counts as a failure once the
lease has lapsed, and the third failure in a row stops the memory until the person asks. One
refused for lack of Energy took nothing, and is none of them. And one foreseen over 20 Energy
(`HEAVY` in `src/lib/energy.ts`) does not leave at all: it waits for the person's press. A pass,
asked for or not, reads the oldest turns the window holds beside its answer, and leaves the others
to the next (`extractionWithin`).

The page is told of each as it leaves and once it is over (`energy.onUpdate` in
`src/data/contract.ts`): what the host said it took, and whether anything of it stands. A message
changed while the model read takes the memory back to before it, which the pass does itself
(`standing`): with nothing of it left, what it took is said all the same, and never that the memory
was updated. One that waits for the person, or the last a closed page may lose, is told of too, so
that the header marks it at once.

What an action will take is worked out with the prompt it will send (`src/data/anna/forecast.ts`).
A reply is foreseen by the longest of what its model's replies took on average and of the newest of
its own story, in the host's count of that story, with its thinking, and with the lorebook entries
that the message in the box calls, by the engine's own rule (`replyWith` in `src/lib/energy.ts`).
What is not a reply is foreseen at the lengths of `FORECAST_WRITES` (`foreseen.ts`, which says how
they were measured), an update of the memory at those of its model once some were counted. The
figures of a conversation come with its outlook (`Outlook.current.energy`), from the same reading, so
that they add no trip. Until they are there, as the page opens and from a change of the way of
playing, the line under the box says that they are being worked out and the buttons wait for them,
twelve seconds at most (`useCounting`). They are rounded up, and an action over `HEAVY` is asked about
first (`useEnergyAsk`). After any other change of what a prompt reads, or of what is known of the
model, they are read again behind, and the old ones stay drawn meanwhile; but no press goes by them:
one made before the new ones are there waits for them (`src/lib/energyNow.ts`; the card's form does
the same of its own). A press nobody can tell the figures of, twelve seconds on, is asked about too,
with that said: nothing is taken that the page has not spoken of.

A change made by hand counts from when it is sent, and not from when the storage has it, seconds later
on a phone: whoever makes one that a prompt reads passes it to `changing` (`ChatPage.tsx`), and says
that it is kept with `promptChanged`. Nothing read before it landed is taken after, the end of a reply
worked out meanwhile among it. One that fails has the figures read again. One never answered is waited
for twelve seconds: the figures are then drawn as they are without it, and a press is asked about as
one nobody can tell of, since it may still land. The page reads them again by itself three times after
a failure, then at a press, or as the link comes back. What a question says may be so no more once it
is answered: the person is asked again where the page would then write more, and only there
(`agreedAsItLeaves`).

What holds them: `forecast.test.ts` compares each figure with what the stand-in of the host then
takes, and with what the platform once took; `roundTrips.test.ts` counts the trips; the storm fails
on an automatic pass that leaves unsaid; `e2e-anna/energy.spec.ts` presses each button of the
interface that asks a model, and opens every state of these sentences in the four languages, at 390
and 320 px, with ordinary text and with the largest; `e2e-anna/energy-press.spec.ts` changes what a
prompt reads, then presses. A new call to a model needs its figure there, and its line in the table
of gestures.

The price is that of the platform's list (`catalog.ts`), read once an hour at most. Where no list
comes within two seconds, an amount said ahead goes by `src/data/anna/fallback.ts`: what the list said
of our model on a day written there, its price and its sizes. It grows old as prices move, and no
amount that was taken is ever counted by it. To write it again, press the measure `catalog` of the
probe (below), which reads the list and asks no model, copy the entry of `DEFAULT_MODEL` from the
`[probe]` line it writes, and change the date.

What a person does by hand (a message changed, a title, a card saved) shows nothing of itself until
the storage has it: after three seconds the page says that the platform is slow to answer (`onSlow`).
The wait is counted from the press to the end of what was done, however many calls that takes one
after the other (`waitedFor` in `src/data/anna/host.ts`), and a single call that goes unanswered as
long is told of too. What the page does by itself, such as its daily sweep, is no wait of theirs.

Between the press and the model, a turn makes five calls of the storage one after the other the first
time, four afterwards, and opens its session: each needs what the one before it gave
(`roundTrips.test.ts` says what, and counts them). A call takes the platform a quarter of a second and
a session about two: one more to wait for is felt at every reply.

The platform takes a tenth for what its model has just read for a turn: the beginning a prompt shares with
one sent some minutes before, in whole blocks of tokens, whatever session it goes in. A plain call takes the
whole price, asked again within seconds: so nothing is taken off what the pen, an update of the memory and a
card are said to take (the `cacheShare` measure of the probe asks the same by each of the three). The page
keeps the last prompts it sent, as they left (`src/data/anna/rereads.ts`), and builds the one to come with the functions
that will build it: a way whose oldest turns leave, a fact added, a summary written over or an entry
called stop what is read again there by themselves. A page just opened keeps none, and says the whole
price. What is said so holds for four minutes, two less than the platform was seen to keep a prompt:
`holds` says for how long, and the page works it out again shortly before, or waits as it does when it
opens (`src/lib/useHolding.ts`). So it does when the host's list comes after what was said at the price kept,
or changes it (`onPrices` in `src/data/anna/catalog.ts`). What a token read again costs is not in the list: a reply that read some
teaches it (`againLesson`), and `src/data/anna/fallback.ts` says it of our model until one has, with how
to measure it again. A model whose replies show none is said at the whole price.

The host counts a prompt whole, and the part read again is a share of that count. No two tokenizers
share a text out alike, so each kind of character has the least and the most it may make beside a letter
of plain English (`KINDS`), and the beginning is given the least share they allow: a block counted that
was not read again would say an action far under what it takes, where one left out says it a little over.
By the same bounds, what the pen, an update of the memory and a card will read is foreseen by what the
host counted of the prompts the page sent before (`countAhead`): a pass reads the story alone, which may
make far more tokens for its length than a reply's prompt, whose card is in English.
A count is set beside what the engine estimated of the same prompt, which a turn's root keeps
(`asked.estimate` in `src/data/anna/turnRoot.ts`) for the page that may end it, as its story may have
changed by then.

A turn gone quiet is read back; a plain stream cannot be, and is taken for lost after two minutes
without a frame. No frame of one says that its model reasons: one known to is given five minutes
for its first word. Stopped, either ends there and then, whatever it waits for.

A turn's root that is broken, or written by hand, is read as one with no turn: its story opens, and
the next turn takes its place.

What a row of a list says is in the metadata of its key, written with every write of
that key, as the platform wipes what a write leaves out: a conversation's line
(`c/{id}`, with the moment a reply was last written again, which no message says) and
how many facts its memory holds (`f/{id}`). The list of conversations is then a
listing of each, however many there are, and reads no story and no memory; a memory
last written before it said so is listed without its count. A branch is numbered
among the titles of its story, listed as it is written, one branch at a time in a
page; what the server answers for these is recorded in
`backend/tests/cases/branches.json` and `list_orders.json`. No write covers two keys: the
windows of one browser take turns by a lock of the browser (`navigator.locks`). A branch whose
lock is refused, or does not come within ten seconds, is written all the same: then, and from two
devices at the same moment, one number may be given twice.

What a person has there leaves in one file, or a few, for a self-hosted Evermind to import.
[EXPORT-FORMAT.md](EXPORT-FORMAT.md) describes it line by line, with what stays behind and why.
Its lines are typed in `frontend/src/data/exportFormat.ts` and checked on the server by
`backend/app/models/export_format.py`; the tests of both read one sample that holds every field
(`backend/tests/exports/`), and hold the page to it, to what the edition keeps and to the columns
of the database. A field or a column added on either side fails one of them until the page says
whether it travels, and any change to the lines is a new version of the format.

The server takes them in (`backend/app/services/imports.py`) on a task of its own, which a page
that goes away does not end, and whose stop is a `threading.Event`: all its work is in threads, so
that nobody waits for it but the writes asked for while the database takes it, in one transaction
(`import_writing.py`). Whatever ends it, whether it was written is asked of the table `imports`,
where each import done has a row under the name of its folder: what is left of one that has none goes,
its pictures first, at once or at the next start.

The files are made in the page (`frontend/src/data/anna/exportFile.ts`), in parts of 64 MiB before
compression, and compressed 64 KiB at a time as the lines are read, since a browser compresses in
the page's own thread. The sample is what they hold for a storage the edition itself filled
(`fake/exportSeed.ts` beside it), compared byte for byte.

Beside the sample is what that edition shows of the same storage, at the same moment
(`backend/tests/exports/v1-every-field.expected.json`, written by `fake/exportView.ts`): each card,
persona, way, conversation and fact as a screen is given it, each memory as it is kept, each picture by
the print of its bytes, and what the model would be asked for each story's next reply and next pass of
its memory. `backend/tests/test_import_round_trip.py` imports the sample and asks the server for the
same. What differs on purpose is named there, one line each, with why: a field that one side gains or
loses, or a word of a prompt that only one of them says, fails it. Once the format, a screen's answers
or a prompt has changed on purpose, write both again, from `frontend/`:

```bash
EVERMIND_WRITE_EXPORTS=1 npx vitest run src/data/anna/exportFixture.test.ts
```

The messages are searched without an index, as on a server, by the same rule
(`frontend/src/engine/messageSearch.ts`, held to the server's by
`backend/tests/cases/message_search.json`): each story in the order of the list, eight
at once, from its newest page back, and no further than the message found. The first
search reads every root and the closed pages it comes to. What it read stays in memory
(`src/data/anna/search.ts`), 16 million characters of it at most, the first stories of
the list kept rather than the last, for as long as a root's etag in the listing is the
one it was read under: the next letter typed costs two listings. A search given up, by
that letter or by leaving the page, sends nothing it had still to ask for. A word found
nowhere but at the start of the oldest of fifty conversations, 3.3 MB of them, takes 60
reads the first time, none the second. A file imported again is known from the metadata
of its card's key (`char/{id}`), which says the length and the SHA-256 of the text the
card was read from: only a card that can be the same is read and compared.

Each call to a model leaves one line in Spending, by the names of the server's columns
(`src/data/anna/spendLines.ts`) and under its rules (`callRules.ts`, `spendingRules.ts`),
recorded in `backend/tests/cases/calls_rules.json` and `spending.json`. The amounts are in
Energy, which is what the platform takes for its models. A line has what the host said the
call took; else, of a call it says nothing of, what the model read and wrote at the price the
host's list gives the model it served (`catalog.ts`); else it is unknown, and said so. A call
turned away before a word took nothing.

A session's turn says what it took in two places: a frame `context` once its call to the model is
over, with the totals of the turn so far, and the count of its end (`total_quota_consumed`). The two
are totals, which only grow: where they differ the larger is kept, and they are never added up. A turn
that wrote nothing, or failed on its way, has only the first. The page leaves a turn before its end
when the person stops it, or when its reply is over there (it repeats itself, or begins the person's
line): it then reads that end in the frames the host keeps, for ten seconds at most and before it
closes the session (`tookBy` in `model.ts`). An older platform says none of it, and the price of the
list stands.

A line goes under the day it was on the device as the call began: a device whose clock is
wrong puts it on a wrong day. Each page writes its own calls under a key that it alone
creates, one for each day (`spend/{day}/{w}`), as no write of the storage is refused because
the key is already there; near `DAY_MOST` (65,536 bytes) it goes on in another. What the lines
of a key add up to is in its metadata, written with them: a period is read by a listing a
month, or by one of all there is since the start, and no value. `meta/spending` says since when
calls are counted, and what was cleared last; once a clear of the days before one follows a clear
of everything, it keeps the host's date of that clear of everything, by which a page that takes a
call over judges it whatever the devices' clocks. A note written before that date was kept is
read as it was: that clear by the devices' clocks.

The line is put down as the call leaves, `running`, and ended in its place. The call never
waits for it, and is never refused nor changed for it. A page that takes a turn over ends the
line of its call: the root of the turn says when that call left and what its prompt was
counted to be, and names the runs of its last turns, four at most, that the host never had:
these add no line. One still `running` an hour after it began, by the host's time, or by the
device's where the host had not told it, is counted as a server ends, when it next starts, one
that a process killed left so: stopped, its prompt as it was estimated, at the price it began
with, and nothing of what it wrote.

In Spending a card goes by the name the latest of its calls copied, even renamed since, as a
listing of the cards does not say how they are called; a model, by the one the host's list gave
it then; a conversation, by its title of today for as long as it is there.

What a server does in one request takes the page a write for each key. A clear and a deletion
hold their window while they go, half a minute at most, and say in it what refuses them; left
before their end they go on, and what refused them is said by the page that shows what they
were to take (`keptByThePage` in `src/lib/spending.ts`, `src/lib/taking.ts`).

Spending can show more than it should in four cases, and nothing is paid twice in any of them.
A page frozen just after it sent its turn, and that wakes exactly as another takes the turn
over, can leave two lines for one reply. A page that closes, or a phone that falls asleep,
between telling the root that it is about to send and sending, leaves a line for a call that
never was, estimated, when nobody takes the turn over before its session ends: the host can no
longer say that it never had it. A reply stopped from another window while its own page
slept, then cleared from Spending, may come back there when that page wakes. And a copy left
`running` of a call whose end was cleared counts, an hour on, as a call stopped.

It shows less than was taken while the end of a call is not written: its line, `running`,
counts for nothing until an hour has gone by. Its page tries an end the storage refused again
thirty times, twenty seconds apart, each time once the storage answers one call, and at once
when it is back on the network or on the screen, writes another line, or reads Spending. A page
closed before that leaves the line `running`, as does one closed within about five seconds of
its call's end, or ten more for a reply it stopped while the host has not said what it took. So does
a tab that closes just as it took a reply over from another of its window, when the conversation is
then deleted on a full storage, which refuses the stop a deletion asks for and waits on. An hour on,
the line counts as stopped: its prompt as it was estimated, and nothing of what was written. A link
where each call of the storage takes some half a minute keeps no line.

A conversation in sight that nobody touches asks the platform nothing on a timer, where
the self-hosted page glances at its server every five seconds: each glance would be a
listing of the storage. A reply begun in another window, or on another device, is seen,
and followed from there, when the page is come back to, not before
(`e2e-anna/two-devices.spec.ts`).

What it does not do yet:

- **Choose a model.** It asks for one default, named in one place (`DEFAULT_MODEL` in
  `src/data/anna/model.ts`); once the platform's list no longer holds it, for the cheapest
  that writes (`askedNow` in `src/data/anna/catalog.ts`), never for the platform's own
  default. Where that list holds none to stand in for it, nothing is asked of any model, and
  the page says so (`modelToAsk`).
- **Reread more than about thirty pages.** Whatever the model asked reads at once, it is
  counted at 16,384 tokens at most (`HOST_WINDOW` in `src/data/anna/model.ts`), and the list
  only lowers that. It is what keeps a reply of a long story under one Energy, a little over at
  most, whatever the way: counted on all a model of a million tokens reads, the way that rereads
  everything would take five after some two hundred messages, and twenty after eight hundred.
- **Import what a self-hosted Evermind holds.** What a person has there goes to one, and not
  the other way round. A card is exported to a file and imported from one, in both.

The suite plays the replies against a stand-in of the host's models
(`src/data/anna/fake/model.ts`) that writes by the host's clock, so a turn goes
on while no page reads it. `e2e-anna/fixtures.ts` gives `scriptModel` (what the
stand-in answers next, for each kind of call), `openTab` (another tab, as another
window or as the same one), `closeWindow` (a window closed, the host's clock
moved on before the next one opens), `keep` (how long the host keeps what can be
read back), `later`, and `spent` (calls kept in Spending on the days before).
Before a change to the replies is merged, play the storm at 5,000 seeds as said
under Tests, with slow links on odd seeds and then with fast links everywhere.

### Packaging it for the platform

`integrations/anna/` lays the edition out as the platform takes it, and checks it
without an account. To try it on the platform yourself you need a developer
account of your own there, Node 22 or later, and the platform's command-line tool
(`@anna-ai/cli`), installed by you, preferably on a machine or in a user account
kept for it. That tool is in no file of this repository and never runs in CI.
`platform.json` names under `cli` the version whose `validate` output
`warnings.mjs` was written against, read on that version's real output
(`test/validate/`): 0.1.77, which carries the manifest schema 4 that
`manifest.json` is written at. The platform refuses an upload from a tool older
than `push_needs`. Should a newer tool's `validate` speak otherwise,
`warnings.mjs` fails rather than pass it, and its `SHAPE` and the files of
`test/validate/` are what to change.

```bash
# from the repository's root; each line comes back there
(cd frontend && npm run build:anna)
(cd integrations/anna && node --test)        # the package's own tests
(cd integrations/anna && npm run check)      # checks frontend/dist-anna, lays it out in out/
(cd integrations/anna && node pack.mjs --slug <your-slug> --name <name> --category <category>)
(cd integrations/anna/out && anna-app validate --manifest manifest.json --bundle bundle --strict > validate.txt 2>&1 && node ../warnings.mjs validate.txt)
(cd integrations/anna/out && anna-app login && anna-app apps push)
```

`pack.mjs` writes to `integrations/anna/out/` unless given `--out`; it refuses an
`--out` that is its own folder or one above it, that holds the bundle it reads or
lies inside it, or that is on another disk, before it clears anything.

`pack.mjs` refuses, with a sentence for each reason, a bundle the platform would
refuse or that is not this edition's: an inline script or an `on…` attribute, a
`viewport` tag or a `<base>`, an address that is absolute or names a file the
bundle lacks (in the page, body included, and in every `url()` of its sheets), a
file of a type the platform does not take, over 10 MB or at a path of another
form, more than 2,000 files or 50 MB, no `index.html`, no mark of the browser
edition, or a call of the self-hosted server. It writes `out/manifest.json`,
`out/bundle/`, and `out/app.json` only when given a slug, name and category: no
slug, application id or account of anyone is kept in the repository, and
`account.test.mjs` looks for the marks you give it in `ANNA_ACCOUNT_MARKS`
(comma-separated). `app.json` carries no version: a push only replaces your app's
private working draft, which the platform calls `0.0.0-draft`, visible to you
alone. `apps publish` (which pushes and cuts a version) and `apps release` are
not ways to try a change.

The platform's `validate --strict` reads the manifest and the bundle without a
network call, but it looks for host calls by a pattern that minified code never
matches, so it says nothing about what the edition asks of the host:
`src/data/anna/manifest.test.ts` does that, by calling every method of the one
door to the host (`hostOf` in `host.ts`) through a recording stand-in and
holding what was reached to a list kept in that test. The tool's warnings do not
fail it; `warnings.mjs` does, for any warning `known-warnings.json` does not
name with its reason, for any error, and for an output without the tool's
closing line. The tool's output goes to `out/validate.txt`, both its streams: it
writes its warnings and errors to its standard error, hence the `2>&1`. When the
tool itself fails, the command stops there, and that file says why. Neither check sees the
host's real policy or its models.

The edition asks the host for text only: its models (`complete`, `stream`, and
`catalog`, the list of models with their prices), its own key-value storage, and
agent sessions given no tool (it sends `allowed_tools: []` with every session
and turn). The manifest, at the platform's schema 4, declares none of it: every
app may use these without a word, and the manifest names only what involves
someone else or the person's own machine (a conversation, a share, a terminal,
data shared with their other apps, an agent's tools on their device), which the
edition never asks for. A manifest of an older schema is folded when the
platform takes it, and the tool warns of each field it drops. The edition shows
on desktop and phone, in one window that opens at 1,080 × 760, where the story
and its panel sit side by side, and shrinks to 360 × 480, below which the writing
box would cover the story.

`platform.json` holds what the package is held to, each block with its `source`:
`documented` is the platform's documentation as of `as_of`, `measured` is what
was found on the platform, or in its tool, that day: the page's security policy,
the frame's sandbox, which differs from the documented one, and the version of the
tool `known-warnings.json` was written against.

#### The probe

What the platform does that its documentation does not say (which way of
turning thinking off it takes, what unit its prompt limit counts, how long a
session's frames are kept, how it refuses a call it could not pay, how fast its
storage is) is measured with a probe: the whole edition plus a page at
`#/probe`, with one button for each measure. It lives in `frontend/probe/`,
outside `src/`, and only `npm run build:anna:probe` (into
`frontend/dist-anna-probe`) carries it; every other build gets an empty list of
routes from `src/probeOff.ts`. The probe marks the page
`evermind-platform-probe`: CI checks that mark is in the probe's build and in
neither edition's, and `pack.mjs` lays a bundle carrying it out only with
`--probe`, and refuses `--probe` on a bundle without it. Push it only to your own
private draft, never in a package you publish, and push the edition again when
you are done.

```bash
(cd frontend && npm run build:anna:probe)
(cd integrations/anna && node pack.mjs --bundle ../../frontend/dist-anna-probe --probe --slug <your-slug> --name <name> --category <category>)
```

The probe reaches the host only through `connect()` and the edition's modules,
and its tests forbid it to name the platform's SDK. A measure that calls a
model spends your credits, so it never sends at the first click: it shows its
worst cost (the list's prices for what it sends and for its longest answer,
times 1.5), and a second click sends it, the calls priced and nothing else: if
the list of models changed between the clicks so that the calls differ or cost
more, the second click is refused. One measure that calls a model runs at a
time in a window; a second click meanwhile is refused as busy. Two windows that
confirm at the same instant are each judged alone, since one window does not
see what the other has in flight: leave room for both under the ceiling.

Nothing is sent before a ceiling for the session is set (two clicks), nor past
it, nor if the balance would fall under 200. What was spent is read from the
balance, so what the edition spends between two measures counts too. Where the
host does not tell the balance, the one typed at "Balance" is good for one
measure only, and is typed again, as read in the platform's console, before the
next. The one measure that may pass the ceiling is `quotaShape`, and only when
its cost would pass one and a half times the balance, which the host is
documented to refuse before any model runs; otherwise it sends nothing and says
it was skipped. If the host serves it after all, it leaves the stream at the
first piece written. `sendAt` sends through the edition's own turn, so it prices
every run a turn may ask for one message (`ASKS_PER_TURN_MAX` in
`src/data/anna/turns.ts`), each at the most the edition may ask a reply to write
(`REPLY_CEILING_MAX` in `src/data/anna/model.ts`), as it sends none without a
ceiling; and it refuses a conversation whose reply could start the automatic
memory pass, a call it has not priced.

The page shows each measure's name and state; what it found goes to the
console, one `[probe]` line of JSON each, and under the `probe/` keys of the
app's storage. "Empty the store" removes every key of the app, after a second
click.

## Main API surface

- `POST /api/chat`: modes `send` / `regenerate` / `continue`, answered once the message is saved;
  `GET /api/conversations/{id}/turn` says how the reply stands and the messages' `revision`, which
  the conversation carries too, `.../turn/stream` follows it (SSE) and `DELETE .../turn` stops it
- CRUD on `characters` (each with its whole lorebook), `personas`, `models` (the AIs),
  `conversations`, `memories`; services are read, changed and removed under
  `/api/connections` and created with their first AIs by `POST /api/models`;
  `POST /api/connections/probe` reads a server's list of models
- `POST /api/characters/assist`: drafts a card from a free-form brief and what the card already
  holds (`existing`), the lorebook entry being written included (`existing.lore_draft`)
- `POST /api/characters/same-card`: the characters made from a card file of exactly this text,
  so that importing it again can ask first; `GET /api/conversations/search?q=`: the conversations
  one of whose messages holds the words, whatever their accents (`fold`), 30 at most, read with no
  index; `PATCH /api/conversations/{id}` takes `persona_id`
- `POST /api/conversations/{id}/memories/extract`, `.../memories/consolidate`: run by a task
  of the server's own, as a reply is, and answered at its end; a client that goes away cancels
  nothing, only the server's stop does, and what a pass writes is one transaction. One at a
  time per conversation (`409 memory_busy`). The conversation says `memory_running`,
  `memory_operation` (`pass`, `extract` or `consolidate`) and `memory_error`: why the pass
  (automatic, or a Remember) or a Condense last failed, with the `operation` that did, until
  that work succeeds; a Condense that succeeds says nothing of a failed pass, and neither a
  Remember nor a Condense shortens the wait of an automatic pass that failed
- `DELETE /api/memories/{id}` forgets a fact: it is set aside, listed by
  `GET /api/conversations/{id}/memories?forgotten=1` (the newest first) and given back by
  `POST /api/memories/{id}/restore`. A fact a pass finds out of date is set aside too, from the
  newest turn it read (`outdated_at`): a cut or a branch before that turn gives it back. A fact
  set aside is in no list, no turn and no pass
- `GET /api/ways`, `PUT /api/ways/{id}`, `POST /api/ways`, `DELETE /api/ways/{id}`,
  `POST /api/ways/{id}/reset`, `PUT /api/ways/default`: the ways of playing, written field
  by field so that two devices changing two ways do not overwrite each other;
  `GET /api/settings` no longer carries the three settings they replace, and writing them
  answers `410` (`page_outdated`)
- `GET /api/conversations/{id}/outlook`: what each AI and each way would read of a
  conversation, worked out without asking a model; the page does the money
  (`frontend/src/lib/estimate.ts`), the server never
- `POST /api/models/{id}/observed`: records the size an AI really reads when its server
  cut a story without saying so; the conversation then plays again with it
- `GET /api/spending`, `/api/spending/detail`, `/api/spending/total`,
  `/api/spending/export.csv`, `DELETE /api/spending` (`before`, `dry_run`) and
  `POST /api/spending/forget`: what the calls cost, as sums (see "Spending"); the
  periods are the device's days (`tz`, and `tzo` for a zone Python does not know),
  and a day or a zone that cannot be read answers `422` (`bad_period`).
  `DELETE /api/conversations/{id}` and `DELETE /api/characters/{id}` take
  `?forget_name=1`; `POST /api/characters` takes `assist_jobs`; `GET /api/models`
  gives each AI a `per100`; `PUT /api/models/{id}` answers `repriced`; and
  `GET .../turn` carries `glance` and `spent` once the turn has ended, until
  anything is written through the API
- Beside `per100`, each AI carries `price.paid` (what its replies were charged
  against the price it shows, once their service has reported that for 5 of
  them: `ratio` in all, `read` for what they read, `written` for what they wrote,
  both the same as `ratio` when the replies do not tell the two apart),
  `price.read_cache` (the price of what its service reads again from its cache;
  `null` when the service lists none, or beside a price typed), `reply_cached`
  (for each length of reply, the share, 0 to 1, of what that cache could hold
  that came from it: of all the prompt while every message is sent, of the card
  once the oldest are left out; `null` until a reply of that length has said
  it), `cache_silent` (whether its service answered at each length without a word
  of its cache), `speed` (how long its replies take in play) and
  `thinking_tokens`.
  `POST /api/models/{id}/benchmark` answers `first_token_seconds`,
  `thinking_seconds`, `total_seconds`, `tokens_per_s` (the thinking counted),
  `tokens`, `thought_tokens` and `cost`. `GET /api/spending/export.csv?sheet=1`
  is the file the page saves, for a spreadsheet (`decimal=point` or `comma`, the
  device's times); without `sheet`, it is the file a program reads: instants in
  UTC, decimal points, commas between the columns
- `POST /api/imports`, `GET /api/imports/{id}`, `POST /api/imports/{id}/confirm`,
  `DELETE /api/imports/{id}`, `GET /api/imports`, `GET /api/imports/place`: what a person had in the browser edition, taken
  in. [EXPORT-FORMAT.md](EXPORT-FORMAT.md#importing-over-the-api) has every state and every error.
  The form is read as it comes (`import_receiving.py`), not by FastAPI, so that a refusal does not
  wait for a hundred megabytes, and each file is written once. A browser reads no answer before it
  has sent a whole body, so a page asks for the `place` first
- `GET /api/library`: the cards in `library/`. The browser reads and writes card
  files itself (`frontend/src/lib/cards.ts`), and installs or imports a card by
  creating a character
- `GET /api/gate`: whether a password is set and whether this device is past it,
  and if it is, its cookie again for another 400 days; `POST /api/gate` signs in
  and sets the session cookie; `DELETE /api/gate` signs this device out;
  `DELETE /api/gate/sessions` signs every device out

A sign-in whose body is over 4096 bytes, or that does not give its length as four
digits at most in `Content-Length`, is refused unread: `413` with
`"kind": "too_large"`. With a password set, everything under `/api/` except
`/api/health` and `/api/gate` answers `401` with `"kind": "locked"` until the
device has signed in. A path under `/api/` that no route answers gets the API's
own JSON 404, never the interface's page.

Password or not, a request under `/api/` other than `GET` or `HEAD` whose
`Origin` does not name the `Host` it arrived with answers `403` with
`"kind": "cross_origin"`; one without `Origin`, from curl or a script, goes
through. Without a password, a `Host` that is not an address or `localhost`
answers `403` with `"kind": "unknown_host"`.
[SECURITY.md](../SECURITY.md#requests-from-other-sites) says why. The Vite dev
server checks `Host` by its own default, which lets addresses and `localhost`
through.

An error is `{"error": "<English sentence>", "kind": "<name>"}`, and a `not_found`
adds `"resource"` (`character`, `conversation`, `message`, `persona`,
`connection`, `model`, `fact`, `illustration`, `file`, `import`). An error may also carry
`"params"`, the numbers its sentence is made of: the card assistant's refusals
before the model is asked, `brief_too_long`, `card_too_long` and
`context_too_small`, carry `needed` (the tokens the request would take, to the
hundred above) and `context` (what the AI reads); a probe that fails as
`unreachable` on an address of this computer, while Evermind runs in a
container, carries `in_container` (`1`). The sentence is for
whoever reads the API; the interface shows its own text for the `kind`, and for how a reply
failed, which `GET /api/conversations/{id}/turn` tells, in the person's language
(`frontend/src/lib/errors.ts`, sentences under `errors` in the locale files). A
new `AppError` needs a `kind`, and a test fails without one.

When a model's server is what failed (a `ProviderError`, `502`), the kind says how:
`unreachable` (nothing answered at its address, or the address is not one),
`model_connection_lost` (the connection broke off or went quiet),
`model_auth_refused`, `model_not_found` or `model_rate_limited` (an error status
401, 404 or 429), or `model_error` (any other error status, or an error inside its
stream). The `error` is then what that server said (`HTTP <status>` when it said
nothing), the address that could not be reached, or how the connection broke.
The interface frames the first two in a sentence of its own, and does not show
the third. A model that answers with nothing is `model_empty` (`model_no_text`
for the benchmark), and an answer that cannot be read is `model_unreadable`. One the
card assistant got in words, with no sign of a card, is `model_no_card`: the state of the
job then carries those words in the error's `said`, cut past 1,500 characters and
untrusted, which the page shows as plain text. The speed test of an AI
(`/api/models/{id}/benchmark`) fails the same way.

FastAPI's own answers have no `kind`: `{"detail": ...}` for a route that does not
exist (`404`), a method a route does not take (`405`) or a body that does not
validate (`422`, each problem's `type`, `loc` and `msg`, never what was sent).
One validation answer does: a `422` for a text refused for its length carries,
beside `detail`, `"kind": "text_too_long"` or `"text_too_short"` with
`"params": {"limit": <the bound>, "length": <its own length>}`, so that the
person reads how long the text is and may be. Any other validation answer still
has no kind.
Neither has a proxy's, often not JSON, which the request layer gives the kind
`http_error` and the message `HTTP <status>`. The interface shows a sentence of
its own for their status, never their words. A kind it does not know yet shows
the server's English sentence until it gets a line in `errors.ts` and a sentence
in the four languages.

## The log file

Whatever the server logs at `WARNING` or above, through a logger under `app`
(`logging.getLogger(__name__)` in any module of the backend) or through uvicorn's
`uvicorn.error`, is also appended to `evermind.log` in the data folder
(`backend/app/log_file.py`), as `<date> <time> <LEVEL> <logger>: <message>`, an
exception with its traceback. A new `logger.warning(...)` needs nothing more to be
there; an `INFO` line, an access line or another library's own logger never is,
and what the terminal shows does not change. The file turns over at 1 MB into
`evermind.log.1`, so there are two at most. One that cannot be written stops
nothing: the terminal says so once and the server goes on without it. One held
for a moment, by a reader, a backup or another server on the same folder, is not
given up: a turn-over that Windows refuses waits for the next line, and a line
that cannot be added is in the terminal, the file saying how many it missed. It is what
people send with a bug report, and the interface never shows it: a warning says
what failed and where, never what someone wrote. Each application `create_app()`
makes installs it afresh, and the backend tests give each test a file of its own.

## Serving under a path prefix

Evermind works behind a reverse proxy that serves it under a path such as
`/evermind/` and removes the prefix before passing the request on. With nginx:

```nginx
location /evermind/ {
    proxy_pass http://127.0.0.1:3000/;
    # As the browser sent it, port included. Without it every write is refused
    # as cross_origin (see above), since Origin and Host differ.
    proxy_set_header Host $http_host;
    # Who the client is and how it came, in the proxy's own words: what the
    # client sent as X-Forwarded-For is replaced, never passed along.
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    # An address of its own, since a browser on this computer connects from
    # 127.0.0.1. Only for a proxy_pass to this computer, as here. macOS needs
    # "sudo ifconfig lo0 alias 127.0.0.2" first, until it restarts.
    proxy_bind 127.0.0.2;
    # nginx refuses a body of more than 1 MB unless told otherwise: a portrait has up to 15, and
    # the files of an import, all together, as much as they weigh. Evermind bounds both. Passed on
    # as it comes, so that Evermind can refuse it at once, rather than kept whole by nginx first.
    client_max_body_size 0;
    proxy_request_buffering off;
}
```

Evermind's `.env` then names that address, `FORWARDED_ALLOW_IPS=127.0.0.2`, the
only one it believes those two headers from.
[SECURITY.md](../SECURITY.md#behind-a-reverse-proxy) says why, and what to name
in other setups, Docker's among them. That `.env` also sets
`EVERMIND_GATE_PASSWORD` when browsers reach the proxy by a name, as they usually
do: without a password, Evermind answers only to an address or `localhost`
(`unknown_host`).

The prefix needs nothing more, since nothing is addressed from the root of the
host: the build uses relative asset paths (`base: "./"`) and routes after the
`#`, so the address of the page, without the fragment, is the root of the app;
every call in `frontend/src/data/http/index.ts` is for `api/...`, without a leading
slash, resolved against that address; and the server writes the addresses of
images the same way, `api/media/<file>`. The one thing that does not follow the
prefix is the redirect of an old 2.x bookmark such as `/chat/<id>`, to
`/#/chat/<id>` at the root of the host. The Vite dev server and the end-to-end
servers run at the root of their host, where `api/...` is `/api/...`.

## How a turn is built

`prompting/engine.py::build_chat_payload` is the heart of the project and is a
pure function: no I/O, fully unit-tested. In order it assembles the system prompt
(card, persona, rolling summary, keyword-triggered lore, established facts, RP
rules), then the raw history as native user/assistant turns, then a post-history
block re-stating the guardrails and the player's scene directive as close to
generation as possible.

Three things are worth knowing before changing it:

- **Facts whose source turn is still visible are dropped.** Re-stating a message
  the model can already see is pure echo, and was a leading cause of repetition
  loops on long chats.
- **`stats["oldest_visible"]` is the true oldest rendered turn**, not the
  provisional estimate used internally for the anti-echo filter. Passage recall
  relies on that exactness to avoid injecting something already on screen.
- **A conversation opens on an assistant turn** when the character has a
  greeting, since the character then speaks first. Some chat templates refuse
  that shape and stream zero tokens, or an error inside a stream already begun
  (which gets the same retry, unlike an error status), so the first message of a
  first conversation fails or dies in silence.
  `chat_service` retries once with `fold_leading_assistant=True`, which moves the
  leading assistant turns into the system prompt and leaves a list that starts
  with the player. It is the weaker shape, since the model reads its own opening
  as instruction rather than as its voice, so it is only ever a fallback.
  Observed on `rocinante-x-12b-v1`; `snowpiercer-15b-v4` handles either.

A model may answer as in a script, "Name: words": `trim_reply` takes the character's name off the
head of what is kept, and what a page is shown while the reply is written leaves it out too
(`reply_shown`, in both engines). A start that may still become that name is held back; a word that
differs from it settles it at once, and a reply that ends or is stopped there shows it, as it is
kept. More of a reply is held back the same way, until what it says again of that reply is known
(`continuation_shown`).

A reply cut at its ceiling or by the person often stops inside an action (`*She walks to the door
and`). A model asked for more of it opens the action again, closes it where the reply stopped, or goes
on with no mark and never closes it. `join_reply` keeps it in one piece, by the rules the pen follows
for an action typed and left open (`join_pen`): it is closed where the model closes it further on, or
else after its first sentence, which an ellipsis before a small letter does not end. Left with no mark,
for a speech, a sentence or a paragraph of its own, it is closed against the reply's last word. Only an
action that was open is: a list's bullets, `***` between two scenes, `3*4`, an action closed a
paragraph after it was opened or a speech on a line of its own get no mark, and a reply that ends on
one of them is joined as it was. The mark a reply stopped on, said again, opens that one action. The
two differ where the text stops before its sentence ends: the pen's words are a message to send, and
the action is closed there; more of a reply may be asked for, and it stays open for another Continue to
go on with it. A reply the person rewrites in another window of the browser edition while more of it
comes is given what came as it goes with their words: an action they took away is gone on with no more.

Where an action closes is told by what comes after its sentence, so a page is shown only what no next
word can change (`reply_so_far`, what every way the text may go on has in common): nothing shown goes
back. The page draws an open action closed (`closeOpenAction`), so only words are waited for. An action
opened again, or closed too early, shows once its first sentence is written. What follows that sentence
shows at the next asterisk, at the first line that does not begin with a word, or at the end: at once
when the model closes its action there, and a paragraph later when that paragraph holds no other mark.
A quote that may close the one a repeat was opened with waits likewise for what follows it.
What is saved each second is what is shown, and a stop keeps and shows all that had arrived.

## Replies that repeat

Some models, once they loop, say the same sentence again up to their ceiling, or chain clause
after clause that opens alike, and every reply after copies them. `prompting/repeats.py` tells
such a reply and where its repeat begins; `frontend/src/engine/repeats.ts` is its twin, and
`backend/tests/cases/repeats.json` holds both. `cut_repeat` gives the text kept, or nothing when
the text does not loop; `repeat_start` gives the place, in Python only, since a place counts code
points there and UTF-16 units in TypeScript.

The words read are runs of letters and digits, lowercased, an apostrophe between two of them
included: "j'ai", "c'est", "I'm" are one word (`repeat_words`). Three signs tell a loop:

- **a cycle**: the same 2 to 60 words, 3 of them different at least, said 8 times in a row or
  more, the repeats covering 200 words or more;
- **a chain**: 35 clauses in a row or more that open on the same two words, 200 words in all. A
  clause runs up to `, ; : . ! ? …`, a line break, `*`, `—`, `«`, `»` or `"`; its first word is
  passed over when it is a conjunction such as "et", "and", "y" or "und", and only the first;
- **a sequence**: 8 words, 4 of them different at least, said 25 times anywhere in the text, none
  overlapping the time counted before.

Once a sign tells a loop, the same signs set lower (4 times and 40 words, 12 clauses and 80 words,
4 times) find where it began, since a loop often starts in a repeat too short to tell one alone.
The text is cut at the second time of the earliest of them: what came before and the first time
are kept, never an empty text, without the spaces, commas, semicolons, colons and line breaks it
would end on, nor what stands there to open the second time: a list's number at the start of a
line, and the marks and symbols after a space, emoji included (an asterisk, a quote, a dash, a
list's bullet, a musical note), when the same stands just before the first time. A note or an
emoji that closes each time stays, and so does a sentence end or a closing mark after a space
("parti ?", "là-bas. »"), unless only spaces, marks and a list's number stand before it on its
line, or it holds to the word after it ("… il" at the start of a line or after "2)", "»Ich").

What is a letter or a digit, a mark or a symbol (punctuation, symbols, emoji and format
characters such as the joiner) and a closing mark is what Unicode 15.1 says, from tables both
engines read, `prompting/unicode_classes.py` and `frontend/src/engine/unicodeClasses.ts`, never
what the runtime's own Unicode says: Python 3.13 knows 15.1, Python 3.14 and Node 22 know 16.0,
and a browser may know an older or a newer one. A character Unicode assigned after 15.1 is
neither a letter nor a mark in either engine, so a letter or an emoji new in Unicode 16 that
opens each time of a loop stays at the end of the text kept. 15.1 is the version the cases were
written under, and every letter of it is lowercased alike by Python 3.13 and Node 22. From
`backend/`, under a Python whose Unicode is 15.1, `python -m tests.test_repeats` writes both
tables; `tests/test_repeats.py` holds that they are one and that they are 15.1's.

A loop is never sent back to a model: once one is in the story, the replies after it copy it (6
of 8 replies looped after a story whose last three replies looped, 1 of 8 once those were sent
cut). `cut_before_repeat` gives what is sent: the repeat left out whole, its first time too, back
to the last sentence end before it, which is a `.`, `!`, `?`, `…`, `*` or `»` followed by a space
or the end of the text, unless only spaces, marks and a list's number stand before it on its line.
With none before, what comes before the first time is sent, without what it would end on: the
spaces, commas, semicolons, colons and line breaks, what opens its line, and the marks after a
space that open the first time. A text that loops from its first word gives `""`, and its first
time is sent once instead (`cut_repeat`), so that no turn is ever empty. The repeat is the one the
text kept is cut on, and begins at its first time, the earliest of the signs that place it (a
chain's first clause that opens on "et" a word before a cycle), and of a cycle whose first time
holds that place: a cycle's times follow one another with nothing between, so a line a paragraph
says twice, placing the repeat inside the paragraph's first time, still has the whole paragraph
left out. Another sign's first time is not the loop's: a sentence said again after a loop would
have the whole text left out, and the loop sent once in its place. The engines send each turn of
the character's that way (`sent_text`), once a card's markers are resolved, and so each passage of
the character's recalled under RELEVANT PAST and an opening folded into the system prompt; the
player's turns go as they are, and what is stored never changes. A version stopped for repeating
itself sends what its stop left to send (`meta.repeated`), for as long as its stored text still
opens with it: that is read before the markers are resolved, since it was cut from the stored
text, and its own markers are resolved after. The high signs decide here too: lower ones would
cut, from every turn, a status table or a refrain each reply carries, and the model would stop
writing it. A reply that repeats itself, or was stopped for it, is not continued
(`reply_repeats`): the model would read it cut, and what it added would be glued to the loop the
story stores.

A reply, a version written again or a continuation is stopped as soon as it loops
(`chat_service.run_turn`): its text, as it would be saved, is read each time 200 more characters
have arrived (`REPEAT_CHECK_CHARS`) and once more at the stream's end. Once it loops, what is kept
is fixed there (`cut_repeat`: more of the same could place the repeat elsewhere), the stream is
left, which closes the request, and the call's row says `cut`. The version keeps what came before
the repeat with its first time, saved as a whole reply is, never cut short nor at its ceiling, and
`meta.repeated` marks it by its index with the AI that wrote it and what a model is sent of it
(`sent`, `cut_before_repeat` read on what arrived, always the start of what is kept). Pages that
follow the turn are given the kept text in place of what they were shown (`Turn.replace`). A
continuation only ever loses what it adds; one that keeps nothing puts the reply back as it was
before the turn and adds nothing. A version stopped so teaches its AI nothing (no length of its
own, no count of what it wrote). Rewritten by hand, it loses its mark, as it loses `ceiling`. The
page says why under the last reply and offers to write it again, as it does under one cut at its
ceiling whose words loop, and never offers Continue under a reply that loops or was stopped for it
(`lib/cutShort.ts`); an older one keeps a short mark. A stop by the person, before the loop was
seen, stays theirs (`interrupted`).

The pen has a room of its own and the same stop. It asks for one short paragraph, yet was sent a
reply's ceiling (1024, 2048): the longest healthy pen measured is 107 tokens, and one that looped
wrote 704 words. `ai_call.pen_ceiling` gives the ceiling it is sent, `PEN_ROOM` (500 tokens, about
330 words) at most, under the one the call has: a ceiling set by hand below it stays, one that is
not sent is not sent for the pen either, and a model that reasons keeps what it has, its thinking
would take the room (a pen that spends it all thinking fails as it did and teaches its AI that it
reasons, so the next is not sent it). A pen that sends nothing, or only thinking between `<think>`
tags, and ends on a room of its own, narrower than its AI's, teaches the same: some models reason
and show none of it. One that wrote, if only blanks, a loop or a line the box is never given, is
told `model_empty` and teaches nothing; nor does one that ends empty on its AI's own ceiling, and a
reply learns only from reasoning it shows and, when it wrote, is never told it only thought.
Anthropic's pen is sent the room though its reply is sent the 4096 it requires. The room is not
smaller because the stop must see a loop inside it: the loops measured, the fake model's and the
704 words above, are seen once some 410 to 440 tokens of them have come, and their stream is
closed before its end from some 470 to 480. At 300 the ceiling would end them first and the box
would be given them. Only `max_tokens` changes in what is sent; the story is the one a reply
reads. `chat_service.read_pen` reads the stream as a turn does (every `REPEAT_CHECK_CHARS` and
once at the end, `pen_stopped_at_repeat`), closes it at the first repeat and gives the box what the
pen added before it. With a start typed, the text looked at is the start and the pen's words joined
as the page joins them (`join_pen`, which keeps an action typed and left open in one pair of
asterisks, as `join_reply` does for a reply), and only what the pen adds can be cut. Fewer than
three words kept is a pen that wrote nothing (`model_empty`). The call's row says `cut`, as for a
pen cut at its ceiling. The room, the stop and how a pen ends (`pen_outcome`) are recorded in
`service_rules.json`, and the browser edition answers them alike.

A known limit of the room: a pen that says a passage again only a few times and ends on its own,
which the detector does not see (the last of the known limits below), is bounded by the room
alone, and up to 500 tokens of it reach the box. One pen measured does so, a sentence said three
times in 385 words, ended at 510 tokens. A room of 300 would have cut it before its second time,
but given the box the start of the 704 words above, a loop the stop cannot see so soon. No room
serves both; this one is set for the loop that runs to its ceiling.

The thresholds come from 165 healthy replies of two testers and two models (none is cut), 55
replies of a model that loops (44 caught, 38 of the 39 that run 600 words or more), and 106
healthy texts written to repeat on purpose: prayers, songs sung in full, chants, litanies, logs,
tables, lists, four of them still cut (below). A false alarm is the worst outcome, so they are set
high, and a loop missed costs what it cost before. A model that loops otherwise, or a healthy
reply taken for a loop, is settled with new cases in `repeats.json`, never by moving a threshold
without replies to measure it on. The known limits, all but the last shown by cases with "known
limit" in their name:

- healthy texts that are still cut: a decade of the rosary, ten whole Hail Marys in a row; a
  crowd that shouts a three-word cry 67 times or more; a refrain line sung twenty-five times or
  more, as in "Old MacDonald" with thirteen animals, and the same way a table, a list or a listing
  of code that says the same eight words on twenty-five lines, since the sequence counts its times
  anywhere in a reply (forty lines of SQL that each add a column are cut after the first); a
  song that adds a line each verse sung in full, as "There's a Hole in the Bottom of the
  Sea" to its seventh verse. No threshold clears the rosary without losing a runaway: a cycle that
  needs 415 words or 11 times loses two of the 55 loops, one of them a runaway, and one that reads
  no period as long as the Hail Mary's 46 words loses that runaway;
- a loop of two sentences in a language written without spaces (Chinese, Japanese) is not seen:
  each sentence is one word there, and a cycle needs three different words. Three sentences or
  more are seen. The chain and the sequence see nothing there either (no spaces, and `。，` are
  not clause marks);
- a loop whose every time runs past 60 words is no cycle: a paragraph of 61 words said eight
  times is not seen, unless its clauses open alike, and the sequence sees it from its 25th time;
- once a reply loops, the lower signs read all of it, so a chorus, an anaphora or a table said on
  purpose earlier in that reply is taken for where the loop began, and the reply is cut at its
  second time: a sea shanty's chorus sung four times, then a loop, keeps the shanty's first three
  lines. Only a reply that loops loses words this way, and none of the healthy replies above
  holds such a repeat. Reading the lower signs only near the loop would keep the chorus when
  the loop comes a paragraph later, not when it follows at once, and would keep 553, 454, 249 and
  235 words of where four of the 39 runaways began, against 70, 74, 41 and 63;
- loops that stop on their own after a few repeats (a chain of 9, 13 or 14 clauses, a passage said
  4 or 5 times, eight words said 11 times in 420 words) are not caught, nor a reply of 790 words
  whose clauses that open alike are mixed with others every few clauses: 11 of the 55.

A change that heals one of these changes its case on purpose (`CHANGED_ON_PURPOSE`).

## The memory of a long story

A conversation remembers by facts and a summary, both tied to the story by message positions.
What follows is how they hold over a hundred exchanges and more; the tests that hold it on a
long story told again are `tests/test_memory_long_story.py`, beside one file per rule.

- **A fact tells of a turn.** `source_position` is the turn the fact is from, as the pass writes
  it (`"turn"`), or the newest turn the pass read when the model says none. A cut or a branch
  judges a fact by it: a fact of a turn still there stays. A fact written by hand tells of no turn
  (position 0), and a person's facts and pinned ones never go with a cut.
- **Nothing the memory drops is erased.** A fact a pass or Condense finds out of date is set
  aside from a turn (`outdated_at`), and a cut or a branch before that turn gives it back. A fact
  a person forgets is set aside from a moment (`forgotten_at`), and only they give it back. A fact
  set aside is sent to no turn, shown in no list but that of the forgotten, read by no pass and
  merged by no Condense; a pass is told what the person forgot, and what it writes again in those
  words is not kept. A correction keeps what the fact said before, and each earlier correction,
  for a cut to undo the newest first. Only the facts a Condense merges are replaced.
- **A pass reads facts by label.** Each recorded fact is given as `F12 t24: text` (a person's
  with `(player)`), and the answer names the facts it corrects or drops by that label. It writes
  at most eight new facts of thirty words, each with its turn.
- **The summary is written in pieces.** A pass writes the next paragraph only, from the turns it
  read, and the server adds it. What a person writes of the summary (`summary_own`) stays at its
  start, whole, and no pass rewrites it. When the memory's own part would pass 450 words with the
  new paragraph, the same pass is also given all but the newest paragraph to shorten
  (`"earlier"`), and the line that asks for the answer names that key, its size and the size
  wanted: a model that copies the shape of the JSON it is shown leaves it out otherwise. A model
  does not always write it, or write it short: the 450 words are where the asking starts, not a
  bound. The bound is 900: past it the oldest paragraphs go, all but the first, which tells how
  the story began. Each pass keeps the summary it left (`memory_summaries`), for a cut back to it.
- **Condense merges pass by pass.** The model's facts between two passes form a group; a group
  is merged only within itself, and a merged fact tells of the newest turn of those it replaces,
  so a cut or a branch treats it as it would have treated them. The two newest passes are left
  alone. Across groups, Condense may only find an older fact out of date by a newer one.
- **What a turn is sent.** Of the facts in force, a person's, pinned ones, and those of turns
  older than the oldest message the reply reads; ranked on the player's line and the end of the
  reply before it when semantic memory is on, by recency otherwise; then as many as the way's
  budget holds. The reply keeps the ids of the facts it was sent (`meta.context.fact_ids`), which
  the panel marks; a read of a conversation gives them for the newest reply only.

## Services and AIs

A **service** is a server: its address, its key, its API type and its family
(`connections` table, `repositories/connections.py`). An **AI** is a model
chosen on a service, with its reading capacity, its reply ceiling, its settings
and its price (`models` table, `repositories/models.py`). Conversations and the
card assistant name an AI (`model_id`). The old columns of `connections` stay,
frozen, for the release before: nothing reads or writes them, and no new code
should.

- **`services/ai_call.py` is the one place that decides how an AI is asked.** It
  is pure. `ceiling` says what is sent as the reply ceiling and what the prompt
  keeps for the reply, `window` what the AI is counted to read, and `call_for`
  gives a provider and the services all they take. `reply_room(conversation,
  settings)` is the one function `auto` asks for the room a reply needs: a way
  of playing that changes it changes this function only. Nothing else may
  compute a ceiling or a window, or the prompt and the request drift apart.
  The engine in `prompting/` is unchanged: it only receives the reserve.
- **`providers/catalog.py` reads each family's list and limits.** Everything it
  reads goes through `catalog.client_factory`, which `conftest.py` replaces with
  a transport that refuses every address: no test reaches a real server. A test
  that wants an answer sets its own transport. `conftest.py` awaits
  `limits.drain()` after every test, so that a read started in the background
  by `services/limits.py` ends before its database is closed.
- **A read replaces what was read before only where it says more**
  (`repositories/models.store_read`). It is kept only while the AI still names
  the model that was read. A size is never replaced by a less sure one (served,
  then configured, then observed, then the trained maximum), reasoning is never
  unlearned, and a model no longer listed, or a read that failed, keeps all it
  had. A figure the person typed (`context_own`, `price_own_in`, ...) is never
  overwritten: a read is stored beside it. A read is also dropped when the
  service has moved to another address or API type since it began, and that
  move marks every AI of the service as to be read again (`limits_read_at`
  NULL), keeping what was read until then.
- **`POST /api/models` never adds a model twice to one service.** Asked for a
  model its service already has, it answers the AI that exists, and the name,
  the capacity and the prices sent with it are not applied: change them with
  `PUT /api/models/{id}`.
- **A key is lent to its own address only.** `routers/connections.held_service`
  is the one function that returns a service with its key. A draft with no key
  typed takes the saved key only while its API type and its address are those
  the key was given for. A key never leaves in an answer, a log or an error: only
  its end (`…4f2a`) does, and `providers/base.scrub` takes the key out of what a
  server wrote back.
- **`tests/test_requests_before.py` holds what an update must not change**: the
  requests each connection sent before 3.7.0, recorded on the code before it
  (`requests_before.json`), compared byte for byte with what an AI sends now.
  When the engine, a provider or a service that builds a request changes,
  record the file again on the code of `main` itself, not on a branch.

## Spending

Every request sent to a model's server leaves one row in `calls` (migration
`023_calls.sql`), and the rows are only ever summed. The table has **no foreign
key**, on purpose: what a conversation, a character or an AI cost stays spent once
it is deleted, so the ids are plain text and the names are copied onto the row at
call time. Deleting with `?forget_name=1`, or `POST /api/spending/forget`, blanks
those copied names; only "Clear the history" removes rows.

- **`services/calls.py` is the recorder.** `recording(...)` is an asynchronous
  context manager: it inserts the row when the request starts (`running`, the
  prompt as the engine estimates it) and completes it when it ends, however it
  ends. Each write is on a short connection of its own, committed at once, so
  that a caller's rollback or a stop never takes the row with it, and a recording
  is never opened inside a caller's `write_transaction`. A write that fails is
  logged as a warning and the call goes on. Six callers open it: the turn
  (`chat_service.run_turn`, each pass), the pen, the memory pass (each request of
  `_ask`), the condensation, the card assistant and the speed test.
- **The rules are pure functions beside it.** `outcome_of` says how a call ended
  (`whole`, `stopped`, `failed`, `refused`, `empty`: an error before the server
  had the request is a refusal, and a refusal reads and writes nothing; `discarded`
  is never its answer, but set by `Recording.mark` and `discard` for an answer
  thrown away), `tokens_of` takes the server's counts and estimates what it did not
  say, `pricing_of` copies the price as applied, `at_home` says whether a call
  was free at home (by `providers/catalog.at_home_free`, the one rule the list of
  the AIs reads too: a local family at a private address with no price typed), and
  `cost_of` gives the cost: what the service reported; else,
  away from home, what the whole price makes; else nothing known. A refusal costs
  zero, never "no price". A price counts only whole (read and written). A call that did
  not end on its own says `cut` (migration `026_call_cut.sql`): its model ran into its
  ceiling, or Evermind stopped a reply that was repeating itself; it stays `whole`, and
  the export writes `cut` for its outcome. One stopped is counted on what arrived
  before the stop, estimated where the server never said it.
  `cost_upstream` is kept only when the service says the call was made with a key
  of one's own (`is_byok: true`, in the usage or in OpenRouter's record): on any
  other call OpenRouter's `upstream_inference_cost` is already inside its `cost`,
  and every sum adds the two columns (`upstream_of`; migration
  `024_upstream_counted_once.sql` mended the rows 3.9.0 wrote).
- **OpenRouter's record completes what it did not say.** A call that ended
  without a cost OpenRouter reported (stopped, cut off, failed midway, or not counted; any use) is
  read from `GET {base}/generation?id=` with the service's key: 20 seconds after
  its end, again at 2 minutes if the record is not there yet, and at start-up
  while it is still missing and less than an hour old.
  Rows a killed process left `running` are ended `stopped` at start-up
  (`after_start`); the server's own stop cancels the turns and the card drafts
  under way first (`turns.cancel_all`, `card_assistant.cancel_all`, five seconds at
  most), so that theirs end `stopped` with what arrived. A request stopped, or
  cancelled, while its row is being inserted is never sent, and its row is removed.
  The end of a row waits five seconds at most for the database (`END_WAITS_S`):
  past that it is given up with a warning, and the next start ends it. A price typed later fills only the rows with no price for the
  same model id (`repositories/calls.reprice`, in the transaction that saves the
  price). Tests replace `calls.client_factory`, and `conftest.py` awaits
  `calls.drain()` after each test.
- **`repositories/calls.py` makes every sum in SQL**; no row is read into Python,
  and no list of calls is served but the CSV. `services/periods.py` turns the
  device's days into UTC instants (a day is 23, 24 or 25 hours long when the
  clocks change); the bars are cut by a table of bounds joined to the rows.
- **The page asks for little**: one request to open Spending, one to change
  period, one for a line's detail, and `/api/spending/total` for the lines under
  My AIs, an AI's page and a character's page. The panel of a conversation reads
  its sum each time it opens, again when a memory operation it shows ends, and
  when a turn it saw ends without saying it; in between it follows the `spent`
  that the end of each turn carries, and a read sent before the last end it was
  given loses to it (`SpentLine`). The end
  of a turn (`services/turns.py`) also carries `glance`, so that a reply costs the
  page one request less than in 3.8.0. Both are `null` once the revision moved, a
  write went through the API (`app/writes.py`), or a memory operation ended
  (`memory_service.one_at_a_time`).
- **No request to a model changes.** `backend/tests/test_requests_3_8.py` compares
  the requests recorded on 3.8.0 (`fixtures/requests_3_8.json`) with what each AI
  is sent now, with no exception. Run it with `tests/cases_kept.py` before every
  commit that touches a provider, the engine or a service that builds a request.

## Ways of playing

A way of playing is nine fields: `history_limit`, `reply_length`, `reply_room`,
`facts_cap`, `max_facts`, `lore_cap`, `lore_share`, `passage_cap` and
`passage_share`. The four built in (Light, Balanced, Immersive, Maximum) are
constants of `prompting/ways.py`, with the rules that turn them into budgets, and
the same module exists in TypeScript (`frontend/src/engine/ways.ts`). Only what a
person changed, and the ways they made, are stored (`settings`: `play_styles`,
`default_play_style`). A conversation carries `play_style` and `play_overrides`.
Balanced is the engine as it was, figure for figure.

- **The one seam is `ai_call.reply_room`**, with `chat_service` for what the
  engine rereads. A way never reaches a call anywhere else. `unsent` keeps
  `UNSENT_RESERVE` (1,024) under every way.
- **Margin and ratio.** The prompt leaves `max(200, 6%)` of the window unused
  until an AI has measured its own counts, `max(200, 3%)` after
  (`ai_call.margin_for`), plus `fit_margin`, a share of the window a refusal for
  a prompt too long may add. `services/learning.py` keeps each AI's
  `token_ratio`, the server's count over the engine's estimate, as a moving
  average of the last eight whole replies, between half and double; the engine
  divides the budget by it, so that what is sent fills the window as the server
  counts it. A count teaches no ratio when it is far under the estimate (until
  two counts that grew with the story prove the server reads what it is sent),
  or when it stood still against the AI's last count while the estimate grew.
- **Thinking.** A model that reasons is given room for its thinking on top of
  the reply's (`ai_call.thinking_allowance`): 3,072 tokens until a whole reply
  has measured it, then twice its average, never under 1,024. On Anthropic,
  which must be sent a ceiling, it is in what is sent.
- **A story read from its end.** A reply is marked `meta.truncated` when its
  count and the AI's two counts before it stand within 1% of each other while
  the estimate grew by more than 5% (a server that drops the beginning of a
  story that grows), or when its count is far under the estimate and just
  under a round size or the size the server is set to load. The mark names the
  version it was read for (`version`), the AI (`model_id`) and its model then
  (`model`); it holds until another version is written whole, or that version is
  rewritten by hand. `meta.cut`, why each version was cut at its ceiling, names
  the AI that wrote it (`model_id`).
- **A refusal for a prompt too long** (`learning.is_too_long`: its words, or the
  `code` and `type` its error body keeps, `ProviderError.said`) teaches the size
  and the count it names (in its words, or llama.cpp's `n_ctx` and
  `n_prompt_tokens`), else a wider `fit_margin`, and the turn asks once more,
  only when the prompt rebuilt with that is shorter: otherwise nothing is learned
  and the server's refusal is told. A wider margin is kept only when the second
  ask was answered. A refusal whose prompt is under the limit while the reply's
  room leaves no story its place (`learning.reply_takes_the_room`) is not a
  story too long.
- **`CallFigures`** (`providers/base.py`) is what each provider hands back of its
  call: the server's usage, the id of the generation, the model and upstream that
  answered, the stop reason, the characters received, and whether the request
  was sent and a stream opened. It stays readable after a stop or an error.
  `Answer.figures` carries it out of `complete_answer`. What spending is counted
  from is read from these without opening the providers again; `on_id` is where
  its recorder hooks in.
- **What an update must not change** is held by three things, run before every
  commit that touches the engine, a provider or a service that builds a request,
  from `backend/`:

  ```bash
  .venv/Scripts/python tests/cases_kept.py <commit before the ways>
  .venv/Scripts/python -m pytest -q tests/test_requests_before.py tests/test_requests_3_7.py \
    tests/test_my_ais_api.py::test_an_update_sends_each_model_the_request_it_sent_before
  ```

  `cases_kept.py` says that no recorded case of that commit changed its input or
  its expected output, but those its `CHANGED_ON_PURPOSE` names, each with why, and
  each of which must have changed. `test_requests_3_7.py` replays the requests 3.7.0 sent
  (`fixtures/requests_3_7.json`, recorded on the code of 3.7.0, never by hand) and
  allows two exceptions only, each removed by name and checked on its own:
  `stream_options: {"include_usage": true}` in an OpenAI-compatible body, and the
  wider margin of an AI that has measured nothing. Every replay, of 3.7.0's, 3.8.0's
  and the release before's requests, allows one more since 3.10.0: the memory pass's
  own system prompt, when it is today's for the same names
  (`memory_prompt_as_recorded`), which the recorded cases hold.

## Recorded cases

`backend/tests/cases/` holds cases `{fn, name, input, expected}` for the whole
prompt engine: the chat prompt and its parts, the other prompts, the reading of a
model's answer, the memory pass, the card draft and the default prompts, and the
ways of playing (`ways.json`: a way as stored and as a conversation adjusts it,
the room each gives the facts, the lorebook and past passages, a conversation's
outlook in the server's tokens, and what a prompt keeps for the reply, through
`reply_reserve`, the reserve of `ai_call.ceiling`). `input`
is the named arguments of the function and `expected` is what the Python code
answered when the case was written. A change that moves one on purpose is
regenerated from `backend/`:

```bash
.venv/Scripts/python -m tests.test_recorded_cases
```

Read the diff, since it is the change in behaviour. Never edit an `expected` by
hand, and never remove a case that fails.

Two suites read the same files. `backend/tests/test_recorded_cases.py` runs each
case against Python, which is the reference. `frontend/src/engine/cases.test.ts`
runs it against the engine's TypeScript copy in `frontend/src/engine/`, through
`index.ts`, its only door, and fails when a recorded function has no adapter or
a function of `index.ts` is reached by none. So a rule changed in Python and not
in TypeScript fails `npm test` once the cases are regenerated. Both editions draw
with that copy (a way's figures, an estimate, a search in a story), and the browser
edition runs on it: its prompts, its turns, its memory and its cards. What that
edition answers of the server's rules outside the engine (what a body is refused for,
how a list is ordered, what a reply teaches of its model) is played from the same
files by `frontend/src/data/anna/cases.test.ts`. What a reply teaches of a cache
(`cache`, in `replyLesson`) is played there alone: the platform does say what its
models read again, but that edition counts on the very text its page has just sent
(`rereads.ts`), and learns of a reply only what reading it again costs.

The two engines owe each other the same answer on typed input, and on anything a
model answers. Typed input is what the server stores: the header of
`frontend/src/engine/chat.ts` says what a type cannot (whole, finite numbers, well
formed strings, whole rows), and whatever feeds the TypeScript copy must keep it.
Some things cannot be the same between Python and JavaScript:

- a model's answer nested deeper than 900, which TypeScript refuses;
- an integer past 2^53, which a double rounds, and one in a model's answer past
  the largest double (about 1.8e308), which JavaScript reads as Infinity;
- the letters that only Unicode 16 cases, which Node knows and Python 3.13 does not;
- a letter of Unicode 15.1 that has a small form, in a browser or a Python whose Unicode is
  older than that letter (Python 3.11 knows Unicode 14.0, Python 3.12 knows 15.0): the repeat
  detector reads it as a letter there too, from its tables, but `str.lower()` or the browser
  does not lower it, so a word written in capitals and in small letters is one word in Python
  3.13 and two there;
- a text that grows past the longest string V8 accepts, such as a name repeated
  by thousands of `{{char}}`;
- a whole float such as `3.0` given as input, which `JSON.parse` hands back as an
  integer;
- an object key that reads as an integer, which JavaScript lists first.

What a letter, a digit or a mark is, the repeat detector asks of no runtime: both engines read
it from the tables of Unicode 15.1 they hold (see "Replies that repeat"), so a letter or an emoji
Unicode added later, such as U+A7CB or U+1FAE9, is neither, in Python whatever its version and
in any browser.

## Cards kept whole

A character imported from a card keeps the card. `character_cards` holds the
file as it came (`text`, in `format` `png` or `json`), what the reader made of it
(`read`, as stored), and the PNG's second card when it held a different one
(`other_text`). It is a table of its own so that the list of characters stays
light, and `GET /api/characters/{id}/card` is the only way to it. An entry made
from the card carries its index there in `lore_entries.origin`. The export
(`frontend/src/lib/cards/export.ts`) writes over the kept card only what differs
from `read`, column by column and setting by setting. So a change to the rules of
reading never passes for an edit, and whatever Evermind does not read stays as
its author wrote it. `characters.card_rules` is 1 for a character made before
this, whose prompt stays what it was (the engine checks it with
`on_card_rules`), and 2 for the rules community cards are written for. A
character made before has no kept card: `reread.ts` finds it again in the
portrait, and `pairing.ts` says which entry of the card each entry now is, only
when the two still share their keys or their text and nothing puts the pairing
in doubt.

## Display, portrait copies and card excerpts

`evermind:display` (`frontend/src/lib/display.ts`) holds this device's text size, whether a
picture shows behind a conversation, and that picture's strength. It is read with the language,
before the first paint, so a first message is never drawn at the wrong size; a store shared by
the person's devices keeps one display per kind of screen (`:touch`, `:desk`). Under the text the
picture never weighs more than `UNDER_TEXT` (0.12, the same file): `plateAlpha` gives the opacity
of the page-coloured plate over each message, which the story sets as `--plate`, and the plate's
colour comes from `--page-rgb` in `styles.css`, the one value a light theme would change. A
portrait's smaller copies (`GRID_WIDTH` 480 and `BACKDROP_WIDTH` 960, `lib/portraitSizes.ts`) are
made by the browser and sent to `POST /api/characters/{id}/avatar/sizes` with the name of the
portrait they were made from: the server checks them and keeps them, and answers 409
`portrait_changed` when that portrait was replaced meanwhile. A new portrait has no copies until a
page sends some. The browser edition keeps one small copy of a portrait, 160 px at most, in the
card's own root, and lists the cards with it: the start page draws it at once, then reads the whole
portraits (`characters.portrait` of the data source, `lib/wholePortraits.ts`) of the cards on the
screen and of those within half a screen of it, two at a time, the nearest first, each once a page.
They are read in passing, behind all that the page asks for, and one that cannot be read leaves the
small copy where it is. The excerpt of a description (the card's text when it has no tagline) is written
twice, in `backend/app/services/card_text.py` and `frontend/src/engine/excerpt.ts`, and the
recorded cases in `backend/tests/cases/card_excerpt.json` hold both to the same answers. A change
to its rule raises `EXCERPT_RULE` in both files, to the same number: the stored excerpts are then
worked out again, with no migration.

## Optional semantic memory

Installing the `semantic` extra swaps recency-based recall for meaning-based
recall, on both established facts and old message passages:

```bash
cd backend && .venv/Scripts/python -m pip install -e ".[semantic]"
```

It pulls in `sentence-transformers` (a few GB with torch). The first start
downloads `intfloat/multilingual-e5-small` (about 470 MB) into the Hugging Face
cache, and every later one loads it from there without contacting huggingface.co,
offline included. In the image that cache is `/data/huggingface`
(`HF_HUB_CACHE`), in the data volume, so a new container finds the model. It
holds files there rather than links (`HF_HUB_DISABLE_SYMLINKS`), since
`docker compose cp` copies a link as a link, which Windows makes only for an
administrator or in Developer Mode: a backup would stop at the model. The model
is only ever loaded by a task at start, so no request can trigger a download.
Without the extra, `embed()` and `scene_query()` return `None` and vectors stay `NULL`:
recall falls back to recency, and nothing raises.

A turn ranks facts and old passages on two queries: the player's last line in
character, whole, and the end of the reply before it that e5 reads in its 512
tokens (`end_that_fits()`); a score is 0.75 of the first closeness and 0.25 of
the second (`SAID_WEIGHT`).

## Translations

The dictionaries are `frontend/src/i18n/locales/{en,fr,de,es}.json`. `en` is the
fallback, so it has to be complete, and the others carry exactly its keys:
`npm test` fails on a key missing or unknown, or on an empty value, which would
render as nothing at all rather than as an error. Interpolation placeholders
(`{count}`, `{name}`) and card macros (`{{char}}`, `{{user}}`) must survive
translation untouched.

A sentence that is not true in the browser edition has that edition's own beside it,
under `<key>@anna`, in the four languages: it is read there in place of the common one
(`variantOf`), and never in the self-hosted edition, whose build leaves it out. One is
kept only for a sentence the browser edition shows (`src/i18n/browserEdition.test.ts`
names those it never does).
That of a count has the forms of the common sentence, under `<key>_one@anna`.

A sentence given a number as `{count}` can have a form for each plural category
of its language, as `Intl.PluralRules` names them, under `<key>_one` and the like
(`chatList.messageCount_one`): every locale then carries that key, and the plain
one serves the other numbers. A number given to a sentence is written the
language's way, `54,1` in French. French puts a no-break space (U+00A0) before :
and inside « », and a narrow one (U+202F) before ; ! and ?; French, German and
Spanish put a no-break space between a number and %. `npm test` fails on a plain
space in those places.

## The mark

Evermind's mark, a half-mask whose one eye is an almond and whose other is a
four-pointed spark, is the application's own drawing. In the interface it is
`frontend/src/components/ui/Mark.tsx`, an inline SVG coloured by `currentColor`
and sized by its classes (`<Mark decorative className="h-7 w-7 text-ember-400" />`;
`decorative` hides it from a screen reader when the word Evermind is beside it).
The tab and home-screen icons are `frontend/public/favicon.svg` and
`apple-touch-icon.png`. It moves by CSS (`styles.css`, "The mark"): the
spark winks, a slow eyelid, when the pointer or the keyboard comes to
the link or button holding it (or an element marked `data-mark-host`); a mark
alone, like the login's, does not wink, since nothing happens by clicking it.
A wink always finishes, even when the pointer leaves half-way: the mark finds
its host and marks itself `data-wink` until the wink ends (`wink.ts`), so
nothing is wired where it is used. The spark's size is `SPARK` in `Mark.tsx`
(the favicon keeps a slightly fuller spark of its own). `busy` turns
it, for as long as Evermind waits on itself with a whole page or moment to show
for it: `<Mark busy />`, or `PageWait` for a page that has nothing yet. A
spinner stays the sign of a button at work, and a busy mark does not wink.

## Docker

There is one image, `ghcr.io/phobetore/evermind`, built from the **repository
root** as context (it needs `frontend/`, `backend/` and `library/`), so only the
root `.dockerignore` applies. A Node stage compiles the interface and only the
finished files are copied into the Python image that runs, so neither Node nor
the npm tree ships. The container serves the interface and the API on port 8000,
and `docker-compose.yml` publishes that as `${BIND:-127.0.0.1}:${PORT:-3000}:8000`.

The image is configured through its environment (it starts with `--no-env-file`,
and `.dockerignore` keeps every `.env*` file out of it), so
`EVERMIND_GATE_PASSWORD` is read when the container starts and the password can
be changed without rebuilding.

## Cutting a release

1. Bump `__version__` in `backend/app/__init__.py`, the one place that holds the
   version: `backend/pyproject.toml` reads it from there, and the interface's
   `package.json` stays at `0.0.0`. `/api/health` and the update check read
   `__version__` rather than the installed distribution, whose metadata keeps
   the number it had when `pip install -e` last ran.
2. Push a `v*` tag. That builds the image for amd64 and arm64, pushes it to
   ghcr.io, and attaches `docker-compose.yml` and `env.example` to the release,
   creating an empty release first if the tag arrived before it. INSTALL.md
   installs from `releases/latest/download/docker-compose.yml`, so a release
   without those files breaks the documented install.
3. Write the notes once that release exists: a release published any earlier
   becomes `releases/latest` while the image is still building, without those
   files. A release that asks something of people who already run Evermind gets a
   section in [UPGRADING.md](UPGRADING.md), and its notes point there.

## The security policy

- `backend/app/headers.py` sets `Referrer-Policy`, `nosniff` and
  `X-DNS-Prefetch-Control: off` on every answer of the server, except the 500 of
  an error that nothing catches (a plain text).
- `X-DNS-Prefetch-Control: off` matters on a page served over `http`, which is
  what Evermind is on a home network. Without it, Firefox looks up the name of
  every link on the page in advance, with no tap. A link in a card would then
  tell its author when the card is read. `index.html` carries the same rule as a
  `meta` tag, for a page served without our headers.
- A page that calls a new address on another site (a `fetch`) needs that host
  added to `connect-src` in `headers.py`, in `https://` and in full, and to the
  string of `test_the_policy_is_the_one_written_down`. Never `https:` alone:
  `img-src https:` already lets a script that got through ask for an address of
  its choice, with its data in the address, and `connect-src https:` would let
  it also send a body and read any answer that CORS allows. Naming the hosts
  removes only those two things.
- `Referrer-Policy: same-origin`, not `no-referrer`: no address of the app goes
  to another site, and a write to Evermind keeps its `Origin`. Under
  `no-referrer`, the Fetch standard itself sends `Origin: null` for a write to
  the same site (a `fetch` to the same origin is not marked `cors`), and the
  gate (`gate.py`) refuses it.
- `backend/app/ui.py` sets the types of `.js`, `.mjs` and `.css` itself. Under
  `nosniff`, a script of another type is refused, and Python otherwise takes its
  types from the Windows registry.
- Vite's development server (port 3000) sets none of these headers. Only the two
  `meta` tags of `index.html` (`Referer`, names looked up in advance) hold
  there. A breach of the policy shows only with Evermind's own server (`python
  -m app`) or with the Playwright tests.
- The layout code of a presentation (`lib/presentation/renderPresentation.ts`)
  is loaded apart: import it only with `import()`, from `Presentation.tsx`. Its
  bounds live in `lib/presentation/bounds.ts`, which imports nothing, so that
  another page can read them.
- Any text of a card or a message goes through `layoutRefusal` (`bounds.ts`)
  before it is given to a Markdown parser. micromark takes a time that grows as
  the square of some runs of marks, and `layoutCost` counts them without
  parsing. A new place that lays out a text from elsewhere does the same, and
  uses `noDefinitions` and `boundDepth` (`lib/presentation/markdown.ts`). The
  shapes measured are in `lib/presentation/costliest.ts`, and a slow shape found
  later is added there.
- Raw HTML written in a text reaches `rehype-raw` only after `rawTagCost`
  (`renderPresentation.ts`), which counts what parse5 will rebuild, copy and
  compare before it reads it. A closing tag removes nothing there when a
  comment, another tag, an element with text content, a `<table>` or a table
  cell could hide it.

## Conventions

- Migrations are append-only; never edit one that has shipped.
- Components never call `fetch`. Every call to the server goes through `data` in
  `src/data/http/index.ts` (typed by the `DataSource` contract in
  `src/data/contract.ts`), with its error handling, and its address never starts
  with a slash ([why](#serving-under-a-path-prefix)).
- Repositories return plain dicts, which the routes answer with; there is no ORM,
  and Pydantic validates input only.
- Bytes columns (`embedding`) must never reach a JSON response. The `to_out`
  helpers strip them.
