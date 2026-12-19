"""Fetch OpenUI's published browser bundle from npm, verify it, and put it in the package.

    make openui                  fetch the pinned version again
    make openui VERSION=0.2.4    move the pin to another version

The pin is specpulse/resources/openui/source.json. A fetch of the pinned version must
match the integrity recorded there. Another version takes its integrity from the
registry, and the changed source.json shows it for review.
"""

import base64
import hashlib
import http.client
import io
import json
import re
import sys
import tarfile
import urllib.error
import urllib.request
from pathlib import Path
from typing import Dict, List, Tuple

PACKAGE = "@openuidev/browser-bundle"
REGISTRY = "https://registry.npmjs.org"
ROOT = Path(__file__).resolve().parent.parent
TARGET = ROOT / "specpulse" / "resources" / "openui"
SOURCE = "source.json"
MEMBERS = {
    "package/dist/openui-bundle.min.js": "openui-bundle.min.js",
    "package/dist/openui-styles.css": "openui-styles.css",
    "package/LICENSE": "LICENSE",
}
VERSION = re.compile(r"\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?")


def integrity_of(archive: bytes) -> str:
    """The digest of an archive in the form the npm registry publishes."""
    return "sha512-" + base64.b64encode(hashlib.sha512(archive).digest()).decode("ascii")


def unpack(archive: bytes) -> Dict[str, bytes]:
    """The renderer files of a package archive, under the names the package gives them."""
    files: Dict[str, bytes] = {}
    with tarfile.open(fileobj=io.BytesIO(archive), mode="r:gz") as package:
        for member, name in MEMBERS.items():
            try:
                handle = package.extractfile(member)
            except KeyError:
                handle = None
            if handle is None:
                raise ValueError(f"The archive has no file {member}, so its layout changed.")
            files[name] = handle.read()
    return files


def install(archive: bytes, version: str, integrity: str, target: Path) -> None:
    """Write the renderer and its record, once the archive matches its integrity."""
    received = integrity_of(archive)
    if received != integrity:
        raise ValueError(
            f"The download of {PACKAGE}@{version} does not match its pin.\n"
            f"  expected {integrity}\n  received {received}"
        )
    files = unpack(archive)
    record = {
        "package": PACKAGE,
        "version": version,
        "integrity": integrity,
        "files": {name: hashlib.sha256(files[name]).hexdigest() for name in sorted(files)},
    }
    target.mkdir(parents=True, exist_ok=True)
    for name, data in files.items():
        (target / name).write_bytes(data)
    (target / SOURCE).write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")


def read_pin(source: Path) -> Tuple[str, str]:
    """The pinned version and its integrity, or two empty strings before the first fetch."""
    if not source.is_file():
        return "", ""
    record = json.loads(source.read_text(encoding="utf-8"))
    return str(record["version"]), str(record["integrity"])


def download(url: str) -> bytes:
    if not url.startswith("https://"):
        raise ValueError(f"Refusing to download from {url}, which is not an https address.")
    with urllib.request.urlopen(url, timeout=60) as response:
        data: bytes = response.read()
    return data


def fail(message: str) -> int:
    print(f"{message}\nNothing changed.", file=sys.stderr)
    return 1


def main(arguments: List[str]) -> int:
    source = TARGET / SOURCE
    pinned_version, pinned_integrity = read_pin(source)
    version = arguments[0] if arguments else pinned_version
    if not VERSION.fullmatch(version):
        return fail(f"Name a version of {PACKAGE}. For example: make openui VERSION=0.2.2")
    try:
        dist = json.loads(download(f"{REGISTRY}/{PACKAGE}/{version}")).get("dist", {})
        if not {"tarball", "integrity"} <= set(dist):
            raise ValueError(f"The registry's answer for {PACKAGE}@{version} names no archive.")
        integrity = pinned_integrity if version == pinned_version else str(dist["integrity"])
        archive = download(str(dist["tarball"]))
    except urllib.error.HTTPError as error:
        if error.code != 404:
            return fail(f"{REGISTRY} answered {error.code}. Run again: make openui")
        return fail(
            f"{REGISTRY} has no version {version} of {PACKAGE}.\n"
            f"Its versions: https://www.npmjs.com/package/{PACKAGE}?activeTab=versions"
        )
    except (OSError, http.client.HTTPException) as error:
        reason = getattr(error, "reason", error)
        return fail(f"The download from {REGISTRY} failed: {reason}. Run again: make openui")
    except ValueError as error:
        return fail(str(error))
    try:
        install(archive, version, integrity, TARGET)
    except ValueError as error:
        return fail(str(error))
    if version == pinned_version:
        print(f"OpenUI renderer {version} fetched and verified against its pin. Try: make demo")
    else:
        was = f", was {pinned_version}" if pinned_version else ""
        print(f"OpenUI renderer pinned at {version}{was}.")
        print(f"Review {source.relative_to(ROOT)}, then run: make test")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
