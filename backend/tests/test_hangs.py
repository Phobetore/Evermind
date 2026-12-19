"""A test that hangs says where (hangs.py): run for real, in a pytest of its own. And what made
tests hang on Windows: a loop for every test, until the computer had no port left for the next."""

import subprocess
import sys
from pathlib import Path

BACKEND = Path(__file__).parents[1]
HANGS = '''
import asyncio

async def pieces():
    await asyncio.Event().wait()
    yield "never"

async def read_them():
    async for _ in pieces():
        pass

async def test_one_that_waits():
    reading = asyncio.create_task(read_them(), name="the reader")
    await asyncio.wait({reading}, timeout=2)
    reading.cancel()
'''


def test_a_test_that_hangs_says_its_name_and_what_each_task_waits_for(tmp_path):
    (tmp_path / "test_it.py").write_text(HANGS, encoding="utf-8")
    run = subprocess.run(
        [sys.executable, "-m", "pytest", "-q", "-p", "tests.hangs", "-p", "no:cacheprovider",
         "-c", str(BACKEND / "pyproject.toml"), "-o", "faulthandler_timeout=0.5",
         str(tmp_path / "test_it.py")],
        cwd=BACKEND, capture_output=True, encoding="utf-8", errors="replace", timeout=60, check=False)
    assert run.returncode == 0, run.stdout + run.stderr
    said = run.stderr[run.stderr.index("::test_one_that_waits has run for 0.5 s"):]
    reader = said[said.index("the reader:"):].splitlines()
    assert [line.rsplit(" in ", 1)[-1] for line in reader[1:4]] == ["read_them", "pieces", "Event.wait"]
    assert "in test_one_that_waits" in said


def test_the_suite_gives_a_test_long_enough_then_has_it_say_so(pytestconfig):
    """Many times the slowest test (some 7 s, 30 on a busy machine), and never none."""
    assert pytestconfig.getini("faulthandler_timeout") == 120


def test_one_that_is_not_asynchronous_has_no_loop_made_for_it(request):
    assert "_background_work_ended" not in request.fixturenames


async def test_one_that_is_has_its_background_work_ended(request):
    assert "_background_work_ended" in request.fixturenames
