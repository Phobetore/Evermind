"""What a conversation shows behind its text, as each request changes it: pure, so that the
browser edition is held to the same rules (frontend/src/engine/backdrop.ts) by the recorded cases
(tests/cases/backdrop.json).

``row`` is what the conversation holds (``backdrop``, ``backdrop_strength``, ``wallpaper_path``,
``wallpaper_opacity``); ``fields`` what a request sends, only the keys it sets.
"""

# A picture removed: the conversation goes back to the character's, at the device's strength.
CLEARED = {"backdrop": "auto", "backdrop_strength": None}


def no_wallpaper(row, fields: dict) -> bool:
    """Whether the request asks for its own picture where there is none."""
    return fields.get("backdrop") == "image" and not fields.get("wallpaper_path",
                                                                 row["wallpaper_path"])


def backdrop_writes(row, fields: dict) -> dict:
    """What a request writes of a conversation's backdrop. ``backdrop_strength`` given as None
    is written: it is the device's strength followed again, not a value left out."""
    writes = {}
    backdrop = fields.get("backdrop")
    after = backdrop or row["backdrop"]
    if backdrop is not None and backdrop != row["backdrop"]:
        writes["backdrop"] = backdrop
        # A picture comes back at the strength it was left at; anything else follows the device.
        writes["backdrop_strength"] = (fields.get("wallpaper_opacity", row["wallpaper_opacity"])
                                       if backdrop == "image" else None)
    if fields.get("wallpaper_opacity") is not None:
        writes["wallpaper_opacity"] = fields["wallpaper_opacity"]
        # A page from before backdrops sets the one strength it knows.
        writes["backdrop_strength"] = fields["wallpaper_opacity"]
    if "backdrop_strength" in fields:
        strength = writes["backdrop_strength"] = fields["backdrop_strength"]
        # The version before shows only the chosen picture: at the strength it was last given.
        if strength is not None and after == "image" and fields.get("wallpaper_opacity") is None:
            writes["wallpaper_opacity"] = strength
    return writes


def new_picture(backdrop: str) -> dict:
    """What a new file sends besides itself. A new file is a new picture, shown low, whatever was
    shown before it; one that replaces the picture already shown keeps its strength."""
    if backdrop == "image":
        return {}
    return {"backdrop": "image", "backdrop_strength": 0.25, "wallpaper_opacity": 0.25}
