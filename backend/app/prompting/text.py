import re

# What breaks a line where a name is shown: the control characters (Unicode's Cc) and the line and
# paragraph separators. Format characters are not among them: a joiner makes a family one emoji, and
# a direction mark is part of a name written right to left.
_BREAKS = "\x00-\x1f\x7f-\x9f\u2028\u2029"
# A run of breaks and plain spaces, matched whole so that a long run of spaces costs one pass.
_RUN = re.compile(f"[ {_BREAKS}]+")


def is_writable(text: str) -> bool:
    """Whether a text can be written to the database or sent in a response. A lone
    surrogate cannot: an escape of one in a model's answer gives it, and it fails
    wherever it is encoded, after what came before it was saved."""
    try:
        text.encode("utf-8")
    except UnicodeEncodeError:
        return False
    return True


def text_of(value: object) -> str:
    """What a value says once stripped, "" when it is not a string or cannot be written."""
    return value.strip() if isinstance(value, str) and is_writable(value) else ""


def one_line(text: str) -> str:
    """A name or a title on one line: each run of breaks, with the spaces around it, is one space,
    and none at either end. A text with no break is given back as it is, its spaces included: what
    was typed in a box of one line stays what was typed. frontend/src/lib/oneLineText.ts does the same."""

    def mended(run: re.Match[str]) -> str:
        if run.group().strip(" ") == "":
            return run.group()
        return "" if run.start() == 0 or run.end() == len(text) else " "

    return _RUN.sub(mended, text)
