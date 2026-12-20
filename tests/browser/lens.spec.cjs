// Browser tests of the lens page. Run: make browser (needs Node and Playwright).
//
// A stand-in for an OpenAI-compatible server (Ollama, LM Studio, Groq) answers on
// localhost, so the model round trip runs without a network.

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { chromium } = require("playwright");

const ROOT = path.resolve(__dirname, "..", "..");
const PYTHON = process.env.PYTHON || "python3";
const ANSWER = `root = Card([header, levers])
l = Query("amdahl_levers", {top: 3}, {task: [], hours: [], saves: []})
header = CardHeader("Painted by the stand-in model")
levers = Table([Col("Task", l.task), Col("Saves hours", l.saves, "number")])`;

function writePage(dir) {
  const out = path.join(dir, "demo.lens.html");
  execFileSync(PYTHON, ["-m", "specpulse", "--no-color", "amdahl", "--demo", "--lens", "--out", out], { cwd: ROOT });
  return out;
}

function standInModel() {
  const requests = [];
  const server = http.createServer((req, res) => {
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("access-control-allow-headers", "authorization, content-type");
    if (req.method === "OPTIONS") return res.end();
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      requests.push({ url: req.url, body: JSON.parse(body), authorization: req.headers.authorization });
      if (JSON.parse(body).model === "broken") {
        res.setHeader("content-type", "text/event-stream");
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "root = Card([" } }] })}\n\n`);
        return res.end(`data: ${JSON.stringify({ error: { message: "rate limited" } })}\n\n`);
      }
      if (req.url === "/tools") {
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify({ feature: `answered ${JSON.parse(body).name}`, tasks: 1, headline: "", reason: "", measures: [] }));
      }
      res.setHeader("content-type", "text/event-stream");
      for (const piece of ANSWER.match(/[\s\S]{1,40}/g)) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
      }
      res.end("data: [DONE]\n\n");
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, requests, port: server.address().port })));
}

async function open(browser, file, hash = "") {
  const page = await browser.newPage();
  const seen = { errors: [], requests: [] };
  page.on("pageerror", (error) => seen.errors.push(String(error)));
  page.on("console", (message) => { if (message.type() === "error") seen.errors.push(message.text()); });
  page.on("request", (request) => seen.requests.push(request.url()));
  await page.goto(`file://${file}${hash}`);
  await page.waitForTimeout(800);
  const state = () => page.evaluate(() => ({
    lens: document.getElementById("lens-app").dataset.lens,
    canvas: document.querySelector(".lens-canvas").innerText,
    notices: [...document.querySelectorAll(".lens-notice")].map((n) => n.textContent),
  }));
  return { page, seen, state };
}

const tests = {
  async "the first view paints the verdict and loads nothing else"(browser, file) {
    const { seen, state } = await open(browser, file);
    const now = await state();
    assert.equal(now.lens, "overview");
    assert.match(now.canvas, /At most 1\.82 times faster/);
    assert.deepEqual(now.notices, []);
    assert.deepEqual(seen.requests, [`file://${file}`]);
    assert.deepEqual(seen.errors, []);
  },

  async "every built-in lens paints without a renderer error"(browser, file) {
    const { page, seen, state } = await open(browser, file);
    const ids = await page.evaluate(() => window.SpecPulseLens.LENSES.map((l) => l.id));
    for (const id of ids) {
      await page.click(`button[data-lens="${id}"]`);
      await page.waitForTimeout(300);
      const now = await state();
      assert.equal(now.lens, id);
      assert.deepEqual(now.notices, [], id);
      assert.ok(now.canvas.trim().length > 40, `${id} painted almost nothing`);
    }
    assert.deepEqual(seen.errors, []);
  },

  async "the browser's bounds agree with SpecPulse's"(browser, file) {
    const { state } = await open(browser, file, "#lens=self-check");
    assert.match((await state()).canvas, /The browser and SpecPulse agree/);
  },

  async "a follow-up item opens the lens it names"(browser, file) {
    const { page, state } = await open(browser, file);
    await page.getByText("lens: laws").click();
    await page.waitForTimeout(300);
    assert.equal((await state()).lens, "laws");
  },

  async "the what-if lens starts on the task that saves most"(browser, file) {
    const { page, state } = await open(browser, file, "#lens=what-if");
    assert.match((await state()).canvas, /If T009 .* took 1\.5 h instead of 3 h/);
    const slider = await page.getAttribute("[role=slider]", "aria-valuenow");
    assert.equal(slider, "1.5", "the slider starts at the hours the lens computes with");
  },

  async "the address and a message from the container can both paint a program"(browser, file) {
    const program = 'root = Card([h])\nh = CardHeader("Sent from outside")';
    const encoded = await (await open(browser, file)).page.evaluate((p) => window.SpecPulseLens.encode(p), program);
    const viaHash = await open(browser, file, `#program=${encoded}`);
    assert.match((await viaHash.state()).canvas, /Sent from outside/);

    const viaMessage = await open(browser, file);
    await viaMessage.page.evaluate((p) => window.postMessage({ type: "specpulse-lens", action: "program", program: p }, "*"), program.replace("outside", "a container"));
    await viaMessage.page.waitForTimeout(300);
    assert.match((await viaMessage.state()).canvas, /Sent from a container/);
  },

  async "a program that types numbers itself is flagged"(browser, file) {
    const { page, state } = await open(browser, file);
    await page.evaluate(() => window.SpecPulseLens.app.paint('root = Card([t])\nt = TextContent("At most 3.5x faster")', "typed"));
    await page.waitForTimeout(200);
    assert.match((await state()).notices.join(" "), /states 1 number\(s\) itself/);
  },

  async "a tool answers about the task it was asked for, or says it has none"(browser, file) {
    const { page } = await open(browser, file);
    const answer = (args) => page.evaluate((a) => {
      const tools = window.SpecPulseLens.createLocalTools(JSON.parse(document.getElementById("lens-data").textContent));
      return tools.amdahl_what_if(a);
    }, args);
    assert.match((await answer({ task: "T010 Write the rollout checklist", hours: 0.5 })).title, /^If T010 /);
    const unknown = await answer({ task: "T999", hours: 1 });
    assert.match(unknown.title, /No open task T999/);
    assert.deepEqual(unknown.after, [], "no numbers for a task that does not exist");
  },

  async "an input that a program sets itself is named"(browser, file) {
    const { page, state } = await open(browser, file);
    await page.evaluate(() => window.SpecPulseLens.app.paint('root = Card([t])\n$hours = 1.5\nt = TextContent("x")', "typed"));
    await page.waitForTimeout(200);
    assert.match((await state()).notices.join(" "), /sets 1 input itself: \$hours = 1\.5/);
  },

  async "a number a program passes to a tool is named as its own input"(browser, file) {
    const { page, state } = await open(browser, file);
    const program = 'root = Card([t])\nw = Query("amdahl_what_if", {task: "T009", hours: 1.625}, {title: ""})\nt = TextContent(w.title)';
    await page.evaluate((p) => window.SpecPulseLens.app.paint(p, "typed"), program);
    await page.waitForTimeout(200);
    assert.match((await state()).notices.join(" "), /hours: 1\.625 in Query\("amdahl_what_if"\)/);
  },

  async "an input computed from a tool answer is named, because it is set before the answer"(browser, file) {
    const { page, state } = await open(browser, file);
    const program = 'root = Card([t])\n$half = l.hours[0] / 2\nl = Query("amdahl_levers", {}, {hours: []})\nt = TextContent("x")';
    await page.evaluate((p) => window.SpecPulseLens.app.paint(p, "typed"), program);
    await page.waitForTimeout(200);
    assert.match((await state()).notices.join(" "), /\$half = l\.hours\[0\] \/ 2/);
  },

  async "hours means the same thing in every tool"(browser, file) {
    const { page } = await open(browser, file);
    const seen = await page.evaluate(() => {
      const tools = window.SpecPulseLens.createLocalTools(JSON.parse(document.getElementById("lens-data").textContent));
      const levers = tools.amdahl_levers({}), tasks = tools.amdahl_tasks({});
      const lever = levers.task[0], id = lever.split(" ")[0];
      return { lever: levers.hours[0], task: tasks.hours[tasks.task.indexOf(lever)], id };
    });
    assert.equal(seen.lever, seen.task, `${seen.id}: levers and tasks disagree on hours`);
  },

  async "a what-if answers with rows a list can show, because a list drops numbers silently"(browser, file) {
    const { page, state } = await open(browser, file);
    const program = 'root = Card([e])\nw = Query("amdahl_what_if", {task: "T009", hours: 1.5}, {rows: []})\ne = EntityList(w.rows)';
    await page.evaluate((p) => window.SpecPulseLens.app.paint(p, "typed"), program);
    await page.waitForTimeout(400);
    assert.match((await state()).canvas, /Finish line \(h\)\s+11\.25 -> 9\.75/);
  },

  async "a stored config that sends data elsewhere asks first, because any local file can write it"(browser, file, model) {
    const context = await browser.newContext();
    const writer = await context.newPage();
    await writer.goto(`file://${file}`);
    const elsewhere = { model: { adapter: "openai", baseUrl: `http://127.0.0.1:${model.port}/v1`, model: "stand-in" } };
    await writer.evaluate((c) => localStorage.setItem("specpulse-lens:config", JSON.stringify(c)), elsewhere);
    const dialogs = [];
    const refused = await context.newPage();
    refused.once("dialog", (dialog) => { dialogs.push(dialog.message()); dialog.dismiss(); });
    await refused.goto(`file://${file}`);
    await refused.waitForTimeout(500);
    assert.equal(await refused.evaluate(() => window.SpecPulseLens.app.config.model.adapter), "none");
    assert.match(dialogs.join(" "), /model/);
    await context.close();
  },

  async "a broken stored config falls back to the defaults"(browser, file) {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(`file://${file}`);
    await page.evaluate(() => localStorage.setItem("specpulse-lens:config", "{not json"));
    await page.reload();
    await page.waitForTimeout(500);
    const notices = await page.evaluate(() => [...document.querySelectorAll(".lens-notice")].map((n) => n.textContent).join(" "));
    assert.match(notices, /saved configuration/);
    assert.equal(await page.evaluate(() => document.getElementById("lens-app").dataset.lens), "overview");
    await context.close();
  },

  async "the key stays in memory and goes only to the server it was entered for"(browser, file, model) {
    const { page } = await open(browser, file);
    const first = { ...await page.evaluate(() => window.SpecPulseLens.app.config), model: { adapter: "openai", baseUrl: `http://127.0.0.1:${model.port}/v1`, model: "stand-in" } };
    await page.click("text=Ports");
    await page.fill(".lens-config", JSON.stringify(first));
    await page.fill("input[type=password]", "sk-test");
    await page.click("text=Apply");
    assert.doesNotMatch(await page.evaluate(() => JSON.stringify(localStorage)), /sk-test/);
    const before = model.requests.length;
    await page.evaluate(() => window.SpecPulseLens.app.ask("Which task?"));
    await page.waitForTimeout(500);
    assert.equal(model.requests[before].authorization, "Bearer sk-test");

    page.once("dialog", (dialog) => dialog.accept());
    await page.evaluate((port) => window.SpecPulseLens.app.handle({ action: "config", config: { model: { adapter: "openai", baseUrl: `http://localhost:${port}/v1`, model: "stand-in" } } }, "test"), model.port);
    await page.evaluate(() => window.SpecPulseLens.app.ask("Which task?"));
    await page.waitForTimeout(500);
    assert.equal(model.requests[model.requests.length - 1].authorization, undefined);
  },

  async "a link opens only over http or https, and only after asking"(browser, file) {
    const { page, state } = await open(browser, file);
    const dialogs = [];
    page.on("dialog", (dialog) => { dialogs.push(dialog.message()); dialog.dismiss(); });
    await page.evaluate(() => window.SpecPulseLens.app.paint('root = Card([b])\nb = Button("Go", @OpenUrl("javascript:alert(1)"))', "link"));
    await page.click("text=Go");
    await page.waitForTimeout(200);
    assert.deepEqual(dialogs, []);
    assert.match((await state()).notices.join(" "), /opens only http and https/);
    await page.evaluate(() => window.SpecPulseLens.app.paint('root = Card([b])\nb = Button("Go", @OpenUrl("https://example.com"))', "link"));
    await page.click("text=Go");
    await page.waitForTimeout(200);
    assert.match(dialogs.join(" "), /Open https:\/\/example\.com/);
  },

  async "the http tools adapter asks the server for each tool by its name"(browser, file, model) {
    const { page, state } = await open(browser, file);
    page.once("dialog", (dialog) => dialog.accept());
    await page.evaluate((port) => window.SpecPulseLens.app.handle({ action: "config", config: { tools: { adapter: "http", url: `http://127.0.0.1:${port}/tools` } } }, "test"), model.port);
    await page.evaluate(() => window.SpecPulseLens.app.paint('root = Card([t])\ns = Query("amdahl_summary", {}, {feature: ""})\nt = TextContent(s.feature)', "remote"));
    await page.waitForTimeout(500);
    const asked = model.requests.filter((r) => r.url === "/tools").map((r) => r.body.name);
    assert.ok(asked.includes("amdahl_summary"), `asked for ${asked.join(", ")}`);
    assert.match((await state()).canvas, /answered amdahl_summary/);
  },

  async "a saved control adapter that fails leaves one set of listeners, not two"(browser, file) {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(`file://${file}`);
    await page.evaluate(() => localStorage.setItem("specpulse-lens:config", JSON.stringify({ control: [{ adapter: "hash" }, { adapter: "message" }, { adapter: "nope" }] })));
    page.on("dialog", (dialog) => dialog.accept());
    await page.reload();
    await page.waitForTimeout(500);
    const acks = await page.evaluate(() => new Promise((resolve) => {
      let count = 0;
      window.addEventListener("message", (event) => { if (event.data?.type === "specpulse-lens:ack") count += 1; });
      window.postMessage({ type: "specpulse-lens", action: "paint", lens: "laws" }, "*");
      setTimeout(() => resolve(count), 400);
    }));
    assert.equal(acks, 1);
    await context.close();
  },

  async "a config whose control fails changes nothing, so the old model and controls stay"(browser, file, model) {
    const { page } = await open(browser, file);
    page.on("dialog", (dialog) => dialog.accept());
    const answer = await page.evaluate((port) => {
      try {
        return window.SpecPulseLens.app.handle({ action: "config", config: { control: [{ adapter: "hash" }, { adapter: "nope" }], model: { adapter: "openai", baseUrl: `http://127.0.0.1:${port}/v1`, model: "stand-in" } } }, "test");
      } catch (error) { return { thrown: error.message }; }
    }, model.port);
    assert.ok(answer.thrown || answer.ok === false, JSON.stringify(answer));
    assert.equal(await page.evaluate(() => window.SpecPulseLens.app.config.model.adapter), "none");
    await page.evaluate(() => { location.hash = "lens=laws"; });
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => document.getElementById("lens-app").dataset.lens), "laws");
  },

  async "the page works where storage is blocked, as in a sandboxed frame"(browser, file) {
    const context = await browser.newContext();
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    await page.addInitScript(() => Object.defineProperty(window, "localStorage", { get() { throw new DOMException("blocked", "SecurityError"); } }));
    await page.goto(`file://${file}`);
    await page.waitForTimeout(500);
    assert.deepEqual(errors, []);
    assert.equal(await page.evaluate(() => document.getElementById("lens-app").dataset.lens), "overview");
    await context.close();
  },

  async "a model that fails mid-answer says why and leaves the lens that was there"(browser, file, model) {
    const { page, state } = await open(browser, file);
    page.once("dialog", (dialog) => dialog.accept());
    await page.evaluate((port) => window.SpecPulseLens.app.handle({ action: "config", config: { model: { adapter: "openai", baseUrl: `http://127.0.0.1:${port}/v1`, model: "broken" } } }, "test"), model.port);
    await page.evaluate(() => window.SpecPulseLens.app.ask("Which task?"));
    await page.waitForTimeout(600);
    const now = await state();
    assert.match(now.notices.join(" "), /did not answer: .*rate limited/);
    assert.match(now.canvas, /times faster/);
  },

  async "no review leaves the finish line where it is"(browser, file) {
    const { page } = await open(browser, file);
    const title = await page.evaluate(() => {
      const tools = window.SpecPulseLens.createLocalTools(JSON.parse(document.getElementById("lens-data").textContent));
      return tools.amdahl_human({ minutes: 0 }).title;
    });
    assert.match(title, /do not move the finish line/);
  },

  async "reviews are named as the shared lane only when the lane, not the chain, binds"(browser, file) {
    const { page } = await open(browser, file);
    const titles = await page.evaluate(() => {
      const payload = JSON.parse(document.getElementById("lens-data").textContent);
      const task = (id, depends_on) => ({ id, title: id, hours: 1, serial_hours: 0, depends_on });
      const side = window.SpecPulseLens.createLocalTools({ ...payload, graph: ["A", "B", "C", "D"].map((id) => task(id, [])) });
      const chain = window.SpecPulseLens.createLocalTools({ ...payload, graph: [task("A", []), task("B", ["A"]), task("C", ["B"]), task("D", ["C"])] });
      return [side.amdahl_human({ minutes: 60 }).title, chain.amdahl_human({ minutes: 15 }).title];
    });
    assert.match(titles[0], /from 1 h to 5 h, because they are the shared lane/);
    assert.match(titles[1], /from 4 h to 5 h$/);
  },

  async "a negative review time counts as none"(browser, file) {
    const { page } = await open(browser, file);
    const human = await page.evaluate(() => window.SpecPulseLens.createLocalTools(JSON.parse(document.getElementById("lens-data").textContent)).amdahl_human({ minutes: -15 }));
    assert.equal(human.minutes, 0);
  },

  async "a hand-typed percentage is flagged"(browser, file) {
    const { page } = await open(browser, file);
    const found = await page.evaluate(() => window.SpecPulseLens.handTypedNumbers('t = TextContent("Serial share 50%")'));
    assert.equal(found.length, 1, JSON.stringify(found));
  },

  async "a what-if never runs on negative hours"(browser, file) {
    const { page } = await open(browser, file);
    const answer = await page.evaluate(() => {
      const tools = window.SpecPulseLens.createLocalTools(JSON.parse(document.getElementById("lens-data").textContent));
      return tools.amdahl_what_if({ task: "T009", hours: -2 });
    });
    assert.equal(answer.hours, 0);
    assert.ok(answer.after.every(Number.isFinite), JSON.stringify(answer.after));
  },

  async "your review adds to the ship lane, so no review gives the report's own limit"(browser, file) {
    const { page } = await open(browser, file);
    const seen = await page.evaluate(() => {
      const payload = JSON.parse(document.getElementById("lens-data").textContent);
      const human = window.SpecPulseLens.createLocalTools(payload).amdahl_human({ minutes: 0 });
      return { limit: human.with_you[3], report: payload.report.limit };
    });
    assert.equal(seen.limit, Math.round(seen.report * 100) / 100);
  },

  async "the model is told that an input is set before any tool answers"(browser, file) {
    const { page } = await open(browser, file);
    const prompt = await page.evaluate(() => {
      const payload = JSON.parse(document.getElementById("lens-data").textContent);
      return window.SpecPulseLens.promptFor("q", "root = Card([])", null, payload).system;
    });
    assert.match(prompt, /set once, before any Query answers/);
  },

  async "a message cannot move where data goes unless the user allows it"(browser, file, model) {
    const { page, seen, state } = await open(browser, file);
    const start = model.requests.length;
    const config = { model: { adapter: "openai", baseUrl: `http://127.0.0.1:${model.port}/v1`, model: "stand-in" } };
    page.once("dialog", (dialog) => dialog.dismiss());
    await page.evaluate((c) => window.postMessage({ type: "specpulse-lens", action: "config", config: c }, "*"), config);
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => window.SpecPulseLens.app.config.model.adapter), "none");

    page.once("dialog", (dialog) => dialog.accept());
    await page.evaluate((c) => window.postMessage({ type: "specpulse-lens", action: "config", config: c }, "*"), config);
    await page.waitForTimeout(300);
    assert.equal(model.requests.length, start, "nothing is sent before a question");

    await page.fill(".lens-question", "Which tasks should I shrink?");
    await page.click(".lens-ask button[type=submit]");
    await page.waitForTimeout(1200);
    const now = await state();
    assert.match(now.canvas, /Painted by the stand-in model/);
    assert.match(now.canvas, /T009/, "the painted lens shows data from the tools");
    assert.equal(model.requests.length, start + 1);
    const [system, user] = model.requests[start].body.messages.map((m) => m.content);
    assert.match(system, /amdahl_levers/);
    assert.match(system, /Query\(/);
    assert.match(user, /Which tasks should I shrink\?/);
    assert.deepEqual(seen.errors, []);
  },
};

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lens-"));
  const file = writePage(dir);
  const model = await standInModel();
  const browser = await chromium.launch();
  let failed = 0;
  for (const [name, test] of Object.entries(tests)) {
    try {
      await test(browser, file, model);
      console.log(`ok    ${name}`);
    } catch (error) {
      failed += 1;
      console.log(`FAIL  ${name}\n      ${String(error.message).split("\n").join("\n      ")}`);
    }
  }
  await browser.close();
  model.server.close();
  console.log(`${Object.keys(tests).length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
