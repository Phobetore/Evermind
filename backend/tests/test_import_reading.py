"""An export read where it arrives (docs/EXPORT-FORMAT.md): its parts in any order, line after line,
and every way a file can be wrong told by one of six names, never by what it holds."""

import asyncio
import base64
import contextlib
import gc
import gzip
import hashlib
import io
import json
import os
import random
import re
import threading
import time
import traceback
import tracemalloc
import zlib
from itertools import count, pairwise
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.errors import AppError, error_body
from app.models import export_format as ex
from app.services import importer

SAMPLE = [path.read_bytes() for path in sorted(
    (Path(__file__).parent / "exports").glob("v1-every-field-*.evermind"))]
PARTS = [part.decode("utf-8").split("\n")[:-1] for part in SAMPLE]
LINES = [json.loads(line) for part in PARTS for line in part[1:-1]]
HEADER = json.loads(PARTS[0][0])

# How many lines the long reading has: 300,000 of them with IMPORT_LINES=300000 (docs/DEVELOPING.md).
MANY = int(os.environ.get("IMPORT_LINES") or 20_000)


@pytest.fixture()
def files(tmp_path):
    """The paths of files that hold what is given, as an import finds them in its folder."""
    numbers = count()

    def put(*held: bytes) -> list[Path]:
        paths = [tmp_path / f"{next(numbers)}.part" for _ in held]
        for path, data in zip(paths, held, strict=True):
            path.write_bytes(data)
        return paths

    return put


def read(paths) -> tuple[importer.ExportReading, list[dict]]:
    """An export read to its end, and the lines it gave, as the file holds them."""
    reading = importer.ExportReading(paths)
    with contextlib.closing(reading.lines()) as lines:
        return reading, [held for _, held in lines]


def refusal(paths) -> dict:
    """What the reading of these files is refused with: its kind, and what its sentence is made of."""
    with pytest.raises(AppError) as refused:
        read(paths)
    body = error_body(refused.value)
    json.dumps(body, ensure_ascii=False).encode("utf-8")  # as a page is sent it
    assert body.pop("error")
    return {"kind": body.pop("kind"), **body.pop("params", {}), **body}


def written(value) -> str:
    """A line as the browser edition writes it."""
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def counted(lines) -> dict[str, int]:
    return {kind: sum(line["kind"] == kind for line in lines) for kind in ex.KINDS}


def part(lines, number: int, last: bool, counts: dict[str, int]) -> bytes:
    """A part that holds these lines, its first and its last made for them."""
    end = {"kind": "end", "part": number, "last": last, "records": len(lines)}
    held = [{**HEADER, "part": number}, *lines, {**end, "counts": counts} if last else end]
    return "".join(written(line) + "\n" for line in held).encode("utf-8")


def whole(lines) -> bytes:
    """An export of one part."""
    return part(lines, 1, True, counted(lines))


def of_kind(kind: str) -> dict:
    return next(line for line in LINES if line["kind"] == kind)


SETTINGS, CHARACTER = of_kind("settings"), of_kind("character")


def in_parts(of: int) -> list[bytes]:
    """The sample in that many parts."""
    size = -(-len(LINES) // of)
    return [part(LINES[n * size:(n + 1) * size], n + 1, n + 1 == of, counted(LINES))
            for n in range(of)]


# --- What is read.


def test_the_sample_is_read_line_after_line_in_the_order_of_the_file(files):
    reading = importer.ExportReading(files(*SAMPLE))
    with contextlib.closing(reading.lines()) as lines:
        for (line, held), expected in zip(lines, LINES, strict=True):
            assert held == expected
            assert line == ex.LINE.validate_python(expected)
    assert (reading.header.export, reading.header.store) == (HEADER["export"], HEADER["store"])
    assert reading.counts == counted(LINES)


def test_the_bytes_of_an_image_are_worked_out_once_and_held_no_longer_than_its_line(files, monkeypatch):
    read_out, bytes_of = [], importer.image_bytes
    monkeypatch.setattr(importer, "image_bytes", lambda image: read_out.append(image.id) or bytes_of(image))
    reading = importer.ExportReading(files(*SAMPLE))
    with contextlib.closing(reading.lines()) as lines:
        for line, _ in lines:
            assert (reading.image is not None) == (line.kind == "image")
            if reading.image:
                assert hashlib.sha256(reading.image).hexdigest() == line.id
    assert reading.image is None
    assert read_out == [line["id"] for line in LINES if line["kind"] == "image"]


@pytest.mark.parametrize("order", [(2, 0, 1), (2, 1, 0), (1, 2, 0)])
def test_parts_sent_in_any_order_are_read_in_the_order_of_the_file(files, order):
    # Two facts of one second are told apart by their order alone, and so is a conversation's print.
    parts = in_parts(3)
    _, lines = read(files(*(parts[n] for n in order)))
    assert lines == LINES


def test_a_compressed_part_and_a_plain_one_give_the_same_lines(files):
    assert read(files(*map(gzip.compress, SAMPLE)))[1] == LINES
    assert read(files(SAMPLE[0], gzip.compress(SAMPLE[1])))[1] == LINES


def test_a_line_of_20_mb_is_read(files):
    text = written({"name": "Serana", "description": "The water rises, then falls. é\u2028" * 600_000})
    card = {**CHARACTER["card"], "text": text}
    lines = [SETTINGS, {**CHARACTER, "avatar": None, "card": card}]
    data = whole(lines)
    assert len(data) > 20_000_000
    for held in (data, gzip.compress(data, 1)):
        assert read(files(held))[1] == lines


def test_the_same_file_chosen_twice_is_read_once(files):
    one, two = SAMPLE
    for held in ([one, one, two], [two, one, two, one, two]):
        reading, lines = read(files(*held))
        assert lines == LINES
        assert reading.read == reading.total == sum(map(len, held))


def test_how_far_it_is_is_said_in_bytes_of_the_files(files):
    held = [gzip.compress(data) for data in SAMPLE]
    reading = importer.ExportReading(files(*held))
    assert (reading.read, reading.total) == (0, sum(map(len, held)))
    seen = [reading.read for _ in reading.lines()]
    assert seen == sorted(seen) and 0 < seen[0] < reading.total
    assert reading.read == reading.total


# --- The six refusals.


CARD = json.dumps({"spec": "chara_card_v3", "data": {"name": "Serana"}}).encode()


@pytest.mark.parametrize("held", [
    b"", b"\n", b"\x1f", b"\x89PNG\r\n\x1a\n" + bytes(range(256)) * 20, CARD, CARD + b"\n",
    b"[]\n", b"3\n", b'"evermind-export"\n', b"{}\n", b"Once upon a time", b"a,b\n1,2\n",
    gzip.compress(CARD), gzip.compress(b""), b'{"format":"evermind-backup","version":1}\n',
    gzip.compress(b"a log") + gzip.compress(b"and its rest"), gzip.compress(CARD) + bytes(512),
    b'{"format":["evermind-export"]}\n', "é".encode("latin-1") * 40,
    b"\xff\xfe" + '{"format":"evermind-export"}\n'.encode("utf-16-le"),
], ids=lambda held: repr(held)[:40])
def test_a_file_that_is_no_export(files, held):
    assert refusal(files(held)) == {"kind": "import_not_evermind", "file": 1}
    assert refusal(files(SAMPLE[0], held)) == {"kind": "import_not_evermind", "file": 2}


def test_a_large_file_that_is_no_export_is_not_read_whole(files, monkeypatch):
    monkeypatch.setattr(importer, "HEADER_MAX", 5000)
    held = files(b'{"frames":[' + b"1," * 200_000)
    read_so_far = []
    blocks = importer._blocks
    monkeypatch.setattr(importer, "_blocks", lambda read, size: (
        read_so_far.append(len(block)) or block for block in blocks(read, size)))
    assert refusal(held) == {"kind": "import_not_evermind", "file": 1}
    assert sum(read_so_far) < 10_000


def first_line(**fields) -> bytes:
    """The sample's first part, its first line other."""
    line = {**HEADER, **fields}
    told = json.dumps({k: v for k, v in line.items() if v is not ...}, separators=(",", ":"))
    return told.encode("ascii") + SAMPLE[0][SAMPLE[0].index(b"\n"):]


@pytest.mark.parametrize("fields", [
    {"version": 2}, {"version": 2**53 - 1},
    {"version": 7, "part": "three", "edition": "home", "mood": "calm"},
    {"version": 2, "export": ..., "store": ..., "part": ...},
])
def test_a_later_version_is_told_before_anything_else_of_its_first_line(files, fields):
    later = first_line(**fields)
    told = {"kind": "import_newer", "version": fields["version"]}
    for held in (later, gzip.compress(later), later[:400]):
        assert refusal(files(held)) == {**told, "file": 1}
    assert refusal(files(*SAMPLE, later)) == {**told, "file": 3}


@pytest.mark.parametrize("fields", [
    {"version": "2"}, {"version": 1.0}, {"version": True}, {"version": 0}, {"version": -1},
    {"version": None}, {"version": ...}, {"version": 2**53}, {"version": 10**400}, {"version": [2]},
    {"version": 2.0}, {"version": float("nan")},
    {"part": 0}, {"part": ...}, {"edition": "home"}, {"export": ""}, {"mood": "calm"},
    {"created_at": "yesterday"}, {"store": "\ud83d"},
])
def test_a_first_line_out_of_bounds_is_damage(files, fields):
    assert refusal(files(first_line(**fields), SAMPLE[1])) == {"kind": "import_damaged", "file": 1}


def test_a_first_line_spoiled_is_damage_and_not_another_kind_of_file(files):
    one = SAMPLE[0]
    for held in (one[:60], one[:60] + b"\n", b"\xef\xbb\xbf" + one, one.replace(b',"store"', b';"store"', 1),
                 one.replace(b',"part":1', b',"version":1,"part":1', 1),
                 one[:40] + b" " * importer.HEADER_MAX + b"\n"):
        assert refusal(files(held)) == {"kind": "import_damaged", "file": 1}


def test_the_parts_of_two_exports(files):
    other = SAMPLE[1].replace(b'"export":"id-1"', b'"export":"id-1000"', 1)
    # The first that is not of the export the first one is of.
    assert refusal(files(SAMPLE[0], other)) == {"kind": "import_mixed", "file": 2}
    assert refusal(files(other, *SAMPLE)) == {"kind": "import_mixed", "file": 2}
    assert refusal(files(*SAMPLE, SAMPLE[0], other, other)) == {"kind": "import_mixed", "file": 4}


def test_the_parts_of_one_export_say_the_same_of_it(files):
    for now, then in ((b'"store":"id-2"', b'"store":"id-9"'), (b"T23:00:00", b"T23:00:01")):
        assert now in SAMPLE[1]
        assert refusal(files(SAMPLE[0], SAMPLE[1].replace(now, then, 1))) == {
            "kind": "import_damaged", "file": 2}


@pytest.mark.parametrize(("of", "sent", "missing", "number", "more"), [
    (2, [2], "1", 1, False), (4, [1, 4], "2, 3", 2, False), (5, [2, 5], "1, 3, 4", 3, False),
    (6, [1, 6], "2-5", 4, False), (9, [2, 9], "1, 3-8", 7, False),
    # The last is missing: no part tells how many there were, only that another follows.
    (3, [1], "2", 1, True), (3, [1, 2], "3", 1, True), (4, [1, 3], "2, 4", 2, True),
    (6, [4], "1-3, 5", 4, True), (3, [], "1", 1, True),
])
def test_every_part_known_to_be_missing_is_named(files, of, sent, missing, number, more):
    parts = in_parts(of)
    for order in (sent, sent[::-1]):
        assert refusal(files(*(parts[n - 1] for n in order))) == {
            "kind": "import_parts_missing", "missing": missing, "count": number,
            **({"more": 1} if more else {})}


def test_a_missing_part_is_told_before_anything_is_read(files):
    for sent in ([0], [0, 2]):
        reading = importer.ExportReading(files(*(in_parts(3)[n] for n in sent)))
        with pytest.raises(AppError):
            next(reading.lines())
        assert (reading.read, reading.counts["settings"]) == (0, 0)


def test_a_part_number_as_large_as_they_come_is_no_list_of_them_all(files):
    far = part([], 2**53 - 1, False, {})
    assert refusal(files(SAMPLE[0], far))["missing"] == f"2-{2**53 - 2}, {2**53}"


def test_a_part_missing_is_told_though_the_last_one_cannot_be_read(files):
    one, _, three = in_parts(3)
    # What follows the third is not known: part 2 is missing, and there may be others.
    assert refusal(files(one, three[:-40])) == {
        "kind": "import_parts_missing", "missing": "2", "count": 1, "more": 1}


def test_a_part_cut_at_any_byte_is_cut_short_or_spoiled_in_its_first_line(files):
    one, two = SAMPLE
    header = two.index(b"\n")
    line_ends = [m.start() for m in re.finditer(b"\n", two)]
    at = {n + d for n in line_ends for d in (-1, 0, 1)} | set(range(40, len(two), 211))
    for size in sorted(n for n in at if n < len(two)):
        told = refusal(files(one, two[:size]))
        assert told == ({"kind": "import_part_cut", "part": 2} if size >= header else
                        {"kind": "import_damaged", "file": 2}), size
    # The first part too, which is not the one whose end tells how many there are.
    assert refusal(files(one[:-1], two)) == {"kind": "import_part_cut", "part": 1}


def test_a_compressed_part_cut_at_any_byte_is_never_taken_for_whole(files):
    data = gzip.compress(SAMPLE[1])
    for size in [*range(2, 60), *range(60, len(data), 97), *range(len(data) - 10, len(data))]:
        told = refusal(files(SAMPLE[0], data[:size]))
        # Spoiled as long as its first line is not there, or once its last is and its sum is not.
        assert told in ({"kind": "import_part_cut", "part": 2}, {"kind": "import_damaged", "file": 2},
                        {"kind": "import_damaged", "part": 2}), size
        assert told["kind"] == "import_part_cut" or size < 600 or size >= len(data) - 10, size


# --- Damage.


def other_line(n: int, line: str | bytes) -> bytes:
    """The sample whole in one part, its n-th line another."""
    data = whole(LINES).split(b"\n")
    data[n] = line.encode("utf-8") if isinstance(line, str) else line
    return b"\n".join(data)


DAMAGED = {"kind": "import_damaged", "part": 1}
FACT = 1 + next(n for n, line in enumerate(LINES) if line["kind"] == "fact")
STORY = of_kind("conversation")["title"]


def fact(**fields) -> str:
    return written({**LINES[FACT - 1], **fields})


@pytest.mark.parametrize("line", [
    "", " ", "\r", "\t", "{", "[]", "null", "3", "\x00", "\ufeff" + fact(), fact() + fact(),
    fact() + "\r" + fact(), fact()[:-1], "[" * 100_000, '{"a":' * 100_000, "[" * 900 + "]" * 900,
    b"\xff\xfe\x00", fact(kind="place"), fact(kind=["fact"]), fact(kind={}),
], ids=lambda line: repr(line)[:30])
def test_a_line_that_is_none_of_the_format(files, line):
    assert {k: v for k, v in refusal(files(other_line(FACT, line))).items() if k != "what"} == DAMAGED


@pytest.mark.parametrize("line", [
    fact(content=float("nan")), fact(source_position=float("nan")), fact(source_position=float("inf")),
    fact(source_position=-1), fact(source_position="0"), fact(source_position=10**400), fact(is_pinned=1),
    fact(mood="calm"), fact().replace("Tomas", "Tom\ras"), fact().replace("Tomas", "\\ud83d"),
    fact().encode("utf-8").replace(b"Tomas", b"Tom\xe9s"),
    fact().encode("utf-8").replace(b"Tomas", b"\xed\xa0\xbd"),
    # A key twice: one of the two would be lost with no one told, and no exporter writes it.
    fact()[:-1] + ',"content":"Tomas swims."}', fact()[:-1] + ',"content":"Tomas cannot swim."}',
])
def test_a_fact_out_of_bounds_is_named_by_its_conversation(files, line):
    told = refusal(files(other_line(FACT, line)))
    assert told in ({**DAMAGED, "what": "fact", "name": STORY}, {**DAMAGED, "what": "fact"})


def meta(json_value: str) -> str:
    """A message's line whose `meta` holds this JSON, which a dump of Python would not write."""
    return written({**of_kind("message"), "meta": {"a": 0}}).replace('"a":0', f'"a":{json_value}')


MESSAGE = 1 + LINES.index(of_kind("message"))


@pytest.mark.parametrize("value", [
    "NaN", "[-Infinity]", "1e999", "9" * 5000, '{"b":1,"b":2}', "[" * 5000 + "]" * 5000, '{"b":"\\ud83d"}',
    '{"\\udc00":1}'], ids=lambda value: value[:20])
def test_a_value_no_page_could_read_back_is_damage_wherever_it_is(files, value):
    told = refusal(files(other_line(MESSAGE, meta(value))))
    assert {**told, "name": STORY} == {**DAMAGED, "what": "message", "name": STORY}


def test_what_is_read_of_a_nested_value_can_be_written_again(files):
    """However deep: what passes here would otherwise fail later, in the middle of an import."""
    read_whole = 0
    for depth in (1, 5, 50, *range(100, 1200, 50), 3000):
        paths = files(other_line(MESSAGE, meta("[" * depth + "]" * depth)))
        try:
            _, lines = read(paths)
        except AppError:
            continue
        assert ex.print_of(lines) and json.dumps(lines)
        read_whole += 1
    assert read_whole >= 3


@pytest.mark.parametrize(("kind", "field"), [("persona", "name"), ("character", "name")])
@pytest.mark.parametrize(("name", "told"), [
    (" The  inn\nby the water ", "The inn by the water"), ("x" * 500, "x" * importer.NAME_MAX),
    ("", None), ("She smiles \ud83d", None), (3, None), (["x"], None)], ids=str)
def test_what_cannot_be_read_is_told_by_its_kind_and_its_name(files, kind, field, name, told):
    held = of_kind(kind)
    line = json.dumps({**held, field: name, "created_at": "yesterday"})
    assert refusal(files(other_line(1 + LINES.index(held), line))) == {
        **DAMAGED, "what": kind, **({"name": told} if told else {})}


def test_a_title_no_sentence_can_show_is_not_shown(files):
    story = of_kind("conversation")
    for title, told in (("The\nroad  ", "The road"), ("x" * 500, "x" * importer.NAME_MAX), ("half \ud83d", None), (3, None)):
        line = json.dumps({**story, "title": title, "character": ["gone"]})
        assert refusal(files(other_line(1 + LINES.index(story), line))) == {
            **DAMAGED, "what": "conversation", **({"name": told} if told else {})}


def test_what_is_of_a_conversation_is_told_by_its_title_or_by_whom_it_is_with(files):
    """The browser edition gives a conversation no title when it starts."""
    story, message = of_kind("conversation"), of_kind("message")
    name = next(line["name"] for line in LINES if line.get("id") == story["character"])
    for title, told in (("", {"character": name}), ("  ", {"character": name}), (story["title"], {"name": STORY})):
        lines = [{**line, "title": title} if line is story else line for line in LINES]
        data = whole(lines).split(b"\n")
        for n, what in ((FACT, "fact"), (MESSAGE, "message")):
            held = [*data[:n], written({**lines[n - 1], "created_at": "yesterday"}).encode(), *data[n + 1:]]
            assert refusal(files(b"\n".join(held))) == {**DAMAGED, "what": what, **told}
        n = 1 + LINES.index(story)
        held = [*data[:n], written({**lines[n - 1], "created_at": "yesterday"}).encode(), *data[n + 1:]]
        assert refusal(files(b"\n".join(held))) == {**DAMAGED, "what": "conversation", **told}
    # With neither before it, what it is of is not told.
    lines = [SETTINGS, {**message, "created_at": "yesterday"}]
    assert refusal(files(whole(lines))) == {**DAMAGED, "what": "message"}


def without(kind: str) -> list[dict]:
    return [line for line in LINES if line["kind"] != kind]


def test_what_the_lines_name_of_one_another_is_checked(files):
    twice = [*LINES, LINES[FACT - 1]]
    assert refusal(files(whole(twice))) == {**DAMAGED, "what": "fact", "name": STORY}
    assert refusal(files(whole([*LINES, SETTINGS]))) == {**DAMAGED, "what": "settings"}
    for kind in ("settings", "conversation", "character"):
        assert refusal(files(whole(without(kind)))) == {"kind": "import_damaged"}


def test_the_end_of_a_part_tells_what_came_before_it(files):
    one, two = [part.decode("utf-8").split("\n") for part in SAMPLE]

    def end(lines, **fields) -> bytes:
        return "\n".join([*lines[:-2], written({**json.loads(lines[-2]), **fields}), ""]).encode("utf-8")

    counts = counted(LINES)
    for other in ({"records": len(one) - 4}, {"part": 2}, {"last": True, "counts": counts}):
        assert refusal(files(end(one, **other), SAMPLE[1])) == {"kind": "import_damaged", "part": 1}
    for other in ({"records": 0}, {"part": 1}, {"counts": {**counts, "mood": 1}}):
        assert refusal(files(SAMPLE[0], end(two, **other))) == {"kind": "import_damaged", "part": 2}
    for wrong in ({**counts, "message": counts["message"] + 1}, {**counts, "fact": 0}):
        assert refusal(files(SAMPLE[0], end(two, counts=wrong))) == {"kind": "import_damaged"}


def test_nothing_follows_the_last_line_of_a_part(files):
    data = whole(LINES)
    a_line, its_end = data.split(b"\n")[FACT] + b"\n", data.split(b"\n")[-2] + b"\n"
    for more in (b"\n", b"}", b"\x00", a_line, its_end, data):
        assert refusal(files(data + more)) == DAMAGED
        assert refusal(files(gzip.compress(data + more))) == DAMAGED


def test_two_files_that_are_one_part_and_differ_are_both_named(files):
    """Nothing tells which is the good one, and the part itself is not what is damaged: sending it
    again beside them would change nothing."""
    one, two = SAMPLE
    other = one.replace(b"innkeeper", b"innkeepex", 1)
    for twin in (other, gzip.compress(one), one[:-1], one + b"\n", gzip.compress(one)[:-9]):
        assert refusal(files(one, two, twin)) == {"kind": "import_damaged", "part": 1, "files": "1, 3"}
        assert refusal(files(twin, two, two, one, one)) == {
            "kind": "import_damaged", "part": 1, "files": "1, 4, 5"}
    # A good copy before it hides nothing.
    assert refusal(files(one, two, one, other)) == {
        "kind": "import_damaged", "part": 1, "files": "1, 3, 4"}


def test_a_copy_that_differs_by_its_end_alone_is_seen(files, monkeypatch):
    monkeypatch.setattr(importer, "BLOCK", 1000)
    one, two = SAMPLE
    assert len(one) > 5000
    assert refusal(files(one, two, one[:-3] + b"9" + one[-2:]))["files"] == "1, 3"


def test_a_copy_whose_sum_is_wrong_is_the_one_that_is_damaged(files):
    one, two = map(gzip.compress, SAMPLE)
    wrong = one[:-5] + bytes([one[-5] ^ 1]) + one[-4:]
    assert refusal(files(one, two, wrong)) == {"kind": "import_damaged", "file": 3}


def test_a_compressed_part_is_one_stream_with_its_sum_and_nothing_after(files):
    data = gzip.compress(whole(LINES))
    flipped = bytearray(data)
    flipped[-6] ^= 1  # in the sum of its bytes
    half = len(SAMPLE[0])
    for held in (data + b"\x00", data + b"more", data + gzip.compress(b""), data + data, bytes(flipped),
                 data[:-4] + b"\x00\x00\x00\x00", data[:900] + b"\xff" * 40 + data[940:],
                 gzip.compress(whole(LINES)[:half]) + gzip.compress(whole(LINES)[half:])):
        assert refusal(files(held)) == DAMAGED


def test_what_follows_a_stream_that_ends_where_a_block_does_is_seen(files, monkeypatch):
    data = gzip.compress(whole(LINES))
    monkeypatch.setattr(importer, "BLOCK", len(data))
    assert read(files(data))[1] == LINES
    assert refusal(files(data + b"\x00")) == DAMAGED


def test_the_first_line_of_a_compressed_file_is_believed_once_its_sum_is_right(files):
    """One bit of it changed, and the file would be of another export, of a later version, or of
    another program: none of which is what happened to it."""
    for kind, was, now in (("mixed", b'"id-1"', b'"id-3"'), ("newer", b'"version":1', b'"version":3'),
                           ("not_evermind", b"evermind-export", b"evermind-expert")):
        data = gzip.compress(SAMPLE[1].replace(was, now, 1))
        assert refusal(files(SAMPLE[0], data))["kind"] == f"import_{kind}"
        wrong = data[:-8] + zlib.crc32(SAMPLE[1]).to_bytes(4, "little") + data[-4:]
        assert refusal(files(SAMPLE[0], wrong)) == {"kind": "import_damaged", "file": 2}
        # Whichever of the files it is that cannot be believed.
        assert refusal(files(wrong, SAMPLE[0]))["kind"] == "import_damaged"


def test_the_number_of_a_compressed_part_is_believed_once_its_sum_is_right(files):
    """One bit of it changed, and a part would be missing, or there twice."""
    one, two = SAMPLE
    for number in (b'"part":7', b'"part":1'):
        data = gzip.compress(two.replace(b'"part":2', number, 1))
        wrong = data[:-8] + zlib.crc32(two).to_bytes(4, "little") + data[-4:]
        assert refusal(files(one, data))["kind"] in ("import_parts_missing", "import_damaged")
        assert refusal(files(gzip.compress(one), wrong)) == {"kind": "import_damaged", "file": 2}


def test_a_compressed_file_spoiled_before_its_first_line_is_damaged_whatever_it_was(files):
    data = bytearray(gzip.compress(SAMPLE[0]))
    data[12:40] = b"\xff" * 28
    assert refusal(files(bytes(data))) == {"kind": "import_damaged", "file": 1}


# --- The images.


PIXEL = base64.b64decode(of_kind("image")["data"])


def picture(held: bytes, kind: str = "image/png", **fields) -> dict:
    return {"kind": "image", "id": hashlib.sha256(held).hexdigest(), "type": kind,
            "data": base64.b64encode(held).decode("ascii"), **fields}


def with_picture(image: dict, **named) -> list[dict]:
    return [SETTINGS, image, {**CHARACTER, "avatar": None, **named}]


def test_an_image_is_read_from_its_line():
    for image in (line for line in LINES if line["kind"] == "image"):
        data = importer.image_bytes(ex.LINE.validate_python(image))
        assert hashlib.sha256(data).hexdigest() == image["id"]


PNG = b"\x89PNG\r\n\x1a\n"
ROUND, TWO_SHORT = PNG + b"\x00", PNG + b"\xff\xfe"  # a length of three bytes, and one that is padded
TEXT, PADDED = (base64.b64encode(data).decode("ascii") for data in (ROUND, TWO_SHORT))


@pytest.mark.parametrize("image", [
    picture(PIXEL, id=hashlib.sha256(b"another").hexdigest()), picture(b"GIF89a"), picture(b""),
    picture(PNG, "image/webp"), picture(PNG, "image/jpeg"),
    picture(TWO_SHORT, data=PADDED.rstrip("=")), picture(TWO_SHORT, data=PADDED + "="),
    # The bits past the last byte: read leniently, two texts would be one image.
    picture(TWO_SHORT, data=PADDED.replace("/g==", "/h==")),
    picture(TWO_SHORT, data=PADDED.replace("/", "_")), picture(ROUND, data=TEXT + "\n"),
    picture(ROUND, data=" " + TEXT), picture(ROUND, data=TEXT + "===="),
    picture(ROUND, data=TEXT[:8] + "\n" + TEXT[8:]),
    picture(ROUND, data="é" + TEXT), picture(ROUND, data=f"data:image/png;base64,{TEXT}"),
])
def test_an_image_that_is_not_what_its_line_says(files, image):
    assert refusal(files(whole(with_picture(image)))) == {**DAMAGED, "what": "image"}
    # It is told by what it is the image of, which comes after it and which the person knows.
    assert refusal(files(whole(with_picture(image, avatar=image["id"])))) == {
        **DAMAGED, "what": "character", "name": CHARACTER["name"]}


def test_a_damaged_backdrop_is_told_by_the_conversation_it_is_of(files):
    image, story = picture(b"GIF89a"), {**of_kind("conversation"), "persona": None}
    lines = [SETTINGS, {**CHARACTER, "avatar": None}, image, {**story, "wallpaper": image["id"]}]
    told = {**DAMAGED, "what": "conversation"}
    assert refusal(files(whole(lines))) == {**told, "name": STORY}
    lines[-1]["title"] = ""
    assert refusal(files(whole(lines))) == {**told, "character": CHARACTER["name"]}


def test_a_damaged_image_before_a_line_that_cannot_be_read_either(files):
    image = picture(b"GIF89a")
    data = whole(with_picture(image, avatar=image["id"]))
    cut = data[:data.index(b'"tagline"')]
    assert refusal(files(cut)) == {**DAMAGED, "what": "image"}
    for line in (cut, cut + b'":' + b"[" * 9000):
        assert refusal(files(line + b"\n")) == {**DAMAGED, "what": "image"}


# --- Every way to spoil a file ends as a reading of it, or as one of the six refusals.

KINDS = {"import_not_evermind", "import_newer", "import_mixed", "import_parts_missing", "import_part_cut",
         "import_damaged"}
PARAMS = {"file", "files", "part", "what", "name", "character", "version", "missing", "count", "more"}


def outcome(paths) -> str:
    """The kind it is refused with, "" when it is read whole. Any other exception is a failure."""
    try:
        read(paths)
    except AppError as refused:
        assert refused.kind in KINDS and set(refused.params or {}) <= PARAMS
        assert all(isinstance(value, int | str) for value in (refused.params or {}).values())
        told = "".join(traceback.format_exception(refused)) + json.dumps(error_body(refused))
        for text in ('kind":"', "cannot swim", "innkeeper", "iVBOR", "id-9"):
            assert text not in told
        return refused.kind
    return ""


def ended(lines: list[bytes]) -> bytes:
    return b"".join(line + b"\n" for line in lines)


def test_a_line_taken_away_doubled_or_cut_is_never_read_over(files):
    lines = SAMPLE[1].split(b"\n")[:-1]
    for n, line in enumerate(lines):
        middle = len(line) // 2
        for instead in ([], [line, line], [line[:middle]], [line[middle:]], [b""]):
            assert outcome(files(SAMPLE[0], ended([*lines[:n], *instead, *lines[n + 1:]]))), n


def test_the_lines_between_the_ends_come_in_whatever_order(files):
    first, *lines, last = SAMPLE[1].split(b"\n")[:-1]
    for n in range(len(lines) - 1):
        held = [*lines[:n], lines[n + 1], lines[n], *lines[n + 2:]]
        assert outcome(files(SAMPLE[0], ended([first, *held, last]))) == ""
    assert outcome(files(SAMPLE[0], ended([lines[0], first, *lines[1:], last]))) == "import_not_evermind"
    assert outcome(files(SAMPLE[0], ended([first, *lines[:-1], last, lines[-1]]))) == "import_damaged"


def mutated(data: bytes, dice: random.Random) -> bytes:
    """The same file after one of the things that happen to a file."""
    at, size = dice.randrange(len(data)), dice.choice((1, 1, 2, 16, 300))
    before, after = data[:at], data[at + size:]
    return dice.choice((
        before, before + after, before + dice.randbytes(size) + after, before + dice.randbytes(size) + data[at:],
        before + bytes([data[at] ^ 1 << dice.randrange(8)]) + data[at + 1:],
        before + data[-at:][:size] + data[at:],
        before + dice.choice((b"\n", b"\r", b"\x00", b'"', b"{", b"}", b",", b"NaN", b"1e999", b"\\ud83d"))
        + data[at + 1:]))


def test_a_file_spoiled_at_random_is_refused_by_name_or_read(files):
    dice = random.Random(20261219)
    told = set()
    for _ in range(400):
        held = list(SAMPLE)
        n = dice.randrange(2)
        compressed = dice.random() < 0.5
        held[n] = mutated(gzip.compress(held[n]) if compressed else held[n], dice)
        paths = files(*held)
        told.add(outcome(paths))
        if compressed and not outcome(paths):  # the sum of its bytes answers for every one of them
            assert read(paths)[1] == LINES
    assert {"", "import_damaged", "import_part_cut"} <= told


# --- What it costs.


def peak(act) -> int:
    """The most memory held at once while something runs, over what was held before."""
    tracemalloc.start()
    try:
        before = tracemalloc.get_traced_memory()[0]
        act()
        return tracemalloc.get_traced_memory()[1] - before
    finally:
        tracemalloc.stop()


def test_a_line_with_no_end_is_measured_before_it_is_kept(files, monkeypatch):
    most = 2_000_000
    monkeypatch.setattr(ex, "LINE_MAX", most)
    swelling = zlib.compressobj(9, zlib.DEFLATED, 31)
    data = swelling.compress(PARTS[0][0].encode() + b'\n{"kind":"persona","description":"')
    for _ in range(200):
        data += swelling.compress(b"a" * 1_000_000)  # 200 MB of one line, in 200 KB
    paths = files(data + swelling.flush())
    assert paths[0].stat().st_size < 400_000

    # Twice: the end of the last part is looked for first, then the part is read.
    assert peak(lambda: refusal(paths)) < 2 * most
    assert refusal(paths) == DAMAGED
    assert refusal(files(b"".join([PARTS[0][0].encode(), b"\n", b"a" * 5 * most]))) == DAMAGED


def test_a_long_line_is_let_go_of_once_it_is_read(files):
    """What is made of it then takes many times its weight: nobody needs its bytes any more."""
    size = 4_000_000
    line = {**MORE["message"][0], "variants": ["a" * size]}
    paths = files(with_one_more("message", written(line).encode()))
    tracemalloc.start()
    try:
        with contextlib.closing(importer.ExportReading(paths).lines()) as lines:
            held = [tracemalloc.get_traced_memory()[0] for one, _ in lines
                    if one.kind == "message" and len(one.variants[0]) == size]
    finally:
        tracemalloc.stop()
    assert len(held) == 1 and held[0] < 1.5 * size


def test_the_longest_line_the_format_allows_is_taken_and_a_longer_one_is_not(files, monkeypatch):
    data = whole(LINES)
    longest = max(map(len, data.split(b"\n")))
    monkeypatch.setattr(ex, "LINE_MAX", longest)
    assert read(files(data))[1] == LINES
    monkeypatch.setattr(ex, "LINE_MAX", longest - 1)
    assert refusal(files(data)) == DAMAGED


def with_one_more(kind: str, line: bytes) -> bytes:
    """The sample with this line too, in place of its own when it is of the settings."""
    lines = [held for held in LINES if not held["kind"] == kind == "settings"]
    end = {"kind": "end", "part": 1, "last": True, "records": len(lines) + 1,
           "counts": counted([*lines, {"kind": kind}])}
    return b"".join(held + b"\n" for held in (
        PARTS[0][0].encode(), *(written(held).encode() for held in lines), line, written(end).encode()))


# A line of each kind, for a file that has the sample too, and a text of it that may be of any length.
MORE = {"settings": (SETTINGS, "global_instructions"),
        "persona": ({**of_kind("persona"), "id": "p-x"}, "description"),
        "character": ({**CHARACTER, "id": "c-x"}, "description"),
        "conversation": ({**of_kind("conversation"), "id": "s-x"}, "author_note"),
        "message": ({**of_kind("message"), "conversation": "id-29", "id": "m-x", "position": 7, "active_index": 0},
                    "created_at"),
        "fact": ({**of_kind("fact"), "conversation": "id-29", "id": "f-x"}, "content"),
        "summary": ({**of_kind("summary"), "position": 99}, "summary")}
# What a long line may hold besides its texts: where, and what of it again and again.
STRUCTURE = {"message": ({"meta": {"x": "@"}}, b"1,"), "fact": ({"earlier_corrections": "@"}, b'[1,""],'),
             "character": ({"tags": "@"}, b'"",')}
TEXT = re.compile(rb'"(?:[^"\\]|\\.)*"')


def outside(line: bytes) -> int:
    return len(TEXT.sub(b"", line))


@pytest.mark.parametrize("kind", [kind for kind in MORE if kind not in STRUCTURE])
def test_a_line_of_a_few_values_is_no_longer_than_they_are(files, kind):
    line, field = MORE[kind]
    room = ex.PLAIN_MAX - len(written({**line, field: ""}).encode())
    _, lines = read(files(with_one_more(kind, written({**line, field: "a" * room}).encode())))
    assert {"a" * room} < {held.get(field) for held in lines}
    assert refusal(files(with_one_more(kind, written({**line, field: "a" * (room + 1)}).encode()))) == DAMAGED


def test_an_image_and_a_line_that_does_not_begin_with_its_kind_are_held_to_the_same(files, monkeypatch):
    """Long before they are read: the bytes of one could be counted in hundreds of megabytes."""
    parsed, value = [], importer._value
    monkeypatch.setattr(importer, "_value", lambda line: parsed.append(len(line)) or value(line))
    long = "A" * ex.PLAIN_MAX
    image = {**of_kind("image"), "data": long}
    for line in (image, dict(reversed(image.items())), {"kind": "film", "data": long},
                 {"kind": "end", "data": long}, [long], {"a": 1, "kind": "message", "data": long}):
        assert refusal(files(b"".join([PARTS[0][0].encode(), b"\n", written(line).encode(), b"\n"]))) == DAMAGED
    assert max(parsed) < 2_000


@pytest.mark.parametrize("kind", STRUCTURE)
def test_a_long_line_is_long_by_its_texts(files, kind):
    """What is outside them, its lists and its numbers, takes many times its weight once it is read."""
    (line, field), (held, again) = MORE[kind], STRUCTURE[kind]

    def holding(size: int) -> bytes:
        empty = written({**line, **held}).encode()
        many, spaces = divmod(size - outside(empty) - len("[]") + len(","), outside(again))
        full = empty.replace(b'"@"', b"[" + (again * many)[:-1] + b" " * spaces + b"]")
        assert outside(full) == size
        return full

    most = ex.OUTSIDE_MAX[kind]
    assert [held["kind"] for held in read(files(with_one_more(kind, holding(most))))[1]].count(kind) > 1
    assert refusal(files(with_one_more(kind, holding(most + 1)))) == DAMAGED
    # A text is none of it, whatever it holds.
    text = '[{1,"2":\\],[]}]\u2028\n\\"' * (most // 4)
    over = {"variants": [text]} if kind == "message" else {field: text}
    assert over.items() <= read(files(with_one_more(kind, written({**line, **over}).encode())))[1][-1].items()


def test_a_line_of_lists_is_refused_long_before_its_end(files):
    for kind, opens in (("message", b'"meta":{"x":['), ("character", b'"tags":['), ("fact", b'"earlier_corrections":[')):
        squeezed = zlib.compressobj(9, zlib.DEFLATED, 31)
        data = squeezed.compress(PARTS[0][0].encode() + b'\n{"kind":"%s",' % kind.encode() + opens)
        for _ in range(60):
            data += squeezed.compress(b"[]," * 333_333)  # 60 MB of one line
        paths = files(data + squeezed.flush())
        assert peak(lambda paths=paths: refusal(paths)) < 3 * ex.OUTSIDE_MAX[kind]
        assert refusal(paths) == DAMAGED


def test_a_line_of_fields_nobody_knows_is_refused_before_they_are_told_one_by_one(files, monkeypatch):
    class Model:
        def validate_python(self, held, real=ex.LINE):
            assert len(held) <= ex.FIELDS_MOST
            return real.validate_python(held)

    monkeypatch.setattr(ex, "LINE", Model())
    line = {**MORE["message"][0], **{f"x{n}": 1 for n in range(1000)}}
    assert refusal(files(with_one_more("message", written(line).encode()))) == {
        **DAMAGED, "what": "message", "character": "The ferryman"}


def test_what_is_outside_the_texts_is_the_same_wherever_a_line_is_cut():
    dice = random.Random(5)
    texts = ["", "a", '"', "\\", '\\"', "\\\\", "[1,2]", "é\n", "\\" * 7]
    for _ in range(400):
        line = written({"kind": "message", "meta": [
            dice.choice(texts) if dice.random() < 0.6 else dice.choice([[], {}, 1, None, {'"': "\\"}])
            for _ in range(dice.randrange(30))]}).encode()
        at = dice.randrange(17, 25)
        long = importer._Long(line[:at])
        while at < len(line):
            size = dice.randrange(1, 9)
            long.take(line[at:at + size], at + size)
            at += size
        assert long.outside == outside(line), line


def many_lines(path: Path, lines: int) -> None:
    """An export of conversations of 200 messages, written as it comes."""
    stories = lines // 201
    message = {**of_kind("message"), "meta": {}, "variants": ["The road is under water. " * 5], "active_index": 0}
    with gzip.open(path, "wt", encoding="utf-8", newline="\n", compresslevel=1) as file:
        def put(value: dict) -> None:
            file.write(written(value) + "\n")

        put({**HEADER, "part": 1})
        put(SETTINGS)
        put({**CHARACTER, "avatar": None})
        for story in range(stories):
            put({**of_kind("conversation"), "id": f"story-{story}", "persona": None, "wallpaper": None})
            for n in range(200):
                put({**message, "conversation": f"story-{story}", "id": f"{story}-{n}", "position": n})
        counts = {**dict.fromkeys(ex.KINDS, 0), "settings": 1, "character": 1, "conversation": stories,
                  "message": stories * 200}
        put({"kind": "end", "part": 1, "last": True, "records": sum(counts.values()), "counts": counts})


class Unkept(ex.References):
    """What the lines name of one another is kept by design, an id at a time: left out of the count."""

    def read(self, line) -> None:
        pass

    def close(self) -> None:
        pass


def test_a_long_export_is_read_without_the_memory_growing_with_it(tmp_path):
    path = tmp_path / "long.part"
    many_lines(path, MANY)
    reading = importer.ExportReading([path])
    reading._references = Unkept()

    # A line is some 350 bytes of the file, and more once it is read.
    assert peak(lambda: [None for _ in reading.lines() if False]) < 1_500_000
    assert sum(reading.counts.values()) > MANY * 0.95


# --- Stopping, and letting go.


def read_until(stop: threading.Event, paths) -> None:
    for _ in importer.ExportReading(paths, stop).lines():
        pass


def test_it_stops_between_two_lines(files):
    stop = threading.Event()
    lines = importer.ExportReading(files(*SAMPLE), stop).lines()
    next(lines)
    stop.set()
    with pytest.raises(importer.Stopped):
        next(lines)


def test_it_stops_before_the_first_line_is_given(files):
    stop = threading.Event()
    stop.set()
    # The end of the last part being looked for, and the sum of a file that is no export.
    for paths in (files(*SAMPLE), files(gzip.compress(CARD))):
        with pytest.raises(importer.Stopped):
            read_until(stop, paths)


def test_it_stops_in_the_middle_of_a_long_line(files, monkeypatch):
    stop, gone_through = threading.Event(), []

    def watched(read, size, real=importer._blocks):
        for block in real(read, size):
            gone_through.append(len(block))
            if len(gone_through) == 40:
                stop.set()
            yield block

    monkeypatch.setattr(importer, "_blocks", watched)
    with pytest.raises(importer.Stopped):
        read_until(stop, files(PARTS[0][0].encode() + b'\n{"kind":"message","x":"' + b"a" * importer.BLOCK * 400))
    assert len(gone_through) < 50


def newer(data: bytes) -> bytes:
    return data.replace(b'"version":1', b'"version":2', 1)


ENDINGS = {
    "read whole": SAMPLE, "compressed": [*map(gzip.compress, SAMPLE)], "a file twice": [*SAMPLE, SAMPLE[0]],
    "two that differ": [*SAMPLE, SAMPLE[0] + b"\n"], "cut": [SAMPLE[0], SAMPLE[1][:-9]], "missing": SAMPLE[:1],
    "damaged": [SAMPLE[0], SAMPLE[1].replace(b"Tomas", b"Tom\x00s", 1)], "newer": [newer(SAMPLE[0])],
    "newer, compressed": [gzip.compress(newer(SAMPLE[0]))], "foreign": [SAMPLE[0], CARD],
    "foreign, compressed": [SAMPLE[0], gzip.compress(CARD)],
    "mixed": [gzip.compress(data) for data in (SAMPLE[0], SAMPLE[1].replace(b'"id-1"', b'"id-3"', 1))],
    "spoiled": [gzip.compress(newer(SAMPLE[0]))[:-8] + bytes(8)],
}


@pytest.fixture()
def opened(monkeypatch):
    """Every file opened, as it was given: kept, none is closed by being let go of."""
    files, really = [], Path.open

    def recorded(path, *how, **more):
        files.append(really(path, *how, **more))
        return files[-1]

    monkeypatch.setattr(Path, "open", recorded)
    return files


@pytest.mark.parametrize("held", ENDINGS.values(), ids=ENDINGS)
def test_every_file_is_closed_however_the_reading_ends(files, opened, held):
    """Windows removes no file that is open, and an import that ends removes its folder."""
    paths = files(*held)
    del opened[:]
    with contextlib.suppress(AppError):
        read(paths)
    assert len(opened) >= len(held)
    assert all(file.closed for file in opened)
    for path in paths:
        path.unlink()


def test_every_file_is_closed_when_the_reading_is_given_up(files, opened):
    reading = importer.ExportReading(files(*SAMPLE))
    with pytest.raises(KeyError), contextlib.closing(reading.lines()) as lines:
        for _ in lines:
            raise KeyError("what takes the lines has failed")
    stop = threading.Event()
    lines = importer.ExportReading(files(*SAMPLE), stop).lines()
    next(lines)
    stop.set()
    with pytest.raises(importer.Stopped):
        next(lines)
    assert opened and all(file.closed for file in opened)


def test_a_file_that_goes_between_two_looks_at_it(files, monkeypatch):
    """Its first line was read, then its lines are: what became of it meanwhile is the disk's to
    tell, and one that was emptied is a part that stops at once."""
    real = importer.ExportReading._none_missing
    for change, ends in ((Path.unlink, FileNotFoundError), (lambda path: path.write_bytes(b""), AppError)):
        paths = files(*SAMPLE)

        def then(reading, parts, path=paths[0], change=change):
            real(reading, parts)
            change(path)

        monkeypatch.setattr(importer.ExportReading, "_none_missing", then)
        with pytest.raises(ends) as ended:
            read(paths)
        if ends is AppError:
            assert (ended.value.kind, ended.value.params) == ("import_part_cut", {"part": 1})


class Work:
    """A clock that goes on only with the work of a reading: so much at each block it reads of a file."""

    BLOCK_S = 0.003

    def __init__(self, monkeypatch) -> None:
        self.now, self.blocks, self.rests, self.at_block = 1000.0, 0, [1000.0], lambda n: None
        monkeypatch.setattr(importer, "time", SimpleNamespace(
            perf_counter=lambda: self.now, sleep=lambda seconds: self.rests.append(self.now)))
        work = self

        class File(io.BufferedReader):
            def read(self, size: int = -1) -> bytes:
                work.now += work.BLOCK_S
                work.blocks += 1
                work.at_block(work.blocks)
                return super().read(size)

        self.file = File

    def of(self, path: Path) -> Path:
        """This file, read by that clock."""
        class Timed(type(path)):
            def open(this, mode: str = "r", *args, **kwargs):
                assert mode == "rb"
                return self.file(io.FileIO(this))

        return Timed(path)

    def longest(self) -> float:
        """The most work between two rests."""
        return max(later - before for before, later in pairwise([*self.rests, self.now]))


@pytest.fixture
def long_export(files) -> Path:
    """An export of some seventy blocks, which are thirty once compressed."""
    personas = [{**of_kind("persona"), "id": f"persona-{n}", "avatar": None, "description": os.urandom(1_000).hex()}
                for n in range(2_000)]
    path, = files(whole([SETTINGS, *personas]))
    assert path.stat().st_size > 60 * importer.BLOCK
    return path


def test_a_reading_rests_as_it_works_wherever_it_goes_through_a_file(files, long_export, monkeypatch):
    """Whatever the machine: the server's loop has its turn then, and may have none between."""
    work = Work(monkeypatch)
    # A rest every fiftieth of a second, and a look at the clock every two blocks at the least, which can be
    # past it.
    most = 0.02 + 2 * work.BLOCK_S

    # The same file chosen twice: its copy is gone through beside it.
    importer.ExportReading([work.of(path) for path in files(*[long_export.read_bytes()] * 2)])._parts()
    assert work.blocks > 70 and work.longest() <= most

    # The last line is looked for before the first is given.
    blocks, reading = work.blocks, importer.ExportReading([work.of(long_export)])
    with contextlib.closing(reading.lines()) as lines:
        next(lines)
        assert work.blocks - blocks > 35 and work.longest() <= most

        # And each line takes its time, which a block has many of.
        for given in lines:
            assert given
            work.now += work.BLOCK_S
        assert work.longest() <= most

    # Compressed, as the browser edition writes them: read whole, and the parts of one that is refused gone
    # through again, to say what is wrong with them.
    zipped = gzip.compress(long_export.read_bytes(), 1)
    assert len(zipped) > 30 * importer.BLOCK
    blocks, reading = work.blocks, importer.ExportReading([work.of(path) for path in files(zipped)])
    with contextlib.closing(reading.lines()) as lines:
        assert sum(1 for _ in lines) == 2_001 and work.blocks - blocks > 30 and work.longest() <= most
    # The first part of two, alone.
    held = [json.loads(line) for line in long_export.read_bytes().split(b"\n")[1:-2]]
    not_last = gzip.compress(part(held, 1, False, {}), 1)
    blocks, reading = work.blocks, importer.ExportReading([work.of(path) for path in files(not_last)])
    with pytest.raises(AppError), contextlib.closing(reading.lines()) as lines:
        next(lines)
    assert work.blocks - blocks > 60 and work.longest() <= most


def test_two_copies_are_compared_no_further_once_the_import_is_given_up(files, long_export, monkeypatch):
    work, stop = Work(monkeypatch), threading.Event()
    work.at_block = lambda n: stop.set() if n == 20 else None
    copies = [work.of(path) for path in files(*[long_export.read_bytes()] * 2)]
    with pytest.raises(importer.Stopped):
        importer.ExportReading(copies, stop)._parts()
    assert work.blocks <= 22


async def test_the_server_goes_on_while_an_export_is_read(files):
    """Its loop never waits for a tenth of a second, however long the reading."""
    personas = [{**of_kind("persona"), "id": f"persona-{n}", "avatar": None} for n in range(20_000)]
    paths = files(whole([SETTINGS, *personas]))
    readings: list[importer.ExportReading] = []
    # Python goes through all it holds now, and not while the waits are measured: after thousands of tests that
    # stops everything for longer than the reading may, and it does not come again for a long time.
    gc.collect()
    began = last = time.perf_counter()

    def read_for_a_second() -> None:
        while time.perf_counter() - began < 1:
            readings.append(importer.ExportReading(paths))
            assert sum(1 for _ in readings[-1].lines()) == 20_001

    task = asyncio.create_task(asyncio.to_thread(read_for_a_second))
    waits, far = [], set()
    while not task.done():
        await asyncio.sleep(0.005)
        now = time.perf_counter()
        waits.append(now - last)
        last = now
        far.add((len(readings), readings[-1].read if readings else 0))
    await task
    assert max(waits) < 0.1, (f"the loop waited for {max(waits):.3f} s at the most, and had {len(waits)} turns in "
                              f"{last - began:.2f} s, beside {len(readings)} readings")
    # How far it is can be looked at meanwhile.
    assert len(far) > 10
