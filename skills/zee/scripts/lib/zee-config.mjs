/**
 * zee 配置文件的唯一读取入口：用户级 zee-config.json（模型槽位）与项目级 .agents/zee.project.json（denyCommands、riskPaths、trustLevel）。
 *
 * - 路径：resolveZeeConfigPath 统一「显式参数 → ZEE_CONFIG_PATH → ~/.agents/zee-config.json」的顺序；
 * - 读取：readZeeConfig / readProjectConfig 返回带 code 的结果对象，由调用方决定报错、告警还是按没有配置处理；
 * - 缓存：readZeeConfigCached 供 Pi 扩展按 inode、mtime、size 缓存用户配置；readProjectConfigCached 供守卫按 mtime、size 缓存项目配置，最多 128 条。
 *
 * 只依赖 Node 内置模块，guard-core 依赖本模块，不得反向导入。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * @typedef {"CONFIG_NOT_FOUND" | "CONFIG_NOT_FILE" | "CONFIG_UNREADABLE" | "CONFIG_INVALID_JSON" | "CONFIG_NOT_OBJECT"} ConfigErrorCode
 * @typedef {{ ok: true, value: any, configPath: string }} ConfigReadOk
 * @typedef {{ ok: false, code: ConfigErrorCode, error?: string, configPath: string }} ConfigReadError
 * @typedef {ConfigReadOk | ConfigReadError} ConfigReadResult
 */

const PROJECT_CONFIG_CACHE_MAX = 128;
const projectConfigCache = new Map();
/** @type {{ key: string, result: ConfigReadOk } | null} */
let zeeConfigCache = null;

/**
 * 显式路径是字符串时原样使用（空串也不回退），否则取 ZEE_CONFIG_PATH（去首尾空格），再否则用 ~/.agents/zee-config.json。
 * 不做 path.resolve：CLI 输出里的 configPath 要与用户传入的一致。
 * @param {unknown} [explicitPath]
 * @returns {string}
 */
export function resolveZeeConfigPath(explicitPath) {
  if (typeof explicitPath === "string") return explicitPath;
  return process.env.ZEE_CONFIG_PATH?.trim() || path.join(os.homedir(), ".agents", "zee-config.json");
}

/**
 * @param {string} filePath
 * @returns {ConfigReadResult}
 */
function parseJsonFile(filePath) {
  let text;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (e) {
    return { ok: false, code: "CONFIG_UNREADABLE", error: e.message, configPath: filePath };
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  try {
    return { ok: true, value: JSON.parse(text), configPath: filePath };
  } catch (e) {
    return { ok: false, code: "CONFIG_INVALID_JSON", error: e.message, configPath: filePath };
  }
}

/**
 * @param {ConfigReadResult} result
 * @returns {ConfigReadResult}
 */
function requireObject(result) {
  if (!result.ok) return result;
  const v = result.value;
  if (v && typeof v === "object" && !Array.isArray(v)) return result;
  return { ok: false, code: "CONFIG_NOT_OBJECT", configPath: result.configPath };
}

/**
 * 读取 zee-config.json，路径原样使用。value 保留 JSON 原值（可能是 null、数组或数字），字段校验由调用方负责。
 * @param {string} filePath
 * @returns {ConfigReadResult}
 */
export function readZeeConfig(filePath) {
  if (!fs.existsSync(filePath)) return { ok: false, code: "CONFIG_NOT_FOUND", configPath: filePath };
  return parseJsonFile(filePath);
}

/**
 * Pi 扩展用：路径先 path.resolve，再按 inode、mtime、size 缓存最近一次成功读取的结果；读取失败不缓存，下次重新读盘。
 * @param {string} [configPath]
 * @returns {ConfigReadResult}
 */
export function readZeeConfigCached(configPath) {
  const resolved = path.resolve(resolveZeeConfigPath(configPath));
  let st;
  try {
    st = fs.statSync(resolved);
  } catch (e) {
    return { ok: false, code: "CONFIG_NOT_FOUND", error: e.message, configPath: resolved };
  }
  const key = `${resolved}:${st.ino}:${st.mtimeMs}:${st.size}`;
  if (zeeConfigCache && zeeConfigCache.key === key) return zeeConfigCache.result;
  const result = parseJsonFile(resolved);
  if (result.ok) zeeConfigCache = { key, result };
  return result;
}

/**
 * 读取 .agents/zee.project.json。只接受 JSON 对象（不含数组），其他内容返回 CONFIG_NOT_OBJECT。
 * @param {string} filePath
 * @returns {ConfigReadResult}
 */
export function readProjectConfig(filePath) {
  let st;
  try {
    st = fs.statSync(filePath);
  } catch (e) {
    return { ok: false, code: "CONFIG_NOT_FOUND", error: e.message, configPath: filePath };
  }
  if (!st.isFile()) return { ok: false, code: "CONFIG_NOT_FILE", configPath: filePath };
  return requireObject(parseJsonFile(filePath));
}

/**
 * 守卫用：区分文件缺失、读取成功与配置损坏（非普通文件、不可读、JSON 损坏、顶层非对象）。
 * 按 mtime、size 缓存；文件缺失或不是普通文件时清理对应缓存项；满 128 条时淘汰最早插入的一条。
 * @param {unknown} projFile
 * @returns {{ status: "missing", config: null, configPath: string } | { status: "ok", config: Record<string, any>, configPath: string } | { status: "invalid", config: null, code: ConfigErrorCode, error?: string, configPath: string }}
 */
export function readProjectConfigStateCached(projFile) {
  if (!projFile || typeof projFile !== "string") {
    return { status: "missing", config: null, configPath: "" };
  }
  const resolved = path.resolve(projFile);
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch (e) {
    projectConfigCache.delete(resolved);
    if (e && (e.code === "ENOENT" || e.code === "ENOTDIR")) {
      return { status: "missing", config: null, configPath: resolved };
    }
    return { status: "invalid", config: null, code: "CONFIG_UNREADABLE", error: e?.message, configPath: resolved };
  }
  if (!stat.isFile()) {
    projectConfigCache.delete(resolved);
    return { status: "invalid", config: null, code: "CONFIG_NOT_FILE", configPath: resolved };
  }
  const cached = projectConfigCache.get(resolved);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.state;
  }
  const loaded = requireObject(parseJsonFile(resolved));
  const state = loaded.ok
    ? { status: "ok", config: loaded.value, configPath: resolved }
    : { status: "invalid", config: null, code: loaded.code, error: loaded.error, configPath: resolved };
  if (projectConfigCache.has(resolved)) {
    projectConfigCache.delete(resolved);
  } else if (projectConfigCache.size >= PROJECT_CONFIG_CACHE_MAX) {
    const oldestKey = projectConfigCache.keys().next().value;
    if (oldestKey !== undefined) projectConfigCache.delete(oldestKey);
  }
  projectConfigCache.set(resolved, { mtimeMs: stat.mtimeMs, size: stat.size, state });
  return state;
}

/**
 * 守卫用：按 mtime、size 缓存；读取失败或内容不是对象时缓存 null；文件消失或不是普通文件时删除缓存项。
 * 缓存命中不调整顺序，满 128 条时淘汰最早插入的一条。
 * @param {unknown} projFile
 * @returns {Record<string, any> | null}
 */
export function readProjectConfigCached(projFile) {
  const state = readProjectConfigStateCached(projFile);
  return state.status === "ok" ? state.config : null;
}

export function clearProjectConfigCache() {
  projectConfigCache.clear();
}
