import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { contradictory, minimalExample, publicValue, PROBE_CATALOG } from "./examples.mjs";
import { digest, projectPath, readFeedbackSource } from "./quick-check.mjs";

const builtin = {
  entry: "skills/zee/scripts/lib/change-ranges.mjs", export: "changeRanges",
  tests: [
    { input: [["a", "b"], ["a", "B"], 0], expected: { ranges: [{ start: 2, end: 2 }], deleted: 0 } },
    { input: [["a", "b"], ["b"], 1], expected: { ranges: [{ start: 1, end: 1 }], deleted: 1 } },
    { input: [["a"], ["a"], 2], expected: { ranges: [], deleted: 0 } },
  ],
};
const unverified = reason => ({ ok: false, advisory: true, status: "UNVERIFIED", checked: 0, reason });
const validId = id => typeof id === "string" && /^[A-Za-z][\w-]{0,63}$/.test(id);
const fields = (obj, allowed) => obj && typeof obj === "object" && !Array.isArray(obj) && Object.keys(obj).every(k => allowed.includes(k));

// 由调用方提供受保护的公开清单。工具只能点名，不能传命令、脚本、测试值或路径。
export function checkBehavior(plan, id, read) {
  if (!validId(id) || !fields(plan, ["entry", "export", "files", "tests"])) return unverified("invalid_plan");
  const { entry, export: name, files = [], tests } = plan;
  if (typeof name !== "string" || !/^[a-zA-Z_$][\w$]{0,79}$/.test(name) ||
    !Array.isArray(files) || files.length > 3 || !Array.isArray(tests) || !tests.length || tests.length > 8 ||
    tests.some(t => !fields(t, ["input", "expected"]) || !Array.isArray(t.input) || !Object.hasOwn(t, "expected") || !publicValue(t))) return unverified("invalid_plan");
  if (contradictory(tests)) {
    return unverified("contradictory_examples");
  }
  const names = [entry, ...files], sources = Object.create(null);
  if (new Set(names).size !== names.length || names.some(f => !f || projectPath(f) !== f || !/\.mjs$/.test(f))) return unverified("invalid_path");
  let bytes = 0;
  for (const file of names) {
    const source = read(file)?.text;
    if (typeof source !== "string" || /[\0\uFFFD]/.test(source) || (bytes += Buffer.byteLength(source)) > 192 * 1024) return unverified("source_unavailable");
    sources[file] = source;
  }
  const args = ["--permission", "--no-addons", "--no-warnings", "--experimental-vm-modules", "--max-old-space-size=48",
    "--disallow-code-generation-from-strings", fileURLToPath(new URL("./local-runner.mjs", import.meta.url))];
  const child = spawnSync(process.execPath, args, {
    windowsHide: true, shell: false, timeout: 3000, maxBuffer: 16384, encoding: "utf8",
    env: process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {},
    input: JSON.stringify({ sources, entry, name, inputs: tests.map(t => t.input) }),
  });
  if (child.status !== 0 || child.error || child.signal) return unverified("probe_unavailable");
  let actual;
  try { actual = JSON.parse(child.stdout); } catch { return unverified("missing_observation"); }
  if (!Array.isArray(actual) || actual.length !== tests.length || !actual.every(publicValue)) return unverified("invalid_observation");
  if (contradictory(tests.map((t, i) => ({ ...t, actual: actual[i] })))) return unverified("inconsistent_results");
  for (const file of names) if (read(file)?.text !== sources[file]) return unverified("source_changed");
  const failed = tests.flatMap(({ input, expected }, i) => isDeepStrictEqual(expected, actual[i]) ? [] : [{ input, expected, actual: actual[i] }]);
  const ok = !failed.length;
  const result = { ok, status: ok ? "PASS" : "FAIL", advisory: true, checked: tests.length, failed: failed.length,
    sourceDigest: digest(JSON.stringify(sources)) };
  if (!ok) result.failure = {
    file: entry, check: id, message: name + " 的公开样例不符", example: minimalExample({ examples: failed }),
    sourceDigest: digest(sources[entry]),
    ...(files.length ? { relatedDigests: Object.fromEntries(files.map(f => [f, digest(sources[f])])) } : {}),
  };
  return result;
}

export function localCheck(root, id) {
  if (!validId(id)) return unverified("invalid_case");
  const read = file => readFeedbackSource(root, file);
  if (id === "zee-ranges") return checkBehavior(builtin, id, read);
  const text = read(PROBE_CATALOG).text;
  if (!text || Buffer.byteLength(text) > 32768) return unverified("catalog_unavailable");
  let plans;
  try { plans = JSON.parse(text.replace(/^\uFEFF/, "")); } catch { return unverified("invalid_catalog"); }
  if (!plans || Array.isArray(plans) || typeof plans !== "object" || !Object.hasOwn(plans, id)) return unverified("unknown_case");
  const result = checkBehavior(plans[id], id, read);
  if (read(PROBE_CATALOG).text !== text) return unverified("catalog_changed");
  if (result.failure) result.failure.catalogDigest = digest(text);
  return result;
}
