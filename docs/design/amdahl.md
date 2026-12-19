# Amdahl's law for a feature's tasks

`specpulse amdahl` answers one question before you put more agents on a feature: how much faster can they make it? The command reads the feature's task files and measures the work that no number of agents can speed up. It reports the speedup limit, the fewest agents that get close to that limit, and the tasks to shrink first.

Run it after `/sp-task` has broken a feature into tasks and before you decide how many agents to start. The built-in example needs no project. Its output, after a header box:

```console
$ specpulse amdahl --demo
[OK]  At most 1.82 times faster, however many agents you add
  One agent needs 20.5 hours. No number of agents gets under 11.25, because the
longest chain of tasks that wait on each other takes that long. 2 agents are
enough: more gain less than 10%.
                  Speedup by number of agents
┌────────┬─────────────────┬────────────────────┬──────────────┐
│ Agents │ Hours to finish │ Simulated schedule │ Amdahl's law │
├────────┼─────────────────┼────────────────────┼──────────────┤
│ 1      │ 20.5            │ 1x                 │ 1x           │
│ 2      │ 12.75           │ 1.61x              │ 1.29x        │
│ 4      │ 11.5            │ 1.78x              │ 1.51x        │
│ 8      │ 11.5            │ 1.78x              │ 1.65x        │
│ 10     │ 11.5            │ 1.78x              │ 1.68x        │
└────────┴─────────────────┴────────────────────┴──────────────┘
                           Shrink these first
┌──────────────────────────────────┬───────┬────────────────────────────┐
│ Task                             │ Hours │ Hours saved if it vanished │
├──────────────────────────────────┼───────┼────────────────────────────┤
│ T009 Write the integration tests │ 3.25  │ 3.25                       │
│ T010 Write the rollout checklist │ 1.25  │ 1.25                       │
│ T002 Set up the auth service     │ 1.25  │ 1                          │
│ T004 Issue and refresh tokens    │ 3.25  │ 1                          │
└──────────────────────────────────┴───────┴────────────────────────────┘
  Page: /tmp/specpulse-amdahl-demo.html
```

The page shows the same answer with a chart. It is one HTML file that the OpenUI renderer draws, and it opens from disk without a server or a network connection.

Three commands take a fresh checkout to that output and then to a feature of your own:

| Command | What it does |
|---|---|
| `make setup` | Installs SpecPulse and its development tools. |
| `make demo` | Analyses the built-in example and opens its page. |
| `specpulse amdahl 001 --ship 0.25` | Analyses feature `001` of the project in the current folder, with 15 minutes per task in the shared lane. |

## How the limit is measured

Each task carries two amounts of time. `hours` is work that any agent can do. `serial_hours` is time in the one lane that all tasks share: a gate, a commit and a push run one task at a time, however many agents wait.

The command computes six measures from these. Chain and lane are finish lines that no schedule can beat:

| Measure | How it is computed | In the demo |
|---|---|---|
| Work | The sum of `hours + serial_hours` over the open tasks. One agent needs this long. | 20.5 h |
| Chain | The hours along the longest chain of tasks that wait on each other. | 11.25 h |
| Lane | The earliest moment a task can reach the lane, plus the `serial_hours` of every task. | 3.5 h |
| Floor | The larger of chain and lane. No schedule finishes sooner. | 11.25 h |
| Serial share | Floor divided by work. | 55% |
| Limit | Work divided by floor. | 1.82x |

The limit comes from the task graph alone, so no simulated schedule can raise it:

```mermaid
flowchart TD
    %% source: specpulse/core/amdahl.py, specpulse/cli/registry.py
    Files["task files<br/>tasks/001-login/*.md"] --> Load["load_tasks()"]
    Load --> Check["check()"]
    Check --> Bounds["lower_bounds()<br/>chain and lane"]
    Check --> Sim["finish_hours()<br/>one run per agent count"]
    Bounds --> Report["analyze()<br/>returns Report"]
    Sim --> Report
    Report --> Terminal["handle_amdahl()<br/>verdict and tables"]
    Report --> Page["write_page()<br/>one HTML file"]
```

`lower_bounds()` reads only the tasks and their dependencies. `finish_hours()` then simulates one greedy schedule for each agent count, and the curve shows how close that schedule gets to the limit.

A limit taken from a schedule would be a sample, not a bound. An earlier version did that, and a case where two agents beat the schedule with one agent per task exposed it. `TestTheLimitIsABound` now keeps that case and checks 300 seeded random task sets against the floor.

The column `Amdahl's law` is the textbook curve `1 / (s + (1 - s) / n)`, with the serial share as `s` and the agent count as `n`. The law assumes that the serial part runs while all other work waits. A task graph lets other work run beside the longest chain, so a team can do better than the curve.

How the simulated schedule compares with the curve depends on lane time:

| Task set | Simulated schedule against the curve | Reason |
|---|---|---|
| No task has lane time | Never slower | An agent never idles while a task is ready. The curve then equals Graham's bound for such a schedule, and `TestTheScheduleKeepsAgentsBusy` checks it on 300 seeded random task sets. |
| Some tasks have lane time | Can be slower | A task holds its agent while it queues for the lane, so agents wait although work is ready. |

Both curves stay at or under the limit.

### What a task does in the simulated schedule

An agent holds its task until the lane has served it, so a slow lane keeps agents idle:

```mermaid
stateDiagram-v2
    [*] --> Waiting
    Waiting --> Ready: every dependency is through
    Ready --> Working: an agent is free
    Working --> Queued: hours done and the task needs the lane
    Working --> Through: the task needs no lane time
    Queued --> Shipping: the lane is free
    Shipping --> Through: serial_hours done
    Through --> [*]
```

A free agent takes the ready task with the longest chain still behind it. The lane serves the queued task with the longest chain first. "Agents that are enough" is the fewest agents whose simulated finish is within 10% of the best simulated finish.

### Which tasks to shrink

A lever is a task whose removal moves the floor. For each task the command sets its hours to zero, measures the floor again, and reports the difference. A task off the longest chain saves nothing while the chain decides the floor, so the table leaves it out. When two chains tie, no single task moves the floor, and the page says so.

## What the command reads and writes

```text
specpulse amdahl [feature] [--demo] [--ship HOURS] [--json] [--out PATH] [--open]
```

| Option | Effect |
|---|---|
| `feature` | A folder under `.specpulse/tasks`, by its full name or its leading number. A project with one feature needs no name. |
| `--demo` | Analyses a built-in login feature of ten tasks. Needs no project. |
| `--ship HOURS` | Sets `serial_hours` for every task that states none. The default is 0, and 0.25 in the demo. |
| `--json` | Prints the report as JSON and writes no page. |
| `--out PATH` | Writes the page to `PATH`. |
| `--open` | Opens the page in the browser, and says so when the machine has none. |

The command reads one Markdown file per task, with YAML frontmatter, from `.specpulse/tasks/<feature>/`:

| Field | Meaning | When it is missing |
|---|---|---|
| `id` | The task's id. | The file is not read as a task. |
| `title` | The name shown beside the id. | The id is shown alone. |
| `status` | `done`, `completed` or `cancelled` closes the task. | The task is open. |
| `dependencies` | Ids of the tasks this one waits on. | The task waits on nothing. |
| `estimated_hours` | Work any agent can do. | 1 hour. |
| `serial_hours` | Time in the shared lane. | The value of `--ship`. |

A closed task is left out, and so is every dependency on it: the answer is about the work that remains.

The page goes to `.specpulse/cache/amdahl/<feature>.html`. The demo page goes to the system's temporary folder as `specpulse-amdahl-demo.html`.

## Where the code is

| Path | Responsibility |
|---|---|
| `specpulse/core/amdahl.py` | The model, the task-file reader, the OpenUI document and the page. Only `feature_dir`, `load_tasks`, `bundle` and `write_page` touch files. |
| `specpulse/cli/registry.py` | `handle_amdahl`: the options, the terminal output and the page path. |
| `specpulse/cli/parsers/subcommand_parsers.py` | `_add_amdahl_commands`: the options and the help examples. |
| `specpulse/resources/openui/` | The renderer, OpenUI's license, and `source.json`, which names the package version and the hash of each file. |
| `scripts/openui_fetch.py` | Fetches the pinned package from the npm registry, verifies it and writes that folder. |
| `Makefile` | `setup`, `test`, `demo` and `openui`. |
| `tests/unit/test_core/test_amdahl.py` | What the numbers, the reader, the page and the command must keep doing. |
| `tests/unit/test_core/test_openui_renderer.py` | That the renderer is the pinned package, and that a fetch refuses anything else. |

## How the page is drawn

`to_openui()` writes the report as an OpenUI Lang document: `root = Card([...])`, then one statement per block. `render_page()` puts that document into one HTML file together with the renderer script and its stylesheet. In the browser, `Renderer` from `window.__OpenUI` draws the document with `openuiChatLibrary`.

| Block | OpenUI component |
|---|---|
| Header | `CardHeader` |
| Verdict | `TextCallout` |
| Measures, curve table, levers | `Table` with one `Col` per column |
| Chart of the simulated schedule | `BarChart` with one `Series` |
| Section titles | `TextContent` |
| Steps that can run side by side | `Steps` with one `StepsItem` per step |

Task titles come from files that anyone can write, so no title may become markup or a statement. Every string goes into the document through `json.dumps`. `render_page()` writes each `<` of the embedded document as `\u003c` and escapes the page title. In a browser test, a title that held quotes, a `<script>` tag and an OpenUI statement appeared as text and ran nothing.

OpenUI drops a statement that the root does not reach, and reports no error. A test checks that the root lists every block.

## Where the renderer comes from

The renderer is borrowed whole and never edited here. It is OpenUI's published package `@openuidev/browser-bundle` from the npm registry, at the version that `specpulse/resources/openui/source.json` pins. The registry names the folder `packages/browser-bundle` of [thesysdev/openui](https://github.com/thesysdev/openui) as its source, under the MIT license.

| Task | Command |
|---|---|
| Fetch the pinned version again and verify it | `make openui` |
| Move the pin to another version | `make openui VERSION=0.2.4`, then `make test` and `make demo` |
| Check that nobody edited the renderer | `make test` |

A fetch writes nothing until the archive has matched its integrity and held all three files:

```mermaid
flowchart TD
    A["make openui"] --> B{"VERSION names another version than the pin?"}
    B -->|no| C["expect the integrity in source.json"]
    B -->|yes| D["expect the integrity the registry states"]
    C --> E{"integrity_of(archive) matches?"}
    D --> E
    E -->|no| F["stop, nothing written"]
    E -->|yes| G{"unpack() finds script, stylesheet and license?"}
    G -->|no| F
    G -->|yes| H["install() writes the three files and source.json"]
```

- **make openui**: runs `scripts/openui_fetch.py`, which uses Python's standard library. The repository needs no Node toolchain.
- **unpack()**: reads the three files out of the archive in memory. Nothing in the archive is installed or run.
- **stop, nothing written**: the message says what differed, and `make` exits with an error.

`source.json` holds two kinds of hash:

| Field | What it pins | Checked by |
|---|---|---|
| `integrity` | The package archive, in the form the registry publishes (`sha512-...`). | `make openui`, before it writes anything. |
| `files` | Each file in the folder, as SHA-256. | `test_openui_renderer.py`, offline, on every test run. |

Moving the pin trusts the registry once. The new integrity comes from the registry's answer, and the diff of `source.json` shows it for review.

### Why the package and not OpenUI's source

The first version kept OpenUI's source as a git subtree at `vendor/openui` and built the renderer from it with pnpm. That build produced the bytes that the registry publishes as version 0.2.2: `cmp` found the script, the stylesheet and the license identical. The subtree added 4,044 tracked files and a Node build, and changed no byte of the result, so the package replaced it.

A source build returns only when the page needs a renderer that OpenUI does not publish. Line 11 of the plan is the one case in sight.

## Network and telemetry

| Step | What leaves the machine | Switch |
|---|---|---|
| `make openui` | Two requests to `registry.npmjs.org`: the version's metadata and the package archive. They carry Python's default user agent and nothing about the project. | None needed. It runs only when you run it. |
| Opening the page | Nothing. In a browser test the only request was the page file. | None needed. |
| Any `specpulse` command | SpecPulse asks PyPI for a newer version at most once a day. This predates `specpulse amdahl`. | None exists. |

## What can go wrong

| Condition | What happens | What to do |
|---|---|---|
| The task files state no `estimated_hours` | Every task counts as one hour, so the limit reflects only the shape of the dependencies. | Add `estimated_hours` to the tasks that differ most from an hour. |
| The tasks are a Markdown list in `tasks/<feature>/tasks-NNN.md`, as the `specpulse sp-task` command line writes them | The command does not read that format. It says what a task file starts with. | Use the per-task files that `/sp-task` writes in the AI assistant. |
| A task lists `next_tasks` | The field is not read. Only `dependencies` sets the order. | State the order in `dependencies`. |
| The team ships through two lanes | The model has one lane, so the limit comes out too low. | Lower `--ship` to the time one task blocks the others. |
| The simulated speedup stays under the limit | The simulated schedule is one greedy schedule, and a better one can exist. None passes the limit. | Read the limit as the bound and the curve as one way to approach it. |
| `--json` together with `--out` or `--open` | The command refuses the combination, because `--json` writes no page. | Run the command twice. |
| The page is 3.6 MB | It embeds the renderer so that it works offline. | Keep the page out of version control. `.specpulse/cache/` is the default place. |
| `make openui` cannot reach the registry | Nothing is written. The message gives the reason and ends with `Run again: make openui`. | Run it again once `registry.npmjs.org` is reachable. A network with an allowlist has to allow that host. |
| `make openui` says the download does not match its pin | The archive differs from the pinned one, and nothing is written. | Leave `source.json` as it is and run `make openui` again. If it repeats, compare the pin with `dist.integrity` at `https://registry.npmjs.org/@openuidev/browser-bundle/<version>`. |
| The renderer test fails | A file in `specpulse/resources/openui/` no longer has the bytes that `source.json` records, after a hand edit or a partial update. | `make openui` writes the pinned files again. |
| `VERSION` is set in the shell or in a CI job | `make` passes an exported variable on, so `make openui` tries to move the pin to that version. Its message names the version it pinned. | Run `env -u VERSION make openui`. |
| A new renderer version draws the page differently | `make test` reads the page as text and cannot see it drawn. | After moving the pin, run `make demo` and look at the page. |
| `pytest tests/` on the whole suite | It does not finish. `tests/unit/test_service_container_complete.py` and `tests/unit/test_utils/test_feature_id_generator.py` block, and `tests/monitor/test_performance.py` needs `psutil`, which the development extras do not install. All three predate this command. | `make test` runs the tests of this command. |

## The plan

Each line is one result. The details and sub-details follow the table. A parked line waits for something outside this repository, and its section names what.

| # | Line | State |
|---|---|---|
| 1 | SpecPulse installs and runs from a fresh checkout | done |
| 2 | The renderer is OpenUI's published package, pinned by version and hash | done |
| 3 | The package carries the renderer, so the command needs no Node toolchain | done |
| 4 | The model measures the limit as a bound | done |
| 5 | `specpulse amdahl` reads a feature or the demo | done |
| 6 | The page is one offline file that OpenUI draws | done |
| 7 | Each step is one command, and each error names the next command | done |
| 8 | Tests written first, and a browser check of the page | done |
| 9 | Measured hours are read from a record, never recorded here | parked |
| 10 | Measured lane time is read from the same record | parked |
| 11 | Both curves share one chart | next |
| 12 | The Markdown task list is read too | next |
| 13 | A lever can be tried before the work is done | next |
| 14 | One command updates the renderer | done |

### 1. SpecPulse installs and runs from a fresh checkout

- `make setup` installs the package in editable mode with its development tools.
  - It calls `python3 -m pip`, so the install lands in the interpreter that runs the other targets. `make setup PYTHON=python3.12` picks another.
  - SpecPulse needs Python 3.11 or newer.
- `make` alone lists every target with one line each.

### 2. The renderer is OpenUI's published package, pinned by version and hash

- `scripts/openui_fetch.py` downloads the package archive, checks it against its integrity, and then writes the three files and `source.json`.
  - A download that differs from the pin writes nothing.
  - An archive that lacks one of the three files writes nothing, and the message names the file.
- The pin is version 0.2.2, whose files are the bytes that the earlier source build produced.
- `test_openui_renderer.py` compares each file with its SHA-256 in `source.json`, so an edit of the renderer fails `make test`.

### 3. The package carries the renderer, so the command needs no Node toolchain

- `pyproject.toml` and `MANIFEST.in` include `specpulse/resources/openui/` in the wheel and the source distribution.
  - `LICENSE` in that folder is OpenUI's MIT license, which has to travel with the renderer.
  - `source.json` travels too, so an installed copy states which package version it holds.
- `bundle()` reads the script and the stylesheet from the installed package, and `render_page()` embeds both in the page.
  - A missing file raises `ResourceError`, which names the folder.

### 4. The model measures the limit as a bound

- `lower_bounds()` returns the chain and the lane finish lines, and `analyze()` takes the larger as the floor.
- `finish_hours()` simulates one greedy schedule per agent count, from one agent to one agent per task.
- `check()` refuses a task set that has no answer, and each message names the task.
  - Refused: an unknown dependency, a circle of tasks that wait on each other, a repeated id, no open task, and hours that are negative or not finite.
- The model uses `graphlib` and `heapq` from the standard library, and adds no dependency.

### 5. `specpulse amdahl` reads a feature or the demo

- The command is registered without a project requirement, so `--demo` runs in any folder.
- Inside a project it finds the feature by its folder name or leading number.
  - With several features and no name, the error lists them.
  - Outside a project, the error names `specpulse amdahl --demo`.
- `--json` prints every field of the report for scripts.

### 6. The page is one offline file that OpenUI draws

- The sections are the verdict, the measures, the chart, the table with both curves, the levers and the steps that can run side by side.
- The chart shows the simulated schedule. The law's curve is in the table under it. Line 11 explains why.

### 7. Each step is one command, and each error names the next command

- `specpulse amdahl --help` ends with four examples and the frontmatter fields.
- The terminal keeps numbers and paths whole.
  - A long task title is cut to the room the terminal leaves, so the hours stay in the table.
  - The page path prints on one line, so a click or a paste opens it.
- `--no-color` output carries the same text without styling.
- `--open` reports when the machine has no browser, as a server or a container does.

### 8. Tests written first, and a browser check of the page

- `tests/unit/test_core/test_amdahl.py` was written before `specpulse/core/amdahl.py` and failed for lack of the module.
  - The tests run the command line in process, read real task files from a temporary project, and read the page the command wrote.
  - Two properties hold on seeded random task sets. No schedule finishes before the floor, and without lane time no schedule is slower than the law's curve.
- A browser opened the demo page from disk: one request, no console error, three tables and one chart.

### 9 and 10. Measured time is read from a record, never recorded here

- The rule: measured hours and measured lane time come from a record that another tool already writes. This command adds no recorder.
- Why the numbers matter: with one hour per task, the limit describes the dependency shape and the levers rank guesses. The lane decides the limit once shipping is slow. In the demo with `--ship 2` the lane needs 21 hours and the longest chain 20.
- Why no recorder: a recorder needs one writer that runs at every status change, and SpecPulse has none.
  - `/sp-execute` tells the assistant to change a task's status by editing the task file, so no SpecPulse code runs at that moment.
  - SpecPulse already carries one recorder that no command uses, the five `specpulse/core/llm_*.py` modules. A second one would repeat it.
- Parked until a project holds a record that states these facts:

  | Line | What the record must state | For each |
  |---|---|---|
  | 9 | When the work started and when it ended. | Closed task, under the id that its task file carries. |
  | 10 | When its turn in the shared lane started and ended. | Shipped task or shipped feature. |

- One record was tried: the `.vbw/record.json` that [VBW](https://github.com/swt-labs/vibe-better-with-claude-code-vbw) writes, read from VBW's own repository at version 2.1.45.
  - The order fits. A plan becomes a task, its `after` list becomes `depends_on`, and its number of tasks stands in for hours. `analyze()` then ran unchanged on eight milestones, and their limits ranged from 2.08 to 5.17 times.
  - The time fits in part. Each run has a start and an end, and a run belongs to a milestone and a kind, never to one plan. That is enough for a share per kind and too coarse for hours per task.
  - Over 50 milestones the runs took 14,078 minutes, and builds took 43% of them. If more agents speed up only the builds, the law caps the gain at 1.76 times.
  - The lane time is missing. VBW's record format has a place for waits (`costs.proofs`), and VBW's own committed record holds none.
- Finished when the command reads such a record and the report names the source of its hours: measured, estimated, or one hour per task. Line 10 is finished when the command runs without `--ship` and says where the lane time came from.

### 11. Both curves share one chart

- Why: the chart shows one curve, and the reader compares it with the other in a table.
- What blocks it: the stock bundle draws two series in two blues (`#2196F3` and `#64B5F6`) that are hard to tell apart. A colour check gives their difference as 10.1, under its floor of 15.
- The default palette is a fixed list inside the published script. The script exposes `React`, `createRoot`, `Renderer` and `openuiChatLibrary`, so the page cannot reach `ThemeProvider` to change it. This line therefore needs a renderer that OpenUI does not publish.
- How: build a bundle from an entry of its own against the published `@openuidev/react-ui` and `@openuidev/react-lang`. The entry sets a palette through OpenUI's `ThemeProvider`. Then switch the block to `LineChart` with two `Series`.
  - `source.json` then has to record the entry and the versions of both packages, because the files no longer match one published archive.
- Finished when the same colour check passes for the two series.

### 12. The Markdown task list is read too

- Why: the `specpulse sp-task` command line writes `tasks/<feature>/tasks-NNN.md`, and this command refuses it.
- How: read each list item as a task.
  - Decide first how the list states an order. Without one, every task is independent and only the lane limits the speedup.
- Finished when both formats give the same report for the same tasks.

### 13. A lever can be tried before the work is done

- How: `--without T009` and `--hours T009=1` change the loaded tasks before the analysis.
- Finished when the terminal and the page show the limit before and after the change.

### 14. One command updates the renderer

- `make openui VERSION=0.2.4` fetches that version, verifies it against the registry's integrity and rewrites `source.json`.
  - An unknown version changes nothing, and the message gives the address of the version list.
- The update is one command and one commit: the three files and `source.json`.
- Tried on a copy of this repository with version 0.2.4, and both test files passed.
  - A browser drew the demo page of that copy with one request, no console error, three tables and one chart.
