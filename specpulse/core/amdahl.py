"""
Amdahl's law for a feature's task graph.

More agents finish a feature sooner only up to a limit. Two things set it: the
longest chain of tasks that wait on each other, and the one lane that every task
passes through alone (gate, commit, push). This module measures both, shows how a
schedule approaches the limit as agents are added, and ranks the tasks whose
removal moves the limit most. Only ``feature_dir``, ``load_tasks``, ``bundle`` and
``write_page`` touch files.
"""

from __future__ import annotations

import heapq
import html
import json
import math
import re
from dataclasses import dataclass, replace
from graphlib import CycleError, TopologicalSorter
from importlib import resources
from pathlib import Path
from typing import Dict, List, Optional, Sequence, Tuple

import yaml

from ..utils.error_handler import ResourceError, ValidationError

CLOSED_STATES = frozenset({"done", "completed", "cancelled"})
WITHIN = 0.9
TOP_LEVERS = 5
CURVE_HEADERS = ("Agents", "Hours to finish", "Simulated schedule", "Amdahl's law")
LEVER_HEADERS = ("Task", "Hours", "Hours saved if it vanished")
_FRONTMATTER = re.compile(r"\A---\s*\n(.*?)\n---\s*(\n|\Z)", re.DOTALL)
_SHIPPED, _WORKED = 0, 1


@dataclass(frozen=True)
class Task:
    """Work any agent can do (``hours``) plus time in the one lane all tasks share."""

    id: str
    title: str
    hours: float = 1.0
    serial_hours: float = 0.0
    depends_on: Tuple[str, ...] = ()

    @property
    def cost(self) -> float:
        return self.hours + self.serial_hours


@dataclass(frozen=True)
class CurvePoint:
    """What ``agents`` achieve: hours to finish, and times faster by schedule and by law."""

    agents: int
    hours: float
    simulated: float
    amdahl: float


@dataclass(frozen=True)
class Lever:
    """A task and the hours the finish line moves if the task vanished."""

    id: str
    hours: float
    saves_hours: float


@dataclass(frozen=True)
class Report:
    """What limits a feature's speedup, and where to shrink that limit."""

    feature: str
    tasks: int
    work_hours: float
    chain_hours: float
    lane_hours: float
    floor_hours: float
    serial_share: float
    limit: float
    enough_agents: int
    longest_chain: Tuple[str, ...]
    curve: Tuple[CurvePoint, ...]
    levers: Tuple[Lever, ...]
    steps: Tuple[Tuple[str, ...], ...]
    titles: Dict[str, str]


def _graph(tasks: Sequence[Task]) -> Dict[str, Tuple[str, ...]]:
    return {task.id: task.depends_on for task in tasks}


def check(tasks: Sequence[Task]) -> None:
    """Refuse a task set the analysis cannot answer for, naming the task at fault."""
    if not tasks:
        raise ValidationError("There are no open tasks to analyse", "task")
    ids = [task.id for task in tasks]
    repeated = sorted({task_id for task_id in ids if ids.count(task_id) > 1})
    if repeated:
        raise ValidationError(f"Task ids appear more than once: {', '.join(repeated)}", "task")
    for task in tasks:
        if not (math.isfinite(task.cost) and task.hours >= 0 and task.serial_hours >= 0):
            raise ValidationError(f"Task {task.id} needs hours that are zero or more", "task")
        unknown = [dep for dep in task.depends_on if dep not in ids]
        if unknown:
            raise ValidationError(
                f"Task {task.id} depends on {', '.join(unknown)}, "
                "which is not an open task of this feature",
                "task",
                unknown,
            )
    if not any(task.cost > 0 for task in tasks):
        raise ValidationError("Every task has zero hours, so there is nothing to speed up", "task")
    try:
        TopologicalSorter(_graph(tasks)).prepare()
    except CycleError as error:
        circle = " -> ".join(error.args[1])
        raise ValidationError(f"Tasks wait on each other in a circle: {circle}", "task") from error


def parallel_steps(tasks: Sequence[Task]) -> List[Tuple[str, ...]]:
    """Tasks grouped by the earliest step they can start in; a group can run side by side."""
    sorter = TopologicalSorter(_graph(tasks))
    sorter.prepare()
    groups: List[Tuple[str, ...]] = []
    while sorter.is_active():
        ready = tuple(sorted(sorter.get_ready()))
        groups.append(ready)
        sorter.done(*ready)
    return groups


def _ends(tasks: Sequence[Task]) -> Tuple[Dict[str, float], Dict[str, Optional[str]]]:
    """Per task: the earliest hour it can be through, and the dependency that decides it."""
    by_id = {task.id: task for task in tasks}
    end: Dict[str, float] = {}
    before: Dict[str, Optional[str]] = {}
    for task_id in TopologicalSorter(_graph(tasks)).static_order():
        task = by_id[task_id]
        previous = max(task.depends_on, key=lambda dep: (end[dep], dep), default=None)
        before[task_id] = previous
        end[task_id] = task.cost + (end[previous] if previous is not None else 0.0)
    return end, before


def longest_chain(tasks: Sequence[Task]) -> Tuple[str, ...]:
    """The chain of tasks that wait on each other with the most hours in it."""
    end, before = _ends(tasks)
    last: Optional[str] = max(end, key=lambda task_id: (end[task_id], task_id))
    chain: List[str] = []
    while last is not None:
        chain.append(last)
        last = before[last]
    return tuple(reversed(chain))


def lower_bounds(tasks: Sequence[Task]) -> Tuple[float, float]:
    """
    Two finish lines that no schedule beats, whatever the number of agents.

    The first is the longest chain of tasks that wait on each other. The second is
    the shared lane: it cannot start before the first task reaches it, and it then
    serves every task in turn.
    """
    end, _ = _ends(tasks)
    queue = [task for task in tasks if task.serial_hours > 0]
    lane = 0.0
    if queue:
        first = min(end[task.id] - task.serial_hours for task in queue)
        lane = first + sum(task.serial_hours for task in queue)
    return max(end.values()), lane


def finish_hours(tasks: Sequence[Task], agents: int) -> float:
    """
    Hours until the last task is through when ``agents`` work greedily.

    A free agent takes the ready task with the longest chain still behind it, works
    its ``hours``, then holds it until the shared lane has served it for its
    ``serial_hours``. The lane serves the waiting task with the longest chain first.
    """
    if agents < 1:
        raise ValueError("agents must be at least 1")
    by_id = {task.id: task for task in tasks}
    waiting = {task.id: len(task.depends_on) for task in tasks}
    unlocks: Dict[str, List[str]] = {task.id: [] for task in tasks}
    for task in tasks:
        for dep in task.depends_on:
            unlocks[dep].append(task.id)
    behind: Dict[str, float] = {}
    for task_id in reversed(tuple(TopologicalSorter(_graph(tasks)).static_order())):
        after = max((behind[unlocked] for unlocked in unlocks[task_id]), default=0.0)
        behind[task_id] = by_id[task_id].cost + after
    ready = [(-behind[task_id], task_id) for task_id, count in waiting.items() if count == 0]
    heapq.heapify(ready)
    events: List[Tuple[float, int, str]] = []
    lane: List[Tuple[float, str]] = []
    lane_busy = False
    free, now = agents, 0.0
    while ready or events:
        while free > 0 and ready:
            task_id = heapq.heappop(ready)[1]
            free -= 1
            heapq.heappush(events, (now + by_id[task_id].hours, _WORKED, task_id))
        now = events[0][0]
        while events and events[0][0] == now:
            _, phase, task_id = heapq.heappop(events)
            if phase == _WORKED and by_id[task_id].serial_hours > 0:
                heapq.heappush(lane, (by_id[task_id].hours - behind[task_id], task_id))
                continue
            if phase == _SHIPPED:
                lane_busy = False
            free += 1
            for unlocked in unlocks[task_id]:
                waiting[unlocked] -= 1
                if waiting[unlocked] == 0:
                    heapq.heappush(ready, (-behind[unlocked], unlocked))
        if lane and not lane_busy:
            lane_busy = True
            shipping = heapq.heappop(lane)[1]
            heapq.heappush(events, (now + by_id[shipping].serial_hours, _SHIPPED, shipping))
    return now


def amdahl(serial_share: float, agents: int) -> float:
    """Amdahl's law: the speedup of ``agents`` when ``serial_share`` of the work cannot be split."""
    return 1.0 / (serial_share + (1.0 - serial_share) / agents)


def _agent_counts(tasks: int) -> List[int]:
    counts = [2**power for power in range(tasks.bit_length())]
    return counts if counts[-1] == tasks else counts + [tasks]


def analyze(feature: str, tasks: Sequence[Task]) -> Report:
    """Measure a feature's limit, what each agent count reaches, and what each task is worth."""
    check(tasks)
    ordered = sorted(tasks, key=lambda task: task.id)
    count = len(ordered)
    work = sum(task.cost for task in ordered)
    chain_hours, lane_hours = lower_bounds(ordered)
    floor = max(chain_hours, lane_hours)
    share = floor / work
    finish = {agents: finish_hours(ordered, agents) for agents in range(1, count + 1)}
    best = min(finish.values())
    levers = []
    for task in ordered:
        without = [replace(t, hours=0.0, serial_hours=0.0) if t is task else t for t in ordered]
        saved = round(floor - max(lower_bounds(without)), 6)
        if saved > 0:
            levers.append(Lever(task.id, task.cost, saved))
    levers.sort(key=lambda lever: (-lever.saves_hours, lever.id))
    return Report(
        feature=feature,
        tasks=count,
        work_hours=work,
        chain_hours=chain_hours,
        lane_hours=lane_hours,
        floor_hours=floor,
        serial_share=share,
        limit=work / floor,
        enough_agents=next(n for n in finish if finish[n] * WITHIN <= best),
        longest_chain=longest_chain(ordered),
        curve=tuple(
            CurvePoint(n, finish[n], work / finish[n], amdahl(share, n))
            for n in _agent_counts(count)
        ),
        levers=tuple(levers),
        steps=tuple(parallel_steps(ordered)),
        titles={task.id: task.title for task in ordered},
    )


def _number(value: float) -> str:
    return f"{value:.2f}".rstrip("0").rstrip(".")


def verdict(report: Report) -> Tuple[str, str]:
    """The headline and the reason behind it, the same on the page and in the terminal."""
    limit, floor, work = (_number(v) for v in (report.limit, report.floor_hours, report.work_hours))
    headline = f"At most {limit} times faster, however many agents you add"
    if report.limit < 1.005:
        headline = "More agents will not make this faster"
    reason = "the longest chain of tasks that wait on each other takes that long"
    if report.lane_hours > report.chain_hours:
        reason = "every task takes its turn in the one lane they share"
    enough = "1 agent is" if report.enough_agents == 1 else f"{report.enough_agents} agents are"
    return headline, (
        f"One agent needs {work} hours. No number of agents gets under {floor}, "
        f"because {reason}. {enough} enough: more gain less than 10%."
    )


def curve_rows(report: Report) -> List[List[str]]:
    """One row per agent count, under ``CURVE_HEADERS``."""
    return [
        [
            str(point.agents),
            _number(point.hours),
            f"{_number(point.simulated)}x",
            f"{_number(point.amdahl)}x",
        ]
        for point in report.curve
    ]


def lever_rows(report: Report) -> List[List[str]]:
    """The tasks worth shrinking first, under ``LEVER_HEADERS``."""
    return [
        [f"{lever.id} {report.titles[lever.id]}", _number(lever.hours), _number(lever.saves_hours)]
        for lever in report.levers[:TOP_LEVERS]
    ]


def _text(value: str) -> str:
    return json.dumps(value, ensure_ascii=False)


def _count(amount: int, noun: str) -> str:
    return f"{amount} {noun}" if amount == 1 else f"{amount} {noun}s"


def _array(items: Sequence[str]) -> str:
    return "[" + ", ".join(items) + "]"


def _call(component: str, *arguments: str) -> str:
    return f"{component}({', '.join(arguments)})"


def _heading(text: str) -> str:
    return _call("TextContent", _text(text), _text("large-heavy"))


def _table(headers: Sequence[str], rows: Sequence[Sequence[str]], numbers: Sequence[int]) -> str:
    columns = []
    for index, label in enumerate(headers):
        cells = [row[index] for row in rows]
        kind = "number" if index in numbers else "string"
        values = cells if index in numbers else [_text(cell) for cell in cells]
        columns.append(_call("Col", _text(label), _array(values), _text(kind)))
    return _call("Table", _array(columns))


def to_openui(report: Report) -> str:
    """The report as an OpenUI Lang document for the chat library, whose root is ``Card``."""
    headline, reason = verdict(report)
    limit = _number(report.limit)
    labelled = {task_id: f"{task_id} {title}" for task_id, title in report.titles.items()}
    measures = [
        ["Work for one agent", f"{_number(report.work_hours)} h"],
        [
            "Longest chain",
            f"{_number(report.chain_hours)} h: {' → '.join(report.longest_chain)}",
        ],
        ["Shared lane, one task at a time", f"{_number(report.lane_hours)} h"],
        ["Finish line with unlimited agents", f"{_number(report.floor_hours)} h"],
        ["Serial share", f"{report.serial_share:.0%}"],
        ["Speedup limit", f"{limit}x"],
        ["Agents that are enough", str(report.enough_agents)],
    ]
    tied = (
        "No single task moves the finish line on its own: "
        "two or more chains, or a chain and the shared lane, tie."
    )
    blocks = {
        "header": _call(
            "CardHeader",
            _text(f"Amdahl's law: {report.feature}"),
            _text(_count(report.tasks, "open task")),
        ),
        "verdict": _call("TextCallout", _text("info"), _text(headline), _text(reason)),
        "numbers": _table(["Measure", "Value"], measures, ()),
        "curveTitle": _heading(f"Speedup by number of agents (the limit is {limit}x)"),
        "curve": _call(
            "BarChart",
            _array([_text(str(point.agents)) for point in report.curve]),
            _array(
                [
                    _call(
                        "Series",
                        _text("Simulated schedule"),
                        _array([_number(point.simulated) for point in report.curve]),
                    )
                ]
            ),
            _text("grouped"),
            _text("Agents"),
            _text("Times faster"),
        ),
        "curveTable": _table(CURVE_HEADERS, curve_rows(report), (0, 1)),
        "leversTitle": _heading("Shrink these first"),
        "levers": (
            _table(LEVER_HEADERS, lever_rows(report), (1, 2))
            if report.levers
            else _call("TextContent", _text(tied))
        ),
        "stepsTitle": _heading("What can run side by side"),
        "steps": _call(
            "Steps",
            _array(
                [
                    _call(
                        "StepsItem",
                        _text(f"Step {index}: {_count(len(group), 'task')}"),
                        _text(", ".join(labelled[task_id] for task_id in group)),
                    )
                    for index, group in enumerate(report.steps, start=1)
                ]
            ),
        ),
    }
    root = _call("Card", _array(list(blocks)))
    return "".join(
        f"{name} = {expression}\n" for name, expression in {"root": root, **blocks}.items()
    )


def render_page(title: str, document: str, script: str, styles: str) -> str:
    """One HTML file that draws ``document`` with the OpenUI renderer and loads nothing else."""
    embedded = json.dumps(document).replace("<", "\\u003c")
    return "".join(
        [
            '<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n',
            '<meta name="viewport" content="width=device-width, initial-scale=1">\n',
            f"<title>{html.escape(title)}</title>\n<style>{styles}</style>\n",
            "<style>body { margin: 0; } "
            "#root { max-width: 960px; margin: 24px auto; padding: 0 16px; }</style>\n",
            '</head>\n<body>\n<div id="root"></div>\n',
            f'<script type="application/json" id="openui">{embedded}</script>\n',
            f"<script>{script}</script>\n<script>\n",
            "const { React, createRoot, Renderer, openuiChatLibrary } = window.__OpenUI;\n",
            'const response = JSON.parse(document.getElementById("openui").textContent);\n',
            'createRoot(document.getElementById("root")).render(\n',
            "  React.createElement(Renderer, { response, library: openuiChatLibrary })\n",
            ");\n</script>\n</body>\n</html>\n",
        ]
    )


def feature_dir(tasks_root: Path, feature: Optional[str]) -> Path:
    """The task folder ``feature`` names, by its full name or by the number it starts with."""
    folders = sorted(path for path in tasks_root.glob("*") if path.is_dir())
    if not folders:
        raise ValidationError(
            f"There are no task folders in {tasks_root} yet. This command reads one file per "
            "task, with YAML frontmatter (id, title, dependencies), as /sp-task writes them. "
            "To see it work first: specpulse amdahl --demo",
            "feature",
        )
    if feature is None and len(folders) == 1:
        return folders[0]
    named = [path for path in folders if feature in (path.name, path.name.split("-")[0])]
    if len(named) == 1:
        return named[0]
    names = ", ".join(path.name for path in folders)
    if feature is None:
        raise ValidationError(
            f"Name the feature to analyse. Features with tasks: {names}", "feature"
        )
    raise ValidationError(
        f"No task folder matches {feature}. Features with tasks: {names}", "feature"
    )


def _hours(meta: Dict[str, object], key: str, default: float) -> float:
    value = meta.get(key)
    if value is None:
        return default
    if not isinstance(value, (int, float, str)):
        raise TypeError(f"{key} is not a number")
    return float(value)


def load_tasks(tasks_dir: Path, ship_hours: float = 0.0) -> List[Task]:
    """
    The open tasks of a feature, read from the YAML frontmatter of its task files.

    A closed task is left out, and so is every dependency on it. A task counts as one
    hour unless it states ``estimated_hours``. ``ship_hours`` is the time in the
    shared lane for a task that states no ``serial_hours`` of its own.
    """
    found: List[Tuple[str, Dict[str, object]]] = []
    for path in sorted(tasks_dir.glob("*.md")):
        match = _FRONTMATTER.match(path.read_text(encoding="utf-8"))
        if match is None:
            continue
        try:
            meta = yaml.safe_load(match.group(1))
        except yaml.YAMLError as error:
            raise ValidationError(
                f"{path.name}: the frontmatter is not valid YAML", "task"
            ) from error
        if isinstance(meta, dict) and meta.get("id"):
            found.append((path.name, meta))
    if not found:
        raise ValidationError(
            f"No task file in {tasks_dir} starts with YAML frontmatter that has an id. "
            "A task file starts with: ---, id: T001, title: ..., dependencies: [], ---",
            "task",
        )
    closed = {
        str(meta["id"]) for _, meta in found if str(meta.get("status")).lower() in CLOSED_STATES
    }
    tasks: List[Task] = []
    for name, meta in found:
        task_id = str(meta["id"])
        if task_id in closed:
            continue
        needs = meta.get("dependencies") or []
        if isinstance(needs, str):
            needs = [needs]
        if not isinstance(needs, list):
            raise ValidationError(f"{name}: dependencies must be a list of task ids", "task")
        try:
            hours = _hours(meta, "estimated_hours", 1.0)
            serial = _hours(meta, "serial_hours", ship_hours)
        except (TypeError, ValueError) as error:
            message = f"{name}: estimated_hours and serial_hours must be numbers"
            raise ValidationError(message, "task") from error
        depends_on = tuple(str(dep) for dep in needs)
        tasks.append(
            Task(
                id=task_id,
                title=str(meta.get("title", task_id)),
                hours=hours,
                serial_hours=serial,
                depends_on=tuple(dep for dep in depends_on if dep not in closed),
            )
        )
    return tasks


def bundle() -> Tuple[str, str]:
    """The OpenUI renderer script and stylesheet that ``make openui-bundle`` builds."""
    folder = resources.files("specpulse") / "resources" / "openui"
    script, styles = folder / "openui-bundle.min.js", folder / "openui-styles.css"
    if not (script.is_file() and styles.is_file()):
        raise ResourceError("OpenUI bundle", Path(str(folder)))
    return script.read_text(encoding="utf-8"), styles.read_text(encoding="utf-8")


def write_page(report: Report, out: Path) -> Path:
    """Write the report as one self-contained HTML file: no server, no network."""
    script, styles = bundle()
    out.parent.mkdir(parents=True, exist_ok=True)
    page = render_page(f"Amdahl's law: {report.feature}", to_openui(report), script, styles)
    out.write_text(page, encoding="utf-8")
    return out


def demo_tasks(ship_hours: float = 0.25) -> List[Task]:
    """A login feature as SpecPulse would break it down; each task ships for 15 minutes."""
    plan = [
        ("T001", "Design the user schema", 1.0, ()),
        ("T002", "Set up the auth service", 1.0, ()),
        ("T003", "Hash and verify passwords", 2.0, ("T001",)),
        ("T004", "Issue and refresh tokens", 3.0, ("T002",)),
        ("T005", "Build the login endpoint", 2.0, ("T003", "T004")),
        ("T006", "Build the sign-up endpoint", 2.0, ("T003",)),
        ("T007", "Add the session middleware", 2.0, ("T004",)),
        ("T008", "Add rate limiting", 1.0, ("T002",)),
        ("T009", "Write the integration tests", 3.0, ("T005", "T006", "T007")),
        ("T010", "Write the rollout checklist", 1.0, ("T009",)),
    ]
    return [Task(task_id, title, hours, ship_hours, needs) for task_id, title, hours, needs in plan]
