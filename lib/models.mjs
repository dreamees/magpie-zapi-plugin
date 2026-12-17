import { SITE } from "./client.mjs";

export const APIS = {
  responses: { npm: "@ai-sdk/openai", path: "/v1" },
  anthropic: { npm: "@ai-sdk/anthropic", path: "/v1" },
  gemini: { npm: "@ai-sdk/google", path: "/v1beta" },
  chat: { npm: "@ai-sdk/openai-compatible", path: "/v1" },
};

export const modelKey = (groupId, model) => `g${groupId}--${model}`;
export const rawModelId = source => String(typeof source === "string" ? source : source?.id || source?.name || "").replace(/^models\//, "");
export const FAMILY_NAMES = {
  openai: "OpenAI", claude: "Claude", gemini: "Gemini", grok: "Grok",
  deepseek: "DeepSeek", qwen: "Qwen", kimi: "Kimi", glm: "GLM",
  minimax: "MiniMax", mistral: "Mistral", llama: "Llama", other: "其他",
};
export const KIND_NAMES = {
  chat: "对话", image: "图像", video: "视频", embedding: "向量", rerank: "重排",
  audio: "音频", realtime: "实时", moderation: "审核",
};
export function parseModelKey(id) {
  const match = /^g(\d+)--(.+)$/.exec(id || "");
  if (match) return { groupId: Number(match[1]), model: match[2] };
  const media = /^(.+)--g(\d+)$/.exec(id || "");
  return media ? { groupId: Number(media[2]), model: media[1] } : null;
}
export function normalizeCatalogId(id) {
  const route = parseModelKey(id);
  return route ? `${route.model}--g${route.groupId}` : id;
}
export function kindFor(source) {
  const id = rawModelId(source);
  const stated = typeof source === "object" ? source?.kind || source?.model_type || source?.type : "";
  if (KIND_NAMES[stated]) return stated;
  const outputs = typeof source === "object" ? source?.output_modalities || source?.modalities?.output : null;
  if (Array.isArray(outputs) && !outputs.includes("text")) {
    if (outputs.includes("video")) return "video";
    if (outputs.includes("image")) return "image";
  }
  if (/(?:embedding|embed[-_])/i.test(id)) return "embedding";
  if (/rerank/i.test(id)) return "rerank";
  if (/realtime/i.test(id)) return "realtime";
  if (/moderation/i.test(id)) return "moderation";
  if (/(?:video|sora|veo[-_.]|seedance|wan[-_.])/i.test(id)) return "video";
  if (/(?:image|imagen|dall-e|flux[-_.]|seedream|recraft)/i.test(id)) return "image";
  if (/^(?:tts(?:-|$)|whisper[-.]|gpt-audio(?:-|$)|(?:audio|speech|transcription)[-.])/i.test(id)) return "audio";
  return "chat";
}
export const category = source => KIND_NAMES[kindFor(source)];
export function catalogId(groupId, source) {
  const raw = rawModelId(source);
  return `${raw}--g${groupId}`;
}
export function familyFor(group, id = "") {
  if (/^claude[-.]/i.test(id)) return "claude";
  if (/^gemini[-.]/i.test(id)) return "gemini";
  if (/^grok[-.]/i.test(id)) return "grok";
  if (/^(?:gpt[-.]|chatgpt[-.]|codex[-.]|o[1-9](?:[-.]|$))/i.test(id)) return "openai";
  for (const [family, pattern] of [
    ["deepseek", /^deepseek[-.]/i], ["qwen", /^(?:qwen|qwq)[-.]/i],
    ["kimi", /^(?:kimi|moonshot)[-.]/i], ["glm", /^(?:glm|chatglm)[-.]/i],
    ["minimax", /^(?:minimax|abab)[-.]/i], ["mistral", /^(?:mistral|codestral|devstral|magistral)[-.]/i],
    ["llama", /^(?:llama|meta[-/]llama)[-.]/i],
  ]) if (pattern.test(id)) return family;
  return ({ openai: "openai", anthropic: "claude", gemini: "gemini", antigravity: "gemini", grok: "grok" })[group.platform];
}
export function protocolFor(group, id = "") {
  const family = familyFor(group, id);
  if (family) return ({ openai: "responses", claude: "anthropic", gemini: "gemini" })[family] || "chat";
  return ({ openai: "responses", anthropic: "anthropic", gemini: "gemini", antigravity: "gemini", grok: "chat" })[group.platform] || "chat";
}
export function keyUsable(key, now = Date.now()) {
  if (key.status !== "active" || key.group?.status && key.group.status !== "active" || !key.key) return false;
  if (key.expires_at && new Date(key.expires_at).getTime() <= now) return false;
  if (Number(key.quota) > 0 && Number(key.quota_used) >= Number(key.quota)) return false;
  return true;
}

export function finiteNumber(value) {
  if (typeof value !== "number" && !(typeof value === "string" && value.trim())) return undefined;
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

function label(value) {
  if (typeof value !== "string" || /@|(?:sk-|bearer\s|https?:\/\/)|[a-z\d_-]{32,}|[\p{Cc}\p{Cf}]/iu.test(value)) return "";
  return value.trim().replace(/(?:\s*[·|/]\s*Z[ -]?API)+$/i, "").trim();
}

// Ultra is a Codex client mode. Only the verified Astra route gets defaults
// when the relay omits capabilities. A different group may have other limits.
export const ASTRA_MODEL = "gpt-6.3-astra";
export const ASTRA_ID = ASTRA_MODEL + "--g48";
export const ASTRA_WINDOW = 872000;
const fixedLevels = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
function levelList(values) {
  if (!Array.isArray(values) || !values.length) return undefined;
  const levels = values.map(x => typeof x === "string" ? x : x?.effort);
  return [...new Set(levels.filter(x => fixedLevels.includes(x)))];
}
// A user-selected client budget, not an entitlement check. The relay can
// advertise long-context billing without returning a model's actual limit.
// Exact public 1M model IDs on these relay groups. Share the same list
// with the Codex compaction-policy writer. Never infer aliases by prefix.
export const CLAUDE_LONG_GROUPS = Object.freeze([6, 38]);
export const CLAUDE_LONG_MODELS = Object.freeze([
  "claude-opus-5-5", "claude-opus-5", "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6",
  "claude-sonnet-5-5", "claude-sonnet-5", "claude-sonnet-4-6",
  "claude-fable-5-2", "claude-fable-5-1", "claude-fable-5", "claude-haiku-5-5",
]);
export function claudeLongRoute(group, raw) {
  return group.platform === "anthropic" && group.long_context_pricing_enabled === true &&
    CLAUDE_LONG_GROUPS.includes(Number(group.id)) && CLAUDE_LONG_MODELS.includes(raw);
}
// Only IDs offered on verified long-context groups. Group 48 has a
// dedicated 872K configuration and never participates in this preset.
const gptLong = [
  "gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-sol", "gpt-6.1-terra",
  "gpt-6-astra", "gpt-6-luna", "gpt-6-sol", "gpt-5.6-luna", "gpt-5.6-sol", "gpt-5.6-terra",
];
export const GPT_LONG_IDS = Object.freeze([28, 34, 46].flatMap(group =>
  (group === 28 ? [...gptLong, "gpt-4.1", "gpt-4.1-mini", "gpt-5.4", "gpt-5.5"] : gptLong)
    .map(raw => raw + "--g" + group)));
export function gptLongRoute(group, raw) {
  return group.platform === "openai" && group.long_context_pricing_enabled === true &&
    GPT_LONG_IDS.includes(raw + "--g" + group.id);
}
export const deepSeekV4 = id => /^deepseek-v(?:4-(?:pro|flash)|4\.1-flash)$/i.test(id);
function modelLimits(group, id, source, override, protocol, reasoning, longPreset) {
  const astra = id === ASTRA_ID && group.platform === "openai" && protocol === "responses";
  // Respect every positive upstream ceiling, even when local overrides
  // request more. An upper bound alone never raises an unknown default.
  const limit = (...values) => Math.min(...values.map(finiteNumber).filter(n => n >= 1).map(Math.floor));
  // The Anthropic Models API calls these max_input_tokens and max_tokens.
  // Some relays only provide the id. Never infer these limits from a name.
  const messages = protocol === "anthropic";
  const reported = limit(source.context_window, source.limit?.context, source.limit?.input,
    messages || longPreset || astra ? source.max_input_tokens : null);
  const fallback = astra ? ASTRA_WINDOW : longPreset ? 1_000_000 : 128000;
  const window = bounded(override.context ?? reported, 8192, 2_000_000, fallback);
  const context = Math.min(window, reported, limit(source.max_context_window), astra ? ASTRA_WINDOW : longPreset ? 1_000_000 : Infinity);
  const out = limit(source.max_output_tokens, source.limit?.output, messages ? source.max_tokens : null);
  const output = Math.min(context, out, bounded(override.output ?? out, 256, 200000, 16384));
  const chosen = levelList(override.efforts);
  const effort = messages && source.capabilities?.effort;
  const named = ["low", "medium", "high", "xhigh", "max"];
  const native = effort && named.some(k => typeof effort[k]?.supported === "boolean")
    ? named.filter(k => effort[k]?.supported === true) : undefined;
  const listed = levelList(source.reasoningEfforts) ?? levelList(source.reasoning_efforts)
    ?? levelList(source.supported_reasoning_levels);
  const advertised = native && listed ? native.filter(x => listed.includes(x)) : native ?? listed;
  const mapped = group.reasoning_effort_mappings;
  const hasMapping = mapped && Object.keys(mapped).length > 0;
  const ceiling = group.max_reasoning_effort;
  const full = astra && !hasMapping && (!ceiling || fixedLevels.includes(ceiling));
  const typical = protocol === "chat" && deepSeekV4(rawModelId(source)) ? ["none", "low", "high", "max"]
    : full ? named : ["low", "medium", "high"];
  const levels = chosen && advertised ? chosen.filter(x => advertised.includes(x)) : chosen ?? advertised ?? typical;
  const allowed = ceiling && fixedLevels.includes(ceiling)
    ? levels.filter(x => fixedLevels.indexOf(x) <= fixedLevels.indexOf(ceiling)) : levels.slice();
  if (full && reasoning && allowed.includes("max") && (!chosen || override.efforts.includes("ultra"))) allowed.push("ultra");
  return { context, output, allowed };
}

export function buildModels(catalog, options = {}, origin = SITE) {
  const models = {};
  const order = new Map();
  const offGroups = new Set((options.disabledGroups ?? []).map(String));
  const offModels = new Set((options.disabledModels ?? []).map(normalizeCatalogId));
  const selectedFamilies = new Set(Object.keys(FAMILY_NAMES).filter(family => options[`only_${family}`] === true));
  for (const entry of catalog || []) {
    const group = entry.group;
    if (offGroups.has(String(group.id)) || options[`hide_group_${group.id}`] === true) continue;
    for (const source of entry.models) {
      const rawId = rawModelId(source), kind = kindFor(source);
      // Magpie lists image/video outputs separately. The remaining specialised
      // APIs stay in the account inventory rather than masquerading as chat.
      if (!rawId || !["chat", "image", "video"].includes(kind) || options[`hide_${kind}s`] === true) continue;
      const family = familyFor(group, rawId) || "other";
      if (selectedFamilies.size && !selectedFamilies.has(family)) continue;
      if (family && (options[`include_${family}`] === false || options[`hide_${family}`] === true)) continue;
      const id = catalogId(group.id, { id: rawId, kind });
      if (offModels.has(id)) continue;
      const override = options.modelOverrides?.[id] ?? options.modelOverrides?.[modelKey(group.id, rawId)] ?? {};
      const protocol = kind !== "chat" ? "chat" : APIS[override.protocol] ? override.protocol : protocolFor(group, rawId);
      const api = APIS[protocol];
      const native = protocol === "anthropic" ? source.capabilities : undefined;
      const reasoning = kind !== "chat" || native?.effort?.supported === false ? false : typeof override.reasoning === "boolean" ? override.reasoning
        : typeof source.supportsReasoningEffort === "boolean" ? source.supportsReasoningEffort
        : typeof source.supports_reasoning_effort === "boolean" ? source.supports_reasoning_effort
        : typeof source.reasoning === "boolean" ? source.reasoning
        : native?.effort?.supported === true ? true
        : deepSeekV4(rawId) || rawId === "claude-haiku-5-5" || /^(?:gpt-[5-9]|o[1-9]|claude-(?:opus|sonnet|fable)-[4-9]|gemini-(?:2\.5|[3-9])|grok-[4-9])/i.test(rawId);
      const longPreset = (options.claude_1m === true && protocol === "anthropic" && claudeLongRoute(group, rawId)) ||
        (options.gpt_1m === true && protocol === "responses" && gptLongRoute(group, rawId));
      const { context, output, allowed } = modelLimits(group, id, source, override, protocol, reasoning, longPreset);
      const image = native?.image_input?.supported === false ? false : typeof override.images === "boolean" ? override.images
        : kind === "chat" && /^(?:gpt-|claude-|gemini-|grok-)/i.test(rawId);
      const toolcall = kind === "chat" && (typeof override.tools === "boolean" ? override.tools : source.tool_call !== false);
      const rate = finiteNumber(group.effective_rate) ?? finiteNumber(group.rate_multiplier);
      const title = label(override.name) || label(source.display_name) || rawId;
      const groupName = label(group.name);
      const route = label(source.routeName) || groupName || "默认";
      const categoryName = rate === undefined ? route : (route.replace(/[\s·(（]*\d+(?:\.\d+)?\s*[x×倍][)）]?\s*$/i, "").trim() || "默认") + rate + "x";
      order.set(id, { kind, family, groupName });
      models[id] = {
        id, name: `${title.replace(/^ZAPI\s*[·|/:-]\s*/i, "")} · ${categoryName}`,
        api: { id, url: `${origin}${api.path}`, npm: api.npm },
        limit: kind === "chat" ? { context, output } : { context: 0, output: 0 },
        capabilities: {
          reasoning, toolcall, attachment: image, input: { text: true, image },
          output: kind === "chat" ? { text: true } : { text: false, [kind]: true },
        },
        cost: {}, ...(rate !== undefined ? { rate } : {}),
        ...(reasoning ? { variants: Object.fromEntries(allowed.map(x => [x, {}])) } : {}),
        ...(longPreset && context === 1_000_000 ? { tag: "1M · 客户端预设" } : {}),
        ...(allowed.includes("ultra") && context === ASTRA_WINDOW ? { tag: "Ultra · 872K" } : {}),
      };
    }
  }
  if (options.cheapest_only === true) {
    const lowest = new Map();
    for (const [id, model] of Object.entries(models)) {
      const raw = parseModelKey(id).model;
      const previous = lowest.get(raw);
      if (!previous || (model.rate ?? Infinity) < (previous.rate ?? Infinity)) lowest.set(raw, { id, rate: model.rate });
    }
    const kept = new Set([...lowest.values()].map(model => model.id));
    for (const id of Object.keys(models)) if (!kept.has(id)) delete models[id];
  }
  const labels = new Map();
  for (const model of Object.values(models)) {
    const matches = labels.get(model.name) ?? [];
    matches.push(model);
    labels.set(model.name, matches);
  }
  for (const matches of labels.values()) {
    if (matches.length < 2) continue;
    matches.sort((left, right) => left.id.localeCompare(right.id, "en", { numeric: true }));
    const names = matches.map(model => order.get(model.id).groupName);
    const distinctNames = names.every(Boolean) && new Set(names).size === matches.length;
    matches.forEach((model, index) => {
      const suffix = distinctNames ? names[index] : (index + 10).toString(36).toUpperCase();
      model.name += `（${suffix}）`;
    });
  }
  return Object.fromEntries(Object.entries(models).sort((a, b) => compareModels(a, b, order)));
}

const efforts = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "tiered"];
const effortSuffix = /-(none|minimal|low|medium|high|xhigh|max|tiered)$/i;
function modelOrder(id, info) {
  const raw = parseModelKey(id).model;
  const suffix = effortSuffix.exec(raw);
  const family = info.family;
  const subfamilies = family === "openai" ? [/^(?:gpt|chatgpt)[-.]/i, /^codex[-.]/i, /^o\d/i]
    : family === "claude" ? [/^claude-opus[-.]/i, /^claude-sonnet[-.]/i, /^claude-fable[-.]/i, /^claude-haiku[-.]/i] : [];
  const subfamily = subfamilies.findIndex(pattern => pattern.test(raw));
  return {
    raw, family: Object.keys(FAMILY_NAMES).indexOf(family),
    kind: ["chat", "image", "video"].indexOf(info.kind),
    subfamily: subfamily < 0 ? subfamilies.length : subfamily,
    base: suffix ? raw.slice(0, suffix.index) : raw,
    effort: suffix ? efforts.indexOf(suffix[1].toLowerCase()) + 1 : 0,
  };
}
function compareModels([a, left], [b, right], order) {
  const x = modelOrder(a, order.get(a)), y = modelOrder(b, order.get(b));
  return x.kind - y.kind || x.family - y.family || x.subfamily - y.subfamily
    || y.base.localeCompare(x.base, "en", { numeric: true }) || x.effort - y.effort
    || (left.rate ?? Infinity) - (right.rate ?? Infinity)
    || left.name.localeCompare(right.name, "zh-CN", { numeric: true }) || a.localeCompare(b);
}
function bounded(value, min, max, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number >= min && number <= max ? Math.floor(number) : fallback;
}
