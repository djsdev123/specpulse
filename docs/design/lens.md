# The lens page: SpecPulse paints its own report

`specpulse amdahl --lens` writes one HTML file that shows a feature's Amdahl report through lenses. A lens is a short OpenUI Lang program. It holds no numbers of its own: it asks SpecPulse's tools for every number with `Query()`, and OpenUI's renderer draws the answer. The built-in lenses and a lens that a model writes are the same kind of thing, so a model can draw a new view of the report and the page can check what it drew.

Reach for it when the plain report page answers the first question but not the next one: which task to shrink, what changes if your review takes 30 minutes, or where coordination cost starts to eat the speedup.

```bash
specpulse amdahl --demo --lens --open                                  # the built-in example
specpulse amdahl --tasks docs/design/lens-plan --ship 0.25 --lens --open   # this repository's own plan
make lens          # same as the first line
make dogfood       # same as the second line
```

To try it without installing anything, open the repository in GitHub Codespaces: the README badge, or `make codespace` for the current branch. Creating the Codespace asks for one optional secret, `GROQ_API_KEY`. The devcontainer installs SpecPulse and Caddy, runs `make serve`, and opens the forwarded port 8765 in your browser. There, pick the `groq-via-server` preset in **Ports**: Caddy adds the key to each model call, so the key never reaches the browser.

```mermaid
sequenceDiagram
    participant Y as You
    participant C as Codespaces
    participant S as make serve (Caddy)
    participant G as api.groq.com
    Y->>C: open codespaces.new link
    C->>Y: asks for GROQ_API_KEY (optional)
    C->>S: postAttachCommand, port 8765 opens
    Y->>S: Ports: groq-via-server, then a question
    S->>G: /groq/openai/v1 with the key added
    G-->>Y: the lens program, streamed through S
```

The file opens offline and sends nothing until you set a model in **Ports**. With a model set, the box at the bottom takes a question, and the model answers with a lens program that paints while it streams.

## How OpenUI speaks to SpecPulse

OpenUI Lang already has what Cloudflare's Code Mode asks for. Code Mode has the model write code against a generated API and runs it in a sandbox that can reach only the bindings it was given. Here the language is OpenUI Lang, the API is the tool list, and the sandbox is the `Renderer`: a program can call `Query("tool", args, defaults)`, bind inputs with `$variables`, and use the built-in functions (`@Each`, `@Sum`, `@Round`). It cannot run script, fetch a URL or read the page.

A question becomes a lens in one round trip, and the numbers never pass through the model:

```mermaid
sequenceDiagram
    participant U as User
    participant P as lens.js
    participant M as model port
    participant R as Renderer
    participant T as tools port
    U->>P: question
    P->>M: promptFor(): components, tool list, current program
    M-->>P: OpenUI Lang program, streamed
    P->>R: paint(program)
    R->>T: Query("amdahl_what_if", {task, hours})
    T-->>R: numbers from the report
    R-->>U: the painted lens, with notices
```

`promptFor()` builds the system prompt with OpenUI's own `library.prompt()`, so the component signatures in it always match the renderer that draws them. The tool definitions come from `describeTools()`, which reads the output shape of each tool from a real answer instead of a hand-written schema.

### The tools

Every tool answers from the payload that `specpulse/core/lens.py` writes into the page: the report, its verdict and the task graph.

| Tool | Answers | Inputs |
|---|---|---|
| `amdahl_summary` | the verdict, its reason, the measures as rows | none |
| `amdahl_curve` | speedup by agent count, simulated and by the law | none |
| `amdahl_levers` | the tasks whose shrinking moves the finish line most | `top` |
| `amdahl_steps` | the waves of tasks that can run side by side | none |
| `amdahl_tasks` | every open task with hours, lane time and what it waits on | none |
| `amdahl_what_if` | the bounds before and after one task takes other hours | `task`, `hours` |
| `amdahl_laws` | Amdahl, Gustafson and USL curves side by side | `kappa` |
| `amdahl_human` | the limit when the owner reviews every task in turn | `minutes` |
| `amdahl_self_check` | the browser's bounds against SpecPulse's | none |

`hours` means hours of work in every tool. SpecPulse's `Lever.hours` includes lane time, so `amdahl_levers` reads the work hours from the graph instead.

## Perspectives: one lens per altitude

Each altitude asks a different question of the same report. Every altitude except Portfolio has a lens now, and Portfolio needs several reports at once:

```mermaid
flowchart TD
    PF["Portfolio: features share one lane (planned)"] -.-> FE
    FE["Feature: overview, steps"] --> TA["Task: tasks, what-if"]
    FE --> TE["Team: laws"]
    TE --> HU["Human: human"]
    TO["Tool: self-check"] -.->|checks| FE
```

| Altitude | Question | Lens |
|---|---|---|
| Portfolio | Do several features compete for the same reviewer? | planned |
| Feature | How fast can this feature go, and why not faster? | `overview`, `steps` |
| Task | Which task decides the finish line, and what if it shrank? | `tasks`, `what-if` |
| Team | When do more agents stop paying for themselves? | `laws` |
| Human | What does my review cost the schedule? | `human` |
| Tool | Does the page draw the numbers SpecPulse computed? | `self-check` |

### Trajectories: three laws, one slider

The `laws` lens draws three answers to "what do more agents buy?". Each law rests on a different assumption, so the lens shows all three instead of picking one.

| Law | Speedup with n agents | Assumes | What the lens shows |
|---|---|---|---|
| Amdahl | `1 / (s + (1 - s) / n)` | fixed work | the ceiling from the serial share `s` |
| Gustafson | `s + (1 - s) * n` | work grows with the team | why a bigger feature can still use more agents |
| USL | `n / (1 + s(n - 1) + κ n(n - 1))` | agents pay to coordinate | the agent count past which speed drops |

`κ` (kappa) is not measured anywhere. The lens sets it with a slider at 2% and says so on the page. Time and uncertainty (a range of finish times instead of one) are the next trajectory, and they need measured times first.

## Ports and adapters

Every connection out of the page is a port, and `wire()` gives each port the adapter that the configuration names. A user changes where data goes in one place: the **Ports** dialog, or a control message with the same JSON.

```mermaid
flowchart TD
    C["config: Ports dialog or control message"] --> W["wire()"]
    W --> T["tools: local, http"]
    W --> M["model: none, openai"]
    W --> A["actions: lens, parent, webhook"]
    W --> K["control: hash, message, broadcast, poll"]
    W --> S["store: local, none"]
```

| Port | Adapter | Where data goes |
|---|---|---|
| tools | `local` (default) | nowhere: the tools answer from the payload in the page |
| tools | `http` | POSTs each tool call to a URL you set |
| model | `none` (default) | nowhere |
| model | `openai` | POSTs to `{baseUrl}/chat/completions`; presets for Ollama, LM Studio, llama.cpp, Groq and OpenRouter |
| actions | `lens` (default) | opens a built-in lens, or asks the model |
| actions | `parent`, `webhook` | posts the follow-up to the embedding page, or to a URL |
| control | `hash`, `message` (default) | reads `#program=` and `#lens=` in the address bar, and `postMessage` |
| control | `broadcast`, `poll` | a `BroadcastChannel`, or a URL polled for programs |
| store | `local` (default), `none` | saved lenses in `localStorage`; the config is saved there whatever this port says |

The config is saved without the API key. The key stays in memory until the tab closes, and the page sends it only to the `baseUrl` it was entered for. The page asks before a control message changes the tools, model, actions or control port, and on load when the saved ones differ from the defaults. Every `file://` page shares one `localStorage`, so another local file could have written that config.

The `http` tools adapter POSTs `{"name": "<tool>", "arguments": {...}}` to its URL and expects the tool's answer as JSON, the same shape the local tool returns.

A program, a lens id or a question can come from outside:

```js
// from the page that embeds the lens, or from the console
window.postMessage({ type: "specpulse-lens", action: "paint", program: "root = Card([...])" }, "*");
window.postMessage({ type: "specpulse-lens", action: "ask", question: "Which task should I shrink?" }, "*");
```

**Put in address** in the program panel encodes the current program into `#program=`, so a lens can be shared as a link to the same file.

## Where the code is

| Responsibility | Path |
|---|---|
| Payload, page assembly, content security policy | `specpulse/core/lens.py` |
| Tools, lenses, number checks, adapters, the page shell | `specpulse/resources/lens/lens.js` |
| Layout | `specpulse/resources/lens/lens.css` |
| `--lens` and `--tasks` | `specpulse/cli/registry.py` (`handle_amdahl`), `specpulse/cli/parsers/subcommand_parsers.py` |
| Python tests | `tests/unit/test_core/test_lens.py` |
| Browser tests, with a stand-in model server | `tests/browser/lens.spec.cjs` (`make browser`) |
| This repository's own plan for the page | `docs/design/lens-plan/T001.md` to `T014.md` |
| Codespace: image, Caddy feature, the secret it asks for, the port it opens | `.devcontainer/devcontainer.json` |
| Serving the pages and adding the Groq key | `.devcontainer/Caddyfile`, `make serve` |

## Network and telemetry

By default the page sends nothing. Its content security policy allows images only from `data:` and `blob:`, so a program cannot leak data through an image URL. Outbound requests happen only through a port that you set:

| Port and adapter | Sends | To |
|---|---|---|
| model `openai` | the system prompt (component signatures, tool definitions, one example lens), the current program, and tool answers cut to 300 characters each, which include task titles | the `baseUrl` you set |
| tools `http` | each tool name and its arguments | the URL you set |
| actions `webhook` | the follow-up text | the URL you set |
| control `poll` | a GET request | the URL you set |
| `make serve`, `/groq/*` | the model request, with `GROQ_API_KEY` added | `api.groq.com` |

The switch is **Ports**: set the model to `none` and the other ports to their defaults. The page records no telemetry of its own.

## What can go wrong

The page warns about each condition it can detect, in a notice above the lens.

| Condition | What happens | What the page does |
|---|---|---|
| A program writes a number from the data by hand | the number may be wrong or stale | names it: "states 1 number(s) itself" |
| A program sets its own input (`$hours = 1.5`, or `hours: 1.5` in a Query) | the answer holds for that value only | names the input and its value |
| A `$variable` is computed from a Query (`$half = l.hours[0] / 2`) | OpenUI sets it once, before the Query answers, so the tool gets 0 | names it as computed before any tool answers; the prompt forbids it |
| A Query feeds a number into a text field such as `EntityList` rows | the renderer drops the value and reports nothing | tools return ready rows (`measures`, `rows`); the prompt says text fields take strings |
| A model passes a task label for an id | would silently pick another task | the tool accepts `"T009 ..."` and answers "No open task" for an unknown one |
| The page is opened as `file://` with Ollama | the browser sends `Origin: null`, which Ollama's default origins may not allow (unmeasured) | serve the file from `localhost`, or set `OLLAMA_ORIGINS` |
| The whole component library goes in the prompt | 12,377 tokens, which Groq's free tier refused (413, limit 8,000 a minute) | sends 24 components and one example: about 25,000 characters with the question |
| Task titles reach the model | a title can carry instructions | the renderer runs no script; the model port is off by default |
| The Codespace port is made public, or `make serve` runs on a shared machine | anyone who reaches it could spend your Groq key | Caddy listens on 127.0.0.1 only and passes only POST to chat completions; keep the Codespace port private |
| A program links to a `javascript:` or `file:` URL | the link would run code or open a local file | opens only `http` and `https`, and asks first |
| `κ` in the laws lens | assumed, not measured | the page says so next to the slider |
| Statements the root never references | OpenUI drops them without an error | none yet |

A model run with `openai/gpt-oss-120b` on the demo data found the second to fifth rows of this table. Each now has a browser test that failed first.

`amdahl_human` adds your review time to each task's lane time from `--ship`, so a review of 0 minutes gives the report's own limit.

## From spike to moonshot

Each step is useful on its own, and each needs the one before it.

1. **Spike (done):** one file, built-in lenses, a model that writes a lens, ports and adapters, the browser checks its own numbers.
2. **MCP App:** serve the page as a `ui://` resource, so a host such as Claude or an IDE shows it inside the conversation. The `message` control port already speaks `postMessage`; the step adds the JSON-RPC shape of the MCP Apps extension.
3. **Portfolio altitude:** read several features' reports into one payload, so the lane that they share (often one reviewer) shows up as the bound.
4. **Measured time:** read start and finish times from a record, so the lenses compare the estimate with what happened.
5. **Uncertainty:** run the schedule many times with task times drawn from a range, and show the spread of finish times and how often each task is on the longest chain.
6. **Own components:** add SpecPulse components with OpenUI's `library.extend()`, starting with a chart whose two series differ by more than one shade of blue.

## Sources

- Cloudflare, [Code Mode](https://blog.cloudflare.com/code-mode/) and [Code Mode for MCP](https://blog.cloudflare.com/code-mode-mcp/)
- Model Context Protocol, [SEP-1865: MCP Apps](https://modelcontextprotocol.io/seps/1865-mcp-apps-interactive-user-interfaces-for-mcp)
- Ollama, [FAQ: allowed origins](https://docs.ollama.com/faq) and [`envconfig/config.go`](https://github.com/ollama/ollama/blob/main/envconfig/config.go)
- `docs/design/amdahl.md` for the model behind every number on the page
