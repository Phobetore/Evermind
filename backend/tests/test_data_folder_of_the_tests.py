"""No test opens the data folder of the checkout it runs from, which may be the one its owner plays in:
work that outlives its test looks for the folder once the test's own is no longer named."""

import os
import subprocess
import sys
from pathlib import Path

from app import config

CHECKOUT = Path(config.__file__).resolve().parents[2]


def test_once_a_test_is_over_the_data_folder_is_a_throwaway_one(monkeypatch, tmp_path):
    with monkeypatch.context() as its_own:
        its_own.setenv("EVERMIND_DATA_DIR", str(tmp_path))
        assert config.data_dir() == tmp_path
    left = config.data_dir().resolve()
    assert left.is_dir() and not left.is_relative_to(CHECKOUT)


def test_it_is_so_whatever_the_shell_says_and_the_folder_goes_at_the_end(tmp_path):
    """Read by another run, whose folder is looked for once it has ended."""
    its_own = tmp_path / "the owner's"
    code = ("import tests.conftest; from app.config import data_dir;"
            "(data_dir() / 'evermind.db').write_bytes(b'x'); print(data_dir())")
    said = subprocess.run(
        [sys.executable, "-c", code], cwd=CHECKOUT / "backend", capture_output=True, text=True,
        encoding="utf-8", check=True,
        env={**os.environ, "EVERMIND_DATA_DIR": str(its_own), "PYTHONIOENCODING": "utf-8"})
    folder = Path(said.stdout.strip())
    assert not its_own.exists() and not folder.is_relative_to(CHECKOUT) and not folder.exists()
