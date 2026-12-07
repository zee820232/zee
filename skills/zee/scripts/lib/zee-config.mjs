import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const projectConfigCache = new Map();
let zeeConfigCache = null;

export const resolveZeeConfigPath = (explicitPath) => typeof explicitPath === "string" ? explicitPath : process.env.ZEE_CONFIG_PATH?.trim() || path.join(process.env.HOME || process.env.USERPROFILE || os.homedir(), ".agents", "zee-config.json");

function parseJsonFile(filePath) {
  let text;
  try { text = fs.readFileSync(filePath, "utf8"); } catch (e) { return { ok: false, code: "CONFIG_UNREADABLE", error: e.message, configPath: filePath }; }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  try { return { ok: true, value: JSON.parse(text), configPath: filePath }; } catch (e) { return { ok: false, code: "CONFIG_INVALID_JSON", error: e.message, configPath: filePath }; }
}

const requireObject = (res) => (!res.ok || (res.value && typeof res.value === "object" && !Array.isArray(res.value)) ? res : { ok: false, code: "CONFIG_NOT_OBJECT", configPath: res.configPath });
export const readZeeConfig = (filePath) => (fs.existsSync(filePath) ? parseJsonFile(filePath) : { ok: false, code: "CONFIG_NOT_FOUND", configPath: filePath });

export function readZeeConfigCached(configPath) {
  const rawPath = resolveZeeConfigPath(configPath);
  if (!rawPath) return { ok: false, code: "CONFIG_NOT_FOUND", configPath: rawPath };
  const resolved = path.resolve(rawPath);
  let st;
  try { st = fs.statSync(resolved, { bigint: true }); } catch (e) { return { ok: false, code: "CONFIG_NOT_FOUND", error: e.message, configPath: rawPath }; }
  if (!st.isFile()) return parseJsonFile(rawPath);
  const key = `${resolved}:${st.ino}:${st.mtimeNs}:${st.size}`;
  if (zeeConfigCache?.key === key) return zeeConfigCache.result;
  const result = parseJsonFile(rawPath);
  if (result.ok) zeeConfigCache = { key, result };
  return result;
}

export function readProjectConfig(filePath) {
  let st;
  try { st = fs.statSync(filePath); } catch (e) { return { ok: false, code: "CONFIG_NOT_FOUND", error: e.message, configPath: filePath }; }
  return st.isFile() ? requireObject(parseJsonFile(filePath)) : { ok: false, code: "CONFIG_NOT_FILE", configPath: filePath };
}

export function readProjectConfigStateCached(projFile) {
  if (!projFile || typeof projFile !== "string") return { status: "missing", config: null, configPath: "" };
  const resolved = path.resolve(projFile);
  let stat;
  try { stat = fs.statSync(resolved, { bigint: true }); }
  catch (e) {
    projectConfigCache.delete(resolved);
    return e?.code === "ENOENT" || e?.code === "ENOTDIR" ? { status: "missing", config: null, configPath: resolved } : { status: "invalid", config: null, code: "CONFIG_UNREADABLE", error: e?.message, configPath: resolved };
  }
  if (!stat.isFile()) { projectConfigCache.delete(resolved); return { status: "invalid", config: null, code: "CONFIG_NOT_FILE", configPath: resolved }; }
  const cached = projectConfigCache.get(resolved);
  if (cached && cached.mtimeNs === stat.mtimeNs && cached.size === stat.size) return cached.state;
  const loaded = requireObject(parseJsonFile(resolved));
  const state = loaded.ok ? { status: "ok", config: loaded.value, configPath: resolved } : { status: "invalid", config: null, code: loaded.code, error: loaded.error, configPath: resolved };
  if (projectConfigCache.has(resolved)) projectConfigCache.delete(resolved);
  else if (projectConfigCache.size >= 128) projectConfigCache.delete(projectConfigCache.keys().next().value);
  projectConfigCache.set(resolved, { mtimeNs: stat.mtimeNs, size: stat.size, state });
  return state;
}

export const readProjectConfigCached = (projFile) => { const st = readProjectConfigStateCached(projFile); return st.status === "ok" ? st.config : null; };
export const clearProjectConfigCache = () => { projectConfigCache.clear(); zeeConfigCache = null; };
