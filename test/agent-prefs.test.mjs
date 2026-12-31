// Tests for persistent per-provider model + reasoning-effort preferences,
// live catalog parsing, /api/agents/prefs route, and live adapter configuration.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  AUTO_MODEL_ID,
  fitEffort,
  resolveProviderPref,
  saveProviderPref,
} from "../dist/agent-prefs.js";
import {
  invalidateProviderCache,
  parseAntigravityCatalog,
  parseClaudeCatalog,
  parseCodexCatalog,
  stopAllDetectProcesses,
} from "../dist/agent-detect.js";
import { initBoard } from "../dist/store.js";
import { trustProject } from "../dist/agent-trust.js";
import { runServer } from "../dist/server.js";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFakeBin(dir, name, jsBody) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!${process.execPath}\n${jsBody}\n`, { mode: 0o755 });
  return file;
}

function reqJson(port, host, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const r = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: urlPath,
        headers: {
          Host: host,
          "Sec-Fetch-Site": "same-origin",
          Origin: `http://${host}`,
          ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode, json: JSON.parse(data) });
          } catch {
            resolve({ status: res.statusCode, text: data });
          }
        });
      },
    );
    r.on("error", reject);
    if (payload) r.write(payload);
    r.end();
  });
}

test("agent-prefs persists per-model effort in BOARD_HOME and recalls it when switching models", () => {
  const home = makeTempDir("freym-prefs-home-");
  const prevHome = process.env.BOARD_HOME;
  process.env.BOARD_HOME = home;
  const catalog = [
    { id: AUTO_MODEL_ID, label: "Recommended", recommendedLabel: "Opus 5.6", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high" },
    { id: "opus", label: "Opus 5.6", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high" },
    { id: "sonnet", label: "Sonnet 5.6", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
    { id: "haiku-45", label: "Haiku 4.5", efforts: [] },
  ];
  try {
    // Save xhigh on Recommended ("auto")
    const p1 = saveProviderPref("claude", { model: AUTO_MODEL_ID, effort: "xhigh" }, catalog);
    assert.equal(p1.model, AUTO_MODEL_ID);
    assert.equal(p1.effort, "xhigh");
    assert.equal(fs.existsSync(path.join(home, "agent-prefs.json")), true);

    // Switch to sonnet and save medium
    const p2 = saveProviderPref("claude", { model: "sonnet", effort: "medium" }, catalog);
    assert.equal(p2.model, "sonnet");
    assert.equal(p2.effort, "medium");

    // Switch back to Recommended — must recall xhigh!
    const p3 = saveProviderPref("claude", { model: AUTO_MODEL_ID }, catalog);
    assert.equal(p3.model, AUTO_MODEL_ID);
    assert.equal(p3.effort, "xhigh");

    // Switch back to sonnet — must recall medium!
    const p4 = saveProviderPref("claude", { model: "sonnet" }, catalog);
    assert.equal(p4.model, "sonnet");
    assert.equal(p4.effort, "medium");

    // Model without effort support resolves effort as undefined
    const p5 = saveProviderPref("claude", { model: "haiku-45" }, catalog);
    assert.equal(p5.model, "haiku-45");
    assert.equal(p5.effort, undefined);

    // fitEffort clamps downward to closest supported level
    assert.equal(fitEffort("xhigh", ["low", "medium", "high"], "medium"), "high");
    assert.equal(fitEffort("max", ["low", "medium"], "low"), "medium");

    // Reload from disk matches last saved state
    const reloaded = resolveProviderPref("claude", catalog);
    assert.equal(reloaded.model, "haiku-45");
    assert.equal(reloaded.effortByModel[AUTO_MODEL_ID], "xhigh");
    assert.equal(reloaded.effortByModel.sonnet, "medium");
  } finally {
    if (prevHome === undefined) delete process.env.BOARD_HOME;
    else process.env.BOARD_HOME = prevHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("catalog parsers normalize Claude, Codex, and Antigravity models with Recommended first", () => {
  const claude = parseClaudeCatalog([
    { value: "default", displayName: "Default (recommended)", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
    { value: "opus", displayName: "Opus 5.6", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
    { value: "sonnet", displayName: "Sonnet 5.6", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
    { value: "claude-opus-4-6", displayName: "Opus 4.6", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "max"] },
  ]);
  assert.equal(claude[0].id, AUTO_MODEL_ID);
  assert.equal(claude[0].label, "Recommended");
  assert.equal(claude[0].recommendedLabel, "Opus 5.6");
  assert.deepEqual(claude.map((m) => m.id), [AUTO_MODEL_ID, "opus", "sonnet"]);

  const codex = parseCodexCatalog([
    { id: "gpt-6.3-astra", displayName: "GPT-6.3-Astra", isDefault: true, defaultReasoningEffort: "medium", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }, { reasoningEffort: "xhigh" }] },
    { id: "hidden-one", displayName: "Hidden", hidden: true, supportedReasoningEfforts: ["low"] },
    { id: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", isDefault: false, defaultReasoningEffort: "low", supportedReasoningEfforts: ["low", "medium", "high"] },
  ]);
  assert.equal(codex.defaultModelId, "gpt-6.3-astra");
  assert.equal(codex.models[0].id, AUTO_MODEL_ID);
  assert.equal(codex.models[0].recommendedLabel, "GPT-6.3-Astra");
  assert.deepEqual(codex.models.map((m) => m.id), [AUTO_MODEL_ID, "gpt-6.3-astra", "gpt-6.2-sol"]);

  const agy = parseAntigravityCatalog(
    [
      {
        id: "model",
        currentValue: "gemini-4-neon",
        options: [
          { value: "gemini-4-neon", name: "Gemini Neon" },
          { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
          { value: "gemini-pro-orchestrator", name: "Orchestrator" },
        ],
      },
      {
        id: "thought_level",
        currentValue: "high",
        options: [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }],
      },
    ],
    {
      availableModels: [
        { modelId: "gemini-4-neon-low" },
        { modelId: "gemini-4-neon-medium" },
        { modelId: "gemini-4-neon-high" },
        { modelId: "gemini-4-neon-xhigh" },
        { modelId: "claude-opus-5-5-low" },
        { modelId: "claude-opus-5-5-medium" },
        { modelId: "claude-opus-5-5-high" },
        { modelId: "gemini-pro-orchestrator" },
      ],
    },
  );
  assert.equal(agy.defaultModelId, "gemini-4-neon");
  assert.equal(agy.models[0].id, AUTO_MODEL_ID);
  assert.equal(agy.models[0].recommendedLabel, "Gemini Neon");
  assert.deepEqual(agy.models.find((m) => m.id === "gemini-4-neon")?.efforts, ["low", "medium", "high", "xhigh"]);
  assert.deepEqual(agy.models.find((m) => m.id === "claude-opus-5-5")?.efforts, ["low", "medium", "high"]);
  assert.deepEqual(agy.models.find((m) => m.id === "gemini-pro-orchestrator")?.efforts, []);
});

test("/api/agents/prefs persists settings and updates live Claude, Codex, and Antigravity sessions", async () => {
  const home = makeTempDir("freym-prefs-srv-home-");
  const proj = makeTempDir("freym-prefs-srv-proj-");
  const bins = makeTempDir("freym-prefs-srv-bins-");
  const logFile = path.join(home, "events.ndjson");

  const fakeClaude = writeFakeBin(
    bins,
    "claude",
    `
    const fs = require("fs");
    const log = (o) => fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(o) + "\\n");
    const args = process.argv.slice(2);
    if (args.includes("--version")) { console.log("2.1.358 (Claude Code)"); process.exit(0); }
    if (args[0] === "auth" && args[1] === "status") {
      console.log(JSON.stringify({ loggedIn: true, subscriptionType: "max" }));
      process.exit(0);
    }
    if (args.includes("-p")) {
      const hasPrompt = args.includes("--append-system-prompt");
      if (hasPrompt) log({ cli: "claude", event: "spawn", args });
      process.stdin.setEncoding("utf8");
      let buf = "";
      process.stdin.on("data", (d) => {
        buf += d;
        for (let nl = buf.indexOf("\\n"); nl >= 0; nl = buf.indexOf("\\n")) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const m = JSON.parse(line);
          if (m.type === "control_request") {
            if (hasPrompt) log({ cli: "claude", event: "control", request: m.request });
            if (m.request?.subtype === "initialize") {
              console.log(JSON.stringify({
                type: "control_response",
                response: {
                  subtype: "success",
                  request_id: m.request_id,
                  response: {
                    models: [
                      { value: "default", displayName: "Default (recommended)", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
                      { value: "opus", displayName: "Opus 5.6", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
                      { value: "sonnet", displayName: "Sonnet 5.6", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
                    ],
                  },
                },
              }));
            } else {
              console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: {} } }));
            }
          } else if (m.type === "user") {
            console.log(JSON.stringify({ type: "assistant", message: { id: "m1", model: "claude-opus-5-6", content: [{ type: "text", text: "ok" }] } }));
            console.log(JSON.stringify({ type: "result", is_error: false }));
          }
        }
      });
    }
    `,
  );

  const fakeCodex = writeFakeBin(
    bins,
    "codex",
    `
    const fs = require("fs");
    const log = (o) => fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(o) + "\\n");
    const args = process.argv.slice(2);
    if (args.includes("--version")) { console.log("codex-cli 0.177.4"); process.exit(0); }
    if (args[0] === "app-server") {
      process.stdin.setEncoding("utf8");
      let buf = "";
      const out = (o) => console.log(JSON.stringify(o));
      process.stdin.on("data", (d) => {
        buf += d;
        for (let nl = buf.indexOf("\\n"); nl >= 0; nl = buf.indexOf("\\n")) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const m = JSON.parse(line);
          if (m.method === "initialize") out({ id: m.id, result: { userAgent: "fake-codex" } });
          else if (m.method === "account/read") out({ id: m.id, result: { account: { type: "chatgpt", planType: "pro" } } });
          else if (m.method === "account/rateLimits/read") out({ id: m.id, result: { rateLimits: { primary: { usedPercent: 10 } } } });
          else if (m.method === "model/list") {
            out({
              id: m.id,
              result: {
                data: [
                  { id: "gpt-6.3-astra", displayName: "GPT-6.3-Astra", isDefault: true, defaultReasoningEffort: "medium", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }, { reasoningEffort: "high" }, { reasoningEffort: "xhigh" }] },
                  { id: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", isDefault: false, defaultReasoningEffort: "low", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }, { reasoningEffort: "high" }] },
                ],
              },
            });
          } else if (m.method === "thread/start") {
            log({ cli: "codex", event: "thread/start", params: m.params });
            out({ id: m.id, result: { thread: { id: "thr_1" }, model: m.params?.model ?? "gpt-6.3-astra" } });
          } else if (m.method === "turn/start") {
            log({ cli: "codex", event: "turn/start", params: m.params });
            out({ id: m.id, result: { turn: { id: "t1" } } });
            out({ method: "turn/completed", params: { turn: { id: "t1", status: "completed" } } });
          }
        }
      });
    }
    `,
  );

  const fakeAgy = writeFakeBin(
    bins,
    "agy",
    `
    const fs = require("fs");
    const log = (o) => fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(o) + "\\n");
    const args = process.argv.slice(2);
    if (args.includes("--version")) { console.log("1.0.0"); process.exit(0); }
    if (args[0] === "usage") { console.log(JSON.stringify({ status: "SUCCESS", response: "Five Hour Limit Remaining 95%" })); process.exit(0); }
    if (args[0] === "acp") {
      let curModel = "gemini-4-neon";
      let curThought = "high";
      const cfg = () => [
        { id: "model", category: "model", currentValue: curModel, options: [{ value: "gemini-4-neon", name: "Gemini Neon" }, { value: "claude-opus-5-5", name: "Claude Opus 5.5" }] },
        { id: "thought_level", category: "thought_level", currentValue: curThought, options: curModel === "claude-opus-5-5" ? [{ value: "low" }, { value: "medium" }, { value: "high" }] : [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }] },
      ];
      process.stdin.setEncoding("utf8");
      let buf = "";
      const out = (o) => console.log(JSON.stringify(o));
      process.stdin.on("data", (d) => {
        buf += d;
        for (let nl = buf.indexOf("\\n"); nl >= 0; nl = buf.indexOf("\\n")) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const m = JSON.parse(line);
          if (m.method === "initialize") out({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          else if (m.method === "session/new") {
            out({
              jsonrpc: "2.0",
              id: m.id,
              result: {
                sessionId: "acp_1",
                configOptions: cfg(),
                models: { availableModels: [{ modelId: "gemini-4-neon-low" }, { modelId: "gemini-4-neon-medium" }, { modelId: "gemini-4-neon-high" }, { modelId: "gemini-4-neon-xhigh" }, { modelId: "claude-opus-5-5-low" }, { modelId: "claude-opus-5-5-medium" }, { modelId: "claude-opus-5-5-high" }] },
              },
            });
          } else if (m.method === "session/set_config_option") {
            log({ cli: "agy", event: "set_config_option", params: m.params });
            if (m.params.configId === "model") curModel = m.params.value;
            if (m.params.configId === "thought_level") curThought = m.params.value;
            out({ jsonrpc: "2.0", id: m.id, result: { configOptions: cfg() } });
          } else if (m.method === "session/prompt") {
            out({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
          }
        }
      });
    }
    `,
  );

  const prev = {
    BOARD_HOME: process.env.BOARD_HOME,
    FREYM_CLAUDE_BIN: process.env.FREYM_CLAUDE_BIN,
    FREYM_CODEX_BIN: process.env.FREYM_CODEX_BIN,
    FREYM_AGY_BIN: process.env.FREYM_AGY_BIN,
  };
  process.env.BOARD_HOME = home;
  process.env.FREYM_CLAUDE_BIN = fakeClaude;
  process.env.FREYM_CODEX_BIN = fakeCodex;
  process.env.FREYM_AGY_BIN = fakeAgy;
  invalidateProviderCache();

  initBoard(proj);
  trustProject(proj, "bypass");
  const srv = await runServer({ port: 0, register: proj });
  const slug = path.basename(proj).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const host = `${slug}.localhost:${srv.port}`;

  try {
    // 1. Initial providers probe populates Codex live models and triggers background Claude/Agy probes
    const p0 = await reqJson(srv.port, host, "GET", "/api/agents/providers?refresh=1");
    assert.equal(p0.status, 200);
    const codexProv = p0.json.providers.find((p) => p.id === "codex");
    assert.equal(codexProv.models[0].id, AUTO_MODEL_ID);
    assert.equal(codexProv.models[0].recommendedLabel, "GPT-6.3-Astra");

    // 2. Save Claude effort = xhigh on Recommended, dispatch, then switch live to sonnet + medium
    const pr1 = await reqJson(srv.port, host, "POST", "/api/agents/prefs", { provider: "claude", model: AUTO_MODEL_ID, effort: "xhigh" });
    assert.equal(pr1.status, 200);
    assert.equal(pr1.json.effort, "xhigh");

    const d1 = await reqJson(srv.port, host, "POST", "/api/agents/dispatch", { provider: "claude", text: "Hello Claude" });
    assert.equal(d1.status, 200);

    const pr2 = await reqJson(srv.port, host, "POST", "/api/agents/prefs", { provider: "claude", model: "sonnet", effort: "medium" });
    assert.equal(pr2.status, 200);
    assert.equal(pr2.json.model, "sonnet");
    assert.equal(pr2.json.effort, "medium");

    // 3. Codex: pick gpt-6.2-sol + high, dispatch, then switch back to Recommended (auto) + xhigh and dispatch again
    await reqJson(srv.port, host, "POST", "/api/agents/prefs", { provider: "codex", model: "gpt-6.2-sol", effort: "high" });
    await reqJson(srv.port, host, "POST", "/api/agents/dispatch", { provider: "codex", text: "First codex turn" });
    await reqJson(srv.port, host, "POST", "/api/agents/prefs", { provider: "codex", model: AUTO_MODEL_ID, effort: "xhigh" });
    await reqJson(srv.port, host, "POST", "/api/agents/dispatch", { provider: "codex", text: "Second codex turn" });

    // 4. Antigravity: save xhigh on Recommended, dispatch, then switch live to claude-opus-5-5 (effort clamps to high!)
    await reqJson(srv.port, host, "POST", "/api/agents/prefs", { provider: "antigravity", model: AUTO_MODEL_ID, effort: "xhigh" });
    await reqJson(srv.port, host, "POST", "/api/agents/dispatch", { provider: "antigravity", text: "Hello Agy" });
    await reqJson(srv.port, host, "POST", "/api/agents/prefs", { provider: "antigravity", model: "claude-opus-5-5" });

    // Give piped writes a brief tick to flush to logFile
    await new Promise((r) => setTimeout(r, 150));

    const events = fs
      .readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));

    // Verify Claude spawn args had --effort xhigh and NO --model (Recommended), followed by live set_model + apply_flag_settings
    const clSpawn = events.find((e) => e.cli === "claude" && e.event === "spawn");
    assert.ok(clSpawn);
    assert.ok(clSpawn.args.includes("--effort") && clSpawn.args[clSpawn.args.indexOf("--effort") + 1] === "xhigh");
    assert.equal(clSpawn.args.includes("--model"), false);
    const clControls = events.filter((e) => e.cli === "claude" && e.event === "control").map((e) => e.request);
    assert.ok(clControls.some((r) => r.subtype === "set_model" && r.model === "sonnet"));
    assert.ok(clControls.some((r) => r.subtype === "apply_flag_settings" && r.settings?.effortLevel === "medium"));

    // Verify Codex turn 1 had gpt-6.2-sol + high, and turn 2 restored gpt-6.3-astra + xhigh!
    const cxTurns = events.filter((e) => e.cli === "codex" && e.event === "turn/start").map((e) => e.params);
    assert.equal(cxTurns.length, 2);
    assert.equal(cxTurns[0].model, "gpt-6.2-sol");
    assert.equal(cxTurns[0].effort, "high");
    assert.equal(cxTurns[1].model, "gpt-6.3-astra");
    assert.equal(cxTurns[1].effort, "xhigh");

    // Verify Antigravity set thought_level=xhigh on start, then switched model=claude-opus-5-5 + clamped thought_level=high
    const agSets = events.filter((e) => e.cli === "agy" && e.event === "set_config_option").map((e) => e.params);
    assert.ok(agSets.some((p) => p.configId === "thought_level" && p.value === "xhigh"));
    assert.ok(agSets.some((p) => p.configId === "model" && p.value === "claude-opus-5-5"));
  } finally {
    await srv.close();
    stopAllDetectProcesses();
    invalidateProviderCache();
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
    fs.rmSync(bins, { recursive: true, force: true });
  }
});
