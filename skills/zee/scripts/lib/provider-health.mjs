import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { extractModelFamily } from "./guard-core.mjs";
import { withFileLock } from "./fs-atomic.mjs";
import { redactSensitiveText, stripAnsiAndControl } from "./repo-utils.mjs";
import { readZeeConfigCached } from "./zee-config.mjs";

export const [DEFAULT_429_COOLDOWN_MS, DEFAULT_5XX_COOLDOWN_MS] = [1_800_000, 300_000];
export const defaultProviderHealthPath = () => path.join(process.env.HOME || process.env.USERPROFILE || os.homedir(), ".local", "state", "zee", "provider-health.json");

const RATE_LIMIT_RE = /\b429\b|rate[\s_-]*limit|too many requests|quota[\s_-]*exhausted|insufficient_quota|resource_exhausted|quota exceeded/i;
const TRANSIENT_5XX_RE = /\b(?:502|503|504|529)\b|overloaded|service unavailable|bad gateway|gateway timeout|econnreset|econnrefused|etimedout|fetch failed|socket hang up/i;
const BORROW_SLOTS = { adversary: ["workhorse", "fast"], workhorse: ["adversary"], fast: ["workhorse"] };
const ttlOf = (envKey, def) => { const n = Number(process.env[envKey]); return Number.isFinite(n) && n > 0 ? n : def; };

export const resolveProviderHealthPath = (explicitPath) => {
  const raw = typeof explicitPath === "string" && explicitPath.trim() ? explicitPath.trim() : process.env.ZEE_PROVIDER_HEALTH_PATH?.trim();
  return raw ? path.resolve(raw) : defaultProviderHealthPath();
};

export function makeModelHealthKey(provider, model) {
  const [p, m] = [typeof provider === "string" ? provider.trim().toLowerCase() : "", typeof model === "string" ? model.trim().toLowerCase() : ""];
  return p && m ? `${p}/${m}` : m || p;
}

export function classifyTransientProviderFailure({ errorMessage = "", stderrText = "", exitCode = null, turns = 0, hasOutput = false, hasToolCalls = false, outputTokens = 0 } = {}) {
  const none = { transient: false, kind: null, ttlMs: 0, reason: "" };
  if (hasOutput || hasToolCalls || (Number(outputTokens) || 0) > 0 || (Number(turns) || 0) > 1) return none;
  const combined = `${errorMessage || ""}\n${stderrText || ""}`.trim();
  if (!combined) return none;
  if (RATE_LIMIT_RE.test(combined)) return { transient: true, kind: "rate_limit", ttlMs: ttlOf("ZEE_COOLDOWN_429_MS", DEFAULT_429_COOLDOWN_MS), reason: "HTTP 429 / 配额耗尽" };
  if (!TRANSIENT_5XX_RE.test(combined)) return none;
  const reason = exitCode !== null && exitCode !== undefined ? `上游 5xx / 网络建连失败 (exit=${exitCode})` : "上游 5xx / 网络建连失败";
  return { transient: true, kind: "transient_5xx", ttlMs: ttlOf("ZEE_COOLDOWN_5XX_MS", DEFAULT_5XX_COOLDOWN_MS), reason };
}

let healthCache = null;
function readRawHealthObject(healthPath) {
  let st;
  try { st = fs.statSync(healthPath, { bigint: true }); } catch { return { version: 1, models: {} }; }
  if (healthCache && healthCache.path === healthPath && healthCache.mtimeNs === st.mtimeNs && healthCache.size === st.size) return { version: 1, models: { ...healthCache.models } };
  try {
    const p = JSON.parse(fs.readFileSync(healthPath, "utf8"));
    const models = p && typeof p === "object" && p.models && typeof p.models === "object" && !Array.isArray(p.models) ? p.models : {};
    healthCache = { path: healthPath, mtimeNs: st.mtimeNs, size: st.size, models };
    return { version: 1, models: { ...models } };
  } catch { return { version: 1, models: {} }; }
}

const writeHealthAtomic = (healthPath, models) => {
  healthCache = null;
  fs.mkdirSync(path.dirname(healthPath), { recursive: true });
  fs.writeFileSync(healthPath, `${JSON.stringify({ version: 1, models: models || {} }, null, 2)}\n`, "utf8");
};

export function readProviderHealth(filePath, now = Date.now()) {
  const models = {};
  for (const [k, e] of Object.entries(readRawHealthObject(resolveProviderHealthPath(filePath)).models)) if (e && typeof e === "object" && Number(e.cooldownUntil) > now) models[k] = e;
  return { version: 1, models };
}

export function getModelCooldownFromHealth(health, provider, model, now = Date.now()) {
  const models = health?.models && typeof health.models === "object" ? health.models : {};
  const [fullKey, modelKey] = [makeModelHealthKey(provider, model), makeModelHealthKey(undefined, model)];
  const matchedKey = fullKey && models[fullKey] ? fullKey : modelKey && models[modelKey] ? modelKey : "";
  const entry = matchedKey ? models[matchedKey] : null;
  if (!entry) return { active: false, key: fullKey || modelKey, remainingMs: 0, remainingSec: 0, entry: null };
  const remainingMs = Math.max(0, Number(entry.cooldownUntil) - now);
  return { active: remainingMs > 0, key: matchedKey, remainingMs, remainingSec: Math.ceil(remainingMs / 1000), entry };
}

export const getModelCooldown = (provider, model, now = Date.now(), filePath, preloadedHealth = null) => getModelCooldownFromHealth(preloadedHealth || readProviderHealth(filePath, now), provider, model, now);

export function recordModelCooldown(provider, model, meta = {}, filePath, now = Date.now()) {
  const [key, healthPath] = [makeModelHealthKey(provider, model), resolveProviderHealthPath(filePath)];
  if (!key) return null;
  return withFileLock(healthPath, () => {
    const current = readProviderHealth(healthPath, now);
    const kind = meta.kind || "rate_limit";
    const ttlMs = Math.max(1000, Number(meta.ttlMs) || (kind === "rate_limit" ? ttlOf("ZEE_COOLDOWN_429_MS", DEFAULT_429_COOLDOWN_MS) : ttlOf("ZEE_COOLDOWN_5XX_MS", DEFAULT_5XX_COOLDOWN_MS)));
    const next = {
      provider: typeof provider === "string" && provider.trim() ? provider.trim() : undefined, model: typeof model === "string" && model.trim() ? model.trim() : undefined,
      kind, reason: redactSensitiveText(stripAnsiAndControl(String(meta.reason || (kind === "rate_limit" ? "HTTP 429 / 配额耗尽" : "上游 5xx / 网络建连失败")))),
      errorSnippet: redactSensitiveText(stripAnsiAndControl(String(meta.errorSnippet || ""))).replace(/\s+/g, " ").trim().slice(0, 300),
      failures: (Number(current.models[key]?.failures) || 0) + 1, failedAt: new Date(now).toISOString(), cooldownUntil: now + ttlMs, ttlMs,
    };
    current.models[key] = next;
    writeHealthAtomic(healthPath, current.models);
    return { key, healthPath, ...next };
  });
}

export function clearModelCooldown(targetKey, filePath) {
  const healthPath = resolveProviderHealthPath(filePath);
  if (!fs.existsSync(healthPath)) return { clearedCount: 0, remainingCount: 0, healthPath };
  return withFileLock(healthPath, () => {
    if (!fs.existsSync(healthPath)) return { clearedCount: 0, remainingCount: 0, healthPath };
    const raw = readRawHealthObject(healthPath);
    const keys = Object.keys(raw.models);
    if (!keys.length) return { clearedCount: 0, remainingCount: 0, healthPath };
    const q = typeof targetKey === "string" ? targetKey.trim().toLowerCase() : "";
    if (!q || q === "*") { writeHealthAtomic(healthPath, {}); return { clearedCount: keys.length, remainingCount: 0, healthPath }; }
    const re = q.includes("*") ? new RegExp(`^${q.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`, "i") : null;
    let clearedCount = 0;
    const next = {};
    for (const k of keys) if (re ? re.test(k.toLowerCase()) : k.toLowerCase() === q || k.toLowerCase().endsWith(`/${q}`)) clearedCount++; else next[k] = raw.models[k];
    if (clearedCount > 0) writeHealthAtomic(healthPath, next);
    return { clearedCount, remainingCount: Object.keys(next).length, healthPath };
  });
}

export const listActiveCooldowns = (now = Date.now(), filePath) => Object.entries(readProviderHealth(filePath, now).models).map(([key, e]) => ({
  key, provider: e.provider || null, model: e.model || null, kind: e.kind || "rate_limit", reason: e.reason || "", failures: Number(e.failures) || 1,
  failedAt: e.failedAt || null, cooldownUntil: Number(e.cooldownUntil), remainingSec: Math.ceil(Math.max(0, Number(e.cooldownUntil) - now) / 1000), errorSnippet: e.errorSnippet || "",
})).sort((a, b) => b.cooldownUntil - a.cooldownUntil);

const nonPiOnly = (o) => Boolean(o?.bindings && typeof o.bindings === "object" && Object.keys(o.bindings).length > 0 && !o.bindings.pi);

function collectSlotPiCandidates(b, label, out, fbFam = "") {
  if (!b || typeof b !== "object" || nonPiOnly(b)) return;
  const fam = typeof b.family === "string" && b.family.trim() ? b.family.trim().toLowerCase() : fbFam;
  if (b.bindings?.pi) return collectSlotPiCandidates(b.bindings.pi, label, out, fam);
  const [p, m] = [(typeof b.providerInstanceId === "string" ? b.providerInstanceId : typeof b.provider === "string" ? b.provider : "").trim(), typeof b.model === "string" ? b.model.trim() : ""];
  if (!b.prefer && !b.backup && p && m) out.push({ provider: p, model: m, family: fam, slotLabel: label });
  if (b.prefer) collectSlotPiCandidates(b.prefer, `${label}.prefer`, out, fam);
  if (b.backup) collectSlotPiCandidates(b.backup, `${label}.backup`, out, fam);
}

export const mapRoleToSlotName = (role) => {
  const r = String(role || "").trim().toLowerCase();
  return r === "fast" || r === "scout" ? "fast" : r === "adversary" || r === "reviewer" || r === "judge" || r.startsWith("reviewer.") ? "adversary" : "workhorse";
};

/** @param {{ role?: string, failedProvider?: string, failedModel?: string, authorFamily?: string, configPath?: string, healthPath?: string, now?: number }} [options] */
export function findHealthyPiFallback({ role = "coder", failedProvider, failedModel, authorFamily, configPath, healthPath, now = Date.now() } = {}) {
  const loaded = readZeeConfigCached(typeof configPath === "string" && configPath.trim() ? configPath.trim() : undefined);
  if (!loaded.ok) return null;
  const [cfg, r] = [loaded.value, String(role || "").trim().toLowerCase()];
  const [targetSlot, allowSingle, candidates] = [mapRoleToSlotName(r), Boolean(cfg?.harnesses?.pi?.singleFamily || cfg?.singleFamily), []];

  for (const [prefix, slots] of [["harnesses.pi.slots", cfg?.harnesses?.pi?.slots], ["slots", cfg?.slots]]) {
    if (slots && typeof slots === "object") for (const s of [targetSlot, ...(BORROW_SLOTS[targetSlot] || [])]) if (slots[s]) collectSlotPiCandidates(slots[s], `${prefix}.${s}`, candidates);
  }
  const roles = cfg?.roles;
  if (roles && typeof roles === "object") {
    const addArr = (arr, p) => Array.isArray(arr) && arr.forEach((x, i) => collectSlotPiCandidates(x, `${p}[${i}]`, candidates));
    if (r === "reviewer" || r === "adversary" || r.startsWith("reviewer.")) addArr(roles.reviewers, "reviewers");
    else if (r === "judge") { if (Array.isArray(roles.judge)) addArr(roles.judge, "judge"); else collectSlotPiCandidates(roles.judge, "judge", candidates); addArr(roles.reviewers, "reviewers"); }
    else if (r === "architect") collectSlotPiCandidates(roles.architect?.primary, "architect.primary", candidates);
    else if (r === "coder" || r === "ui") { collectSlotPiCandidates(roles[r]?.standard, `${r}.standard`, candidates); collectSlotPiCandidates(roles[r]?.heavy, `${r}.heavy`, candidates); }
    else collectSlotPiCandidates(roles[r], r, candidates);
  }

  const [failedKey, failedModelKey, authFam, seen] = [makeModelHealthKey(failedProvider, failedModel), makeModelHealthKey(undefined, failedModel), authorFamily ? extractModelFamily(authorFamily) : "", new Set()];
  let health = null;
  for (const c of candidates) {
    const ck = makeModelHealthKey(c.provider, c.model);
    if (!ck || seen.has(ck) || ck === failedKey || (!failedProvider && failedModelKey && c.model.trim().toLowerCase() === failedModelKey)) continue;
    seen.add(ck);
    const fam = c.family ? extractModelFamily(c.family) || c.family : extractModelFamily(c.model);
    if (targetSlot === "adversary" && !allowSingle && authFam && fam && fam === authFam) continue;
    if (!getModelCooldownFromHealth((health ??= readProviderHealth(healthPath, now)), c.provider, c.model, now).active) return { provider: c.provider, model: c.model, family: fam, slotLabel: c.slotLabel };
  }
  return null;
}
