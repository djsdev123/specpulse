"""
The lens page: SpecPulse's report as data that OpenUI Lang programs paint in the browser.

The page embeds the renderer, ``lens.js`` and one JSON payload. Lenses query the payload
through tools, so the numbers on the page are the numbers SpecPulse computed.
"""

import dataclasses
import html
import json
import re
from importlib import resources
from pathlib import Path
from typing import Dict, Sequence

from ..utils.error_handler import ResourceError
from .amdahl import Report, Task, bundle, verdict

PAYLOAD_VERSION = 1
POLICY = "; ".join(
    [
        "default-src 'none'",
        "script-src 'unsafe-inline'",
        "style-src 'unsafe-inline'",
        "img-src data: blob:",
        "font-src data:",
        "connect-src *",
        "base-uri 'none'",
        "form-action 'none'",
    ]
)


def lens_payload(report: Report, tasks: Sequence[Task]) -> Dict[str, object]:
    """Everything a lens may show: the report, its verdict in words, and the task graph."""
    headline, reason = verdict(report)
    return {
        "version": PAYLOAD_VERSION,
        "report": dataclasses.asdict(report),
        "text": {"headline": headline, "reason": reason},
        "graph": [
            {
                "id": task.id,
                "title": task.title,
                "hours": task.hours,
                "serial_hours": task.serial_hours,
                "depends_on": list(task.depends_on),
            }
            for task in sorted(tasks, key=lambda task: task.id)
        ],
    }


def _lens_files() -> Dict[str, str]:
    folder = resources.files("specpulse") / "resources" / "lens"
    files = {name: folder / name for name in ("lens.js", "lens.css")}
    if not all(path.is_file() for path in files.values()):
        raise ResourceError("lens page", Path(str(folder)))
    return {name: path.read_text(encoding="utf-8") for name, path in files.items()}


def _inline(value: str) -> str:
    return re.sub(r"</(script|style)", r"<\\/\1", value, flags=re.IGNORECASE)


def render_lens_page(title: str, payload: Dict[str, object]) -> str:
    """One HTML file: the shell, the renderer, the lens runtime and the payload."""
    script, styles = bundle()
    lens = _lens_files()
    data = json.dumps(payload, ensure_ascii=False).replace("<", "\\u003c")
    return "".join(
        [
            '<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n',
            f'<meta http-equiv="Content-Security-Policy" content="{POLICY}">\n',
            '<meta name="viewport" content="width=device-width, initial-scale=1">\n',
            f"<title>{html.escape(title)}</title>\n",
            f"<style>{_inline(styles)}</style>\n<style>{_inline(lens['lens.css'])}</style>\n",
            '</head>\n<body>\n<div id="lens-app"></div>\n',
            f'<script type="application/json" id="lens-data">{data}</script>\n',
            f"<script>{_inline(script)}</script>\n",
            f"<script>{_inline(lens['lens.js'])}</script>\n",
            "</body>\n</html>\n",
        ]
    )


def write_lens_page(report: Report, tasks: Sequence[Task], out: Path) -> Path:
    """Write the lens page of `report` to `out` and return `out`."""
    out.parent.mkdir(parents=True, exist_ok=True)
    page = render_lens_page(f"Lenses: {report.feature}", lens_payload(report, tasks))
    out.write_text(page, encoding="utf-8")
    return out
