import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { atomicWriteJson } from "./fs-atomic.mjs";

// 安装器可单文件运行，已安装的技能则不一定附带安装器。回归测试核对两端名单。
// 不枚举用户的其他技能，即使另一个目录也以 zee- 开头。
const BUNDLED_SKILLS = ["zee", "zee-plan", "zee-help", "zee-restate", "zee-why", "zee-catchup", "zee-verify", "zee-review", "zee-interrogate", "zee-arena", "zee-prove", "zee-night", "zee-retro", "zee-automate", "zee-reframe", "zee-unslop", "zee-setup"];
const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");

// 短命 CLI 直接读取。常驻宿主仅复用上一轮，检查目录增删、文件替换和同长度编辑。
let previous = new Map();
function sample(next, file, st, read) {
  if (!next) return read();
  const key = [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join("/");
  const hit = previous.get(file);
  const value = hit?.key === key ? hit.value : read();
  next.set(file, { key, value });
  return value;
}

function collect(dir, rel, paths, next) {
  const st = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false });
  if (!st?.isDirectory()) return;
  const entries = sample(next, dir, st, () => fs.readdirSync(dir, { withFileTypes: true }));
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.isSymbolicLink()) continue;
    const name = rel + "/" + entry.name;
    if (entry.isDirectory()) collect(path.join(dir, entry.name), name, paths, next);
    else if (entry.isFile() && /\.(md|yaml|json)$/i.test(entry.name)) paths.push(name);
  }
}

// 只在 init-run 采集。清单中只保存相对路径和统一换行后的摘要。
export function captureSkillBundle(skillsDir, busDir, reusable) {
  const paths = [], files = [], legacy = crypto.createHash("sha256");
  const next = reusable ? new Map() : null;
  for (const name of BUNDLED_SKILLS) collect(path.join(skillsDir, name), name, paths, next);
  for (const rel of paths.sort()) {
    const file = path.join(skillsDir, rel);
    const st = next && fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (next && !st?.isFile()) continue;
    const legacyFile = rel === "zee/SKILL.md" || rel === "zee/principles.md";
    const digest = sample(legacyFile ? null : next, file, st, () => {
      const bytes = fs.readFileSync(file);
      if (legacyFile) legacy.update(bytes);
      return sha256(bytes.toString("utf8").replace(/\r\n/g, "\n"));
    });
    files.push({ path: "skills/" + rel, sha256: digest });
  }
  if (next) previous = next;
  const bundleDigest = sha256(JSON.stringify(files));
  const bundleFile = path.join(busDir, "bundle-" + bundleDigest + ".json");
  const manifest = { version: 1, bundleDigest, files };
  if (!fs.existsSync(bundleFile)) atomicWriteJson(bundleFile, manifest);
  return { skillsDigest: legacy.digest("hex").slice(0, 8), bundleDigest, bundleFile };
}
