"""The room left on the disk that holds the person's data. What may write a great deal there asks for
it first, and stops while there is still some: a disk that is full loses the next message a person
sends, and whatever else the computer had to write."""

import shutil
import sys
from pathlib import Path

from ..errors import IMPORT_NO_ROOM, AppError

# Never asked for: it is for the person who goes on playing meanwhile, the pictures they choose, of
# 15 MiB each at the most, and the log.
SPARE = 128 * 1024 * 1024
# How much is written between two looks at the disk, which others write to as well.
STEP = 8 * 1024 * 1024


class Room:
    """What is left on the disk of ``folder``. ``owed``: how much has still to be written there after
    what is asked for, which is left for it."""

    def __init__(self, folder: Path, owed: int = 0) -> None:
        self.folder, self.owed = folder, owed
        self._left = self._taken = 0

    def take(self, size: int) -> None:
        """Before ``size`` bytes are written there. Too many, and it is refused (``import_no_room``)."""
        self._taken += size
        if self._taken >= STEP or self._lacking() > 0:
            # What was taken before is written by now, and is no longer in what is left.
            self._left, self._taken = _left_on(self.folder), size
        if self._lacking() > 0:
            raise no_room()

    def last(self, owed: int) -> None:
        """Once ``owed`` is all that is still to be written: refused, it says how much is lacking."""
        self.owed, self._taken, self._left = owed, 0, _left_on(self.folder)
        if (lacking := self._lacking()) > 0:
            raise no_room(to_free=lacking)

    def _lacking(self) -> int:
        return SPARE + self.owed + self._taken - self._left


def no_room(**params: int) -> AppError:
    return AppError("There is not enough room left on the disk for this import.", kind=IMPORT_NO_ROOM,
                    params=params)


def _left_on(folder: Path) -> int:
    try:
        disk = shutil.disk_usage(folder)
    except OSError:
        return sys.maxsize
    # Some disks of a network do not say, or say 0 of everything: they are written to as any other,
    # and what they refuse is told when they do.
    return disk.free if disk.total else sys.maxsize
