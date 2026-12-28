import { isDeepStrictEqual } from "node:util";
import { redactSensitiveText } from "./repo-utils.mjs";

// 只接受可原样往返的公开 JSON。正文会被 JSON 转义，截断一个值会改变反例的含义。
const privateKey = /(?:passw(?:or)?d|token|secret|private[_-]?key|api[_-]?key|authori[sz]ation|cookie|credential|session[_-]?id)/i;
export const PROBE_CATALOG = ".agents/zee-probes.json";
export const credentialPattern = /--(?:[\w-]{0,48}token|passw(?:or)?d|[\w-]{0,48}secret|private[_-]?key|api[_-]?key|authori[sz]ation|cookie|credential|session[_-]?id)(?=$|[\s:=])|(?:passw(?:or)?d|token|secret|private[_-]?key|api[_-]?key|authori[sz]ation|cookie|credential|session[_-]?id)["'\x60]?\s*[:=]|-----BEGIN [A-Z0-9 ]{0,48}PRIVATE KEY|\b(?:Bearer|Basic)(?:\s+\S|$)|:\/\/[^\s/]+:[^\s/]+@/i;
const publicString = s => s.length <= 768 && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069\uFFFD]/.test(s)
  && !credentialPattern.test(s) && redactSensitiveText(s) === s;
export function publicValue(value) {
  let budget = 96;
  function valid(v, depth) {
    if (--budget < 0 || depth > 6) return false;
    if (v === null || typeof v === "boolean") return true;
    if (typeof v === "number") return Number.isFinite(v) && !Object.is(v, -0);
    if (typeof v === "string") return publicString(v);
    if (!v || typeof v !== "object") return false;
    if (Array.isArray(v)) return v.length <= 32 && v.every(x => valid(x, depth + 1));
    if (Object.getPrototypeOf(v) !== Object.prototype) return false;
    const keys = Object.keys(v);
    return keys.length <= 32 && keys.every(k => k.length <= 80 && publicString(k) && !privateKey.test(k)
      && !["__proto__", "constructor", "prototype"].includes(k) && valid(v[k], depth + 1));
  }
  return valid(value, 0) && Buffer.byteLength(JSON.stringify(value)) <= 768;
}

// 先核对同一输入的观测，再筛选反例。不能先抹掉通过的样例，掩盖同一输入的相反结论。
export function contradictory(rows) {
  return rows.some((r, i) => rows.slice(0, i).some(s => isDeepStrictEqual(r.input, s.input) &&
    (!isDeepStrictEqual(r.expected, s.expected) ||
      (Object.hasOwn(r, "actual") && Object.hasOwn(s, "actual") && !isDeepStrictEqual(r.actual, s.actual)))));
}

function observations(failure) {
  const rows = [failure?.example, ...(Array.isArray(failure?.examples) ? failure.examples.slice(0, 16) : [])];
  return rows.filter(r => r && typeof r === "object" && Object.hasOwn(r, "input") && Object.hasOwn(r, "expected") &&
    Object.hasOwn(r, "actual") && publicValue({ input: r.input, expected: r.expected, actual: r.actual }));
}

export function conflictingExamples(failure) {
  return (Array.isArray(failure?.examples) && failure.examples.length > 16) || contradictory(observations(failure));
}

// 只在已观测到的失败间选最短者，不改写输入、不把推测填进缺失的实际值。
export function minimalExample(failure) {
  if (conflictingExamples(failure)) return;
  let best, size = Infinity;
  for (const row of observations(failure)) {
    const { input, expected, actual } = row, example = { input, expected, actual };
    if (isDeepStrictEqual(expected, actual)) continue;
    const text = JSON.stringify(example), n = Buffer.byteLength(text);
    if (n < size) { best = JSON.parse(text); size = n; }
  }
  return best;
}
