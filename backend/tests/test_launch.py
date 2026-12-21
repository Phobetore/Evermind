"""The settings file and the ``python -m app`` command.

Nothing in here may read the developer's own ``.env`` or environment, or start a
real server: a stray PORT or EVERMIND_GATE_PASSWORD would change what a test
sees, and a server left running would hold a port for the rest of the run.
"""

import codecs
import errno
import os
import socket
import subprocess
import sys
from pathlib import Path

import pytest
import uvicorn

from app import __main__ as launch
from app import config, server
from app.config import gate_password, load_env_file

BACKEND_DIR = Path(__file__).resolve().parents[1]


@pytest.fixture()
def clean_env(tmp_path, monkeypatch):
    """No launch variable from the real environment, and a private copy of it,
    so that ``load_env_file`` and ``main`` cannot write into the real one. The
    default settings file is a file that does not exist, so that a test that
    forgets ``--no-env-file`` still cannot pick up the real ``.env``."""
    for name in list(os.environ):
        if name in ("PORT", "BIND", "FORWARDED_ALLOW_IPS", "SEMANTIC") or name.startswith("EVERMIND_"):
            monkeypatch.delenv(name)
    monkeypatch.setattr(os, "environ", dict(os.environ))
    monkeypatch.setattr(config, "default_env_file", lambda: tmp_path / "no-such.env")


@pytest.fixture()
def ui_built(clean_env, tmp_path, monkeypatch):
    """A folder holding an index.html, standing in for the built interface."""
    folder = tmp_path / "ui"
    folder.mkdir()
    (folder / "index.html").write_text("<!doctype html>", encoding="utf-8")
    monkeypatch.setenv("EVERMIND_UI_DIR", str(folder))


@pytest.fixture(autouse=True)
def served(monkeypatch):
    """What ``main`` would have handed to uvicorn instead of serving: starting a
    real server from a test is always a mistake."""
    calls = []
    monkeypatch.setattr(uvicorn, "run", lambda app, **kwargs: calls.append((app, kwargs)))
    return calls


@pytest.fixture(autouse=True)
def outside_container(monkeypatch):
    """Whether the tests themselves run in Docker must not change their outcome."""
    monkeypatch.setattr(config, "install_kind", lambda: "clone")


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@pytest.fixture()
def port():
    return free_port()


@pytest.fixture()
def busy_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        s.listen()
        yield s.getsockname()[1]


def start(monkeypatch, *argv, **env):
    """``main`` with a free PORT unless the test gives one; the exit status."""
    for name, value in {"PORT": str(free_port()), **env}.items():
        monkeypatch.setenv(name, value)
    return launch.main(["--no-env-file", *argv])


def test_the_default_env_file_sits_at_the_repository_root():
    assert Path(__file__).resolve().parents[2] / ".env" == config.default_env_file()


def test_the_file_fills_only_what_is_missing_or_empty(tmp_path, clean_env, monkeypatch):
    monkeypatch.setenv("PORT", "4000")
    monkeypatch.setenv("BIND", "")
    (tmp_path / ".env").write_text("PORT=3001\nBIND=0.0.0.0\nOTHER_KEY=1\n", encoding="utf-8")
    load_env_file(tmp_path / ".env")
    assert (os.environ["PORT"], os.environ["BIND"], os.environ["OTHER_KEY"]) == ("4000", "0.0.0.0", "1")


@pytest.mark.parametrize(("raw", "value"), [
    ("KEY=value", "value"),
    ("  KEY = value  ", "value"),
    ("export KEY=value", "value"),
    ("KEY=a=b", "a=b"),
    ("KEY=", ""),
    # Read as written: a password may hold quotes, "$" and "#".
    ('KEY="quoted"', '"quoted"'),
    ("KEY=abc #def", "abc #def"),
    ("KEY=ab$cd", "ab$cd"),
    ("﻿KEY=value\r\nOTHER=1\r\n", "value"),
])
def test_the_file_is_read_as_written(tmp_path, clean_env, raw, value):
    (tmp_path / ".env").write_text(raw, encoding="utf-8")
    load_env_file(tmp_path / ".env")
    assert os.environ["KEY"] == value


def test_comments_and_garbage_are_ignored(tmp_path, clean_env):
    (tmp_path / ".env").write_text("# A=1\nnot a setting\n1BAD=2\nGOOD=3\n", encoding="utf-8")
    load_env_file(tmp_path / ".env")
    assert [k for k in ("A", "1BAD", "GOOD") if k in os.environ] == ["GOOD"]


@pytest.mark.parametrize("bom", [codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE])
def test_utf16_with_a_byte_order_mark_reads_like_utf8(tmp_path, clean_env, bom):
    # What ">" and Out-File write in Windows PowerShell 5.1.
    codec = "utf-16-le" if bom == codecs.BOM_UTF16_LE else "utf-16-be"
    (tmp_path / ".env").write_bytes(bom + "KEY=é\r\n".encode(codec))
    load_env_file(tmp_path / ".env")
    assert os.environ["KEY"] == "é"


@pytest.mark.parametrize("data", [
    "A=1\n".encode("utf-16-le"),  # NULs and no mark: neither UTF-8 nor UTF-16 as far as we can tell
    "A=1\n".encode("utf-32"),
    b"A=\xff\xfe\n",
])
def test_a_file_that_is_not_text_raises_before_setting_anything(tmp_path, clean_env, data):
    (tmp_path / ".env").write_bytes(data)
    with pytest.raises(ValueError):  # UnicodeError is one
        load_env_file(tmp_path / ".env")
    assert "A" not in os.environ


def test_a_missing_file_is_fine(tmp_path, clean_env):
    load_env_file(tmp_path / "absent.env")


@pytest.mark.parametrize(("name", "setting", "default"), [
    ("ui_dir", "EVERMIND_UI_DIR", Path("frontend") / "dist"),
    ("data_dir", "EVERMIND_DATA_DIR", Path("data")),
    ("library_dir", "EVERMIND_LIBRARY_DIR", Path("library")),
])
def test_a_folder_can_be_moved_and_an_empty_setting_means_the_default(
    clean_env, tmp_path, monkeypatch, name, setting, default
):
    where = getattr(config, name)
    monkeypatch.setattr(config, "_REPO_ROOT", tmp_path)
    assert where() == tmp_path / default
    monkeypatch.setenv(setting, "")
    assert where() == tmp_path / default
    monkeypatch.setenv(setting, str(tmp_path / "elsewhere"))
    assert where() == tmp_path / "elsewhere"


def test_the_password_is_trimmed(clean_env, monkeypatch):
    assert gate_password() == ""
    monkeypatch.setenv("EVERMIND_GATE_PASSWORD", "  secret \n")
    assert gate_password() == "secret"


def test_port_taken(busy_port):
    assert launch.port_taken(busy_port) is True
    assert launch.port_taken(free_port()) is False


class FakeSocket:
    def __init__(self, *args, error=None):
        self.error = error

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def connect(self, address):
        if self.error:
            raise self.error

    def getsockname(self):
        return ("192.168.1.20", 50000)


def test_the_network_address_comes_from_the_routing_table(monkeypatch):
    monkeypatch.setattr(socket, "socket", FakeSocket)
    assert launch.lan_address() == "192.168.1.20"


def test_there_is_no_network_address_without_a_route(monkeypatch):
    monkeypatch.setattr(socket, "socket", lambda *a: FakeSocket(error=OSError(errno.ENETUNREACH, "")))
    assert launch.lan_address() is None


def test_the_help_says_what_it_starts_in_plain_words(capsys):
    with pytest.raises(SystemExit):
        launch.main(["--help"])
    help_text = capsys.readouterr().out
    # argparse wraps it to the width of the terminal.
    assert "Start Evermind: the interface and the API on one port." in " ".join(help_text.split())
    assert "`" not in help_text


@pytest.mark.parametrize("raw", ["abc", "0", "70000", "-1", "3000.5"])
def test_a_port_that_is_not_one_is_reported(clean_env, monkeypatch, capsys, raw):
    monkeypatch.setenv("PORT", raw)
    assert launch.main(["--no-env-file", "--check"]) == 1
    assert capsys.readouterr().err.startswith("PORT must be a number from 1 to 65535")


def test_a_busy_port_stops_the_start_and_names_its_setting(clean_env, ui_built, monkeypatch, busy_port, served, capsys):
    assert start(monkeypatch, PORT=str(busy_port)) == 1
    assert f"Port {busy_port} is already in use." in capsys.readouterr().err
    assert served == []


def test_in_development_the_busy_port_is_the_apis(clean_env, monkeypatch, busy_port, capsys):
    assert start(monkeypatch, "--dev", EVERMIND_BACKEND_PORT=str(busy_port)) == 1
    assert "put EVERMIND_BACKEND_PORT=<a free port> in .env" in capsys.readouterr().err


def test_check_prints_the_port_and_starts_nothing(clean_env, monkeypatch, served, capsys, port):
    assert start(monkeypatch, "--check", PORT=str(port)) == 0
    assert capsys.readouterr().out == f"{port}\n"
    assert served == []


def test_check_in_development_prints_the_apis_port(clean_env, monkeypatch, capsys, port):
    assert start(monkeypatch, "--check", "--dev", EVERMIND_BACKEND_PORT=str(port)) == 0
    assert capsys.readouterr().out == f"{port}\n"


def test_check_still_fails_on_a_busy_port(clean_env, monkeypatch, busy_port):
    assert start(monkeypatch, "--check", PORT=str(busy_port)) == 1


def run_python(*argv: str, port: int) -> subprocess.CompletedProcess:
    """A process of its own, the way the scripts and the container start it: what
    they rely on is the exit status and the lines printed. The variables Evermind
    reads are left out of its environment, except the port."""
    env = {k: v for k, v in os.environ.items() if k not in ("PORT", "BIND") and not k.startswith("EVERMIND_")}
    return subprocess.run(
        [sys.executable, *argv], cwd=BACKEND_DIR, env={**env, "PORT": str(port)},
        capture_output=True, text=True, timeout=60, check=False,
    )


def test_the_entry_point_prints_the_port_and_exits_with_0(port):
    done = run_python("-m", "app", "--check", "--no-env-file", port=port)
    assert (done.returncode, done.stdout.strip(), done.stderr) == (0, str(port), "")


def test_the_entry_point_refuses_a_busy_port_and_exits_with_1(busy_port):
    done = run_python("-m", "app", "--check", "--no-env-file", port=busy_port)
    assert done.returncode == 1 and done.stdout == ""
    assert f"Port {busy_port} is already in use." in done.stderr


def test_check_builds_no_interface(port):
    # Importing the application creates the data folder and mounts the interface.
    done = run_python("-c", (
        "import sys; from app.__main__ import main; main(['--check', '--no-env-file']); "
        "print('app.main' in sys.modules)"
    ), port=port)
    assert done.stdout.split() == [str(port), "False"]


@pytest.mark.parametrize(("platform", "script"), [
    # A stock Windows runs no script unless it is told to.
    ("win32", r"powershell -ExecutionPolicy Bypass -File .\scripts\prod.ps1"),
    ("linux", "./scripts/prod.sh"),
])
def test_it_refuses_to_start_without_the_built_interface(
    clean_env, tmp_path, monkeypatch, served, capsys, platform, script
):
    monkeypatch.setenv("EVERMIND_UI_DIR", str(tmp_path / "empty"))
    monkeypatch.setattr(sys, "platform", platform)
    assert start(monkeypatch) == 1
    err = capsys.readouterr().err
    assert "The interface has not been built" in err and f"run {script}," in err
    assert served == []


def test_it_starts_uvicorn_on_the_loopback_with_the_resolved_values(clean_env, ui_built, monkeypatch, served, capsys, port):
    assert start(monkeypatch, PORT=str(port)) == 0
    assert served == [("app.main:app", {
        "host": "127.0.0.1", "port": port, "reload": False, "reload_dirs": None,
        "timeout_graceful_shutdown": 5, "proxy_headers": False, "http": server.Protocol,
    })]
    captured = capsys.readouterr()
    assert (captured.out, captured.err) == (f"Evermind -> http://localhost:{port}\n", "")


def test_the_network_start_lists_the_address_other_devices_use(clean_env, ui_built, monkeypatch, served, capsys, port):
    monkeypatch.setenv("EVERMIND_GATE_PASSWORD", "secret")
    monkeypatch.setattr(launch, "lan_address", lambda: "192.168.1.20")
    machine_has(monkeypatch, "192.168.1.20")
    assert start(monkeypatch, "--lan", PORT=str(port)) == 0
    assert served[0][1]["host"] == "0.0.0.0"
    assert capsys.readouterr().out == (
        f"Evermind -> http://localhost:{port}\n"
        f"            http://192.168.1.20:{port}  (from the local network)\n"
    )


def machine_has(monkeypatch, *addresses: str, error: Exception | None = None) -> None:
    """What the system answers when asked for the addresses of its own name: one
    entry per address and per kind of socket, as Linux gives them."""
    def getaddrinfo(host, port, family=0, *rest):
        assert (host, port, family) == ("this-pc", None, socket.AF_INET)
        if error:
            raise error
        return [(socket.AF_INET, kind, 0, "", (address, 0))
                for address in addresses for kind in (socket.SOCK_STREAM, socket.SOCK_DGRAM)]
    monkeypatch.setattr(socket, "gethostname", lambda: "this-pc")
    monkeypatch.setattr(socket, "getaddrinfo", getaddrinfo)


def lan_start(monkeypatch, capsys, port, route: str | None) -> str:
    monkeypatch.setenv("EVERMIND_GATE_PASSWORD", "secret")
    monkeypatch.setattr(launch, "lan_address", lambda: route)
    assert start(monkeypatch, "--lan", PORT=str(port)) == 0
    return capsys.readouterr().out


def test_behind_a_vpn_the_other_private_addresses_are_listed_after_the_routes(
    clean_env, ui_built, monkeypatch, capsys, port
):
    # As measured on a PC with a VPN up: the route goes through the VPN's tunnel,
    # and the address the house can reach is the Ethernet one.
    machine_has(monkeypatch, "10.8.0.2", "10.0.0.9", "100.64.0.7", "172.20.0.1")
    assert lan_start(monkeypatch, capsys, port, route="10.8.0.2") == (
        f"Evermind -> http://localhost:{port}\n"
        f"            http://10.8.0.2:{port}  (from the local network)\n"
        f"            If it does not answer, try:\n"
        f"            http://10.0.0.9:{port}\n"
        f"            http://100.64.0.7:{port}\n"
        f"            http://172.20.0.1:{port}\n"
    )


def test_the_other_addresses_come_once_each_in_the_same_order_whatever_the_systems(monkeypatch):
    machine_has(monkeypatch, "192.168.0.7", "10.0.0.2", "172.31.255.1", "10.0.0.2", "100.64.0.1", "192.168.0.7")
    assert launch.other_lan_addresses("10.9.9.9") == ["10.0.0.2", "100.64.0.1", "172.31.255.1", "192.168.0.7"]
    machine_has(monkeypatch, "100.64.0.1", "172.31.255.1", "10.0.0.2", "192.168.0.7")
    assert launch.other_lan_addresses("10.9.9.9") == ["10.0.0.2", "100.64.0.1", "172.31.255.1", "192.168.0.7"]


def test_the_routes_own_address_is_not_listed_again(monkeypatch):
    machine_has(monkeypatch, "192.168.1.20", "10.0.0.9")
    assert launch.other_lan_addresses("192.168.1.20") == ["10.0.0.9"]


@pytest.mark.parametrize("address", [
    "127.0.0.1", "127.0.1.1",  # loopback
    "169.254.12.3",  # link-local: what a network with no server hands out
    "8.8.8.8", "11.0.0.1", "172.32.0.1", "172.15.255.255", "100.128.0.1", "192.169.0.1",  # public
    "0.0.0.0",
])
def test_an_address_no_device_of_the_house_reaches_is_never_listed(monkeypatch, address):
    machine_has(monkeypatch, address)
    assert launch.other_lan_addresses("192.168.1.20") == []


def test_with_no_other_address_the_start_prints_what_it_always_did(clean_env, ui_built, monkeypatch, capsys, port):
    machine_has(monkeypatch, "127.0.1.1", "192.168.1.20", "169.254.3.4")
    assert lan_start(monkeypatch, capsys, port, route="192.168.1.20") == (
        f"Evermind -> http://localhost:{port}\n"
        f"            http://192.168.1.20:{port}  (from the local network)\n"
    )


@pytest.mark.parametrize("error", [
    OSError(errno.EADDRNOTAVAIL, ""), socket.gaierror(socket.EAI_NONAME, ""),
    # A computer's name with an accent cannot be put into a DNS query.
    UnicodeError("label empty or too long"),
])
def test_a_system_that_cannot_list_its_addresses_prints_what_it_always_did(
    clean_env, ui_built, monkeypatch, capsys, port, error
):
    machine_has(monkeypatch, error=error)
    assert lan_start(monkeypatch, capsys, port, route="192.168.1.20") == (
        f"Evermind -> http://localhost:{port}\n"
        f"            http://192.168.1.20:{port}  (from the local network)\n"
    )


def test_a_system_with_no_name_prints_what_it_always_did(clean_env, ui_built, monkeypatch, capsys, port):
    def no_name():
        raise OSError(errno.EINVAL, "")
    machine_has(monkeypatch, "10.0.0.9")
    monkeypatch.setattr(socket, "gethostname", no_name)
    assert lan_start(monkeypatch, capsys, port, route="192.168.1.20") == (
        f"Evermind -> http://localhost:{port}\n"
        f"            http://192.168.1.20:{port}  (from the local network)\n"
    )


def test_with_no_route_the_first_private_address_takes_the_routes_line(clean_env, ui_built, monkeypatch, capsys, port):
    # A house network with no way out has no default route, and yet a phone reaches it.
    machine_has(monkeypatch, "192.168.1.20", "10.0.0.9")
    assert lan_start(monkeypatch, capsys, port, route=None) == (
        f"Evermind -> http://localhost:{port}\n"
        f"            http://10.0.0.9:{port}  (from the local network)\n"
        f"            If it does not answer, try:\n"
        f"            http://192.168.1.20:{port}\n"
    )


def test_with_no_route_and_no_address_only_the_local_line_is_printed(clean_env, ui_built, monkeypatch, capsys, port):
    machine_has(monkeypatch, "127.0.0.1")
    assert lan_start(monkeypatch, capsys, port, route=None) == f"Evermind -> http://localhost:{port}\n"


@pytest.mark.parametrize(("bind", "shown"), [("192.168.1.42", "192.168.1.42"), ("::", "localhost"), ("::1", "localhost")])
def test_the_printed_address_is_one_that_answers(clean_env, ui_built, monkeypatch, capsys, bind, shown, port):
    monkeypatch.setenv("EVERMIND_GATE_PASSWORD", "secret")
    assert start(monkeypatch, BIND=bind, PORT=str(port)) == 0
    assert capsys.readouterr().out == f"Evermind -> http://{shown}:{port}\n"


@pytest.mark.parametrize(("bind", "warns"), [
    ("0.0.0.0", True), ("192.168.1.5", True), ("::", True),
    ("127.0.0.1", False), ("::1", False), ("localhost", False),
])
def test_the_password_warning_follows_the_host(clean_env, ui_built, monkeypatch, capsys, bind, warns):
    assert start(monkeypatch, BIND=bind) == 0
    assert ("anyone on this network can read your conversations" in capsys.readouterr().err) is warns


def test_a_password_silences_the_warning(clean_env, ui_built, monkeypatch, capsys):
    monkeypatch.setattr(sys, "platform", "linux")  # Windows adds its firewall line
    assert start(monkeypatch, "--lan", EVERMIND_GATE_PASSWORD="secret") == 0
    assert capsys.readouterr().err == ""


def test_development_serves_the_api_alone_with_reload(clean_env, monkeypatch, served, capsys, port):
    assert start(monkeypatch, "--dev", EVERMIND_BACKEND_PORT=str(port), PORT="9") == 0
    _, kwargs = served[0]
    assert (kwargs["host"], kwargs["port"], kwargs["reload"]) == ("127.0.0.1", port, True)
    assert kwargs["reload_dirs"] == [str(Path(launch.__file__).resolve().parent)]
    assert capsys.readouterr().out == ""  # no built interface needed, no address to give


def test_development_on_the_network_warns_without_a_password(clean_env, monkeypatch, capsys):
    assert start(monkeypatch, "--dev", "--lan") == 0
    assert "anyone on this network" in capsys.readouterr().err


@pytest.mark.parametrize(("platform", "bind", "prints"), [
    ("win32", "0.0.0.0", True), ("win32", "192.168.1.5", True),
    ("win32", "127.0.0.1", False), ("linux", "0.0.0.0", False),
])
def test_windows_gets_the_firewall_command_on_stderr_for_a_network_start(
    clean_env, ui_built, monkeypatch, capsys, platform, bind, prints, port
):
    monkeypatch.setattr(sys, "platform", platform)
    monkeypatch.setenv("EVERMIND_GATE_PASSWORD", "secret")
    assert start(monkeypatch, BIND=bind, PORT=str(port)) == 0
    err = capsys.readouterr().err
    rule = (f"New-NetFirewallRule -DisplayName 'Evermind ({port})' -Direction Inbound -Protocol TCP "
            f"-LocalPort {port} -Action Allow")
    assert (rule in err) is prints


@pytest.mark.parametrize("kind", ["docker", "built"])
def test_a_container_prints_no_addresses_and_no_warning(
    clean_env, ui_built, monkeypatch, capsys, kind
):
    # docker-compose.yml decides what is exposed; from inside, 0.0.0.0 is simply
    # how the published port reaches the process.
    monkeypatch.setattr(config, "install_kind", lambda: kind)
    monkeypatch.setattr(sys, "platform", "win32")
    assert start(monkeypatch, BIND="0.0.0.0") == 0
    captured = capsys.readouterr()
    assert (captured.out, captured.err) == ("", "")


@pytest.mark.parametrize(("kind", "platform", "semantic", "installed", "fix"), [
    # A pull put the published image in place of one built from the source.
    ("built", "win32", "true", False, "docker compose up -d --build"),
    ("clone", "win32", "true", False, r'.venv\Scripts\python -m pip install -e ".[semantic]"'),
    ("zip", "linux", "true", False, '.venv/bin/python -m pip install -e ".[semantic]"'),
    ("built", "linux", "true", True, None),
    ("docker", "linux", "false", False, None),
])
def test_semantic_memory_asked_for_and_missing_is_said_at_start_with_the_fix(
    clean_env, ui_built, monkeypatch, capsys, kind, platform, semantic, installed, fix
):
    """Without it memory recalls the newest facts, which nothing else on screen tells."""
    monkeypatch.setattr(config, "install_kind", lambda: kind)
    monkeypatch.setattr(config, "semantic_installed", lambda: installed)
    monkeypatch.setattr(sys, "platform", platform)
    assert start(monkeypatch, SEMANTIC=semantic) == 0
    err = capsys.readouterr().err
    if fix:
        assert "SEMANTIC=true" in err and fix in err
    else:
        assert "SEMANTIC" not in err


def test_the_file_decides_where_to_listen(clean_env, tmp_path, monkeypatch, capsys, port):
    env_file = tmp_path / "custom.env"
    env_file.write_text(f"PORT={port}\nEVERMIND_GATE_PASSWORD=from-file\n", encoding="utf-8")
    monkeypatch.setattr(config, "default_env_file", lambda: env_file)
    assert launch.main(["--check"]) == 0
    assert (capsys.readouterr().out, os.environ["EVERMIND_GATE_PASSWORD"]) == (f"{port}\n", "from-file")


def test_no_env_file_leaves_the_file_unread(clean_env, tmp_path, monkeypatch):
    env_file = tmp_path / "custom.env"
    env_file.write_text("EVERMIND_GATE_PASSWORD=from-file\n", encoding="utf-8")
    monkeypatch.setattr(config, "default_env_file", lambda: env_file)
    assert start(monkeypatch, "--check") == 0
    assert "EVERMIND_GATE_PASSWORD" not in os.environ


@pytest.mark.parametrize("make", [
    lambda p: p.write_bytes(b"A=\xff\xfe\n"),
    lambda p: p.mkdir(),  # a folder where a file is expected: an OSError
])
def test_a_file_that_cannot_be_read_names_it_and_exits(clean_env, tmp_path, monkeypatch, capsys, make):
    env_file = tmp_path / "custom.env"
    make(env_file)
    monkeypatch.setattr(config, "default_env_file", lambda: env_file)
    assert launch.main(["--check"]) == 1
    captured = capsys.readouterr()
    assert captured.out == "" and captured.err.startswith(f"Cannot read {env_file}: ")
