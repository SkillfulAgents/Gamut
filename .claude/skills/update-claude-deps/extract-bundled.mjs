#!/usr/bin/env node
// Capture the pieces of the Claude Code CLI that we vendor into the Gamut
// plugin (agent-container/plugin/) and diff them against the vendored copies.
//
// Why: agent-container sets `disableBundledSkills: true`, which hides every
// skill and workflow bundled in the CLI, and vendors the ones we still want.
// Those copies stop tracking upstream, so every SDK bump must re-capture and
// diff them. See .claude/skills/update-claude-deps/SKILL.md (validation step 5).
//
// Usage (from the repo root, after `npm ci` in agent-container/):
//   node .claude/skills/update-claude-deps/extract-bundled.mjs                 # check all, exit 1 on drift
//   node .claude/skills/update-claude-deps/extract-bundled.mjs --write         # adopt upstream for all
//   node .claude/skills/update-claude-deps/extract-bundled.mjs --only <name>   # one entry
//
// How: since CLI 2.1.354 the binary holds compiled bytecode, not JS source, so
// the text cannot be read out of it. Instead we run the installed CLI headless
// against a local fake Messages API, with a throwaway config dir, and record
// what it sends:
//   - skill: the prompt `/<name>` makes the CLI put the skill body in the
//     first request, as the text block after `<command-name>/<name>`; the
//     description is the `- <name>: ...` line of the skill listing.
//   - workflow: the fake model answers with a Workflow tool call for <name>;
//     the CLI then emits a `system/task_started` message whose `prompt` is the
//     workflow script.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Everything we vendor. `patches` are deliberate local edits applied to the
// upstream text before it is compared or written — tiny and mechanical, and
// each must still match upstream or the extractor fails (exit 2) so a human
// looks. `from` is a string or a RegExp without capture groups.
const VENDORED = [
  {
    kind: 'workflow',
    name: 'deep-research',
    file: 'workflows/deep-research.js',
    // A plugin workflow is addressed as `<plugin>:<name>`, so the usage hint
    // the script prints when called without a question must say
    // `gamut:deep-research`. (`meta.name` stays bare — the CLI adds the prefix.)
    patches: [{ from: "Workflow({name: 'deep-research'", to: "Workflow({name: 'gamut:deep-research'" }],
  },
  {
    kind: 'skill',
    name: 'workflow-authoring',
    file: 'skills/workflow-authoring/SKILL.md',
    // The CLI renders the agent() concurrency cap for the machine it runs on
    // (2 on 1–4 CPUs, 6 on 8 CPUs), so pin it to the rule instead of this
    // machine's number.
    patches: [{
      from: /capped at \d+ at a time per workflow/,
      to: 'capped at max(2, min(16, available CPUs - 2)) at a time per workflow',
    }],
  },
];

const RUN_TIMEOUT_MS = 60_000;
const MAX_REQUESTS = 50;

const args = process.argv.slice(2);
const write = args.includes('--write');
const onlyIdx = args.indexOf('--only');
const only = onlyIdx >= 0 ? args[onlyIdx + 1] : null;
if (onlyIdx >= 0 && !only) fail('--only needs a value');

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const sdkDir = path.join(repoRoot, 'agent-container', 'node_modules', '@anthropic-ai');
const pluginDir = path.join(repoRoot, 'agent-container', 'plugin');

const binary = findBinary();
const sdkVersion = readJson(path.join(sdkDir, 'claude-agent-sdk', 'package.json')).version;
console.log(`SDK ${sdkVersion} · ${path.relative(repoRoot, binary)}`);

let drifted = 0;
for (const entry of VENDORED) {
  if (only && entry.name !== only) continue;
  console.log(`\n== ${entry.kind} ${entry.name}`);
  const upstream = entry.kind === 'workflow' ? await captureWorkflow(entry) : await captureSkill(entry);
  const content = applyPatches(upstream, entry);
  const vendored = path.join(pluginDir, entry.file);
  const rel = path.relative(repoRoot, vendored);

  if (write) {
    fs.mkdirSync(path.dirname(vendored), { recursive: true });
    fs.writeFileSync(vendored, content);
    console.log(`wrote ${rel} (${content.length} chars)`);
    continue;
  }
  if (!fs.existsSync(vendored)) fail(`no vendored copy at ${rel}; run with --write to create it`);
  if (fs.readFileSync(vendored, 'utf8') === content) {
    console.log(`no drift: ${rel} matches the SDK ${sdkVersion} CLI${entry.patches.length ? ' (plus local patches)' : ''}`);
    continue;
  }
  drifted++;
  console.log(`DRIFT: ${rel} differs from the SDK ${sdkVersion} CLI\n`);
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bundled-drift-')), path.basename(entry.file));
  fs.writeFileSync(tmp, content);
  const diff = spawnSync('diff', ['-u', vendored, tmp], { encoding: 'utf8' });
  process.stdout.write(diff.stdout || diff.stderr || '(diff unavailable)\n');
  console.log(`\nupstream copy left at ${tmp}. Review, then re-run with --write to adopt it.`);
}
process.exit(drifted ? 1 : 0);

// ---------------------------------------------------------------------------

function findBinary() {
  if (!fs.existsSync(sdkDir)) fail(`${sdkDir} missing — run npm ci in agent-container/ first`);
  const candidates = fs
    .readdirSync(sdkDir)
    .filter((d) => d.startsWith('claude-agent-sdk-'))
    .map((d) => path.join(sdkDir, d, 'claude'))
    .filter((p) => fs.existsSync(p));
  if (candidates.length === 0) fail(`no claude-agent-sdk-<platform>/claude binary under ${sdkDir}`);
  return candidates[0];
}

async function captureSkill(entry) {
  const marker = `<command-name>/${entry.name}</command-name>`;
  const { requests } = await runCli(`/${entry.name}`, null);
  const raw = requests.find((r) => r.includes(marker));
  if (!raw) fail(`${entry.name}: no request carried ${marker} — is it still a bundled skill?`);
  const request = JSON.parse(raw);
  const blocks = request.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : []));
  const at = blocks.findIndex((b) => b.type === 'text' && b.text.includes(marker));
  const body = blocks[at + 1]?.text;
  if (typeof body !== 'string' || body.length < 500) fail(`${entry.name}: skill body not found after the command block`);
  const system = Array.isArray(request.system) ? request.system : [{ text: String(request.system ?? '') }];
  const texts = [...system, ...blocks].map((b) => b.text ?? '').join('\n');
  const line = texts.match(new RegExp(`\\n- ${escapeRe(entry.name)}: (.+)\\n`));
  if (!line) fail(`${entry.name}: description not found in the skill listing`);
  const description = line[1];
  console.log(`upstream: ${description}`);
  return `---\nname: ${entry.name}\ndescription: ${JSON.stringify(description)}\n---\n\n${body.trim()}\n`;
}

async function captureWorkflow(entry) {
  const trigger = `Run the ${entry.name} workflow probe.`;
  const call = { name: 'Workflow', input: { name: entry.name, args: 'What is the boiling point of water at sea level?' } };
  const { messages } = await runCli(trigger, { trigger, call });
  const started = messages.find((m) => m.type === 'system' && m.subtype === 'task_started' && m.workflow_name === entry.name);
  if (!started || typeof started.prompt !== 'string') fail(`${entry.name}: the CLI never started the workflow — is it still bundled?`);
  console.log(`upstream: ${started.description}`);
  return started.prompt;
}

/**
 * Run the CLI once against a fake Messages API. `tool` (optional) makes the
 * fake model answer the request containing `tool.trigger` with `tool.call`.
 * Returns the raw request bodies and the parsed stream-json messages.
 */
async function runCli(prompt, tool) {
  const requests = [];
  const state = { requests, tool, toolSent: false };
  const server = http.createServer((req, res) => fakeApi(req, res, state));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bundled-cfg-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'bundled-cwd-'));
  try {
    const stdout = await spawnCli(prompt, server.address().port, configDir, cwd);
    const messages = stdout.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
    return { requests, messages };
  } finally {
    server.close();
    fs.rmSync(configDir, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

function spawnCli(prompt, port, configDir, cwd) {
  const cliArgs = ['-p', prompt, '--output-format', 'stream-json', '--verbose', '--max-turns', '4',
    '--allowedTools', 'Workflow', '--settings', JSON.stringify({ enableWorkflows: true })];
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME, CLAUDE_CONFIG_DIR: configDir,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_API_KEY: 'sk-ant-fake-for-extract-bundled',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
  };
  return new Promise((resolve) => {
    const child = spawn(binary, cliArgs, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    const timer = setTimeout(() => child.kill('SIGKILL'), RUN_TIMEOUT_MS);
    child.on('error', (err) => fail(`could not start the CLI: ${err.message}`));
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (code !== 0) fail(`the CLI exited with ${signal ?? code}\n${stderr.slice(-2000)}`);
      resolve(stdout);
    });
  });
}

/** Minimal streaming Messages API: a text reply, or one tool call for the trigger request. */
function fakeApi(req, res, state) {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    if (!req.url.startsWith('/v1/messages') || req.url.includes('count_tokens')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ input_tokens: 1 }));
      return;
    }
    if (state.requests.length >= MAX_REQUESTS) fail(`the CLI sent more than ${MAX_REQUESTS} requests`);
    state.requests.push(body);
    const { tool } = state;
    if (tool && !state.toolSent && body.includes(tool.trigger)) {
      state.toolSent = true;
      const block = { type: 'tool_use', id: 'toolu_extract', name: tool.call.name, input: {} };
      streamReply(res, block, JSON.stringify(tool.call.input), 'tool_use');
      return;
    }
    streamReply(res, { type: 'text', text: '' }, 'ok', 'end_turn');
  });
}

function streamReply(res, block, payload, stopReason) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  const usage = { input_tokens: 1, output_tokens: 1 };
  send('message_start', { message: { id: 'msg_extract', type: 'message', role: 'assistant', model: 'claude-sonnet-5-6', content: [], stop_reason: null, usage } });
  send('content_block_start', { index: 0, content_block: block });
  const delta = block.type === 'tool_use' ? { type: 'input_json_delta', partial_json: payload } : { type: 'text_delta', text: payload };
  send('content_block_delta', { index: 0, delta });
  send('content_block_stop', { index: 0 });
  send('message_delta', { delta: { stop_reason: stopReason }, usage: { output_tokens: 1 } });
  send('message_stop', {});
  res.end();
}

function applyPatches(content, entry) {
  let out = content;
  for (const { from, to } of entry.patches ?? []) {
    const n = out.split(from).length - 1;
    if (n === 0) fail(`local patch no longer applies to upstream ${entry.name}: ${String(from)} — review VENDORED patches`);
    out = out.split(from).join(to);
    console.log(`local patch: ${String(from)} -> ${JSON.stringify(to)} (${n}x)`);
  }
  return out;
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function fail(msg) {
  console.error(`extract-bundled: ${msg}`);
  process.exit(2);
}
