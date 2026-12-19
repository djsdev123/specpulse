"""
The OpenUI renderer in the package is borrowed, never edited here.

Each test pins where its bytes come from: the published package that ``source.json``
names, fetched and verified by ``scripts/openui_fetch.py``.
"""

import base64
import hashlib
import http.client
import importlib.util
import io
import json
import tarfile
from importlib import resources
from pathlib import Path
from types import ModuleType
from typing import Dict

import pytest

FETCH_SCRIPT = Path(__file__).resolve().parents[3] / "scripts" / "openui_fetch.py"
PUBLISHED: Dict[str, bytes] = {
    "package/dist/openui-bundle.min.js": b"window.__OpenUI = {};",
    "package/dist/openui-styles.css": b"body {}",
    "package/LICENSE": b"MIT License",
}


def load_fetch() -> ModuleType:
    spec = importlib.util.spec_from_file_location("openui_fetch", FETCH_SCRIPT)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def archive_of(members: Dict[str, bytes]) -> bytes:
    """A package archive as the npm registry serves it: gzip, members under ``package/``."""
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as package:
        for name, data in members.items():
            info = tarfile.TarInfo(name)
            info.size = len(data)
            package.addfile(info, io.BytesIO(data))
    return buffer.getvalue()


def registry_integrity(archive: bytes) -> str:
    return "sha512-" + base64.b64encode(hashlib.sha512(archive).digest()).decode("ascii")


class TestTheRendererIsThePinnedPackage:
    def test_every_renderer_file_has_the_bytes_its_source_records(self) -> None:
        """
        A changed byte means a hand edit or a half-finished update, and every page
        would then run code that nobody published.
        """
        folder = resources.files("specpulse") / "resources" / "openui"
        source = json.loads((folder / "source.json").read_text(encoding="utf-8"))

        assert set(source["files"]) == {"LICENSE", "openui-bundle.min.js", "openui-styles.css"}
        for name, digest in source["files"].items():
            assert hashlib.sha256((folder / name).read_bytes()).hexdigest() == digest, name


class TestFetchingTheRenderer:
    def test_a_download_that_differs_from_its_pin_is_refused_and_writes_nothing(
        self, tmp_path: Path
    ) -> None:
        """The pin is the only thing between a tampered download and every page."""
        fetch = load_fetch()
        pinned = registry_integrity(archive_of(PUBLISHED))
        tampered = archive_of({**PUBLISHED, "package/dist/openui-bundle.min.js": b"evil();"})

        with pytest.raises(ValueError, match="does not match its pin"):
            fetch.install(tampered, "0.2.2", pinned, tmp_path)

        assert list(tmp_path.iterdir()) == []

    def test_a_matching_download_lands_with_a_record_of_each_file(self, tmp_path: Path) -> None:
        """The record is what lets a later check tell the published bytes from an edit."""
        fetch = load_fetch()
        archive = archive_of(PUBLISHED)

        fetch.install(archive, "9.9.9", registry_integrity(archive), tmp_path)

        source = json.loads((tmp_path / "source.json").read_text(encoding="utf-8"))
        assert (tmp_path / "openui-bundle.min.js").read_bytes() == b"window.__OpenUI = {};"
        assert source["package"] == "@openuidev/browser-bundle"
        assert source["version"] == "9.9.9"
        assert source["integrity"] == registry_integrity(archive)
        assert source["files"] == {
            "LICENSE": hashlib.sha256(b"MIT License").hexdigest(),
            "openui-bundle.min.js": hashlib.sha256(b"window.__OpenUI = {};").hexdigest(),
            "openui-styles.css": hashlib.sha256(b"body {}").hexdigest(),
        }

    def test_a_version_that_moved_its_files_names_the_missing_one_and_writes_nothing(
        self, tmp_path: Path
    ) -> None:
        """A renderer without its stylesheet or license must not replace a whole one."""
        fetch = load_fetch()
        moved = archive_of({k: v for k, v in PUBLISHED.items() if not k.endswith(".css")})

        with pytest.raises(ValueError, match="package/dist/openui-styles.css"):
            fetch.install(moved, "9.9.9", registry_integrity(moved), tmp_path)

        assert list(tmp_path.iterdir()) == []

    @pytest.mark.parametrize(
        "broken", [TimeoutError("timed out"), http.client.IncompleteRead(b"half")]
    )
    def test_a_transfer_that_breaks_off_changes_nothing_and_names_the_next_command(
        self,
        broken: Exception,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
        capsys: pytest.CaptureFixture[str],
    ) -> None:
        """A lost connection is ordinary, so the answer is the command to run, not a traceback."""
        fetch = load_fetch()

        def download(url: str) -> bytes:
            raise broken

        monkeypatch.setattr(fetch, "download", download)
        monkeypatch.setattr(fetch, "TARGET", tmp_path)

        assert fetch.main(["0.2.2"]) == 1
        assert "Run again: make openui" in capsys.readouterr().err
        assert list(tmp_path.iterdir()) == []

    def test_a_failed_write_is_not_reported_as_a_failed_download(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """
        "Nothing changed" would be false once a write has started, so a disk error
        stays an error of its own.
        """
        fetch = load_fetch()
        archive = archive_of(PUBLISHED)
        answer = {"dist": {"tarball": "https://registry/archive", "integrity": "unused"}}
        served = {"https://registry/archive": archive}

        def download(url: str) -> bytes:
            return served.get(url, json.dumps(answer).encode("utf-8"))

        def install(*arguments: object) -> None:
            raise PermissionError("read-only folder")

        monkeypatch.setattr(fetch, "download", download)
        monkeypatch.setattr(fetch, "install", install)
        monkeypatch.setattr(fetch, "TARGET", tmp_path)

        with pytest.raises(PermissionError):
            fetch.main(["0.2.2"])
