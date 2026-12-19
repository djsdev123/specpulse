"""
Amdahl analysis of a feature's task graph.

Each test pins a fact the numbers must keep telling the truth about: what no agent
count can speed up, that the limit is a bound and not a sample, which task to shrink
first, which task files count, and that the page shows every section it was given.
"""

import json
import random
import re
import sys
import tempfile
import webbrowser
from pathlib import Path
from typing import Callable, List, Tuple

import pytest

from specpulse.cli.handlers.command_handler import CommandHandler
from specpulse.cli.main import main
from specpulse.core.amdahl import (
    Report,
    Task,
    amdahl,
    analyze,
    bundle,
    demo_tasks,
    feature_dir,
    finish_hours,
    load_tasks,
    render_page,
    to_openui,
    verdict,
)
from specpulse.utils.error_handler import ValidationError

Cli = Callable[..., Tuple[int, str]]

DIAMOND: List[Task] = [
    Task("A", "Start", 1.0),
    Task("B", "Slow branch", 5.0, depends_on=("A",)),
    Task("C", "Fast branch", 1.0, depends_on=("A",)),
    Task("D", "Join", 1.0, depends_on=("B", "C")),
]


def write_task(folder: Path, name: str, frontmatter: str) -> None:
    folder.mkdir(parents=True, exist_ok=True)
    (folder / name).write_text(f"---\n{frontmatter}---\n\n## Metadata\n", encoding="utf-8")


def random_tasks(draw: random.Random, lane_hours: List[float]) -> List[Task]:
    tasks: List[Task] = []
    for index in range(draw.randint(1, 7)):
        earlier = tuple(task.id for task in tasks if draw.random() < 0.3)
        hours, serial = draw.choice([0.5, 1.0, 3.0]), draw.choice(lane_hours)
        tasks.append(Task(f"T{index}", "Any", hours, serial, earlier))
    return tasks


class TestWhatAgentsCannotSpeedUp:
    def test_a_chain_gains_nothing_from_more_agents(self) -> None:
        """Tasks that each wait on the one before are all serial: the limit is 1x."""
        tasks: List[Task] = [
            Task("A", "First", 2.0),
            Task("B", "Second", 2.0, depends_on=("A",)),
            Task("C", "Third", 2.0, depends_on=("B",)),
        ]

        report: Report = analyze("chain", tasks)

        assert report.serial_share == 1.0
        assert report.limit == 1.0
        assert report.enough_agents == 1
        assert report.longest_chain == ("A", "B", "C")
        assert verdict(report)[0] == "More agents will not make this faster"

    def test_independent_tasks_scale_with_the_agents(self) -> None:
        """With nothing shared, four tasks finish four times sooner on four agents."""
        tasks = [Task(name, name, 1.0) for name in "ABCD"]

        report: Report = analyze("independent", tasks)

        assert report.limit == 4.0
        assert report.serial_share == 0.25
        assert finish_hours(tasks, 2) == 2.0

    def test_the_shared_lane_caps_tasks_that_do_not_depend_on_each_other(self) -> None:
        """One hour of shipping each, one at a time, is a floor no agent count removes."""
        tasks = [Task(name, name, hours=1.0, serial_hours=1.0) for name in "ABCD"]

        report: Report = analyze("shipping", tasks)

        assert report.work_hours == 8.0
        assert (report.chain_hours, report.lane_hours, report.floor_hours) == (2.0, 5.0, 5.0)
        assert report.limit == 1.6
        assert "one lane they share" in verdict(report)[1]

    def test_a_slow_ship_step_becomes_the_limit_of_the_same_tasks(self) -> None:
        """Ten tasks at two hours each in the lane outlast the longest chain of them."""
        report: Report = analyze("demo", demo_tasks(ship_hours=2.0))

        assert (report.chain_hours, report.lane_hours, report.floor_hours) == (20.0, 21.0, 21.0)
        assert "one lane they share" in verdict(report)[1]

    def test_the_law_matches_the_textbook_formula(self) -> None:
        """A quarter serial gives 16/7 on four agents and can never pass 4x."""
        assert amdahl(0.25, 1) == 1.0
        assert amdahl(0.25, 4) == pytest.approx(16 / 7)
        assert amdahl(0.25, 10**9) == pytest.approx(4.0, rel=1e-6)

    def test_the_curve_runs_from_one_agent_to_one_agent_per_task(self) -> None:
        """The chart must start at 1x and stay under the limit it is drawn against."""
        report: Report = analyze("demo", demo_tasks())

        assert [point.agents for point in report.curve] == [1, 2, 4, 8, 10]
        assert (report.curve[0].simulated, report.curve[0].amdahl) == (1.0, 1.0)
        assert all(point.simulated <= report.limit for point in report.curve)
        assert "longest chain" in verdict(report)[1]

    def test_enough_agents_is_the_fewest_within_ten_percent_of_the_best_schedule(self) -> None:
        """Paying for agents past this count buys under a tenth more speed."""
        report: Report = analyze("pair", [Task("A", "One", 1.0), Task("B", "Two", 1.0)])

        assert report.limit == 2.0
        assert report.enough_agents == 2
        assert analyze("demo", demo_tasks()).enough_agents == 2


class TestTheLimitIsABound:
    def test_a_small_team_that_beats_a_crowded_lane_still_stays_under_the_limit(self) -> None:
        """
        Two agents beat the one-agent-per-task schedule here, because five short tasks
        queue ahead of the one that unlocks ten hours of work. A limit taken from that
        schedule would promise less than the curve then shows.
        """
        tasks = [Task("X", "Unlocks Y", 1.5, 1.0), Task("Y", "Long", 10.0, depends_on=("X",))]
        tasks += [Task(f"U{index}", "Short", 1.0, 1.0) for index in range(1, 6)]

        report: Report = analyze("crowded lane", tasks)

        assert report.floor_hours == 12.5
        for agents in range(1, len(tasks) + 1):
            assert finish_hours(tasks, agents) >= report.floor_hours

    def test_no_schedule_of_any_random_task_set_finishes_before_the_floor(self) -> None:
        """The headline says "at most"; one counterexample would make it false."""
        draw = random.Random(7)
        for _ in range(300):
            tasks = random_tasks(draw, lane_hours=[0.0, 0.0, 0.5, 2.0])
            report: Report = analyze("random", tasks)

            assert finish_hours(tasks, 1) == pytest.approx(report.work_hours)
            for agents in range(1, len(tasks) + 1):
                assert finish_hours(tasks, agents) >= report.floor_hours - 1e-9


class TestTheScheduleKeepsAgentsBusy:
    def test_without_lane_time_no_schedule_is_slower_than_amdahls_curve(self) -> None:
        """
        An agent never idles while a task is ready, so the time Amdahl's law gives a
        team is the slowest its schedule can be. A slower one would waste agents and
        make the curve promise too little.
        """
        draw = random.Random(11)
        for _ in range(300):
            tasks = random_tasks(draw, lane_hours=[0.0])
            report: Report = analyze("random", tasks)
            work, floor = report.work_hours, report.floor_hours

            for agents in range(1, len(tasks) + 1):
                assert finish_hours(tasks, agents) <= floor + (work - floor) / agents + 1e-9


class TestWhereToShrinkTheLimit:
    def test_levers_rank_the_task_whose_removal_moves_the_finish_line_most(self) -> None:
        """Only work on the longest chain moves the finish line; the slow branch moves it most."""
        report: Report = analyze("diamond", DIAMOND)

        assert [(lever.id, lever.saves_hours) for lever in report.levers][0] == ("B", 4.0)
        assert "C" not in [lever.id for lever in report.levers]

    def test_steps_group_the_tasks_that_can_start_together(self) -> None:
        """A dispatcher hands one group to as many agents as it holds."""
        assert analyze("diamond", DIAMOND).steps == (("A",), ("B", "C"), ("D",))


class TestRefusingWhatCannotBeAnswered:
    def test_an_unknown_dependency_names_the_task_and_the_missing_id(self) -> None:
        with pytest.raises(ValidationError, match="Task B depends on Z"):
            analyze("broken", [Task("A", "One"), Task("B", "Two", depends_on=("Z",))])

    def test_a_circle_names_the_tasks_in_it(self) -> None:
        tasks = [Task("A", "One", depends_on=("B",)), Task("B", "Two", depends_on=("A",))]

        with pytest.raises(ValidationError, match="circle: .*A.*B|circle: .*B.*A"):
            analyze("circle", tasks)

    def test_a_repeated_id_is_refused(self) -> None:
        with pytest.raises(ValidationError, match="more than once: A"):
            analyze("twice", [Task("A", "One"), Task("A", "Again")])

    def test_no_open_task_is_refused(self) -> None:
        with pytest.raises(ValidationError, match="no open tasks"):
            analyze("empty", [])

    @pytest.mark.parametrize("hours", [-1.0, float("inf"), float("nan")])
    def test_hours_that_are_not_an_amount_of_time_name_the_task(self, hours: float) -> None:
        with pytest.raises(ValidationError, match="Task A needs hours"):
            analyze("odd", [Task("A", "One", hours)])


class TestReadingSpecPulseTaskFiles:
    def test_it_reads_the_frontmatter_the_task_generator_writes(self, tmp_path: Path) -> None:
        """Hours default to one, so a breakdown without estimates still gets an answer."""
        write_task(tmp_path, "task-001.md", "id: task-001\nstatus: todo\ntitle: Schema\n")
        write_task(
            tmp_path,
            "task-002.md",
            "id: task-002\nstatus: todo\ntitle: API\ndependencies:\n- task-001\n"
            "estimated_hours: 3\nserial_hours: 0.5\n",
        )

        tasks = load_tasks(tmp_path, ship_hours=0.25)

        assert tasks == [
            Task("task-001", "Schema", 1.0, 0.25),
            Task("task-002", "API", 3.0, 0.5, ("task-001",)),
        ]

    @pytest.mark.parametrize("status", ["done", "completed", "cancelled"])
    def test_a_closed_task_no_longer_counts_or_blocks(self, tmp_path: Path, status: str) -> None:
        """The answer is about the work that is left."""
        write_task(tmp_path, "task-001.md", f"id: task-001\nstatus: {status}\ntitle: Schema\n")
        write_task(tmp_path, "task-002.md", "id: task-002\ntitle: API\ndependencies: [task-001]\n")

        assert load_tasks(tmp_path) == [Task("task-002", "API")]

    def test_a_folder_without_frontmatter_says_what_a_task_file_starts_with(
        self, tmp_path: Path
    ) -> None:
        (tmp_path / "notes.md").write_text("# Notes\n", encoding="utf-8")

        with pytest.raises(ValidationError, match="id: T001"):
            load_tasks(tmp_path)

    def test_hours_that_are_not_a_number_name_the_file(self, tmp_path: Path) -> None:
        write_task(tmp_path, "task-001.md", "id: task-001\nestimated_hours: soon\n")

        with pytest.raises(ValidationError, match="task-001.md"):
            load_tasks(tmp_path)

    def test_dependencies_that_are_not_a_list_name_the_file(self, tmp_path: Path) -> None:
        write_task(tmp_path, "task-001.md", "id: task-001\ndependencies: 5\n")

        with pytest.raises(ValidationError, match="task-001.md: dependencies"):
            load_tasks(tmp_path)

    def test_a_feature_is_found_by_its_number_or_alone(self, tmp_path: Path) -> None:
        """Nobody should have to type 001-user-authentication in full."""
        (tmp_path / "001-login").mkdir()

        assert feature_dir(tmp_path, None).name == "001-login"

        (tmp_path / "002-billing").mkdir()

        assert feature_dir(tmp_path, "002").name == "002-billing"
        assert feature_dir(tmp_path, "001-login").name == "001-login"
        with pytest.raises(ValidationError, match="001-login, 002-billing"):
            feature_dir(tmp_path, None)
        with pytest.raises(ValidationError, match="No task folder matches 003"):
            feature_dir(tmp_path, "003")

    def test_a_project_without_tasks_points_at_the_demo(self, tmp_path: Path) -> None:
        with pytest.raises(ValidationError, match="specpulse amdahl --demo"):
            feature_dir(tmp_path / "tasks", None)


class TestThePage:
    def test_every_section_is_defined_once_and_listed_by_the_root(self) -> None:
        """OpenUI drops a statement the root does not reach, without an error."""
        document = to_openui(analyze("demo", demo_tasks()))

        defined = re.findall(r"^(\w+) = ", document, flags=re.MULTILINE)
        root = re.match(r"root = Card\(\[(.*?)\]\)\n", document)

        assert root is not None and defined[0] == "root"
        assert sorted(defined[1:]) == sorted(root.group(1).split(", "))
        assert len(set(defined)) == len(defined)

    def test_a_feature_name_with_quotes_stays_inside_its_string(self) -> None:
        """A name must not be able to end its string and add statements of its own."""
        name = 'say "hi"\\ then\nroot = Card([])'

        header = to_openui(analyze(name, demo_tasks())).splitlines()[1]

        assert header.startswith("header = CardHeader(")
        assert json.loads(header[len("header = CardHeader(") :].rsplit(", ", 1)[0]) == (
            f"Amdahl's law: {name}"
        )

    def test_tied_chains_say_so_instead_of_showing_an_empty_table(self) -> None:
        tasks = [Task("A", "One", 1.0), Task("B", "Two", 1.0)]

        assert "No single task moves the finish line" in to_openui(analyze("tie", tasks))

    def test_the_page_cannot_be_broken_out_of_by_its_document_or_title(self) -> None:
        """Task titles come from files anyone can write; none may become markup."""
        hostile = '</script><script>alert("x")</script>'

        page = render_page(hostile, hostile, "window.__OpenUI = {};", "body {}")

        assert page.count("<script") == 3
        assert "<title>&lt;/script&gt;" in page
        embedded = re.search(r'id="openui">(.*?)</script>', page, flags=re.DOTALL)
        assert embedded is not None and json.loads(embedded.group(1)) == hostile


@pytest.fixture
def specpulse(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> Cli:
    """Run the command line in this process; returns (exit code, what it printed)."""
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


class TestTheCommand:
    def test_the_demo_prints_only_json_and_writes_no_page(
        self, specpulse: Cli, tmp_path: Path
    ) -> None:
        """A script reads the numbers; a stray line or file would break it."""
        code, printed = specpulse(tmp_path, "amdahl", "--demo", "--json")

        report = json.loads(printed)
        assert code == 0
        assert (report["work_hours"], report["floor_hours"]) == (20.5, 11.25)
        assert report["levers"][0]["id"] == "T009"
        assert not list(tmp_path.rglob("*.html"))

    def test_the_demo_needs_no_project_and_writes_its_page(
        self, specpulse: Cli, tmp_path: Path
    ) -> None:
        code, printed = specpulse(tmp_path, "amdahl", "--demo")

        assert code == 0
        assert "At most 1.82 times faster" in printed
        assert (tmp_path / "specpulse-amdahl-demo.html").is_file()

    def test_open_hands_the_browser_the_page_as_a_file_address(
        self, specpulse: Cli, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        opened: List[str] = []

        def take(address: str) -> bool:
            opened.append(address)
            return True

        monkeypatch.setattr(webbrowser, "open", take)

        code, printed = specpulse(tmp_path, "amdahl", "--demo", "--open")

        assert code == 0
        assert opened == [(tmp_path / "specpulse-amdahl-demo.html").resolve().as_uri()]
        assert "No browser" not in printed

    def test_open_says_so_when_the_machine_has_no_browser(
        self, specpulse: Cli, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """On a server or in a container --open does nothing, and silence reads as a fault."""
        monkeypatch.setattr(webbrowser, "open", lambda address: False)

        code, printed = specpulse(tmp_path, "amdahl", "--demo", "--open")

        assert code == 0
        assert "No browser opened" in printed

    def test_a_feature_gets_its_verdict_and_a_page_that_needs_no_network(
        self, specpulse: Cli, temp_project_dir: Path
    ) -> None:
        """The page carries the renderer itself, so it opens from a file with no server."""
        tasks = temp_project_dir / ".specpulse" / "tasks" / "001-login"
        write_task(tasks, "task-001.md", "id: T001\ntitle: Schema [core]\n")
        write_task(tasks, "task-002.md", "id: T002\ntitle: API\ndependencies: [T001]\n")
        write_task(tasks, "task-003.md", "id: T003\ntitle: Docs\n")

        code, printed = specpulse(temp_project_dir, "amdahl", "001", "--ship", "0.5")

        page = temp_project_dir / ".specpulse" / "cache" / "amdahl" / "001-login.html"
        assert code == 0
        assert "At most 1.5 times faster" in printed
        assert "T001 Schema [core]" in printed
        assert bundle()[0] in page.read_text(encoding="utf-8")

    def test_a_long_title_does_not_push_the_hours_out_of_the_table(
        self, specpulse: Cli, temp_project_dir: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """A table wider than the terminal loses its narrowest column, which held the hours."""
        monkeypatch.setenv("COLUMNS", "80")
        tasks = temp_project_dir / ".specpulse" / "tasks" / "001-login"
        write_task(tasks, "task-001.md", f"id: T001\ntitle: {'Long ' * 18}\nestimated_hours: 7\n")
        write_task(tasks, "task-002.md", "id: T002\ntitle: Next\ndependencies: [T001]\n")

        code, printed = specpulse(temp_project_dir, "amdahl")

        assert code == 0
        assert re.search(r"T001 Long.*│ 7 +│ 7 +│", printed)

    def test_the_page_path_is_printed_whole(self, specpulse: Cli, temp_project_dir: Path) -> None:
        """A path broken over two lines cannot be opened by a click or a paste."""
        project = temp_project_dir / ".specpulse"
        feature = "001-a-feature-with-a-long-name"
        write_task(project / "tasks" / feature, "task-001.md", "id: T001\ntitle: Schema\n")

        code, printed = specpulse(temp_project_dir, "amdahl")

        page = (project / "cache" / "amdahl" / f"{feature}.html").resolve()
        assert code == 0
        assert f"Page: {page}" in printed

    def test_outside_a_project_it_points_at_the_demo(self, specpulse: Cli, tmp_path: Path) -> None:
        code, printed = specpulse(tmp_path, "amdahl")

        assert code == 1
        assert "specpulse amdahl --demo" in printed

    def test_json_refuses_the_options_that_ask_for_a_page(
        self, specpulse: Cli, tmp_path: Path
    ) -> None:
        """Ignoring --out in silence would leave someone waiting for a file."""
        code, printed = specpulse(tmp_path, "amdahl", "--demo", "--json", "--out", "page.html")

        assert code == 1
        assert "--json writes no page" in printed
