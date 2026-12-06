<div align="center">

# Evermind

### Immersive AI roleplay, on your own machine.

**Your characters. Your model. Your rules.**

[**Get started**](INSTALL.md) &nbsp;·&nbsp; [A look around](#a-look-around) &nbsp;·&nbsp; [What makes it different](#what-makes-it-different) &nbsp;·&nbsp; [Licence](LICENSE)

<a href="https://github.com/Phobetore/Evermind/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Phobetore/Evermind/ci.yml?branch=main&label=tests&style=flat-square&labelColor=1f1a29" alt="Tests"></a>
<a href="https://github.com/Phobetore/Evermind/pkgs/container/evermind"><img src="https://img.shields.io/badge/docker-ghcr.io-2496ed?style=flat-square&labelColor=1f1a29" alt="Docker image"></a>
<a href="LICENSE"><img src="https://img.shields.io/badge/licence-AGPL--3.0-2496ed?style=flat-square&labelColor=1f1a29" alt="Licence AGPL-3.0"></a>

</div>

<br>

<img src="docs/demo.gif" alt="Opening a character and sending the first message, with the reply arriving word by word" width="100%">

<div align="center">
<sub>Recorded as it happened with Evermind 3.9, against DeepSeek V4.1 Flash through OpenRouter. Nothing sped up.</sub>
</div>

<br>

Evermind is for writing stories with characters that answer back properly. You
pick someone to talk to, or a world to walk into, and it takes it from there.
Nobody else charges you or counts what you use, and nobody vets what you write.
If anything costs money, it is the AI service you chose, and Evermind shows you
what it comes to. None of it sits on anyone else's server.

I built it because the hosted platforms kept deciding what my characters were
allowed to say, and because every one of them eventually forgot what the story
had already established. The rest of this grew out of trying to fix those two
things properly.

It is free and open source, and it stays yours.

<br>

---

<br>

## What makes it different

<table>
<tr>
<td width="33%" valign="top">

### You choose the mind

Evermind ships without an AI inside it. You plug in whichever one you like,
either a model running on your own computer or an online service you already pay
for. Swap models whenever you feel like it and the story carries over.

</td>
<td width="33%" valign="top">

### Nobody writes your rules

There is no content policy, no moderation layer and no ethical filter sitting
between you and the model. Nothing gets censored or softened on your behalf. The
only limits anywhere in the system are the ones you set yourself, plus whatever
your chosen model happens to bring with it.

</td>
<td width="33%" valign="top">

### It stays on your machine

Your characters, conversations and API keys all sit in one folder on your own
computer. Run the model locally as well and nothing you write ever leaves the
machine at all.

</td>
</tr>
</table>

<br>

---

<br>

## It actually remembers

Most roleplay tools forget. Two or three hundred messages in, the character
starts contradicting itself, forgiving things it has no reason to forgive, and
recycling its own phrasing back at you.

Evermind keeps a running memory of the story instead. While you play, it writes
down what actually happened: the promise made in chapter two, the wound that
never properly healed, who stopped trusting whom and why. A summary of the story
and as many of those facts as fit go back to the model with every reply, so a
character will not quietly forget the worst thing you ever did to it.

None of it is hidden from you either. That panel on the right is the memory
itself. You can rewrite the summary, pin the facts that must never be dropped,
throw out the rest, or add your own.

<img src="docs/screenshots/04-memory.png" alt="A conversation with the memory panel open" width="100%">

<br>

> Characters here are not built to please you. Offer a flower after a betrayal
> and it lands as exactly that: a flower, after a betrayal. Trust takes a long
> time to rebuild, and a character will hold a position you would much rather it
> dropped.

<br>

---

<br>

## Ready the moment you install it

Six characters and worlds come with Evermind, written for it rather than borrowed
from anywhere. Install one and it belongs to you, to edit or break as you please.

<img src="docs/screenshots/02-library.png" alt="The starter library" width="100%">

There is a seer whose readings are always true and cost her one of her own
memories every time. A violinist who will take payment but not pity. A
photographer in 1877 who debunks spirit photographs for a living, until his own
plates start disagreeing with him. A ship's mind that has been alone for two
hundred years and has had rather too much time to think about it. Then two worlds
instead of people: a village that has to get its dead into the ground before the
bell stops ringing, and nineteen survivors on the Arctic ice choosing between two
plans that will each kill somebody.

<br>

---

<br>

## Or write your own

Fill in as much or as little as you want. If you would rather not stare at a
blank form, describe the character in a sentence and let your own model draft the
card for you to correct.

<img src="docs/screenshots/05-create.png" alt="Creating a new character card" width="100%">

Cards use the standard Character Card V2 format, so the thousands already shared
around the community work here, and anything you build can be taken elsewhere.

<br>

---

<br>

## A look around

<table>
<tr>
<td width="60%" valign="top">
<img src="docs/screenshots/03-chat.png" alt="A conversation in progress" width="100%">
<p align="center"><sub>Written like prose, streamed as it comes</sub></p>
</td>
<td width="40%" valign="top" align="center">
<img src="docs/screenshots/06-mobile.png" alt="Evermind on a phone" width="62%">
<p align="center"><sub>And from the sofa, on your phone</sub></p>
</td>
</tr>
</table>

How much of the story the AI rereads, and how long it answers, is a way to play.
You pick one for each conversation, and before you do, Evermind shows what each
would send the AI and, on a paid one, what a hundred messages would cost.

If your AI is a paid one, the Spending page adds up what every call cost. Once
the service has told Evermind what a few replies really cost, as OpenRouter
does, the estimates follow that rather than the price it lists.

Other things you get along the way. Swipe for a different take on the latest
reply, or branch the story at any message and keep both versions running. Rewind
and rewrite anything you like. When you have no idea what your own character
would say, the app will draft the line for you to edit. Lorebook entries stay out
of the way until something in the scene mentions them. The interface is in
English, French, German and Spanish.

<br>

---

<br>

<div align="center">

## Get started

About twenty minutes, and no coding involved.

### [Read the installation guide](INSTALL.md)

<sub>Windows, macOS and Linux &nbsp;·&nbsp; run the AI locally or plug in a service &nbsp;·&nbsp; Docker or plain scripts</sub>

</div>

<br>

---

<br>

## What is coming

Group scenes with more than one character in them. A proper relationship model,
so that trust and resentment carry weight of their own. Generated portraits and
voice, eventually. Possibly somewhere to share cards, if people turn out to want
one.

Contributions are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) covers how to get
a change accepted and the few things this project declines on principle;
[docs/DEVELOPING.md](docs/DEVELOPING.md) is the technical tour. Questions about
setting it up belong in
[Discussions](https://github.com/Phobetore/Evermind/discussions).

And if Evermind turns out to be useful to you, starring it is the thing that
puts it in front of the next person looking for something like this.

<br>

## Licence

[AGPL-3.0-or-later](LICENSE). Host it, modify it and redistribute it freely. Any
modified version you distribute, or expose as a network service, has to stay open
source under the same licence.

<br>

<div align="center">
<sub>Evermind does not decide what you are allowed to write. That was rather the point of building it.</sub>
</div>
