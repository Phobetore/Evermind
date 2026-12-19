"""What a test that hangs waits for, said while it does: the end it would be said at never comes.

``faulthandler_timeout`` (pyproject.toml) prints the stack of each thread once a test has run that
long. Of an asynchronous test that stack is only ever the loop asleep: which test it is, and what
each of its tasks awaits, is printed here at the same moment."""

import asyncio
import gc
import inspect
import os
import threading

import pytest

# A copy of the process's own error output, taken while no test has it captured.
SAID_ON = pytest.StashKey[int]()


def waits_at(task: asyncio.Task) -> list[str]:
    """Each coroutine a task is in, the outermost first, then what the last one awaits."""
    lines, at = [f"  {task.get_name()}:"], task.get_coro()
    while at is not None:
        kind = next((k for k in ("cr", "ag", "gi") if hasattr(at, f"{k}_frame")), None)
        if kind is None:
            # What steps an asynchronous generator, or awaits for another: what it holds is in it.
            held = next((o for o in gc.get_referents(at) if inspect.iscoroutine(o)
                         or inspect.isasyncgen(o) or inspect.isgenerator(o)), None)
            if held is None:
                return [*lines, f"    {at!r}"]
            at = held
            continue
        if (frame := getattr(at, f"{kind}_frame")) is not None:
            lines.append(f"    {frame.f_code.co_filename}:{frame.f_lineno} in"
                         f" {frame.f_code.co_qualname}")
        at = getattr(at, "gi_yieldfrom" if kind == "gi" else f"{kind}_await")
    return lines


def _say(test: str, after: float, fd: int) -> None:
    tasks = [o for o in gc.get_objects() if isinstance(o, asyncio.Task) and not o.done()]
    lines = [f"\n{test} has run for {after:g} s; its tasks wait at:",
             *(line for task in tasks for line in waits_at(task))]
    os.write(fd, ("\n".join(lines) + "\n").encode("utf-8", "replace"))


def pytest_configure(config: pytest.Config) -> None:
    config.stash[SAID_ON] = os.dup(2)


def pytest_unconfigure(config: pytest.Config) -> None:
    os.close(config.stash[SAID_ON])


@pytest.hookimpl(wrapper=True)
def pytest_runtest_protocol(item: pytest.Item):
    after = float(item.config.getini("faulthandler_timeout"))
    said = threading.Timer(after, _say, (item.nodeid, after, item.config.stash[SAID_ON]))
    said.daemon = True
    said.start()
    try:
        return (yield)
    finally:
        said.cancel()
