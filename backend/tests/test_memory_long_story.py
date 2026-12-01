"""A long story told again: ninety-six exchanges in French between Élise and the photographer
Thomas, of which the twenty turns below carry their own words and the others stand in for theirs,
with the facts a model wrote of them, each at the turn it tells of, a pass every six exchanges.
What a Condense, a branch, a cut, a summary put right by hand, a fact forgotten and the facts a
turn is sent make of it."""

import json
import re
from typing import ClassVar

import pytest

from app.providers.base import ProviderEvent

from .conftest import send, setup_conversation
from .test_memory_rewind import branch_at, remove_from

# Exchange n is the player's line at turn 2n - 1 and the reply at turn 2n: what each said.
SAID = {
    2: (("Je m'appelle Élise. Élise Vautrin. Je suis venue pour le portrait mais... à vrai dire "
         "c'est pas seulement pour ça."),
        ("*Il reste un instant immobile, la lanterne levée.* Bon. Alors nous ne descendrons pas "
         "encore.")),
    8: (("*je me penche trop vite sur la plaque, mon coude heurte une autre plaque posée au bord de "
         "la table, elle tombe et se brise, et je me coupe la paume gauche en voulant ramasser les "
         "morceaux* Aïe— pardon, pardon, je suis désolée !"),
        "*Il se fige une seconde entière, puis il se détourne de vous sans un mot.*"),
    13: (("*je fouille mon porte-monnaie, j'en sors trois sous et un bouton* ...J'ai pas douze "
          "francs. Je les aurai samedi, quand Madame Roux me paiera les robes."),
         "*Il prend le bouton entre pouce et index et le tourne vers la lanterne.*"),
    14: (("*je détache le médaillon d'argent de mon cou et le pose dans sa main* Gardez ça en "
          "attendant. C'était à ma mère."),
         "*Les doigts se referment sur le médaillon, le palpent une seconde.*"),
    18: ("Dimanche, dix heures, à l'entrée de l'avenue Rachel. Vous le jurez ?",
         "*Il ouvre le registre à la page du 4 novembre.* Je le jure, et je l'écris."),
    21: (("*Dimanche matin. Je l'attends à l'entrée de l'avenue Rachel, sous la pluie fine, avec un "
          "panier* Vous êtes venu. J'étais pas sûre."),
         "*Il pose le trépied sur le pavé mouillé.*"),
    37: (("Je vous ai menti. Je m'appelle pas Vautrin. Vautrin c'était le nom de mon mari. Je suis "
          "née Fournier. Élise Fournier."),
         "*Il ne dit rien pendant un moment, puis il ouvre le registre.*"),
    47: (("*je lis à voix haute en tremblant* « Élise, je suis vivant. Je suis à Bruxelles, rue "
          "Haute, chez un relieur. » ...Il est vivant."),
         "*Il ne dit rien tout de suite. Il vous laisse la phrase dans la pièce.*"),
    55: (("*Deux semaines plus tard. Le train de Bruxelles entre en gare du Midi* On y est. J'ai "
          "jamais quitté Paris de ma vie."),
         "*Il pose la valise entre ses pieds.*"),
    64: ("Et le premier soir, chez toi, tu m'as rien juré ? Vraiment rien ? Réfléchis.",
         "*Il marche sans se retourner.* Le premier soir, je ne vous ai rien juré."),
}

ARRIVAL = ("Élise Vautrin est venue pour son portrait mais surtout pour retrouver son frère Lucien, "
           "disparu en janvier.")
# What the pass that read her confession made of it.
BORN = ("Élise, née Fournier et veuve Vautrin, est venue pour son portrait mais surtout pour "
        "retrouver son frère Lucien, disparu en janvier.")
BUTTON = ("Élise n'a pu offrir que trois sous et un bouton, faute des douze francs ; elle paiera "
          "samedi quand Madame Roux la paiera.")
PLEDGE = ("Élise a donné à Thomas le médaillon d'argent de sa mère comme gage ; Thomas l'a "
          "enfermé dans le tiroir du registre.")
OATH = ("Thomas a juré d'être dimanche 11 novembre à dix heures à l'entrée de l'avenue Rachel, "
        "cimetière de Montmartre, pour photographier la sépulture.")
DENIAL = ("Thomas n'a jamais juré de serment le premier soir à l'atelier : il a seulement dit "
          "qu'il ne retouchait pas les morts.")

# What the pass that read up to each turn wrote: three or four facts, each with the turn it
# tells of.
FACTS = {
    12: [(ARRIVAL, 4),
         (("Élise a montré à Thomas une photographie cornée de Lucien, dont le coin supérieur a été "
           "coupé au couteau."), 6),
         (("Depuis mars, onze plaques de Thomas portent une silhouette qui n'était pas dans la "
           "chambre noire."), 10)],
    24: [(("Élise a cassé la plaque numéro deux et s'est coupé la paume gauche en ramassant les "
           "morceaux."), 16),
         (("Thomas a extrait un éclat de verre de la paume d'Élise avec des brucelles et l'a "
           "bandée."), 20),
         ("Le père d'Élise était tailleur ; le père de Thomas était pasteur.", 22)],
    36: [(BUTTON, 26), (PLEDGE, 28), (OATH, 36)],
    # One told of a turn before 41, among the others of after: a cut at 41 falls inside the pass.
    48: [("Thomas a promis d'apporter au cimetière son trépied et deux plaques vierges.", 40),
         ("Élise a apporté du pain et du fromage pour la journée au cimetière.", 42),
         ("La tombe sans nom est derrière le grand saule du cimetière de Montmartre.", 46),
         (("Thomas a demandé à Élise la permission de tirer une reproduction de la photographie "
           "de Lucien."), 48)],
    60: [("Thomas a photographié la fosse sans nom en deux plaques.", 50),
         (("Enfant, Lucien venait jouer au cimetière avec Élise et disait que les morts "
           "écoutaient."), 54),
         ("Thomas a une sœur, Margaret, mariée à un maître d'école d'Ipswich.", 58)],
    72: [("Le commis du bureau du conservateur s'appelle Legrand.", 62),
         ("Élise a donné à Thomas son adresse : 54, rue Lepic, troisième étage.", 64),
         ("Le fossoyeur Arsène Vasseur n'a pas été vu à son poste depuis trois jours.", 68)],
    84: [(("Élise a avoué que Vautrin est le nom de son mari mort et qu'elle est née Fournier, "
           "Élise Fournier."), 74),
         ("Élise a donné le nom de naissance de son frère : Lucien Fournier.", 76),
         ("Élise a remis à Thomas douze francs en pièces, payés par Madame Roux.", 82)],
    96: [("Thomas a fait le café à l'atelier avec une lampe à esprit-de-vin.", 90),
         ("Le petit Jules a remis à Élise une lettre adressée à « mademoiselle Fournier ».", 92),
         (("La lettre porte : « Élise, je suis vivant. Je suis à Bruxelles, rue Haute, chez un "
           "relieur. »"), 94)],
    108: [("Élise a refusé de brûler la lettre signée « L ».", 100),
          ("Un homme en chapeau mou est venu chez la rempailleuse à sept heures du soir.", 104),
          ("Il a commencé à neiger à Paris le soir du 13 novembre.", 106)],
    120: [("Thomas et Élise sont arrivés ensemble à Bruxelles, gare du Midi.", 110),
          (("Chez le doreur Moens, au 61 rue Haute, un ouvrier parisien se disant Claude a "
            "travaillé six semaines."), 114),
          ("Thomas est entré seul au commissariat des Marolles, à Bruxelles.", 120)],
    # The reply where Thomas denies the oath, read as the model read it then.
    132: [(DENIAL, 128),
          ("Élise a froid et faim pendant la marche jusqu'à la rue de l'Étuve.", 130),
          ("Thomas et Élise ont mangé une soupe à l'auberge.", 132)],
}
TURN_OF = {text: turn for facts in FACTS.values() for text, turn in facts}


class Story:
    """The model that plays the story: the reply each exchange had, and the prompt of each."""

    reply, system = "", ""

    def __init__(self, connection):
        pass

    async def stream_chat(self, payload):
        Story.system = payload.system
        yield ProviderEvent(type="delta", text=Story.reply)
        yield ProviderEvent(type="done")


class Memory:
    """The model of the memory: a pass writes what ``answer`` says, and corrects each fact of
    ``corrects`` it is given, by its label; Condense merges the facts it is given, each pass's
    into one where it is given them by pass, three by three in the order given where it is given
    them in one list."""

    answer: ClassVar[dict] = {}
    corrects: ClassVar[dict] = {}

    def __init__(self, connection):
        pass

    async def stream_chat(self, payload):
        text = payload.messages[0]["content"]
        if text.startswith("FACTS TO CONSOLIDATE"):
            parts = re.split(r"^GROUP (\d+) \(turns \d+–\d+\):$", text, flags=re.MULTILINE)[1:]
            if parts:
                said = {"groups": [
                    {"group": int(number), "facts": [" ".join(re.findall(
                        r"^F\d+ t\d+: (.*)$", lines, re.MULTILINE))]}
                    for number, lines in zip(parts[::2], parts[1::2], strict=True)]}
            else:
                facts = re.findall(r"^- (.*)$", text, re.MULTILINE)
                said = {"facts": [" ".join(facts[i:i + 3]) for i in range(0, len(facts), 3)]}
        else:
            lines = {content: label for label, content in re.findall(
                r"^(F\d+) t\d+: (.*)$", text, re.MULTILINE)}
            said = {**Memory.answer, "facts": [*Memory.answer.get("facts", []), *(
                {"replaces": lines[old], "content": new}
                for old, new in Memory.corrects.items() if old in lines)]}
        yield ProviderEvent(type="delta", text=json.dumps(said, ensure_ascii=False))
        yield ProviderEvent(type="done")


@pytest.fixture()
def models(monkeypatch):
    Memory.answer, Memory.corrects = {}, {}
    monkeypatch.setattr("app.services.chat_service.get_provider", Story)
    monkeypatch.setattr("app.services.memory_service.get_provider", Memory)
    monkeypatch.setattr("app.services.memory_service.schedule_if_due", lambda convo_id: None)


async def a_story(client):
    await client.put("/api/settings", json={"auto_memory": False})
    # The way the story was played: a reply reads the 24 newest messages.
    assert (await client.put("/api/ways/balanced", json={"history_limit": 24})).status_code == 200
    return (await setup_conversation(client))["id"]


async def exchange(client, convo_id, n):
    said, Story.reply = SAID.get(n, (f"Échange {n}.", f"Réponse {n}."))
    await send(client, convo_id, content=said)


async def play(client, convo_id, first, last, summaries=None, passes=FACTS):
    """Exchanges ``first`` to ``last``, and after each that ends a pass's turns, that pass."""
    for n in range(first, last + 1):
        await exchange(client, convo_id, n)
        if 2 * n in passes:
            Memory.answer = {"facts": [{"content": text, "turn": turn}
                                       for text, turn in passes[2 * n]],
                             "summary": (summaries or {}).get(2 * n, f"Jusqu'au tour {2 * n}.")}
            resp = await client.post(f"/api/conversations/{convo_id}/memories/extract")
            assert resp.status_code == 200, resp.text


async def facts_of(client, convo_id):
    return [f["content"] for f in
            (await client.get(f"/api/conversations/{convo_id}/memories")).json()]


def told_of(content):
    """The turns of the facts written that a fact says, merged or not."""
    return {turn for text, turn in TURN_OF.items() if text in content}


async def condensed_at_120(client):
    convo_id = await a_story(client)
    await play(client, convo_id, 1, 60)
    resp = await client.post(f"/api/conversations/{convo_id}/memories/consolidate")
    assert resp.status_code == 200, resp.text
    return convo_id


async def test_a_branch_at_60_after_condense_knows_nothing_of_brussels(client, models):
    convo_id = await condensed_at_120(client)

    branch = await branch_at(client, convo_id, 60)

    facts = await facts_of(client, branch["id"])
    assert facts
    for fact in facts:
        assert max(told_of(fact)) <= 60, fact
        assert not re.search(r"Bruxelles|Fournier|vivant", fact), fact


async def test_a_cut_at_41_after_condense_takes_the_facts_of_the_turns_it_removes(client, models):
    convo_id = await condensed_at_120(client)

    await remove_from(client, convo_id, 41)

    facts = await facts_of(client, convo_id)
    assert OATH in " ".join(facts)
    for fact in facts:
        assert max(told_of(fact)) <= 40, fact
    # The merge of the pass the cut falls in was at its newest turn: it goes, the promise of
    # turn 40 with it, for the next pass to read again.
    assert "trépied" not in " ".join(facts)


async def test_a_summary_put_right_by_hand_stays_whole_at_its_start_after_two_passes(
        client, models):
    convo_id = await a_story(client)
    await play(client, convo_id, 1, 12)
    typed = "Élise est née Fournier ; Vautrin est le nom de son mari, mort il y a deux ans."
    saved = await client.patch(f"/api/conversations/{convo_id}", json={"summary": typed})
    assert saved.status_code == 200, saved.text

    await play(client, convo_id, 13, 24, summaries={
        36: "Élise a laissé en gage le médaillon de sa mère.",
        48: "Au cimetière, la tombe sans nom est derrière le grand saule."})

    summary = (await client.get(f"/api/conversations/{convo_id}")).json()["summary"]
    assert summary.startswith(typed + "\n\n"), summary
    assert "médaillon" in summary and "grand saule" in summary


async def test_a_fact_from_the_start_of_a_pass_is_sent_once_its_turn_leaves_the_messages_read(
        client, models):
    convo_id = await a_story(client)
    await play(client, convo_id, 1, 25)
    # The reply of exchange 25 reads turns 26 to 49: the button, of turn 26, is still among them.
    assert BUTTON not in Story.system

    await exchange(client, convo_id, 26)

    # Turn 26 has left the messages the reply reads, the pledge of turn 28 and the oath have not.
    assert BUTTON in Story.system
    assert PLEDGE not in Story.system and OATH not in Story.system


async def test_a_fact_a_pass_corrects_is_as_it_was_on_a_branch_before_that_pass(client, models):
    convo_id = await a_story(client)
    await play(client, convo_id, 1, 41)
    Memory.corrects = {ARRIVAL: BORN}

    # The pass that reads her confession puts right what she said of herself at turn 4.
    await play(client, convo_id, 42, 42)

    facts = await facts_of(client, convo_id)
    assert BORN in facts and ARRIVAL not in facts
    branch = await branch_at(client, convo_id, 82)
    facts = await facts_of(client, branch["id"])
    assert ARRIVAL in facts and BORN not in facts
    assert BORN in await facts_of(client, convo_id)


async def test_a_fact_forgotten_by_hand_is_not_written_again_and_given_back_is_sent(
        client, models):
    convo_id = await a_story(client)
    await play(client, convo_id, 1, 66)
    facts = (await client.get(f"/api/conversations/{convo_id}/memories")).json()
    denial = next(f for f in facts if f["content"] == DENIAL)
    assert (await client.delete(f"/api/memories/{denial['id']}")).status_code == 204
    # A reply written again said it once more, and the next passes wrote it again.
    passes = {**FACTS, 144: [(DENIAL, 134),
                             ("Élise a pleuré et ri en même temps en revoyant Lucien.", 138)],
              156: [(DENIAL, 146)]}

    await play(client, convo_id, 67, 77, passes=passes)

    facts = await facts_of(client, convo_id)
    assert DENIAL not in facts
    assert OATH in facts
    # Turn 128 has left the messages the reply reads: only being forgotten kept it out.
    assert DENIAL not in Story.system

    restored = await client.post(f"/api/memories/{denial['id']}/restore")
    assert restored.status_code == 200, restored.text
    await play(client, convo_id, 78, 78, passes=passes)

    assert DENIAL in Story.system
    facts = (await client.get(f"/api/conversations/{convo_id}/memories")).json()
    assert [f["id"] for f in facts if f["content"] == DENIAL] == [denial["id"]]
