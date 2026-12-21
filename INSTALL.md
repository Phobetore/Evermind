# Installing Evermind

This guide is written for people who are not developers. You do not need to know
how to code. Take about twenty minutes, follow the steps in order, and at the end
you will have Evermind running on your own computer.

If you get stuck, jump to [If something goes wrong](#if-something-goes-wrong) at
the bottom.

---

## First, the one thing to understand

Evermind is the **app**: the characters, the conversations, the memory, the
interface. It does not come with an AI inside it.

You choose the AI separately, and Evermind talks to it. That is the whole point
of the project: nobody else decides which model you use or what it will and will
not write for you.

So the installation has two halves:

1. **Get an AI running** (Step 1)
2. **Get Evermind running** (Step 2)

Then you introduce them to each other (Step 3).

---

## Step 1: get an AI

You have two options. Pick one.

### Option A: run the AI on your own computer

This is free, completely private, works offline, and nothing you write ever
leaves your machine. It asks more of your hardware.

#### Which model to pick

Two things decide the quality of your stories, and they are independent of each
other: **how big** the model is, and **how willing** it is.

**Size, or how well it writes.** The number before the B is billions of parameters.

| Your computer has | Look for | What to expect |
|---|---|---|
| 8 GB of RAM | 7B or 8B | Keeps up, plain prose, loses the finer nuance |
| 16 GB of RAM | 12B to 15B | The sweet spot: distinct voices, decent pacing |
| 32 GB of RAM | 22B to 24B | Subtext, longer arcs, characters that hold a line |
| 48 GB or a large GPU | 32B to 70B+ | About the best you can run at home |

A dedicated graphics card makes everything much faster, but is not required.

You will also see letters like Q4_K_M or Q6_K in the file names. That is
compression: lower numbers are smaller and faster but a little duller. Q4_K_M
is the usual good trade; take Q5 or Q6 if you have room to spare.

**Willingness, or whether it follows you.** This is the choice that decides what
your characters will and will not write. Evermind filters nothing, but a model
can refuse on its own.

| Kind | What to look for | How it behaves |
|---|---|---|
| Roleplay finetunes | Cydonia, Rocinante, Magnum, Stheno, Behemoth | Built for storytelling. Follow your lead, stay in character, no lectures |
| Uncensored variants | anything tagged *abliterated*, *uncensored*, *unaligned* | A general model with its refusal reflex surgically removed |
| Standard instruct models | Llama, Mistral, Qwen, Gemma, ending in *Instruct* | Fine for gentle stories; break character and moralise on darker turns |
| Hosted APIs | Claude, GPT, Gemini | The best prose available, and the provider's rules travel with it |

**Concrete starting points**

| If you have | Try | Why |
|---|---|---|
| 8 GB | **Stheno 8B** or **Lunaris 8B** (Sao10K) | The reliable classics of the small tier |
| 16 GB | **Rocinante 12B** (TheDrummer) | Warm, quick, very hard to make refuse anything |
| 16 GB | **Mistral Nemo Instruct 12B** | If you want something more neutral and restrained |
| 32 GB | **Cydonia 22B or 24B** (TheDrummer) | A common default for narration at this size |
| 32 GB | **Magnum v4 22B** (anthracite) | Trained towards a more literary prose |
| 48 GB and up | **Behemoth 123B** (TheDrummer) | If your machine can genuinely take it |
| Any machine | **OpenRouter** | Rent the large uncensored community models by the token |

That last row matters if your computer is modest: OpenRouter also serves
community finetunes, so you can rent a 70B storytelling model for a few cents an
evening instead of running a small one locally.

> Model names move quickly and this list will age. The creators above
> (TheDrummer, Sao10K, anthracite) publish new versions regularly, so searching
> their name directly in LM Studio is a dependable shortcut. For what is current,
> the monthly recommendation threads on r/SillyTavernAI are the usual reference.

**How to run it, with LM Studio (the friendliest option):**

1. Download **LM Studio** from [lmstudio.ai](https://lmstudio.ai) and install it
   like any normal app.
2. Open it, use the search tab, and download one of the models above, or search a
   creator's name and take whatever is newest.
3. Click download and wait. Models are large files, usually 4 to 20 GB.
4. Go to the **Developer** tab (in older versions it is called **Local Server**),
   select your downloaded model, and click **Start Server**.
5. LM Studio will show you an address. It is almost always:

   ```
   http://localhost:1234/v1
   ```

   Write it down. You need it in Step 3.

Leave LM Studio running in the background whenever you want to play.

> Ollama, llama.cpp and KoboldCpp work just as well if you already use one of
> them. Evermind has a one-click preset for each.

### Option B: use an online AI service

This works on any computer, however modest, and needs no downloads. It costs a
small amount of money per conversation, and the service you pick has its own
rules about what its models will write.

Using **OpenRouter** as the example:

1. Create an account at [openrouter.ai](https://openrouter.ai).
2. Add a small amount of credit.
3. Create an **API key** and copy it somewhere safe. It looks like a long
   password and you will not be shown it twice.
4. The address you will need in Step 3 is:

   ```
   https://openrouter.ai/api/v1
   ```

Which model to ask for there follows the same two axes as above. The big names
from the labs (Claude, GPT, Gemini) write beautifully and arrive with their
provider's rules attached. OpenRouter also carries the same community
storytelling finetunes you would otherwise run at home, in sizes no home machine
can hold. That is the practical way to get good prose and a free hand at the same
time without buying hardware. Any model there can be added as an AI, so you can try
several and keep the one you like.

---

## Step 2: get Evermind running

Two ways. The first asks less of you.

Coming from Evermind 2.x? Read [docs/UPGRADING.md](docs/UPGRADING.md) instead of
this step. It takes a few minutes and keeps everything you have written.

### The simple way: Docker

Docker is a free tool that runs applications in a tidy, self-contained box. You
install it once and never think about it again.

You do not need the source code for this. Evermind is published as a ready-made
image, and one small file tells Docker how to fetch it.

1. Download and install **Docker Desktop** from
   [docker.com](https://www.docker.com/products/docker-desktop/). Start it and
   let it finish loading (its icon stops animating).
2. Make an empty folder for Evermind somewhere sensible, such as
   `Documents\Evermind`. One file is going to live in it.
3. Download
   **[docker-compose.yml](https://github.com/Phobetore/Evermind/releases/latest/download/docker-compose.yml)**
   and move it into that folder. That is the whole download: about two kilobytes,
   saying which image Docker should fetch and how to run it.
4. Open a terminal **in that folder**:
   - **Windows**: click the address bar at the top of the folder window, type
     `powershell`, press Enter.
   - **macOS**: right-click the folder, then Services, then New Terminal at Folder.
   - **Linux**: right-click inside the folder, then Open in Terminal.
5. Type this and press Enter:

   ```bash
   docker compose up -d
   ```

   It downloads the ready-made image, which takes under a minute on a normal
   connection. Later starts take seconds.
6. Open your browser at **http://localhost:3000**

There is nothing to configure first and no password to get past. Evermind
listens on this computer only, so nothing else on your network can reach it
until you decide otherwise.

If you would rather type than click, steps 2 and 3 are one line:

```bash
mkdir evermind; cd evermind; curl -LO https://github.com/Phobetore/Evermind/releases/latest/download/docker-compose.yml
```

On Windows use `curl.exe`, spelled out with the extension. Plain `curl` in
PowerShell is a different command wearing the same name, and it will not do what
you want here.

Evermind is running. It will keep running in the background, and restart with
your computer, until you stop it with `docker compose down`.

> **One thing to remember with Docker.** Your AI is running on your computer, but
> Evermind is running inside its box, and inside that box "localhost" means the
> box itself. So wherever an address says `localhost`, Evermind needs
> `host.docker.internal` instead. For LM Studio that means
> `http://host.docker.internal:1234/v1`: in Step 3 the first try fails, and
> Evermind offers a button that tries that address.
>
> On Linux, if Evermind still cannot reach it, your AI is listening for this
> computer alone, which leaves the box out: let it listen on the network
> (**Serve on Local Network** in LM Studio's server settings, `OLLAMA_HOST=0.0.0.0`
> for Ollama), and let your firewall allow its port.

### The other way: run it directly

If you would rather not use Docker, you can run Evermind straight from the code.
This is the one route that needs the source: on the project page on GitHub, click
the green **Code** button, then **Download ZIP**, and unzip it somewhere sensible.

You also need two free tools installed: **Python 3.11 or newer**
([python.org](https://www.python.org/downloads/)) and **Node.js 22.12 or newer**
([nodejs.org](https://nodejs.org)). Node is only used to build the interface;
Evermind itself runs on Python alone. That Python must use SQLite 3.35 or newer
(the python.org ones do; a few older Linux systems ship 3.34).

> **On Debian or Ubuntu**, Python's virtual-environment module is a separate
> package: `sudo apt install python3-venv` (or the package for your Python
> version, such as `python3.12-venv`). The Node.js in the distribution's own
> packages is often older than 22.12, so get a current one from nodejs.org or
> with a version manager.

Then open a terminal in the Evermind folder, as in step 4 above, and run:

```bash
# Windows
powershell -ExecutionPolicy Bypass -File .\scripts\prod.ps1

# macOS and Linux
./scripts/prod.sh
```

On Windows, `-ExecutionPolicy Bypass` lets this one script run and changes no
setting: out of the box, Windows refuses `.\scripts\prod.ps1` typed alone, and a
script from a downloaded ZIP even where scripts are allowed.

The first run installs what it needs and takes a few minutes, and so does the
first run after an update that changes any of it. Then open
**http://localhost:3000**.

To start again without rebuilding the interface, run `.venv\Scripts\python -m app`
(`.venv/bin/python -m app` on macOS and Linux) from the `backend` folder, adding
`--lan` to reach it from other devices.

---

## Step 3: introduce Evermind to your AI

In Evermind, go to **Settings**, then **My AIs**, then **Add**.

1. Click the button that matches what you set up in Step 1 (**LM Studio**,
   **Ollama**, **OpenRouter**, and so on). Local ones are listed first, free.
2. For a local model, Evermind asks the server at once. For an online service,
   it first asks for your API key: paste it (on a phone, long press in the
   field, then **Paste**) and click **See the models**. The key is asked once
   for the whole service, however many models you add from it. If you have no
   key yet, the link under the field (**Create one on OpenRouter's keys page**,
   for OpenRouter) opens the page of the service's own site where you make one,
   in another tab; OpenRouter, OpenAI, Anthropic, Groq and Mistral have such a
   link. Evermind itself sends nothing there.
3. If you used Docker, the first try fails, with a sentence like "LM Studio does
   not answer at http://localhost:1234/v1", and Evermind says that inside its
   box, `localhost` is the box itself. Click the button it offers under that,
   **Try http://host.docker.internal:1234/v1**. The **Server address** field
   below it is for a model that runs somewhere else. On Linux, if this try fails
   too, your AI's server listens on `127.0.0.1`, for this computer alone, which
   leaves the box out: let it listen on the network, as Step 2 says.
4. Evermind then shows the whole list of the server's models (a search field
   appears above it when it is long, 12 models or more). Tick the ones you
   want. You do not type the model's name, and you do not set its size:
   Evermind reads what the server says about each model, among other things
   how much it can read at once (the size loaded, for LM Studio).
5. Click **Add 1 AI** (**Add 2 AIs**, and so on, as many as you ticked). They
   appear under **My AIs**. Your first AI answers new conversations; you can
   change that on an AI's page.

If the list does not have a model you know exists, and your server is a local
one, load that model in the server first (in LM Studio, load it, then start the
server), then click **Read again** under the list: Evermind asks the server
afresh.

---

## Step 4: your first story

1. Go to **Discover**.
2. Choose **Library**, under the title. Six ready-to-play cards come with Evermind:
   four characters and two scenarios. They are written in English, their opening
   message too: write in your own language, and the character most often answers
   in it.
3. Choose **Install** under one that appeals to you, then close the window with
   its X. The card is now on the Discover page.
4. Open the card, then choose **Start a conversation**. (On a wide screen, a
   **Start** button also shows on the card when the pointer is over it.)
5. A window opens, titled **Join** and the card's name. The first time, it asks
   for **Your name in the story**: write the name the character will call you, or
   leave it empty and it will say "User". Evermind keeps that name as your
   persona, which you can change under **Personas**. Choose **Enter the story**.

That is it. Write in the box at the bottom and press Enter. On a phone or a
tablet Enter starts a new line: the button beside the box, a paper plane, sends.
Put *actions between asterisks* and they appear in italics.

Two things worth knowing early:

- **The panel on the right is the memory.** Evermind writes down the important
  facts of your story, and a summary of it, by itself as you play. You can read
  them, pin the facts that must never be dropped, forget the wrong ones, add your
  own and rewrite the summary. On a phone or a narrow window the panel starts
  closed: the sliders button at the top right opens it.
- **Settings, then General roleplay instructions** is where you set your own
  rules: language, length, tone, what you do and do not want. Evermind imposes
  nothing; whatever you write there applies to every conversation.

---

## Optional extras

**Play from your phone or tablet.** Evermind stays on your computer by default,
so this takes two deliberate changes. Next to your `docker-compose.yml`, make a
file named exactly `.env` containing these two lines:

```
BIND=0.0.0.0
EVERMIND_GATE_PASSWORD=something-only-you-know
```

(That `.env` is where every setting lives. Write values as they are, without
quotes. For the full annotated list, download
[env.example](https://github.com/Phobetore/Evermind/releases/latest/download/env.example)
and rename it to `.env`.)

Run `docker compose up -d` again, and open your computer's local address on the
other device, on the same Wi-Fi. It looks like `http://192.168.1.42:3000`;
`ipconfig` on Windows, `ipconfig getifaddr en0` on macOS or `ip addr` on Linux
will tell you the number.
The password page appears first, once per device. After that the device stays
signed in until it is signed out: **Settings** has a button for that device, and
one for every device at once.

Set the password. Without it, everyone on that Wi-Fi can read your
conversations. And keep this to your home network rather than the open internet:
it is one shared password over plain HTTP, which is a speed bump and not real
protection.

Running without Docker instead?
`powershell -ExecutionPolicy Bypass -File .\scripts\prod.ps1 -Lan` (or
`./scripts/prod.sh --lan`) does the same thing and prints the address for you.
With a VPN on, that first address can be the VPN's own, which no other device
reaches: the computer's other addresses are printed under it, to try in turn.
Set `EVERMIND_GATE_PASSWORD` in your `.env` there too, in the Evermind folder.

**Using a different port.** Evermind answers on port 3000, interface and API
together. If something on your computer already has it, make a file named `.env`
(from the source, copy `.env.example`; with Docker, rename the
[env.example](https://github.com/Phobetore/Evermind/releases/latest/download/env.example)
you can download) and change it:

```
PORT=3001
```

Put the file next to your `docker-compose.yml`, or in the Evermind folder if you
run it from the source, and start Evermind again: with Docker, that is
`docker compose up -d` (`docker compose restart` keeps the port the container
started with). It works the same with Docker and with the launch scripts; under
Docker it is the port on your computer, and inside its box Evermind keeps its
own.

**Sharper long-term memory.** By default, Evermind recalls the most recent facts.
It can instead recall facts and old passages *by meaning*, so the right memory
comes back even three hundred messages later.

This is the one option the ready-made image cannot give you, because it would
add two or three gigabytes to a download everybody else pays for. So it means
building your own copy: get the source (green **Code** button, then **Download
ZIP**), put `SEMANTIC=true` in your `.env`, and from the unzipped folder run
`docker compose up -d --build`. Expect a long first build, and a first start that
downloads a small language model (about 470 MB). It is kept in the Docker volume
with your conversations, so rebuilding or updating does not download it again.

Already running the ready-made image? Build where it runs: run
`docker compose down` in the folder that holds your `docker-compose.yml` and
`.env`, rename that folder, unzip the source in its place under the same name,
copy your `.env` into it and go on as above. Keep the folder's name: Docker
stores your conversations under it.

**Cards from elsewhere.** Evermind reads and writes the standard Character Card
V2 format, the JSON and PNG files used across the roleplay community. Thousands
of existing cards work; use **Import** on the Discover page.

---

## If something goes wrong

The interface shows its messages in the language you chose, and they are quoted
here in English. The ones about ports come from the program that starts Evermind,
which writes in English, but the reason your system gives for refusing a port is
in its own words and language. Whatever goes wrong on the server is also written
to `evermind.log` in the data folder (see **Where your things are kept**): send
that file along when you report a problem.

| What you see | What it usually means |
|---|---|
| "Evermind cannot reach the AI's server at http://localhost:1234/v1" | Your AI is not running. Go back to LM Studio and check the server is started. If it is, the address may be wrong: change it on the AI's page, under **Advanced**, **Service**, **Edit**. On Docker, check you used `host.docker.internal` instead of `localhost`, and on Linux read **One thing to remember with Docker**, in Step 2. |
| "No AI is set up" | Step 3 has not been done, or no AI was added. |
| Replies are cut off mid-sentence | The **Reply ceiling** of the AI is too low. Open it in **Settings**, **My AIs**, and under **Advanced** choose **Set by Evermind**. |
| The character forgets things, or repeats itself | The **Reading capacity** of the AI is probably set higher than your AI really offers. Open it in **Settings**, **My AIs**, and under **Advanced** choose **Follow the server**. Then tap the way to play under the typing area: its first line says how many messages the AI rereads, and whether that is all that was asked. Choose another way there, or **Adjust for this conversation**. |
| Replies are very slow | Normal for a large model on a modest machine. Try a smaller one, or an online service. |
| "The model returned an empty reply" | Try again. If every reply comes back empty, that model's chat template does not work for roleplay here, whatever you write: pick another model. |
| `docker compose` complains about `env_file`, a variable that "contains whitespaces", "invalid utf8", "Invalid template" or "unexpected character" | Write that line of `.env` as `NAME=value`, with no `export` and no spaces around `=`, and save the file as UTF-8 (Windows PowerShell 5.1 writes UTF-16 with `>`). A value holding `${` with no `}` after it cannot be used with Docker: pick another. Otherwise your Docker is older than November 2024: update it; on Debian or Ubuntu, install Docker from Docker's own packages rather than the distribution's. |
| PowerShell says the script "cannot be loaded" (in your system's language) | Windows runs no script unless it is told to. Start Evermind with the command Step 2 gives, the one that begins with `powershell -ExecutionPolicy Bypass`. |
| "Port 3000 is already in use", or Docker says the port is already allocated | Something else on your computer already uses that port, and often it is Evermind itself, still running. Stop it first. Otherwise set `PORT` to a free one, `3001` for instance, in your `.env` (see **Using a different port** under Optional extras). |
| "error while attempting to bind on address", then your system's reason | Your system keeps that port for itself: Linux and macOS reserve the ones below 1024, and Windows holds back a few others. Set `PORT` to a number above 1024, `3001` for instance, in your `.env` (see **Using a different port** under Optional extras). |
| Your phone cannot reach it | On Docker, check `BIND=0.0.0.0` is in your `.env` and that you ran `docker compose up -d` again afterwards; the default keeps Evermind on your computer alone. Both devices must be on the same Wi-Fi, and on Windows the firewall must allow the port. Started from the source, Evermind prints the exact command each time it starts on the network. With Docker, run it yourself once, in an administrator PowerShell, with your port if it is not 3000: `New-NetFirewallRule -DisplayName 'Evermind (3000)' -Direction Inbound -Protocol TCP -LocalPort 3000 -Action Allow`. If Windows once asked whether to let Python, or Docker, accept connections and got Cancel, the rules it made to block that program win over the command: delete them in `wf.msc`, under Inbound Rules. |
| "Without a password, Evermind does not answer to this name" | You opened Evermind by a name, such as the computer's own or `nas.local`, and no password is set. Open it by its address (`http://192.168.1.42:3000`) or by `localhost`, or set a password: with one, any name is accepted. With Docker, after changing `.env`, run `docker compose up -d` again (`docker compose restart` keeps the settings the container started with); otherwise start Evermind again. |
| "Evermind refused this request because it seems to come from another address" | Evermind turns away changes that a page from another website sends. If you reach it through a reverse proxy, the proxy has to pass the browser's original `Host` header on unchanged. [docs/DEVELOPING.md](docs/DEVELOPING.md#serving-under-a-path-prefix) has an example. |
| A password page appears | Only happens once you set `EVERMIND_GATE_PASSWORD` in your `.env`. Each device is asked once, then stays signed in until it is signed out. Clear that line and start Evermind again to remove the page (with Docker, `docker compose up -d`). |
| You changed the password and every device asks for it again | That is on purpose: changing or removing the password signs every device out. |

---

## Where your things are kept

Everything you create, including characters, conversations, personas and API
keys, stays on your own machine, in the `data` folder next to the app (or in a
Docker volume if you used Docker). Nothing you write is sent anywhere except to
the AI service you chose yourself. If you run the AI locally too, nothing you
write leaves your computer at all.

One thing does go out, two with semantic memory. Each time you open Settings,
your browser asks GitHub whether a newer release exists, so that you hear about
fixes without having to go and look. It asks for the latest release number, with
no cookie and nothing you wrote. GitHub sees what any website sees of a browser
that asks it something: your internet address, the browser's name and languages,
and the address you opened Evermind at. The checkbox under **About** in Settings
turns it off, and the button beside it still asks when you press it. Semantic
memory, if you set it up (see **Optional extras**), downloads its model from
huggingface.co on its first start, and every later start loads it from your disk
and asks nothing. Nothing else goes out on its own.

To back it up, stop Evermind and copy that folder. To start fresh, delete it.

That folder also holds `evermind.log`, and `evermind.log.1` once the first one
passes 1 MB: the warnings and errors Evermind writes in its terminal, each with
its date and time, such as an AI that could not be reached or answered nothing.
It is the file to send with a bug report. You can delete it at any time; nothing
else depends on it. With Docker, `docker compose cp evermind:/data/evermind.log .`
copies it out of the volume.

Once you have imported what you had in the browser edition, the folder also holds
`evermind.before-import.db`: your database as it was when you confirmed the last
import, without the images. It takes as much room as the database, and holds your
stories and API keys as they were. Nothing needs it: delete it whenever you like.
[docs/UPGRADING.md](docs/UPGRADING.md#from-313x-to-3140) says how to undo that
import with it. While an import is under way, its files are in a folder
named `imports`, which empties itself.

With Docker there is no such folder of yours: the volume holds it all. To back it
up, run this from the folder that holds your `docker-compose.yml`. It stops
Evermind, copies the volume into a new folder beside it,
`evermind-backup-2026-11-08` here, and starts Evermind again. Give each backup a
name no folder has yet, such as that day's date: given a folder that already
exists, Docker puts the copy inside it, in a folder named `data`, among the older
backup's files.

```bash
docker compose stop
docker compose cp evermind:/data evermind-backup-2026-11-08
docker compose up -d
```

To put a backup back, copy what its folder holds into the volume while Evermind is
stopped. Everything written since that backup is lost. From the same folder, with
your backup's name:

```bash
docker compose stop
docker compose run --rm --no-deps --entrypoint sh evermind -c 'rm -f /data/evermind.db-wal /data/evermind.db-shm'
docker compose cp evermind-backup-2026-11-08/. evermind:/data
docker compose up -d
```

The second line deletes `evermind.db-wal` and `evermind.db-shm`, which belong to
the database being replaced, as **Going back after an update** does. The `/.`
after the backup's name copies what the folder holds, not the folder itself.

To start fresh, `docker compose down -v` deletes the volume and everything in it,
for good, and `docker compose up -d` then starts an empty Evermind.

## Updating

When a new release is out, Settings says so under **About**, with the command that
updates your installation, or a link back here if you run a downloaded ZIP without
Docker or an image you built yourself. Read the release's notes first, behind
**What changed**: a release can ask for a step before the command. 3.0.2 asked
everyone on Docker to download `docker-compose.yml` again.
[docs/UPGRADING.md](docs/UPGRADING.md) keeps those steps, release by release.

With Docker, from the folder that holds your `docker-compose.yml`:

```bash
docker compose up -d --pull always
```

The command keeps the `docker-compose.yml` you have. When the notes ask for a new
one, download
**[docker-compose.yml](https://github.com/Phobetore/Evermind/releases/latest/download/docker-compose.yml)**
again first and put it over the old one. Your `.env` stays as it is, but if it
pins a version, with a line such as `EVERMIND_VERSION=3.0.2`, the command keeps
that version: delete the line first.

If you built the image yourself, for semantic memory, that command would replace
it with the published image, which has none. Bring the folder you built from up
to date instead (`git pull` in a clone; for a ZIP, rename the old folder, unzip
the new one in its place under the same name and copy your `.env` into it), then
run `docker compose up -d --build` from it. Keep the folder's name: Docker stores
your conversations under it.

From the source, stop Evermind (Ctrl+C in the window it runs in). If you cloned
the project, one line gets the new version and starts it:

```bash
# Windows
git pull; powershell -ExecutionPolicy Bypass -File .\scripts\prod.ps1

# macOS and Linux
git pull && ./scripts/prod.sh
```

Add `-Lan` (or `--lan`) at the end if you start it that way.

If you downloaded a ZIP, unzip the new one, copy the `data` folder and your `.env`
from the old folder into it, and start it from there as in Step 2.

### Going back after an update

An update is applied whole or not at all. If one
fails to start, it has changed nothing in your database: put back the version you
had.

If it started, `evermind.before-<version>.db` holds the database as it was before
that version, `evermind.before-3.0.2.db` for 3.0.2. It exists only if that update
changed the database; if there is none, just put back the version you had. In this
order: stop Evermind; replace `evermind.db` in the data folder with the copy, and
delete `evermind.db-wal` and `evermind.db-shm` there if they exist; put back the
version you had; start Evermind. With Docker the data is in a volume: stop
Evermind with `docker compose down`, put the version you had in your `.env` (such
as `EVERMIND_VERSION=3.0.2`), and list the copies:

```bash
docker compose run --rm --no-deps --entrypoint ls evermind -lt /data
```

then run this, with `NAME` the file name you chose:

```bash
docker compose run --rm --no-deps --entrypoint sh evermind -c 'cd /data && cp NAME evermind.db && rm -f evermind.db-wal evermind.db-shm'
```

Then start Evermind with `docker compose up -d`.

Everything written since the update is lost. Once the new version works, delete
the copy: it holds your stories and API keys as they were. With Docker, `NAME`
being its name in the list above:

```bash
docker compose run --rm --no-deps --entrypoint rm evermind /data/NAME
```
