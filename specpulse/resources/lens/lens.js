// A lens holds no numbers: it asks the tools with Query(), and they answer from the payload.
// Every outside connection is a port; wire() gives each port the adapter its config names.
(function () {
  "use strict";

  const { React, createRoot, Renderer, openuiChatLibrary: library } = window.__OpenUI;
  const PREFIX = "specpulse-lens";

  // Mirrors lower_bounds() and analyze() in specpulse/core/amdahl.py; amdahl_self_check compares.

  function order(graph) {
    const ids = new Set(graph.map((task) => task.id));
    const waiting = new Map(graph.map((task) => [task.id, task.depends_on.filter((d) => ids.has(d))]));
    const done = [];
    const seen = new Set();
    while (done.length < graph.length) {
      const ready = graph.filter((t) => !seen.has(t.id) && waiting.get(t.id).every((d) => seen.has(d)));
      if (!ready.length) throw new Error("The tasks wait on each other in a circle.");
      ready.forEach((task) => { seen.add(task.id); done.push(task); });
    }
    return done;
  }

  function bounds(graph) {
    const end = new Map();
    for (const task of order(graph)) {
      let previous = null;
      for (const dep of task.depends_on) {
        if (!end.has(dep)) continue;
        if (previous === null || end.get(dep) > end.get(previous) || (end.get(dep) === end.get(previous) && dep > previous)) previous = dep;
      }
      end.set(task.id, task.hours + task.serial_hours + (previous ? end.get(previous) : 0));
    }
    const queue = graph.filter((task) => task.serial_hours > 0);
    const lane = queue.length
      ? Math.min(...queue.map((t) => end.get(t.id) - t.serial_hours)) + queue.reduce((s, t) => s + t.serial_hours, 0)
      : 0;
    const chain = Math.max(...end.values());
    const work = graph.reduce((s, t) => s + (t.hours + t.serial_hours), 0);
    const floor = Math.max(chain, lane);
    return { work, chain, lane, floor, limit: floor ? work / floor : 1, share: work ? floor / work : 0 };
  }


  const round = (value, digits = 2) => Math.round(value * 10 ** digits) / 10 ** digits;
  const first = (value, fallback) => {
    const v = Array.isArray(value) ? value[0] : value;
    return v === null || v === undefined || v === "" || Number.isNaN(Number(v)) ? fallback : Number(v);
  };

  function createLocalTools(payload) {
    const report = payload.report;
    const graph = payload.graph;
    const label = (id) => `${id} ${report.titles[id] || ""}`.trim();
    const amdahl = (s, n) => 1 / (s + (1 - s) / n);

    return {
      amdahl_summary() {
        return {
          feature: report.feature,
          tasks: report.tasks,
          headline: payload.text.headline,
          reason: payload.text.reason,
          limit: round(report.limit),
          enough_agents: report.enough_agents,
          measures: [
            { left: "Work for one agent", right: `${round(report.work_hours)} h` },
            { left: "Longest chain", right: `${round(report.chain_hours)} h: ${report.longest_chain.join(" → ")}` },
            { left: "Shared lane, one task at a time", right: `${round(report.lane_hours)} h` },
            { left: "Finish line with unlimited agents", right: `${round(report.floor_hours)} h` },
            { left: "Serial share", right: `${Math.round(report.serial_share * 100)}%` },
            { left: "Speedup limit", right: `${round(report.limit)}x` },
            { left: "Agents that are enough", right: String(report.enough_agents) },
          ],
        };
      },
      amdahl_curve() {
        const c = report.curve;
        return {
          agents: c.map((p) => String(p.agents)),
          hours: c.map((p) => round(p.hours)),
          simulated: c.map((p) => round(p.simulated)),
          law: c.map((p) => round(p.amdahl)),
        };
      },
      amdahl_levers(args = {}) {
        const levers = report.levers.slice(0, first(args.top, 5));
        return {
          task: levers.map((l) => label(l.id)),
          // SpecPulse's Lever.hours includes lane time; every tool here means work hours.
          hours: levers.map((l) => round(graph.find((t) => t.id === l.id).hours)),
          saves: levers.map((l) => round(l.saves_hours)),
        };
      },
      amdahl_steps() {
        return {
          rows: report.steps.map((group, i) => ({
            title: `Step ${i + 1}: ${group.length} ${group.length === 1 ? "task" : "tasks"}`,
            details: group.map(label).join(", "),
          })),
        };
      },
      amdahl_tasks() {
        const chain = new Set(report.longest_chain);
        return {
          task: graph.map((t) => label(t.id)),
          hours: graph.map((t) => round(t.hours)),
          lane: graph.map((t) => round(t.serial_hours)),
          waits_on: graph.map((t) => t.depends_on.join(", ") || "nothing"),
          on_chain: graph.map((t) => (chain.has(t.id) ? "yes" : "")),
          rows: graph.map((t) => ({ id: t.id, label: label(t.id) })),
        };
      },
      amdahl_laws(args = {}) {
        const kappaPercent = first(args.kappa, 2);
        const kappa = kappaPercent / 100;
        const s = report.serial_share;
        const top = Math.max(16, report.tasks);
        const n = Array.from({ length: top }, (_, i) => i + 1);
        const usl = n.map((k) => k / (1 + s * (k - 1) + kappa * k * (k - 1)));
        const peak = usl.indexOf(Math.max(...usl));
        return {
          agents: n.map(String),
          amdahl: n.map((k) => round(amdahl(s, k))),
          gustafson: n.map((k) => round(s + (1 - s) * k)),
          usl: usl.map((v) => round(v)),
          kappa_percent: kappaPercent,
          peak_title: kappa > 0
            ? `With a coordination cost of ${kappaPercent}%, ${n[peak]} agents are the most that help`
            : "Without a coordination cost, more agents never make it slower",
          peak_text: kappa > 0
            ? `They reach ${round(usl[peak])}x. Past them each agent adds more syncing than work. The cost is assumed, not measured: set it with the slider.`
            : `Amdahl's limit is ${round(1 / s)}x. Gustafson's line grows because a bigger team takes on more work, not because the same work gets faster.`,
        };
      },
      amdahl_what_if(args = {}) {
        const asked = typeof args.task === "string" ? args.task.trim() : "";
        const fallback = report.levers.length ? report.levers[0].id : graph[0].id;
        // A model may pass "T009 Write the tests" for "T009"; an unknown task gets no numbers.
        const task = asked
          ? graph.find((t) => t.id === asked || asked.startsWith(`${t.id} `))
          : graph.find((t) => t.id === fallback);
        const options = graph.map((t) => ({ id: t.id, label: label(t.id) }));
        if (!task) {
          return { hours: 0, title: `No open task ${asked}`, text: `Known tasks: ${graph.map((t) => t.id).join(", ")}.`, measure: [], now: [], after: [], rows: [], options };
        }
        const id = task.id;
        const hours = Math.max(0, first(args.hours, round(task.hours / 2)));
        const now = bounds(graph);
        const next = bounds(graph.map((t) => (t.id === id ? { ...t, hours } : t)));
        const measure = ["Work for one agent (h)", "Longest chain (h)", "Shared lane (h)", "Finish line (h)", "Speedup limit (x)"];
        const before = [now.work, now.chain, now.lane, now.floor, now.limit].map((v) => round(v));
        const after = [next.work, next.chain, next.lane, next.floor, next.limit].map((v) => round(v));
        return {
          hours,
          title: `If ${label(id)} took ${round(hours)} h instead of ${round(task.hours)} h`,
          text: next.floor < now.floor - 1e-9
            ? `The finish line moves from ${round(now.floor)} h to ${round(next.floor)} h, and the limit from ${round(now.limit)}x to ${round(next.limit)}x.`
            : `The finish line stays at ${round(now.floor)} h: this task is not on what decides it.`,
          measure,
          now: before,
          after,
          // A list shows strings only, and drops a number from a Query without an error.
          rows: measure.map((left, i) => ({ left, right: `${before[i]} -> ${after[i]}` })),
          options,
        };
      },
      amdahl_human(args = {}) {
        const minutes = Math.max(0, first(args.minutes, 15));
        const review = minutes / 60;
        const withYou = bounds(graph.map((t) => ({ ...t, serial_hours: t.serial_hours + review })));
        const without = bounds(graph);
        const moved = withYou.floor > without.floor + 1e-9;
        const bound = moved && withYou.lane > withYou.chain;
        return {
          minutes,
          title: !moved
            ? `Your reviews do not move the finish line: it stays at ${round(without.floor)} h`
            : `Your reviews move the finish line from ${round(without.floor)} h to ${round(withYou.floor)} h`
              + (bound ? ", because they are the shared lane" : ""),
          text: `Reviewing each of ${graph.length} tasks for ${minutes} minutes takes ${round(review * graph.length)} h of your time, one task at a time. `
            + `Without your reviews the limit would be ${round(without.limit)}x.`,
          measure: ["Your review time (h)", "Longest chain (h)", "Finish line (h)", "Speedup limit (x)"],
          with_you: [review * graph.length, withYou.chain, withYou.floor, withYou.limit].map((v) => round(v)),
          without_review: [0, without.chain, without.floor, without.limit].map((v) => round(v)),
        };
      },
      amdahl_self_check() {
        const b = bounds(graph);
        const pairs = [
          ["Work for one agent", report.work_hours, b.work],
          ["Longest chain", report.chain_hours, b.chain],
          ["Shared lane", report.lane_hours, b.lane],
          ["Finish line", report.floor_hours, b.floor],
          ["Speedup limit", report.limit, b.limit],
        ];
        const ok = pairs.every(([, a, c]) => Math.abs(a - c) < 1e-6);
        return {
          ok,
          title: ok ? "The browser and SpecPulse agree" : "The browser and SpecPulse disagree",
          text: "The page recomputes the bounds from the task graph and compares them with the report that the command wrote.",
          measure: pairs.map((p) => p[0]),
          specpulse: pairs.map((p) => round(p[1], 4)),
          browser: pairs.map((p) => round(p[2], 4)),
        };
      },
    };
  }

  const TOOL_ABOUT = {
    amdahl_summary: ["The verdict, its reason, and the measures of the feature.", {}],
    amdahl_curve: ["Speedup by number of agents: simulated schedule and Amdahl's law.", {}],
    amdahl_levers: ["The tasks whose shrinking moves the finish line most.", { top: "number" }],
    amdahl_steps: ["Groups of tasks that can run side by side, in order.", {}],
    amdahl_tasks: ["Every open task: hours, lane time, what it waits on, whether it is on the longest chain.", {}],
    amdahl_laws: ["Amdahl, Gustafson and USL curves for 1..N agents; kappa is the coordination cost in percent.", { kappa: "number" }],
    amdahl_what_if: ["Bounds before and after one task takes a different number of hours; rows fit an EntityList.", { task: "string", hours: "number" }],
    amdahl_human: ["The limit when the owner reviews every task for some minutes, one at a time.", { minutes: "number" }],
    amdahl_self_check: ["The bounds recomputed in the browser next to SpecPulse's own.", {}],
  };

  function schemaOf(value) {
    if (Array.isArray(value)) return { type: "array", items: value.length ? schemaOf(value[0]) : {} };
    if (value && typeof value === "object") {
      return { type: "object", properties: Object.fromEntries(Object.entries(value).map(([k, v]) => [k, schemaOf(v)])) };
    }
    return { type: typeof value === "number" ? "number" : typeof value === "boolean" ? "boolean" : "string" };
  }

  function describeTools(local) {
    return Object.entries(TOOL_ABOUT).map(([name, [description, inputs]]) => ({
      name,
      description,
      inputSchema: { type: "object", properties: Object.fromEntries(Object.entries(inputs).map(([k, t]) => [k, { type: t }])) },
      outputSchema: schemaOf(local[name]({})),
    }));
  }


  const LENSES = [
    {
      id: "overview", title: "Verdict", altitude: "Feature", trajectory: "Amdahl",
      program: `root = Card([header, verdict, measures, curveTitle, curve, leversTitle, levers, more])
s = Query("amdahl_summary", {}, {feature: "", headline: "", reason: "", measures: []})
c = Query("amdahl_curve", {}, {agents: [], simulated: [], law: []})
l = Query("amdahl_levers", {}, {task: [], hours: [], saves: []})
header = CardHeader("Amdahl's law: " + s.feature, s.tasks + " open tasks")
verdict = TextCallout("info", s.headline, s.reason)
measures = EntityList(s.measures)
curveTitle = TextContent("Speedup by number of agents", "large-heavy")
curve = LineChart(c.agents, [Series("Simulated schedule", c.simulated), Series("Amdahl's law", c.law)], "linear", "Agents", "Times faster")
leversTitle = TextContent("Shrink these first", "large-heavy")
levers = Table([Col("Task", l.task), Col("Hours", l.hours, "number"), Col("Saves hours", l.saves, "number")])
more = FollowUpBlock([FollowUpItem("lens: what-if"), FollowUpItem("lens: laws"), FollowUpItem("lens: human")])`,
    },
    {
      id: "tasks", title: "Tasks", altitude: "Task", trajectory: "Chain",
      program: `root = Card([header, table, more])
t = Query("amdahl_tasks", {}, {task: [], hours: [], lane: [], waits_on: [], on_chain: []})
header = CardHeader("Every open task", "The longest chain decides the finish line")
table = Table([Col("Task", t.task), Col("Hours", t.hours, "number"), Col("Lane", t.lane, "number"), Col("Waits on", t.waits_on), Col("On the longest chain", t.on_chain)])
more = FollowUpBlock([FollowUpItem("lens: what-if"), FollowUpItem("lens: steps")])`,
    },
    {
      id: "steps", title: "Side by side", altitude: "Feature", trajectory: "Waves",
      program: `root = Card([header, steps])
st = Query("amdahl_steps", {}, {rows: []})
header = CardHeader("What can run side by side", "Each step starts when the one before it is done")
steps = Steps(@Each(st.rows, "r", StepsItem(r.title, r.details)))`,
    },
    {
      id: "what-if", title: "What if", altitude: "Task", trajectory: "Lever",
      program: `root = Card([header, pick, hours, result, table])
w = Query("amdahl_what_if", {task: $task, hours: $hours}, {title: "", text: "", hours: 0, options: [], measure: [], now: [], after: []})
header = CardHeader("What if one task took longer or shorter?", "Pick a task and drag its hours")
pick = FormControl("Task", Select("task", @Each(w.options, "o", SelectItem(o.id, o.label)), "The task that saves most", null, $task))
hours = FormControl("Hours of work", Slider("hours", "continuous", 0, 8, 0.25, [w.hours], "Hours", null, $hours))
result = TextCallout("info", w.title, w.text)
table = Table([Col("Measure", w.measure), Col("Now", w.now, "number"), Col("After the change", w.after, "number")])`,
    },
    {
      id: "laws", title: "Three laws", altitude: "Team", trajectory: "Amdahl · Gustafson · USL",
      program: `root = Card([header, peak, cost, chart, table])
L = Query("amdahl_laws", {kappa: $kappa}, {agents: [], amdahl: [], gustafson: [], usl: [], kappa_percent: 0, peak_title: "", peak_text: ""})
header = CardHeader("Three ways the speedup can go", "Fixed work, growing work, and work that pays for coordination")
peak = TextCallout("warning", L.peak_title, L.peak_text)
cost = FormControl("Coordination cost per pair of agents (percent)", Slider("kappa", "continuous", 0, 10, 0.5, [L.kappa_percent], "Percent", null, $kappa), "Assumed, not measured. Merge conflicts and keeping agents in sync grow with every pair.")
chart = LineChart(L.agents, [Series("Amdahl: the same work", L.amdahl), Series("Gustafson: more work", L.gustafson), Series("USL: with coordination", L.usl)], "linear", "Agents", "Times faster")
table = Table([Col("Agents", L.agents, "number"), Col("Amdahl", L.amdahl, "number"), Col("Gustafson", L.gustafson, "number"), Col("USL", L.usl, "number")])`,
    },
    {
      id: "human", title: "Your review", altitude: "Human", trajectory: "Lane",
      program: `root = Card([header, verdict, minutes, table])
H = Query("amdahl_human", {minutes: $minutes}, {title: "", text: "", minutes: 0, measure: [], with_you: [], without_review: []})
header = CardHeader("When the shared lane is you", "Every task waits for its owner's review, one at a time")
verdict = TextCallout("warning", H.title, H.text)
minutes = FormControl("Minutes you review each task", Slider("minutes", "continuous", 0, 60, 5, [H.minutes], "Minutes", null, $minutes))
table = Table([Col("Measure", H.measure), Col("With your review", H.with_you, "number"), Col("Without it", H.without_review, "number")])`,
    },
    {
      id: "self-check", title: "Self-check", altitude: "Tool", trajectory: "Accuracy",
      program: `root = Card([header, verdict, table])
k = Query("amdahl_self_check", {}, {title: "", text: "", measure: [], specpulse: [], browser: []})
header = CardHeader("Does the page draw the numbers SpecPulse computed?", "Two implementations of the same bounds")
verdict = TextCallout("success", k.title, k.text)
table = Table([Col("Measure", k.measure), Col("SpecPulse", k.specpulse, "number"), Col("This page", k.browser, "number")])`,
    },
  ];


  function splitArgs(text) {
    const args = [];
    let depth = 0, start = 0, quote = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (quote) { if (ch === "\\") i++; else if (ch === '"') quote = false; continue; }
      if (ch === '"') quote = true;
      else if ("([{".includes(ch)) depth++;
      else if (")]}".includes(ch)) { if (depth === 0) { args.push(text.slice(start, i)); return args; } depth--; }
      else if (ch === "," && depth === 0) { args.push(text.slice(start, i)); start = i + 1; }
    }
    return args;
  }

  // Numbers a program states itself instead of asking a tool for them.
  function handTypedNumbers(program) {
    const found = [];
    for (const literal of program.match(/"(?:[^"\\]|\\.)*"/g) || []) {
      if (/^"lens: /.test(literal)) continue;
      const hit = literal.match(/\d+\.\d+|\d+(?:\s?%|\s?(?:x|h)\b|\s(?:hours?|times|agents)\b)/);
      if (hit) found.push({ kind: "typed", text: `${hit[0]} in ${literal.slice(0, 60)}` });
    }
    for (const [, name, value] of program.matchAll(/^\s*\$(\w+)\s*=\s*(.+?)\s*$/gm)) {
      if (/^-?\d+(?:\.\d+)?$/.test(value)) found.push({ kind: "input", text: `$${name} = ${value}` });
      else if (!/^(?:"(?:[^"\\]|\\.)*"|null|true|false|\[\])$/.test(value)) {
        found.push({ kind: "input", text: `$${name} = ${value} (computed once, before any tool answers)` });
      }
    }
    let at = program.indexOf("Query(");
    while (at >= 0) {
      const [tool = "", given = "", defaults = ""] = splitArgs(program.slice(at + 6));
      const pairs = given.replace(/"(?:[^"\\]|\\.)*"/g, '""').matchAll(/(\w+)\s*:\s*(-?\d+(?:\.\d+)?)\b/g);
      for (const [, key, value] of pairs) {
        found.push({ kind: "input", text: `${key}: ${value} in Query(${tool.trim()})` });
      }
      for (const n of defaults.replace(/"(?:[^"\\]|\\.)*"/g, "").match(/\b\d+(?:\.\d+)?\b/g) || []) {
        if (Number(n) !== 0) found.push({ kind: "typed", text: `${n} in a Query default` });
      }
      at = program.indexOf("Query(", at + 6);
    }
    return found;
  }


  function openAICompatible(spec, secrets) {
    return {
      label: `${spec.model} at ${spec.baseUrl}`,
      async complete({ system, user, onText, signal }) {
        const key = secrets.model?.baseUrl === spec.baseUrl ? secrets.model.key : "";
        const response = await fetch(`${spec.baseUrl.replace(/\/$/, "")}/chat/completions`, {
          method: "POST",
          signal,
          headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
          body: JSON.stringify({
            model: spec.model,
            temperature: spec.temperature ?? 0.2,
            stream: true,
            messages: [{ role: "system", content: system }, { role: "user", content: user }],
          }),
        });
        if (!response.ok) throw new Error(`${spec.baseUrl} answered ${response.status}: ${(await response.text()).slice(0, 300)}`);
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "", text = "";
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let newline;
            while ((newline = buffer.indexOf("\n")) >= 0) {
              const line = buffer.slice(0, newline).trim();
              buffer = buffer.slice(newline + 1);
              if (!line.startsWith("data:") || line === "data: [DONE]") continue;
              let event;
              try { event = JSON.parse(line.slice(5)); } catch (error) { continue; }
              if (event.error) throw new Error(`${spec.baseUrl}: ${event.error.message || JSON.stringify(event.error)}`);
              const delta = event.choices?.[0]?.delta?.content;
              if (delta) { text += delta; if (onText) onText(text); }
            }
          }
        } finally {
          reader.cancel().catch(() => {});
        }
        return text;
      },
    };
  }

  const MODEL_PRESETS = {
    none: { adapter: "none" },
    ollama: { adapter: "openai", baseUrl: "http://localhost:11434/v1", model: "qwen3:8b" },
    "lm-studio": { adapter: "openai", baseUrl: "http://localhost:1234/v1", model: "local-model" },
    "llama.cpp": { adapter: "openai", baseUrl: "http://localhost:8080/v1", model: "local-model" },
    groq: { adapter: "openai", baseUrl: "https://api.groq.com/openai/v1", model: "openai/gpt-oss-120b" },
    // `make serve` forwards /groq to Groq and adds the key there (.devcontainer/Caddyfile).
    "groq-via-server": { adapter: "openai", baseUrl: "/groq/openai/v1", model: "openai/gpt-oss-120b" },
    openrouter: { adapter: "openai", baseUrl: "https://openrouter.ai/api/v1", model: "qwen/qwen3-coder" },
  };

  const ADAPTERS = {
    tools: {
      local: (spec, ctx) => createLocalTools(ctx.payload),
      // The renderer calls callTool({name, arguments}) and reads an MCP tool result.
      http: (spec) => ({
        async callTool({ name, arguments: args }) {
          const response = await fetch(spec.url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name, arguments: args }),
          });
          if (!response.ok) return { isError: true, content: [{ type: "text", text: `${spec.url} answered ${response.status}` }] };
          return { structuredContent: await response.json() };
        },
      }),
    },
    model: {
      none: () => null,
      openai: (spec, ctx) => openAICompatible(spec, ctx.secrets),
    },
    actions: {
      lens: (spec, ctx) => ({ send: (text, event) => ctx.follow(text, event) }),
      parent: () => ({
        send: (text, event) => (window.parent !== window ? window.parent : window.opener || window)
          .postMessage({ type: `${PREFIX}:action`, text, event }, "*"),
      }),
      webhook: (spec) => ({
        send: (text, event) => fetch(spec.url, {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, event }),
        }),
      }),
    },
    control: {
      hash: (spec, ctx) => {
        const read = () => {
          const params = new URLSearchParams(location.hash.slice(1));
          if (params.get("lens")) ctx.handle({ action: "paint", lens: params.get("lens") }, "hash");
          if (params.get("program")) ctx.handle({ action: "program", program: decode(params.get("program")) }, "hash");
        };
        window.addEventListener("hashchange", read);
        read();
        return { stop: () => window.removeEventListener("hashchange", read) };
      },
      message: (spec, ctx) => {
        const listen = (event) => {
          if (!event.data || event.data.type !== PREFIX) return;
          if (spec.origins && !spec.origins.includes(event.origin)) return;
          const answer = ctx.handle(event.data, `message from ${event.origin}`);
          if (event.source) event.source.postMessage({ type: `${PREFIX}:ack`, ...answer }, "*");
        };
        window.addEventListener("message", listen);
        return { stop: () => window.removeEventListener("message", listen) };
      },
      broadcast: (spec, ctx) => {
        const channel = new BroadcastChannel(spec.channel || PREFIX);
        channel.onmessage = (event) => ctx.handle(event.data, "another tab");
        return { stop: () => channel.close() };
      },
      poll: (spec, ctx) => {
        let last = null;
        const tick = async () => {
          try {
            const message = await (await fetch(spec.url, { cache: "no-store" })).json();
            if (message && message.id !== last) { last = message.id; ctx.handle(message, spec.url); }
          } catch (error) { ctx.notice(`The control endpoint ${spec.url} did not answer: ${error.message}`); }
        };
        const timer = setInterval(tick, (spec.seconds || 2) * 1000);
        tick();
        return { stop: () => clearInterval(timer) };
      },
    },
    store: {
      local: () => ({
        // A sandboxed frame throws on any use of localStorage.
        load: () => { try { return JSON.parse(localStorage.getItem(`${PREFIX}:saved`) || "{}"); } catch (error) { return {}; } },
        save: (saved) => { try { localStorage.setItem(`${PREFIX}:saved`, JSON.stringify(saved)); } catch (error) { /* blocked */ } },
      }),
      none: () => ({ load: () => ({}), save: () => {} }),
    },
  };

  const DEFAULT_CONFIG = {
    tools: { adapter: "local" },
    model: { adapter: "none" },
    actions: { adapter: "lens" },
    control: [{ adapter: "hash" }, { adapter: "message" }],
    store: { adapter: "local" },
  };

  // Ports whose adapter decides where the report or a question is sent.
  const EGRESS = ["tools", "model", "actions", "control"];

  function wire(config, ctx) {
    const factoryOf = (port, spec) => {
      const factory = ADAPTERS[port][spec.adapter];
      if (!factory) throw new Error(`No ${port} adapter named "${spec.adapter}". Known: ${Object.keys(ADAPTERS[port]).join(", ")}`);
      return factory;
    };
    const make = (port, spec) => factoryOf(port, spec)(spec, ctx);
    config.control.forEach((spec) => factoryOf("control", spec));
    return {
      tools: make("tools", config.tools),
      model: make("model", config.model),
      actions: make("actions", config.actions),
      // Started only once the other ports exist: a control message can paint at once.
      control: config.control.map((spec) => () => make("control", spec)),
      store: make("store", config.store),
    };
  }

  const encode = (text) => btoa(String.fromCharCode(...new TextEncoder().encode(text))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const decode = (text) => new TextDecoder().decode(Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)));


  const PROMPT_COMPONENTS = new Set([
    "Card", "CardHeader", "TextContent", "TextCallout", "Table", "Col", "BarChart", "LineChart", "AreaChart",
    "HorizontalBarChart", "Series", "Steps", "StepsItem", "EntityList", "FormControl", "Slider", "Select",
    "SelectItem", "Tabs", "TabItem", "FollowUpBlock", "FollowUpItem", "TagBlock", "Separator",
  ]);

  function promptFor(question, program, ports, payload) {
    const local = createLocalTools(payload);
    // The whole library makes a prompt longer than small local models and free API tiers
    // take; a lens needs the components below.
    const components = Object.fromEntries(Object.entries(library.components).filter(([name]) => PROMPT_COMPONENTS.has(name)));
    const componentGroups = library.componentGroups
      .map((group) => ({ ...group, components: group.components.filter((name) => PROMPT_COMPONENTS.has(name)) }))
      .filter((group) => group.components.length);
    const system = library.prompt({
      tools: describeTools(local),
      components,
      componentGroups,
      examples: [LENSES[0].program],
      additionalRules: [
        "Every number on the page must come from a Query result. Never write a number from the data into a string, a label or a Query default.",
        "Query defaults hold empty strings, empty arrays and 0 only.",
        "Text props such as EntityList rows take strings: use a tool's rows or measures field.",
        "A $variable is set once, before any Query answers, so never compute one from Query data. Leave a tool argument out to get the tool's own default.",
        "Answer with one lens: a Card that answers the question, built from the tools above.",
        `To link to a built-in lens, use FollowUpItem("lens: <id>"). The ids: ${LENSES.map((l) => l.id).join(", ")}.`,
      ],
    });
    const samples = Object.keys(TOOL_ABOUT)
      .map((name) => `${name}: ${JSON.stringify(local[name]({})).slice(0, 300)}`)
      .join("\n");
    const user = `Question: ${question}\n\nThe lens on screen now:\n${program}\n\nWhat the tools return now (call them with Query, never copy these values):\n${samples}`;
    return { system, user };
  }

  function extractProgram(text) {
    const fenced = text.match(/```[a-z-]*\n([\s\S]*?)```/);
    const body = (fenced ? fenced[1] : text).replace(/<think>[\s\S]*?<\/think>/g, "");
    const start = body.search(/^root\s*=/m);
    return (start >= 0 ? body.slice(start) : body).trim();
  }


  function el(tag, attributes = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attributes)) {
      if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value);
    }
    for (const child of children) node.append(child);
    return node;
  }

  function mount(container, payload) {
    const secrets = {};
    let config = DEFAULT_CONFIG;
    let ports = null;
    let program = "";
    let current = null;
    let painted = 0;
    let saved = {};

    const status = el("span", { class: "lens-status", role: "status" });
    const notices = el("div", { class: "lens-notices", "aria-live": "polite" });
    const canvas = el("div", { class: "lens-canvas" });
    const nav = el("nav", { class: "lens-nav", "aria-label": "Lenses" });
    const editor = el("textarea", { class: "lens-editor", spellcheck: "false", "aria-label": "Lens program in OpenUI Lang" });
    const question = el("input", { class: "lens-question", type: "text", placeholder: "Ask for a lens, e.g. Which task should I shrink to reach 3x?", "aria-label": "Question" });
    const portsLine = el("span", { class: "lens-ports-line" });
    const root = createRoot(canvas);

    const notice = (text, kind = "info") => {
      notices.append(el("p", { class: `lens-notice lens-${kind}` }, text));
      while (notices.children.length > 4) notices.firstChild.remove();
    };
    const clearNotices = () => notices.replaceChildren();

    function paint(source, name, streaming = false) {
      program = source;
      current = name;
      if (!streaming) {
        editor.value = source;
        clearNotices();
        const found = handTypedNumbers(source);
        const typed = found.filter((f) => f.kind === "typed").map((f) => f.text);
        const inputs = found.filter((f) => f.kind === "input").map((f) => f.text);
        if (typed.length) notice(`This lens states ${typed.length} number(s) itself instead of asking a tool: ${typed.slice(0, 3).join("; ")}`, "warning");
        if (inputs.length) notice(`This lens sets ${inputs.length} input itself: ${inputs.slice(0, 3).join("; ")}. Its answers hold for that value only.`);
      }
      painted += 1;
      root.render(React.createElement(Renderer, {
        key: streaming ? "stream" : `lens-${painted}`,
        response: source,
        library,
        isStreaming: streaming,
        toolProvider: ports.tools,
        onAction: (event) => {
          const text = event.humanFriendlyMessage || event.params?.message || "";
          if (event.type === "open_url" || event.params?.url) {
            const url = event.params?.url || "";
            let scheme = "";
            try { scheme = new URL(url, location.href).protocol; } catch (error) { scheme = ""; }
            if (scheme !== "http:" && scheme !== "https:") { notice(`This page opens only http and https links, not ${url.slice(0, 80)}.`, "warning"); return; }
            if (confirm(`Open ${url}?`)) window.open(url, "_blank", "noopener");
            return;
          }
          ports.actions.send(text, event);
        },
        onError: (errors) => {
          if (Array.isArray(errors) && errors.length && !streaming) notice(`The renderer reported: ${errors.map((e) => e.message || String(e)).join("; ").slice(0, 300)}`, "error");
        },
      }));
      for (const button of nav.querySelectorAll("button")) button.setAttribute("aria-pressed", String(button.dataset.lens === name));
      container.dataset.lens = name || "";
    }

    const lensById = (id) => LENSES.find((l) => l.id === id) || (saved[id] && { id, program: saved[id] });

    function follow(text) {
      const match = /^lens:\s*(.+)$/i.exec(text.trim());
      if (match && lensById(match[1].trim())) return paint(lensById(match[1].trim()).program, match[1].trim());
      if (ports.model) return ask(text);
      notice(`"${text}" needs a model. Pick one under Ports, or open a lens from the list.`);
    }

    async function ask(text) {
      if (!ports.model) { notice("No model is connected. Pick one under Ports: Ollama runs on this machine."); return; }
      const { system, user } = promptFor(text, program, ports, payload);
      const previous = { program, name: current };
      status.textContent = `Asking ${ports.model.label}…`;
      try {
        const answer = await ports.model.complete({
          system, user, onText: (partial) => { const p = extractProgram(partial); if (p.startsWith("root")) paint(p, "asked", true); },
        });
        paint(extractProgram(answer), "asked");
        status.textContent = `Painted by ${ports.model.label}`;
      } catch (error) {
        status.textContent = "";
        paint(previous.program, previous.name);
        notice(`The model did not answer: ${error.message}`, "error");
      }
    }

    const ctx = {
      payload,
      secrets,
      follow,
      notice,
      handle(message, from) {
        if (message.action === "paint" && lensById(message.lens)) { paint(lensById(message.lens).program, message.lens); return { ok: true }; }
        if (message.action === "program" && typeof message.program === "string") { paint(message.program, message.name || "sent"); return { ok: true }; }
        if (message.action === "ask" && typeof message.question === "string") { ask(message.question); return { ok: true }; }
        if (message.action === "config" && message.config) {
          const next = { ...config, ...message.config };
          const moved = EGRESS.filter((port) => JSON.stringify(next[port]) !== JSON.stringify(config[port]));
          if (moved.length && !confirm(`${from} asks to change where this page sends data (${moved.join(", ")}). Allow?`)) return { ok: false, reason: "refused" };
          try {
            apply(next);
          } catch (error) {
            notice(`The configuration was not applied: ${error.message}`, "error");
            return { ok: false, reason: error.message };
          }
          return { ok: true };
        }
        return { ok: false, reason: `unknown action ${message.action}` };
      },
    };

    function apply(next) {
      const wired = wire(next, ctx);
      const before = { ports, config };
      if (ports) ports.control.forEach((c) => c.stop());
      ports = { ...wired, control: [] };
      config = next;
      saved = ports.store.load();
      const started = [];
      try {
        for (const start of wired.control) started.push(start());
      } catch (error) {
        started.forEach((c) => c.stop());
        ({ ports, config } = before);
        if (ports) ports.control = wire(config, ctx).control.map((start) => start());
        throw error;
      }
      ports.control = started;
      try { localStorage.setItem(`${PREFIX}:config`, JSON.stringify(next)); } catch (error) { /* storage blocked */ }
      portsLine.textContent = `tools: ${next.tools.adapter} · model: ${ports.model ? ports.model.label : "none"} · actions: ${next.actions.adapter} · control: ${next.control.map((c) => c.adapter).join(", ")}`;
      renderNav();
    }

    function renderNav() {
      const groups = {};
      for (const lens of LENSES) (groups[lens.altitude] = groups[lens.altitude] || []).push(lens);
      for (const id of Object.keys(saved)) (groups.Saved = groups.Saved || []).push({ id, title: id, trajectory: "saved" });
      nav.replaceChildren(...Object.entries(groups).map(([altitude, lenses]) => el("section", {},
        el("h2", {}, altitude),
        ...lenses.map((lens) => el("button", {
          type: "button", "data-lens": lens.id, "aria-pressed": String(lens.id === current),
          onclick: () => paint(lensById(lens.id).program, lens.id),
        }, el("span", {}, lens.title), el("small", {}, lens.trajectory))))));
    }

    const dialog = el("dialog", { class: "lens-dialog" });
    function openPorts() {
      const preset = el("select", { "aria-label": "Model preset" }, ...Object.keys(MODEL_PRESETS).map((name) => el("option", { value: name }, name)));
      const json = el("textarea", { class: "lens-config", spellcheck: "false", "aria-label": "Ports configuration" });
      const key = el("input", { type: "password", placeholder: "API key, kept in memory only", "aria-label": "API key" });
      json.value = JSON.stringify(config, null, 2);
      preset.addEventListener("change", () => { json.value = JSON.stringify({ ...JSON.parse(json.value), model: MODEL_PRESETS[preset.value] }, null, 2); });
      dialog.replaceChildren(el("form", { method: "dialog" },
        el("h2", {}, "Ports"),
        el("p", {}, "Each port names an adapter. The model port decides where a question and the report are sent; none sends nothing."),
        el("label", {}, "Model preset ", preset),
        json,
        el("label", {}, "Key ", key),
        el("div", { class: "lens-row" },
          el("button", { value: "cancel" }, "Cancel"),
          el("button", {
            value: "apply",
            onclick: (event) => {
              try {
                const next = JSON.parse(json.value);
                if (key.value) secrets.model = { key: key.value, baseUrl: next.model?.baseUrl };
                apply(next);
              } catch (error) { event.preventDefault(); notice(`The configuration was not applied: ${error.message}`, "error"); }
            },
          }, "Apply"))));
      dialog.showModal();
    }

    container.append(
      el("header", { class: "lens-header" },
        el("strong", {}, "SpecPulse lenses"),
        el("span", { class: "lens-feature" }, `${payload.report.feature} · ${payload.report.tasks} open tasks`),
        portsLine,
        el("button", { type: "button", onclick: openPorts }, "Ports")),
      nav,
      el("main", { class: "lens-main" }, notices, canvas),
      el("footer", { class: "lens-footer" },
        el("form", {
          class: "lens-ask",
          onsubmit: (event) => { event.preventDefault(); if (question.value.trim()) ask(question.value.trim()); },
        }, question, el("button", { type: "submit" }, "Paint"), status),
        el("details", { class: "lens-program" },
          el("summary", {}, "Lens program (OpenUI Lang): edit it, run it, save it, share it"),
          editor,
          el("div", { class: "lens-row" },
            el("button", { type: "button", onclick: () => paint(editor.value, current) }, "Run"),
            el("button", {
              type: "button",
              onclick: () => {
                const name = prompt("Save this lens as", current || "my lens");
                if (name) { saved[name] = editor.value; ports.store.save(saved); renderNav(); }
              },
            }, "Save as lens"),
            el("button", {
              type: "button",
              onclick: () => { location.hash = `program=${encode(editor.value)}`; notice("The address now carries this lens. Copy it from the address bar."); },
            }, "Put in address")))),
      dialog,
    );

    // Every file:// page shares one localStorage, so another local file may have written this.
    const problems = [];
    try {
      const stored = { ...DEFAULT_CONFIG, ...JSON.parse(localStorage.getItem(`${PREFIX}:config`) || "{}") };
      const moved = EGRESS.filter((port) => JSON.stringify(stored[port]) !== JSON.stringify(DEFAULT_CONFIG[port]));
      apply(!moved.length || confirm(`The saved configuration sends data elsewhere (${moved.join(", ")}). Use it?`) ? stored : DEFAULT_CONFIG);
    } catch (error) {
      apply(DEFAULT_CONFIG);
      problems.push(`The saved configuration could not be used, so the page starts with the defaults: ${error.message}`);
    }
    if (!createLocalTools(payload).amdahl_self_check().ok) problems.push("The browser's bounds differ from SpecPulse's. Open the Self-check lens.");
    if (!current) paint(LENSES[0].program, LENSES[0].id);
    problems.forEach((text) => notice(text, "error"));

    return { paint, ask, handle: ctx.handle, get program() { return program; }, get config() { return config; } };
  }

  window.SpecPulseLens = {
    LENSES, ADAPTERS, MODEL_PRESETS, bounds, createLocalTools, describeTools, handTypedNumbers, extractProgram, promptFor, encode, decode,
    register(port, name, factory) { ADAPTERS[port][name] = factory; },
  };
  const data = document.getElementById("lens-data");
  const app = document.getElementById("lens-app");
  if (data && app) window.SpecPulseLens.app = mount(app, JSON.parse(data.textContent));
})();
