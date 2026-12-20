"""
The lens page: one HTML file in which OpenUI Lang programs paint SpecPulse's report.

Numbers reach the page only as data that SpecPulse computed. A program, written by hand
or by a model, asks for them with ``Query()``, so no number on the page is typed by
whoever wrote the program.
"""

import json
import re
import sys
import tempfile
from importlib import resources
from pathlib import Path
from typing import Callable, Dict, List, Tuple

import pytest

from specpulse.cli.handlers.command_handler import CommandHandler
from specpulse.cli.main import main
from specpulse.core.amdahl import Task, analyze, demo_tasks, load_tasks
from specpulse.core.lens import lens_payload, render_lens_page

Cli = Callable[..., Tuple[int, str]]
DOGFOOD = Path(__file__).resolve().parents[3] / "docs" / "design" / "lens-plan"


def embedded_payload(page: str) -> Dict[str, object]:
    match = re.search(r'<script type="application/json" id="lens-data">(.*?)</script>', page)
    assert match, "the page embeds no payload"
    payload: Dict[str, object] = json.loads(match.group(1))
    return payload


@pytest.fixture
def specpulse(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> Cli:
    monkeypatch.setattr(CommandHandler, "_check_for_updates", lambda self: None)
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))

    def run(folder: Path, *arguments: str) -> Tuple[int, str]:
        monkeypatch.chdir(folder)
        monkeypatch.setattr(sys, "argv", ["specpulse", "--no-color", *arguments])
        try:
            main()
        except SystemExit as stop:
            return (stop.code if isinstance(stop.code, int) else 1), capsys.readouterr().out
        return 0, capsys.readouterr().out

    return run


class TestThePayload:
    def test_it_carries_the_task_graph_so_the_browser_can_recompute_the_bounds(self) -> None:
        """What-if lenses and the self-check need hours and order, not only the totals."""
        tasks = demo_tasks()
        payload = lens_payload(analyze("demo", tasks), tasks)

        graph: List[Dict[str, object]] = payload["graph"]  # type: ignore[assignment]
        by_id = {node["id"]: node for node in graph}
        assert len(graph) == len(tasks)
        for task in tasks:
            assert by_id[task.id]["hours"] == task.hours
            assert by_id[task.id]["serial_hours"] == task.serial_hours
            assert by_id[task.id]["depends_on"] == list(task.depends_on)

    def test_it_carries_the_verdict_in_the_words_the_terminal_uses(self) -> None:
        tasks = demo_tasks()
        payload = lens_payload(analyze("demo", tasks), tasks)

        text: Dict[str, str] = payload["text"]  # type: ignore[assignment]
        assert text["headline"] == "At most 1.82 times faster, however many agents you add"
        assert text["reason"].startswith("One agent needs 20.5 hours")


class TestThePage:
    def page(self, tasks: List[Task]) -> str:
        return render_lens_page("demo", lens_payload(analyze("demo", tasks), tasks))

    def test_a_title_cannot_close_the_payload_script(self) -> None:
        """Task titles come from files anyone can write."""
        tasks = [Task("T1", "</script><script>alert(1)</script>", 1.0)]

        page = self.page(tasks)

        assert "</script><script>alert(1)" not in page
        graph: List[Dict[str, str]] = embedded_payload(page)["graph"]  # type: ignore[assignment]
        assert graph[0]["title"] == "</script><script>alert(1)</script>"

    def test_an_inlined_file_cannot_end_its_own_tag(self, monkeypatch: pytest.MonkeyPatch) -> None:
        """`make openui` can pull a renderer whose code holds `</script`."""
        monkeypatch.setattr(
            "specpulse.core.lens.bundle", lambda: ("s='</script><b>'", "a{content:'</STYLE>'}")
        )

        page = self.page(demo_tasks())

        assert page.count("</script>") == 3
        assert page.lower().count("</style>") == 2

    def test_the_page_forbids_remote_images_so_a_painted_lens_cannot_leak_data(self) -> None:
        """A program could put report data into an image address; the browser fetches those."""
        page = self.page(demo_tasks())

        policy = re.search(r'http-equiv="Content-Security-Policy" content="([^"]+)"', page)
        assert policy, "the page sets no content security policy"
        rules = dict(rule.strip().split(" ", 1) for rule in policy.group(1).split(";") if rule)
        assert rules["img-src"] == "data: blob:"
        assert rules["default-src"] == "'none'"

    def test_the_page_loads_nothing_from_elsewhere(self) -> None:
        page = self.page(demo_tasks())

        assert not re.search(r'<(script|link|img)[^>]+(src|href)="(https?:)?//', page)
        assert "window.__OpenUI" in page
        assert "SpecPulseLens" in page


class TestTheCommand:
    def test_lens_writes_the_lens_page_next_to_the_static_one(
        self, specpulse: Cli, tmp_path: Path
    ) -> None:
        code, printed = specpulse(tmp_path, "amdahl", "--demo", "--lens")

        page = tmp_path / "specpulse-amdahl-demo.lens.html"
        assert code == 0
        assert str(page) in printed
        payload = embedded_payload(page.read_text(encoding="utf-8"))
        report: Dict[str, float] = payload["report"]  # type: ignore[assignment]
        assert report["floor_hours"] == 11.25

    def test_tasks_reads_a_folder_outside_any_project(self, specpulse: Cli, tmp_path: Path) -> None:
        """The repository's own plan is a folder of task files, not a SpecPulse project."""
        code, printed = specpulse(tmp_path, "amdahl", "--tasks", str(DOGFOOD), "--json")

        assert code == 0
        assert json.loads(printed)["feature"] == "lens-plan"

    def test_lens_and_json_cannot_go_together(self, specpulse: Cli, tmp_path: Path) -> None:
        code, printed = specpulse(tmp_path, "amdahl", "--demo", "--lens", "--json")

        assert code != 0
        assert "--json writes no page" in printed

    @pytest.mark.parametrize("other", [["--demo"], ["login"]])
    def test_tasks_names_its_own_input(
        self, specpulse: Cli, tmp_path: Path, other: List[str]
    ) -> None:
        """Two inputs for one report: refuse, so the report never shows the other one."""
        code, printed = specpulse(tmp_path, "amdahl", "--tasks", str(DOGFOOD), *other, "--json")

        assert code != 0
        assert "--tasks" in printed


class TestTheRepositoryPaintsItsOwnPlan:
    def test_the_lens_plan_is_a_valid_task_graph(self) -> None:
        """The dogfood data: the plan of this page, read by the command it extends."""
        tasks = load_tasks(DOGFOOD, 0.0)

        report = analyze("lens", tasks)

        assert 1.0 <= report.limit <= report.tasks


# Hand-written lines left beneath OpenUI; the home repo's OpenUI borrow row holds the same
# ceiling, and it only goes down.
LENS_JS_CEILING = 811


def test_lens_page_code_stays_under_its_ceiling() -> None:
    lens_js = resources.files("specpulse") / "resources" / "lens" / "lens.js"
    assert len(lens_js.read_text(encoding="utf-8").splitlines()) <= LENS_JS_CEILING
