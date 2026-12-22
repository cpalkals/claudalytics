// Claude Code adapter — reads ~/.claude/projects/**/*.jsonl (assistant usage blocks).
const fs = require('fs');
const path = require('path');
const os = require('os');
const { expandHome, parseJSONLFile, clip, localDay } = require('./shared');
const { getPromptTemplate } = require('./claude-prompt');
const { buildResult, emptyResult, buildPromptBreakdown, splitPricedTokens, unpricedModelWarning } = require('./aggregate');

const id = 'claude';
const label = 'Claude Code';
const mark = 'CC';
const accent = '#cc785c';
const capabilities = { cost: true, reasoning: false, rateLimit: false, cache: true, tools: true, contextWindow: false, limitEvents: true };

// Claude Code logs a synthetic 429 assistant message when you hit a usage limit,
// e.g. "You've hit your session limit · resets 4:20pm (Asia/Kolkata)".
const LIMIT_RX = /hit your (?:(\w+) )?limit\s*[·.]?\s*resets\s+([0-9]{1,2}:[0-9]{2}\s*[ap]m)\s*\(([^)]+)\)/i;
function limitHitFromEntry(entry) {
  if (entry.apiErrorStatus !== 429 && entry.error !== 'rate_limit') return null;
  const content = entry.message && entry.message.content;
  const text = Array.isArray(content) ? content.map((b) => b.text || '').join(' ') : (typeof content === 'string' ? content : '');
  const m = text.match(LIMIT_RX);
  if (!m) return null;
  return {
    timestamp: entry.timestamp || null,
    kind: /session/i.test(m[1] || '') ? 'session' : 'weekly',
    reset: m[2].replace(/\s+/g, ''),
    tz: m[3],
  };
}
function summarizeLimitHits(hits) {
  const pick = (kind) => {
    const list = hits.filter((h) => h.kind === kind).sort((a, b) => (b.timestamp || '').localeCompare(a.timestamp || ''));
    return { count: list.length, last: list[0] || null };
  };
  return { total: hits.length, session: pick('session'), weekly: pick('weekly') };
}

// Anthropic API per-token pricing (estimate; subscription billing differs).
// Cache writes are 1.25x input for the 5-minute TTL and 2x for the 1-hour TTL.
// Cache reads are 0.1x input, except Fable/Mythos 5.1 and 5.2 (0.025x) and
// Opus 5.5/5.6 and Sonnet 5.5/5.6 (0.05x). Mythos shares Fable's rates.
// List rates as of 2026-12-22: https://platform.claude.com/docs/en/about-claude/pricing
const rates = (input, output, readMultiplier = 0.1) => ({
  input: input / 1e6,
  output: output / 1e6,
  cacheWrite: (input * 1.25) / 1e6,
  cacheWrite1h: (input * 2) / 1e6,
  cacheRead: (input * readMultiplier) / 1e6,
});
const MODEL_PRICING = {
  'fable-5.2': rates(8, 40, 0.025),
  'fable-5.1': rates(10, 50, 0.025),
  'fable-5': rates(10, 50),
  'opus-5.5': rates(4, 20, 0.05),
  'opus-5': rates(5, 25),
  'opus-4.0': rates(15, 75),
  'sonnet-5.5': rates(2, 10, 0.05),
  'sonnet-5': rates(2, 10),
  sonnet: rates(3, 15),
  // Haiku 5.5 is priced by prompt length: a request whose prompt (fresh input
  // plus cache writes plus cache reads) exceeds 100K tokens pays the higher
  // rates on every token in that request.
  'haiku-5.5': { ...rates(0.10, 0.50), longPrompt: { threshold: 100000, rates: rates(0.50, 2.50) } },
  'haiku-4.5': rates(1, 5),
  'haiku-3.5': rates(0.80, 4),
};
// Model ids arrive dashed (claude-opus-4-6) or dotted (opus-4.6), so every
// version test below accepts either spelling.
// `(?!\d)` keeps a dated snapshot such as opus-5-20260401 off the 5.5 tier.
const PRICING_RULES = [
  [/(fable|mythos)-5[-.]2(?!\d)/, MODEL_PRICING['fable-5.2']],
  [/(fable|mythos)-5[-.]1(?!\d)/, MODEL_PRICING['fable-5.1']],
  [/(fable|mythos)/, MODEL_PRICING['fable-5']],
  [/opus-5[-.][56](?!\d)/, MODEL_PRICING['opus-5.5']],
  // Opus 4.5 introduced the $5/$25 tier and every release since has kept it.
  [/opus-(5|4[-.](5|6|7|8|9))/, MODEL_PRICING['opus-5']],
  [/opus/, MODEL_PRICING['opus-4.0']],
  [/sonnet-5[-.][56](?!\d)/, MODEL_PRICING['sonnet-5.5']],
  [/sonnet-5/, MODEL_PRICING['sonnet-5']],
  [/sonnet/, MODEL_PRICING.sonnet],
  [/haiku-5[-.]5(?!\d)/, MODEL_PRICING['haiku-5.5']],
  [/3[-.]5-haiku|haiku-3[-.]5/, MODEL_PRICING['haiku-3.5']],
  [/haiku/, MODEL_PRICING['haiku-4.5']],
];
// Cost of one API response. `cache_creation` splits cache writes by TTL; the
// 1-hour ones cost 2x input rather than 1.25x. Older logs lack the split, so
// any write it does not account for is priced as a 5-minute write.
function turnCost(p, u) {
  const n = (v) => Math.max(0, Number(v) || 0);
  const oneHourRaw = n(u.cache_creation?.ephemeral_1h_input_tokens);
  const cacheCreate = u.cache_creation_input_tokens != null
    ? n(u.cache_creation_input_tokens)
    : n(u.cache_creation?.ephemeral_5m_input_tokens) + oneHourRaw;
  const oneHour = Math.min(cacheCreate, oneHourRaw);
  return (u.input_tokens || 0) * p.input
    + (cacheCreate - oneHour) * p.cacheWrite
    + oneHour * p.cacheWrite1h
    + (u.cache_read_input_tokens || 0) * p.cacheRead
    + (u.output_tokens || 0) * p.output;
}

// The rates that apply to one request, given its total prompt size.
function ratesForPrompt(pricing, promptTokens) {
  const tier = pricing && pricing.longPrompt;
  return tier && promptTokens > tier.threshold ? tier.rates : pricing;
}
// A bare family alias ("sonnet", "opus") means the log never recorded which
// generation actually served the request — that cannot be recovered after the
// fact, so price it as unpriced rather than silently guessing a generation.
const UNPRICEABLE_MODELS = new Set(['opus', 'sonnet', 'haiku', 'fable']);
function getPricing(model) {
  if (!model) return null;
  const m = model.toLowerCase();
  if (UNPRICEABLE_MODELS.has(m)) return null;
  for (const [rx, pricing] of PRICING_RULES) if (rx.test(m)) return pricing;
  return null;
}

function home(options = {}) {
  return expandHome(options.home || process.env.CLAUDE_HOME) || path.join(os.homedir(), '.claude');
}
function detect(options = {}) {
  return fs.existsSync(path.join(home(options), 'projects'));
}

// Pair each user prompt with the assistant usage turns that follow it.
// Claude Code logs one JSONL line per content block of a response, repeating the
// same message.usage on each — so we group by message.id and count usage once.
function extractTurns(entries) {
  const turns = [];
  const byId = new Map();
  let pendingPrompt = null;
  for (const entry of entries) {
    if (entry.type === 'user' && entry.message?.role === 'user') {
      if (entry.isMeta) continue;
      const content = entry.message.content;
      if (typeof content === 'string' && (content.startsWith('<local-command') || content.startsWith('<command-name'))) continue;
      const text = typeof content === 'string'
        ? content
        : (Array.isArray(content) ? content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim() : '');
      pendingPrompt = text || null;
    }
    if (entry.type === 'assistant' && entry.message?.usage) {
      const model = entry.message.model || 'unknown';
      if (model === '<synthetic>') continue;
      const tools = [];
      let hasText = false;
      if (Array.isArray(entry.message.content)) {
        for (const b of entry.message.content) {
          if (b.type === 'tool_use' && b.name) tools.push(b.name);
          else if (b.type === 'text' && b.text && b.text.trim()) hasText = true;
        }
      }
      const msgId = entry.message.id || entry.uuid || `turn-${turns.length + 1}`;
      // Another content block of a response we already counted — merge tools/text flag.
      if (byId.has(msgId)) { const prev = turns[byId.get(msgId)]; for (const name of tools) prev.tools.push(name); if (hasText) prev.hasText = true; continue; }
      const u = entry.message.usage;
      const pricing = getPricing(model);
      const inputTokens = u.input_tokens || 0;
      const cacheCreate = u.cache_creation_input_tokens || 0;
      const cacheRead = u.cache_read_input_tokens || 0;
      const outputTokens = u.output_tokens || 0;
      // Treat all input flavors (fresh + cache write + cache read) as input volume,
      // and cacheRead as the "cached" slice, to match the dashboard's token model.
      const totalInput = inputTokens + cacheCreate + cacheRead;
      const cost = pricing ? turnCost(ratesForPrompt(pricing, totalInput), u) : 0;
      byId.set(msgId, turns.length);
      turns.push({
        turnId: msgId,
        timestamp: entry.timestamp,
        prompt: pendingPrompt,
        model,
        inputTokens: totalInput,
        cachedInputTokens: cacheRead,
        outputTokens,
        reasoningOutputTokens: 0,
        totalTokens: totalInput + outputTokens,
        contextWindow: null,
        cost,
        costEstimated: Boolean(pricing),
        costReported: false,
        tools,
        hasText,
      });
    }
  }
  return turns;
}

// Claude Code periodically writes a `cost-state` entry: a running cumulative
// total of what it has actually billed this session, broken down per model.
// Each one is a fresh snapshot (not a delta), so only the last one in the file
// reflects the session's final total.
function latestCostState(entries) {
  let latest = null;
  for (const entry of entries) {
    if (entry.type === 'cost-state' && entry.modelUsage && typeof entry.modelUsage === 'object') latest = entry;
  }
  return latest;
}

// Rescales a model's turns so their summed cost matches what Claude Code
// itself reports for that model this session. The snapshot only gives one
// total per model, not a per-turn figure, so the *relative* cost across turns
// stays proportional to our own input/output/cache estimate — only the total
// is corrected to the real, billed figure.
//
// The snapshot only covers the current Claude Code process (`startTime`, epoch
// ms). A resumed session's file also holds responses from earlier runs, which
// the snapshot never saw — those keep their own estimate instead of being
// squeezed into the latest run's total.
function coveredByCostState(turn, costState) {
  const start = Number(costState.startTime);
  if (!Number.isFinite(start) || start <= 0) return true;
  const ts = Date.parse(turn.timestamp);
  return !Number.isFinite(ts) || ts >= start;
}
function reconcileWithCostState(turns, costState) {
  if (!costState) return;
  const byModel = new Map();
  for (const turn of turns) {
    if (!coveredByCostState(turn, costState)) continue;
    if (!byModel.has(turn.model)) byModel.set(turn.model, []);
    byModel.get(turn.model).push(turn);
  }
  for (const [model, group] of byModel) {
    const usage = costState.modelUsage[model];
    const reportedCost = usage && typeof usage.costUSD === 'number' && Number.isFinite(usage.costUSD) ? usage.costUSD : null;
    if (reportedCost === null) continue;
    const estimatedTotal = group.reduce((sum, turn) => sum + (turn.cost || 0), 0);
    if (estimatedTotal > 0) {
      const scale = reportedCost / estimatedTotal;
      for (const turn of group) { turn.cost *= scale; turn.costEstimated = true; turn.costReported = true; }
      continue;
    }
    // Nothing to scale from (e.g. our table treats this model as unpriced) —
    // fall back to splitting the reported total by each turn's token share.
    const tokenTotal = group.reduce((sum, turn) => sum + (turn.totalTokens || 0), 0);
    if (tokenTotal <= 0) continue;
    for (const turn of group) { turn.cost = reportedCost * (turn.totalTokens / tokenTotal); turn.costEstimated = true; turn.costReported = true; }
  }
}

// Claude Code writes each subagent's transcript to
// `<project>/<sessionId>/subagents/*.jsonl`, separate from the session file.
function subagentFiles(projectDir, sessionId) {
  const dir = path.join(projectDir, sessionId, 'subagents');
  try { return fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort().map((f) => path.join(dir, f)); } catch { return []; }
}

// Orders a session's own and subagent turns by time, and files each subagent
// turn under the user prompt that was active in the main conversation when it
// ran, rather than under the task text the subagent was handed.
function attributeSubagentTurns(turns) {
  const at = (t) => { const ms = Date.parse(t.timestamp); return Number.isFinite(ms) ? ms : Infinity; };
  turns.sort((a, b) => at(a) - at(b));
  let activePrompt = null;
  for (const turn of turns) {
    if (!turn.subagent) { if (turn.prompt) activePrompt = turn.prompt; continue; }
    if (activePrompt) turn.prompt = activePrompt;
  }
}

function modelLabel(model) {
  if (!model) return 'unknown';
  const m = model.toLowerCase();
  if (m.includes('opus')) return 'claude-opus';
  if (m.includes('sonnet')) return 'claude-sonnet';
  if (m.includes('haiku')) return 'claude-haiku';
  return model;
}

async function parse(options = {}) {
  const h = home(options);
  const source = {
    id, label, mark, accent, home: h,
    costBasis: "Claude Code's own reported per-session cost when available, else standard Anthropic API rates",
    costDisclaimer: "Reconciled against Claude Code's own cost tracking for this session when present; otherwise a standard API-rate estimate. Not your subscription bill.",
  };
  const projectsDir = path.join(h, 'projects');
  if (!fs.existsSync(projectsDir)) return emptyResult(source, capabilities, [{ type: 'missing-dir', message: `Claude Code data not found at ${projectsDir}` }]);

  // history.jsonl gives a friendlier first-prompt per session.
  const historyPath = path.join(h, 'history.jsonl');
  const historyEntries = fs.existsSync(historyPath) ? await parseJSONLFile(historyPath) : [];
  const sessionFirstPrompt = {};
  for (const e of historyEntries) {
    if (e.sessionId && e.display && !sessionFirstPrompt[e.sessionId]) {
      const d = e.display.trim();
      if (d.startsWith('/') && d.length < 30) continue;
      sessionFirstPrompt[e.sessionId] = d;
    }
  }

  const warnings = [];
  const sessions = [];
  const limitHits = [];
  let projectDirs = [];
  try { projectDirs = fs.readdirSync(projectsDir).filter((d) => { try { return fs.statSync(path.join(projectsDir, d)).isDirectory(); } catch { return false; } }); } catch { /* */ }

  for (const projectDir of projectDirs) {
    const dir = path.join(projectsDir, projectDir);
    let names;
    try { names = fs.readdirSync(dir); } catch { continue; }
    // A session is its own `<id>.jsonl` plus any `<id>/subagents/*.jsonl`.
    const sessionIds = new Set(names.filter((f) => f.endsWith('.jsonl')).map((f) => path.basename(f, '.jsonl')));
    for (const name of names) if (subagentFiles(dir, name).length) sessionIds.add(name);
    for (const sessionId of sessionIds) {
      const mainPath = path.join(dir, `${sessionId}.jsonl`);
      let entries = [];
      if (fs.existsSync(mainPath)) { try { entries = await parseJSONLFile(mainPath); } catch { continue; } }
      for (const e of entries) { const hit = limitHitFromEntry(e); if (hit) limitHits.push(hit); }
      const rawTurns = extractTurns(entries);

      const subFiles = [];
      const subEntries = [];
      const seenIds = new Set(rawTurns.map((t) => t.turnId));
      for (const subPath of subagentFiles(dir, sessionId)) {
        let sub;
        try { sub = await parseJSONLFile(subPath); } catch { continue; }
        subFiles.push(subPath);
        subEntries.push(...sub);
        for (const e of sub) { const hit = limitHitFromEntry(e); if (hit) limitHits.push(hit); }
        for (const turn of extractTurns(sub)) {
          if (seenIds.has(turn.turnId)) continue;
          seenIds.add(turn.turnId);
          turn.subagent = true;
          rawTurns.push(turn);
        }
      }
      if (!rawTurns.length) continue;
      if (subFiles.length) attributeSubagentTurns(rawTurns);
      // The parent's snapshot already includes its subagents' spend, so
      // reconcile only once all of the session's turns are in.
      reconcileWithCostState(rawTurns, latestCostState(entries));
      const filePath = entries.length ? mainPath : subFiles[0];
      entries = entries.concat(subEntries);

      // Normalize project label from the encoded dir name (cwd path with '-' separators).
      const cwd = entries.find((e) => e.cwd)?.cwd || projectDir.replace(/^-/, '/').replace(/-/g, '/');
      const project = cwd.split('/').filter(Boolean).slice(-2).join('/') || projectDir;

      const toolCounts = {};
      const toolEvents = [];
      for (const t of rawTurns) for (const name of t.tools || []) {
        toolCounts[name] = (toolCounts[name] || 0) + 1;
        toolEvents.push({ name, prompt: t.prompt, timestamp: t.timestamp });
      }

      const stamps = entries.map((e) => e.timestamp).filter(Boolean).sort();
      const firstTs = stamps[0] || null;
      const lastTs = stamps[stamps.length - 1] || firstTs;
      const date = firstTs ? localDay(firstTs) : 'unknown';
      const modelCounts = {};
      for (const t of rawTurns) modelCounts[t.model] = (modelCounts[t.model] || 0) + 1;
      const primaryModel = modelLabel(Object.entries(modelCounts).sort((a, b) => b[1] - a[1])[0]?.[0]);
      const title = sessionFirstPrompt[sessionId] || rawTurns.find((t) => t.prompt)?.prompt || '(no prompt)';
      const promptBreakdown = buildPromptBreakdown(rawTurns, toolEvents, title);

      sessions.push({
        sessionId, filePath, subagentFiles: subFiles, archived: false,
        title: String(title).slice(0, 240), project, cwd, date,
        timestamp: firstTs, updatedTimestamp: lastTs, model: primaryModel,
        turnCount: rawTurns.length, agentMessages: rawTurns.length,
        toolCount: Object.values(toolCounts).reduce((s, n) => s + n, 0), toolCounts,
        promptCount: promptBreakdown.length, promptBreakdown,
        turns: rawTurns.map((t) => ({ ...t, model: modelLabel(t.model) })),
        inputTokens: rawTurns.reduce((s, t) => s + t.inputTokens, 0),
        cachedInputTokens: rawTurns.reduce((s, t) => s + t.cachedInputTokens, 0),
        outputTokens: rawTurns.reduce((s, t) => s + t.outputTokens, 0),
        reasoningOutputTokens: 0,
        totalTokens: rawTurns.reduce((s, t) => s + t.totalTokens, 0),
        cost: rawTurns.reduce((s, t) => s + (t.cost || 0), 0),
        ...splitPricedTokens(rawTurns),
        costReported: rawTurns.some((t) => t.costReported),
        contextWindow: null, peakInputTokens: 0, peakTurnTokens: 0, rateLimit: null,
      });
    }
  }
  if (!sessions.length) return emptyResult(source, capabilities, [{ type: 'no-sessions', message: 'No Claude Code sessions with usage found.' }]);
  const unpriced = unpricedModelWarning(sessions);
  if (unpriced) warnings.push(unpriced);
  const result = buildResult(sessions, source, capabilities, warnings);
  result.limitEvents = summarizeLimitHits(limitHits);
  return result;
}

// On-demand per-turn content for one session: assistant output text + tool calls
// (with their results, which Claude logs as tool_result blocks in the next user msg).
async function content(session, options = {}) {
  let entries = [];
  for (const file of [session.filePath, ...(session.subagentFiles || [])]) {
    if (!file || !fs.existsSync(file)) continue;
    try { entries = entries.concat(await parseJSONLFile(file)); } catch { /* skip unreadable file */ }
  }
  if (!entries.length) return { items: [] };
  const toolResults = {};
  for (const e of entries) {
    const c = e.message && e.message.content;
    if (!Array.isArray(c)) continue;
    for (const b of c) {
      if (b.type === 'tool_result' && b.tool_use_id) {
        const txt = typeof b.content === 'string' ? b.content : (Array.isArray(b.content) ? b.content.map((x) => x.text || '').join('\n') : '');
        toolResults[b.tool_use_id] = txt;
      }
    }
  }
  const items = [];
  const byId = new Map();
  for (const e of entries) {
    if (e.type !== 'assistant' || !e.message?.usage || e.message.model === '<synthetic>') continue;
    const c = Array.isArray(e.message.content) ? e.message.content : [];
    const output = c.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
    const tools = c.filter((b) => b.type === 'tool_use').map((b) => ({
      name: b.name, input: clip(JSON.stringify(b.input, null, 2), 4000), result: clip(toolResults[b.id] || '', 4000),
    }));
    const msgId = e.message.id || e.uuid || null;
    // Merge content blocks that belong to the same response (same message.id).
    if (msgId != null && byId.has(msgId)) {
      const it = items[byId.get(msgId)];
      if (output) it.output = it.output ? `${it.output}\n${output}` : output;
      it.tools.push(...tools);
      continue;
    }
    if (msgId != null) byId.set(msgId, items.length);
    items.push({ turnId: msgId, timestamp: e.timestamp || null, output, tools });
  }
  for (const it of items) it.output = clip(it.output);
  // Subagent responses were appended after the main file's; interleave by time.
  const at = (it) => { const ms = Date.parse(it.timestamp); return Number.isFinite(ms) ? ms : Infinity; };
  items.sort((a, b) => at(a) - at(b));
  // Best-effort, offline system-prompt *template* from the local binary. Never
  // let this break the content endpoint.
  let promptTemplate = null;
  try {
    const version = entries.find((e) => e.version)?.version || null;
    promptTemplate = await getPromptTemplate(version);
  } catch { promptTemplate = null; }
  return { items, promptTemplate };
}

module.exports = { id, label, mark, accent, capabilities, home, detect, parse, content, _test: { getPricing, ratesForPrompt, turnCost, latestCostState, reconcileWithCostState, attributeSubagentTurns } };
