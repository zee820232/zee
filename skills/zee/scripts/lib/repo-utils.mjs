import { execFile, execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fastAppendFile, withFileLock } from "./fs-atomic.mjs";

const WIN_RESERVED = new Set(["con", "prn", "aux", "nul", ...Array.from({ length: 9 }, (_, i) => `com${i + 1}`), ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`)]);
const [realpathCache, gitRootCache, headTreeCache, indexCache, gitFileCache, repoKeyCache, gitDirCache, packCache, objCache] = [new Map(), new Map(), new Map(), new Map(), new Map(), new Map(), new Map(), new Map(), new Map()];
const PACK_TYPES = ["", "commit", "tree", "blob", "tag"];
const realpathFn = fs.realpathSync.native || fs.realpathSync;
const pathExists = (p) => { try { fs.statSync(p); return true; } catch { return false; } };

export function sanitizeSlug(s) {
  const raw = String(s ?? "").trim();
  const c = raw.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/\.{2,}/g, "-").replace(/^[._-]+|[._-]+$/g, "").slice(0, 64).replace(/[._-]+$/g, "");
  if (!c) return raw ? `task-${crypto.createHash("sha256").update(raw).digest("hex").slice(0, 6)}` : "task";
  return WIN_RESERVED.has(c.split(".")[0]) ? `z-${c}`.slice(0, 64) : c;
}

export function readCachedText(filePath) {
  let st;
  try { st = fs.statSync(filePath, { bigint: true }); } catch { gitFileCache.delete(filePath); return null; }
  const hit = gitFileCache.get(filePath);
  if (hit && hit.mtimeNs === st.mtimeNs && hit.size === st.size) return hit.text;
  try {
    const text = fs.readFileSync(filePath, "utf8");
    if (gitFileCache.size >= 256) gitFileCache.clear();
    gitFileCache.set(filePath, { mtimeNs: st.mtimeNs, size: st.size, text });
    return text;
  } catch { return null; }
}

export function clearRepoCaches({ keepIndex = false, keepRealpath = false } = {}) {
  if (!keepRealpath) realpathCache.clear();
  gitRootCache.clear(); repoKeyCache.clear(); gitDirCache.clear();
  if (!keepIndex) { indexCache.clear(); gitFileCache.clear(); packCache.clear(); }
}

const storeReal = (key, val, ts) => { if (realpathCache.size >= 512) realpathCache.clear(); realpathCache.set(key, { val, ts }); return val; };

export function resolveRealPath(targetPath) {
  const [abs, now] = [path.resolve(String(targetPath || "")), Date.now()];
  const hit = realpathCache.get(abs);
  if (hit && now - hit.ts < 500) return hit.val;
  try { return storeReal(abs, realpathFn(abs), now); }
  catch {
    const tail = [];
    for (let cur = abs; ; ) {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      tail.unshift(path.basename(cur)); cur = parent;
      const ph = realpathCache.get(cur);
      if (ph && now - ph.ts < 500) return storeReal(abs, path.join(ph.val, ...tail), now);
      try { return storeReal(abs, path.join(storeReal(cur, realpathFn(cur), now), ...tail), now); } catch {}
    }
  }
}

export const normalizeRepoPathForKey = (p) => (process.platform === "win32" ? resolveRealPath(p).toLowerCase() : resolveRealPath(p));
const makeKey = (base, str) => `${sanitizeSlug(path.basename(base))}-${crypto.createHash("sha256").update(str).digest("hex").slice(0, 8)}`;
export const repoKeyFor = (p) => { const r = resolveRealPath(p); return makeKey(r, process.platform === "win32" ? r.toLowerCase() : r); };

export function repoKeyCandidates(repoPath) {
  const [absRepo, realRepo] = [path.resolve(repoPath), resolveRealPath(path.resolve(repoPath))];
  const ck = `${absRepo}\0${realRepo}`;
  if (repoKeyCache.has(ck)) return repoKeyCache.get(ck);
  const keys = [makeKey(realRepo, process.platform === "win32" ? realRepo.toLowerCase() : realRepo)];
  const add = (k) => { if (!keys.includes(k)) keys.push(k); };
  if (absRepo !== realRepo) add(makeKey(absRepo, process.platform === "win32" ? absRepo.toLowerCase() : absRepo));
  if (process.platform === "win32") for (const c of new Set([realRepo, absRepo])) { add(makeKey(c, c)); add(makeKey(c, c.replace(/^[a-z]:/, (m) => m.toUpperCase()))); }
  if (repoKeyCache.size >= 256) repoKeyCache.clear();
  repoKeyCache.set(ck, keys);
  return keys;
}

export function resolveRepoRunDir(runsRoot, repoPath) {
  const keys = repoKeyCandidates(repoPath);
  return keys.map((k) => path.join(runsRoot, k)).find(pathExists) || path.join(runsRoot, keys[0]);
}

export function locateGitDirs(dirPath) {
  if (!dirPath || process.env.GIT_DIR || process.env.GIT_WORK_TREE) return null;
  const [raw, now] = [path.resolve(dirPath), Date.now()];
  const hit = gitDirCache.get(raw);
  if (hit && now - hit.ts < 200 && (!hit.val?.notGit || !pathExists(path.join(raw, ".git")))) return hit.val;
  const store = (val) => { if (gitDirCache.size >= 256) gitDirCache.clear(); gitDirCache.set(raw, { ts: now, val }); return val; };
  let cur = raw;
  try { if (!fs.statSync(cur).isDirectory()) cur = path.dirname(cur); } catch { return store({ notGit: true }); }
  for (let walk = resolveRealPath(cur), i = 0; i < 32; i++) {
    if (i > 0) { const wh = gitDirCache.get(walk); if (wh && now - wh.ts < 200 && (!wh.val?.notGit || !pathExists(path.join(walk, ".git")))) return store(wh.val); }
    const dotGit = path.join(walk, ".git");
    try {
      const st = fs.lstatSync(dotGit);
      if (!st.isDirectory() && !st.isFile()) return null;
      let val = st.isDirectory() ? { workTree: walk, gitDir: dotGit, commonDir: dotGit } : null;
      if (!val) {
        const m = fs.readFileSync(dotGit, "utf8").match(/^gitdir:\s*(.+)$/m);
        if (!m) return null;
        const gitDir = path.resolve(walk, m[1].trim());
        const commonRaw = readCachedText(path.join(gitDir, "commondir"));
        val = { workTree: walk, gitDir, commonDir: commonRaw ? path.resolve(gitDir, commonRaw.trim()) : gitDir };
      }
      gitDirCache.set(walk, { ts: now, val });
      return store(val);
    } catch {}
    if (pathExists(path.join(walk, "HEAD")) && pathExists(path.join(walk, "objects")) && pathExists(path.join(walk, "refs"))) return null;
    const parent = path.dirname(walk);
    if (parent === walk) break;
    walk = parent;
  }
  gitDirCache.set(cur, { ts: now, val: { notGit: true } });
  return store({ notGit: true });
}

export function resolveGitRoot(dirPath) {
  if (!dirPath) return null;
  const loc = locateGitDirs(dirPath);
  if (loc?.workTree) return loc.workTree;
  if (loc?.notGit) return null;
  const [raw, hasEnv, now] = [path.resolve(dirPath), Boolean(process.env.GIT_DIR || process.env.GIT_WORK_TREE), Date.now()];
  if (!hasEnv) { const c = gitRootCache.get(raw); if (c && now - c.ts < 500) return c.root; }
  let cur = raw;
  try { if (!fs.statSync(cur).isDirectory()) cur = path.dirname(cur); } catch { return null; }
  try {
    const top = execFileSync("git", ["-C", cur, "rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (top) { const root = resolveRealPath(top); if (!hasEnv) gitRootCache.set(raw, { root, ts: now }); return root; }
  } catch {}
  return null;
}

export function fastSymbolicBranch(cwd) {
  const loc = locateGitDirs(cwd);
  if (loc?.gitDir) {
    const head = readCachedText(path.join(loc.gitDir, "HEAD"))?.trim() || "";
    return head.startsWith("ref: refs/heads/") ? head.slice(16) : "";
  }
  if (loc?.notGit) return "";
  try { return execFileSync("git", ["-C", cwd || process.cwd(), "symbolic-ref", "--short", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return ""; }
}

function readPackedRefs(commonDir) {
  const [raw, map] = [readCachedText(path.join(commonDir, "packed-refs")), new Map()];
  if (raw) for (const line of raw.split(/\r?\n/)) if (line && line[0] !== "#" && line[0] !== "^" && line[40] === " ") map.set(line.slice(41).trim(), line.slice(0, 40));
  return map;
}

function expandShortSha(commonDir, low) {
  const matches = new Set();
  try { for (const n of fs.readdirSync(path.join(commonDir, "objects", low.slice(0, 2)))) if (n.startsWith(low.slice(2))) matches.add(low.slice(0, 2) + n); } catch {}
  const fb = parseInt(low.slice(0, 2), 16);
  for (const p of getPacks(commonDir)) {
    const [lo, hi] = [fb ? p.idx.readUInt32BE(8 + (fb - 1) * 4) : 0, p.idx.readUInt32BE(8 + fb * 4)];
    for (let i = lo; i < hi; i++) { const h = p.idx.subarray(1032 + i * 20, 1052 + i * 20).toString("hex"); if (h.startsWith(low)) matches.add(h); }
  }
  return matches.size === 0 ? "" : matches.size === 1 ? [...matches][0] : null;
}

export function fastResolveRef(gitDir, commonDir, rawRef) {
  const m = String(rawRef || "").trim().replace(/\^\{commit\}$/, "").match(/^([^~^:@{}]+)((?:~\d*|\^\d*)*)$/);
  if (!m) return null;
  const [, base, mods] = m;
  let sha = /^[0-9a-f]{40}$/i.test(base) ? base.toLowerCase() : "";
  if (!sha) {
    let packed = null;
    for (const startRef of base === "HEAD" || base.startsWith("refs/") ? [base] : [`refs/heads/${base}`, `refs/remotes/${base}`, `refs/tags/${base}`]) {
      for (let cur = startRef, hop = 0; hop < 6; hop++) {
        let content = null;
        for (const b of cur === "HEAD" || cur.startsWith("refs/worktree") ? [gitDir, commonDir] : [commonDir, gitDir]) {
          const t = readCachedText(path.join(b, cur));
          if (t !== null) { content = t.trim(); break; }
        }
        if (content === null && cur.startsWith("refs/")) content = (packed ??= readPackedRefs(commonDir)).get(cur) || null;
        if (!content) break;
        if (content.startsWith("ref:")) { cur = content.slice(4).trim(); continue; }
        if (!/^[0-9a-f]{40}$/i.test(content)) return null;
        sha = content.toLowerCase(); break;
      }
      if (sha) break;
    }
    if (!sha && /^[0-9a-f]{4,39}$/i.test(base)) sha = expandShortSha(commonDir, base.toLowerCase());
  }
  if (!sha || !mods) return sha;
  for (const tok of mods.match(/~\d*|\^\d*/g) || []) {
    const n = tok.length > 1 ? Number(tok.slice(1)) : 1;
    if (tok[0] === "~") { for (let i = 0; i < n; i++) { const ps = readCommitParents(commonDir, sha); if (!ps) return null; if (!ps[0]) return ""; sha = ps[0]; } }
    else if (n > 0) { const ps = readCommitParents(commonDir, sha); if (!ps) return null; if (!ps[n - 1]) return ""; sha = ps[n - 1]; }
  }
  return sha;
}

function getPacks(commonDir) {
  if (packCache.has(commonDir)) return packCache.get(commonDir);
  const packs = [];
  try {
    const pDir = path.join(commonDir, "objects", "pack");
    for (const f of fs.readdirSync(pDir)) {
      if (!f.endsWith(".idx")) continue;
      const idx = fs.readFileSync(path.join(pDir, f));
      if (idx.length >= 1032 && idx.readUInt32BE(0) === 0xff744f63 && idx.readUInt32BE(4) === 2) {
        packs.push({ idx, total: idx.readUInt32BE(1028), packPath: path.join(pDir, `${f.slice(0, -4)}.pack`), pack: null });
      }
    }
  } catch {}
  if (packCache.size >= 16) packCache.clear();
  packCache.set(commonDir, packs);
  return packs;
}

function applyGitDelta(base, delta) {
  let [dp, tgt, s, b, op] = [0, 0, 0, 0, 0];
  while (delta[dp++] & 0x80) {}
  do { b = delta[dp++]; tgt += (b & 0x7f) * (2 ** s); s += 7; } while (b & 0x80);
  const out = Buffer.allocUnsafe(tgt);
  while (dp < delta.length) {
    const cmd = delta[dp++];
    if (cmd & 0x80) {
      let [co, cs] = [0, 0];
      for (const [m, mul] of [[1, 1], [2, 256], [4, 65536], [8, 0x1000000]]) if (cmd & m) co += delta[dp++] * mul;
      for (const [m, mul] of [[16, 1], [32, 256], [64, 65536]]) if (cmd & m) cs += delta[dp++] * mul;
      cs ||= 0x10000;
      base.copy(out, op, co, co + cs); op += cs;
    } else if (cmd > 0) { delta.copy(out, op, dp, dp + cmd); dp += cmd; op += cmd; } else return null;
  }
  return out;
}

function readPackEntry(p, packOff, commonDir, depth) {
  if (depth > 50 || packOff < 12) return null;
  const buf = (p.pack ??= fs.readFileSync(p.packPath));
  let [pos, b] = [packOff, buf[packOff]];
  const t = (b >> 4) & 7;
  pos++;
  while (b & 0x80) b = buf[pos++];
  if (t >= 1 && t <= 4) return { type: PACK_TYPES[t], body: zlib.inflateSync(buf.subarray(pos)) };
  let base = null;
  if (t === 6) {
    let c = buf[pos++];
    let neg = c & 0x7f;
    while (c & 0x80) { c = buf[pos++]; neg = (neg + 1) * 128 + (c & 0x7f); }
    base = readPackEntry(p, packOff - neg, commonDir, depth + 1);
  } else if (t === 7) {
    base = fastReadLooseObject(commonDir, buf.subarray(pos, pos + 20).toString("hex"), depth + 1);
    pos += 20;
  }
  const body = base ? applyGitDelta(base.body, zlib.inflateSync(buf.subarray(pos))) : null;
  return body ? { type: base.type, body } : null;
}

export function fastReadLooseObject(commonDir, sha, depth = 0) {
  if (!sha || sha.length !== 40) return null;
  if (objCache.has(sha)) return objCache.get(sha);
  const remember = (o) => { if (o && o.body.length <= 65536) { if (objCache.size >= 512) objCache.clear(); objCache.set(sha, o); } return o; };
  try {
    const raw = zlib.inflateSync(fs.readFileSync(path.join(commonDir, "objects", sha.slice(0, 2), sha.slice(2))));
    const nul = raw.indexOf(0);
    return nul < 0 ? null : remember({ type: raw.subarray(0, nul).toString("utf8").split(" ")[0], body: raw.subarray(nul + 1) });
  } catch {}
  try {
    const sb = Buffer.from(sha, "hex");
    for (const p of getPacks(commonDir)) {
      let [lo, hi] = [sb[0] ? p.idx.readUInt32BE(8 + (sb[0] - 1) * 4) : 0, p.idx.readUInt32BE(8 + sb[0] * 4)];
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        const cmp = Buffer.compare(sb, p.idx.subarray(1032 + mid * 20, 1052 + mid * 20));
        if (cmp === 0) {
          const off4 = 1032 + p.total * 24;
          const r = p.idx.readUInt32BE(off4 + mid * 4);
          const packOff = r & 0x80000000 ? Number(p.idx.readBigUInt64BE(off4 + p.total * 4 + (r & 0x7fffffff) * 8)) : r;
          return remember(readPackEntry(p, packOff, commonDir, depth));
        }
        if (cmp < 0) hi = mid; else lo = mid + 1;
      }
    }
  } catch {}
  return null;
}

function readCommitParents(commonDir, sha) {
  const obj = fastReadLooseObject(commonDir, sha);
  if (!obj || obj.type !== "commit") return null;
  const hdr = obj.body.toString("utf8").split("\n\n")[0] || "";
  return [...hdr.matchAll(/^parent ([0-9a-f]{40})$/gm)].map((m) => m[1]);
}

export function fastIsAncestor(commonDir, ancSha, descSha, maxNodes = 256) {
  if (!commonDir || !ancSha || !descSha || ancSha.length !== 40 || descSha.length !== 40) return null;
  if (ancSha === descSha) return true;
  const [seen, q] = [new Set([descSha]), [descSha]];
  while (q.length && seen.size <= maxNodes) {
    const parents = readCommitParents(commonDir, q.shift());
    if (!parents) return null;
    for (const p of parents) {
      if (p === ancSha) return true;
      if (!seen.has(p)) { seen.add(p); q.push(p); }
    }
  }
  return seen.size <= maxNodes ? false : null;
}

export function fastMergeBase(commonDir, shaA, shaB, maxNodes = 256) {
  if (!commonDir || !shaA || !shaB || shaA.length !== 40 || shaB.length !== 40) return null;
  if (shaA === shaB) return shaA;
  const ancA = new Set();
  for (let cur = shaA; cur; ) {
    if (ancA.has(cur) || ancA.size > maxNodes) return null;
    ancA.add(cur);
    const ps = readCommitParents(commonDir, cur);
    if (!ps || ps.length > 1) return null;
    cur = ps[0] || "";
  }
  for (let cur = shaB, n = 0; cur; n++) {
    if (ancA.has(cur)) return cur;
    if (n > maxNodes) return null;
    const ps = readCommitParents(commonDir, cur);
    if (!ps || ps.length > 1) return null;
    cur = ps[0] || "";
  }
  return "";
}

function writeLooseObject(commonDir, type, bodyBuf) {
  const full = Buffer.concat([Buffer.from(`${type} ${bodyBuf.length}\0`, "utf8"), bodyBuf]);
  const sha = crypto.createHash("sha1").update(full).digest("hex");
  const objPath = path.join(commonDir, "objects", sha.slice(0, 2), sha.slice(2));
  if (!pathExists(objPath)) { fs.mkdirSync(path.dirname(objPath), { recursive: true }); fs.writeFileSync(objPath, zlib.deflateSync(full)); }
  return sha;
}

export function fastInitGitBaseline(absRepo) {
  fs.mkdirSync(absRepo, { recursive: true });
  let [initializedGit, createdBaselineCommit, loc] = [false, false, locateGitDirs(absRepo)];
  if (loc?.notGit) {
    const g = path.join(absRepo, ".git");
    fs.mkdirSync(path.join(g, "refs", "heads"), { recursive: true });
    fs.mkdirSync(path.join(g, "objects"), { recursive: true });
    fs.writeFileSync(path.join(g, "HEAD"), "ref: refs/heads/main\n", "utf8");
    fs.writeFileSync(path.join(g, "config"), "[core]\n\trepositoryformatversion = 0\n\tfilemode = false\n\tbare = false\n\tlogallrefupdates = true\n", "utf8");
    initializedGit = true;
    loc = { workTree: resolveRealPath(absRepo), gitDir: g, commonDir: g };
  }
  if (!loc?.gitDir) return null;
  const headSha = fastResolveRef(loc.gitDir, loc.commonDir, "HEAD");
  if (headSha === null) return null;
  if (!headSha) {
    const [emptyTree, sec] = [writeLooseObject(loc.commonDir, "tree", Buffer.alloc(0)), Math.floor(Date.now() / 1000)];
    const commitSha = writeLooseObject(loc.commonDir, "commit", Buffer.from(`tree ${emptyTree}\nauthor zee <zee@local> ${sec} +0000\ncommitter zee <zee@local> ${sec} +0000\n\nchore: bootstrap zee baseline\n`, "utf8"));
    const headRaw = readCachedText(path.join(loc.gitDir, "HEAD"))?.trim() || "ref: refs/heads/main";
    const targetFile = headRaw.startsWith("ref:") ? path.join(loc.commonDir, headRaw.slice(4).trim()) : path.join(loc.gitDir, "HEAD");
    fs.mkdirSync(path.dirname(targetFile), { recursive: true });
    fs.writeFileSync(targetFile, `${commitSha}\n`, "utf8");
    gitFileCache.delete(targetFile);
    createdBaselineCommit = true;
  }
  gitRootCache.clear(); gitDirCache.clear();
  return { initializedGit, createdBaselineCommit };
}

export function fastReadHeadTree(commonDir, headSha) {
  if (headTreeCache.has(headSha)) return headTreeCache.get(headSha);
  const commit = fastReadLooseObject(commonDir, headSha);
  const m = commit?.type === "commit" ? commit.body.toString("utf8").match(/^tree ([0-9a-f]{40})$/m) : null;
  if (!m) return null;
  const out = new Map();
  const walkTree = (treeSha, prefix) => {
    const obj = fastReadLooseObject(commonDir, treeSha);
    if (!obj || obj.type !== "tree") return false;
    const b = obj.body;
    for (let off = 0; off < b.length; ) {
      const [sp, nul] = [b.indexOf(0x20, off), b.indexOf(0x00, off + 1)];
      if (sp < 0 || nul < sp || nul + 21 > b.length) return false;
      const mode = b.subarray(off, sp).toString("ascii");
      if (mode === "160000") return false;
      const name = b.subarray(sp + 1, nul).toString("utf8");
      const [rel, sha] = [prefix ? `${prefix}/${name}` : name, b.subarray(nul + 1, nul + 21).toString("hex")];
      off = nul + 21;
      if (mode === "40000") { if (!walkTree(sha, rel)) return false; } else out.set(rel, { mode, sha });
    }
    return true;
  };
  if (!walkTree(m[1], "")) return null;
  if (headTreeCache.size >= 64) headTreeCache.delete(headTreeCache.keys().next().value);
  headTreeCache.set(headSha, out);
  return out;
}

function fastParseIndex(gitDir) {
  const idxPath = path.join(gitDir, "index");
  let st;
  try { st = fs.statSync(idxPath, { bigint: true }); } catch { return { indexMtimeNs: 0n, entries: new Map() }; }
  const hit = indexCache.get(idxPath);
  if (hit && hit.mtimeNs === st.mtimeNs && hit.size === st.size) return hit.val;
  let buf;
  try { buf = fs.readFileSync(idxPath); } catch { return null; }
  if (buf.length < 12 || buf.toString("ascii", 0, 4) !== "DIRC") return null;
  const [ver, count] = [buf.readUInt32BE(4), buf.readUInt32BE(8)];
  if (ver !== 2 && ver !== 3) return null;
  const entries = new Map();
  for (let i = 0, off = 12; i < count; i++) {
    if (off + 62 > buf.length) return null;
    const [start, mtimeSec, mode] = [off, buf.readUInt32BE(off + 8), buf.readUInt32BE(off + 24)];
    const [size, sha, flags] = [BigInt(buf.readUInt32BE(off + 36)), buf.subarray(off + 40, off + 60).toString("hex"), buf.readUInt16BE(off + 60)];
    if ((mode & 0xf000) === 0xe000 || ((flags >> 12) & 3) !== 0 || (flags & 0x8000) !== 0) return null;
    const ext = ver >= 3 && (flags & 0x4000) !== 0;
    if (ext && (buf.readUInt16BE(off + 62) & 0x4000) !== 0) return null;
    const nul = buf.indexOf(0, off + (ext ? 64 : 62));
    if (nul < 0) return null;
    entries.set(buf.subarray(off + (ext ? 64 : 62), nul).toString("utf8"), { mtimeSec: BigInt(mtimeSec), mode, size, sha, verifiedNs: -1n, verifiedSize: -1n });
    off = start + ((nul - start + 8) & ~7);
  }
  const val = { indexMtimeNs: st.mtimeNs, entries };
  if (indexCache.size >= 64) indexCache.clear();
  indexCache.set(idxPath, { mtimeNs: st.mtimeNs, size: st.size, val });
  return val;
}

const blobSha = (buf) => crypto.createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex");

const hasWtFilterAttrs = (absRepo) => /(?:^|\s)(?:-?text|eol|crlf|filter|working-tree-encoding|ident)\b/i.test(readCachedText(path.join(absRepo, ".gitattributes")) || "");

function parseSimpleIgnore(lines) {
  const rules = [];
  for (const raw of lines) {
    const pat = raw.trim();
    if (!pat || pat.startsWith("#")) continue;
    if (/[!\\[\]]|\*\*/.test(pat)) return null;
    const [dirOnly, clean] = [pat.endsWith("/"), pat.replace(/^\/+|\/+$/g, "")];
    if (!clean) continue;
    rules.push({ dirOnly, anchored: pat.startsWith("/") || clean.includes("/"), re: new RegExp(`^${clean.replace(/[.+^${}()|]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]")}$`) });
  }
  return rules;
}

const matchIgnore = (rel, isDir, rules) => rules.some((r) => (!r.dirOnly || isDir) && (r.anchored ? r.re.test(rel) : r.re.test(path.posix.basename(rel))));

function dirHasAnyNonGitLeaf(absDir, state) {
  let list;
  try { list = fs.readdirSync(absDir, { withFileTypes: true }); } catch { return false; }
  for (const e of list) {
    if (e.name === ".git" || e.name === ".gitignore") { state.aborted = true; return false; }
    if (!e.isDirectory() || e.isSymbolicLink()) return true;
  }
  for (const e of list) {
    if (e.isDirectory() && !e.isSymbolicLink() && dirHasAnyNonGitLeaf(path.join(absDir, e.name), state)) return true;
    if (state.aborted) return false;
  }
  return false;
}

export function fastGitStatus(repoPath, { untrackedAll = false, forceShowUntracked = false, includeIgnored = false } = {}) {
  const loc = locateGitDirs(repoPath);
  if (loc?.notGit) return { isGitRepo: false, hasHeadCommit: false, headSha: "", lines: [], entries: [], rootNames: null, agentNames: null };
  if (!loc) return null;
  const headSha = fastResolveRef(loc.gitDir, loc.commonDir, "HEAD");
  if (headSha === null) return null;
  const hasHeadCommit = headSha.length === 40;
  const headTree = hasHeadCommit ? fastReadHeadTree(loc.commonDir, headSha) : new Map();
  const idxInfo = headTree ? fastParseIndex(loc.gitDir) : null;
  if (!headTree || !idxInfo || hasWtFilterAttrs(loc.workTree)) return null;

  const cfgText = readCachedText(path.join(loc.commonDir, "config")) || "";
  if (/excludesfile|worktreeconfig/i.test(cfgText)) return null;
  const autoCrlf = process.platform === "win32" && !/autocrlf\s*=\s*false/i.test(cfgText);
  const hideUntracked = !forceShowUntracked && !untrackedAll && /showuntrackedfiles\s*=\s*no/i.test(cfgText);

  const [index, trackedDirs] = [idxInfo.entries, new Set([""])];
  for (let p of index.keys()) for (let sl = p.lastIndexOf("/"); sl > 0; sl = p.lastIndexOf("/")) { p = p.slice(0, sl); if (trackedDirs.has(p)) break; trackedDirs.add(p); }

  const rawIg = [...(readCachedText(path.join(loc.gitDir, "info", "exclude")) || "").split(/\r?\n/), ...(readCachedText(path.join(loc.workTree, ".gitignore")) || "").split(/\r?\n/)];
  const ignoreRules = parseSimpleIgnore(rawIg);
  if (!ignoreRules) return null;

  const walkState = { aborted: false };
  const [diskMap, untracked, ignoredOut] = [new Map(), [], []];
  let [rootNames, agentNames] = [null, null];

  const walk = (absDir, relPrefix, collapseRoot = "") => {
    if (walkState.aborted) return false;
    let list;
    try { list = fs.readdirSync(absDir, { withFileTypes: true }); } catch { walkState.aborted = true; return false; }
    if (!relPrefix) rootNames = new Set(list.map((e) => e.name));
    else if (relPrefix === ".agents") agentNames = new Set(list.map((e) => e.name));
    let hasUnignored = false;
    for (const ent of list) {
      if (ent.name === ".git") { if (relPrefix) walkState.aborted = true; continue; }
      if (relPrefix && (ent.name === ".gitignore" || ent.name === ".gitattributes")) { walkState.aborted = true; return false; }
      const [rel, abs] = [relPrefix ? `${relPrefix}/${ent.name}` : ent.name, path.join(absDir, ent.name)];
      if (ent.isSymbolicLink() || ent.isFile()) {
        if (index.has(rel)) diskMap.set(rel, { abs, isLink: ent.isSymbolicLink() });
        else if (matchIgnore(rel, ent.isSymbolicLink() && rel === "node_modules", ignoreRules)) {
          if (includeIgnored && !(ent.isSymbolicLink() && rel === "node_modules")) ignoredOut.push(rel);
        } else if (!hideUntracked) {
          hasUnignored = true;
          if (!collapseRoot) untracked.push(rel);
        }
      } else if (ent.isDirectory()) {
        if (trackedDirs.has(rel)) walk(abs, rel, collapseRoot);
        else if (matchIgnore(rel, true, ignoreRules)) {
          if (includeIgnored && dirHasAnyNonGitLeaf(abs, walkState)) ignoredOut.push(`${rel}/`);
        } else if (!hideUntracked) {
          if (untrackedAll) walk(abs, rel, "");
          else if (!ignoreRules.length && !includeIgnored) {
            if (dirHasAnyNonGitLeaf(abs, walkState)) { hasUnignored = true; if (!collapseRoot) untracked.push(`${rel}/`); }
          } else if (walk(abs, rel, collapseRoot || `${rel}/`)) {
            hasUnignored = true;
            if (!collapseRoot) untracked.push(`${rel}/`);
          }
        }
      }
    }
    return hasUnignored;
  };
  walk(loc.workTree, "");
  if (walkState.aborted) return null;

  const entries = [];
  for (const rel of [...new Set([...headTree.keys(), ...index.keys()])].sort()) {
    const [h, idx, d] = [headTree.get(rel), index.get(rel), diskMap.get(rel)];
    const x = !h && idx ? "A" : h && !idx ? "D" : h && idx && h.sha !== idx.sha ? "M" : " ";
    let y = " ";
    if (idx) {
      if (!d) y = "D";
      else if (d.isLink) { try { y = blobSha(Buffer.from(fs.readlinkSync(d.abs), "utf8")) === idx.sha ? " " : "M"; } catch { y = "M"; } }
      else {
        try {
          const st = fs.statSync(d.abs, { bigint: true });
          const clean = (st.mtimeNs === idx.verifiedNs && st.size === idx.verifiedSize) || (st.size === idx.size && st.mtimeNs / 1_000_000_000n === idx.mtimeSec && st.mtimeNs < idxInfo.indexMtimeNs);
          if (!clean) {
            const buf = fs.readFileSync(d.abs);
            const match = blobSha(buf) === idx.sha || (autoCrlf && buf.includes(13) && !buf.includes(0) && blobSha(Buffer.from(buf.toString("utf8").replace(/\r\n/g, "\n"), "utf8")) === idx.sha);
            if (match) { idx.verifiedNs = st.mtimeNs; idx.verifiedSize = st.size; } else y = "M";
          }
        } catch { y = "M"; }
      }
    }
    if (x !== " " || y !== " ") entries.push({ statusCode: `${x}${y}`, file: rel });
  }
  for (const u of untracked.sort()) entries.push({ statusCode: "??", file: u });
  const lines = entries.map((e) => `${e.statusCode} ${e.file}`);
  if (includeIgnored) for (const ig of ignoredOut.sort()) lines.push(`!! ${ig}`);
  return { isGitRepo: true, hasHeadCommit, headSha, workTree: loc.workTree, gitDir: loc.gitDir, commonDir: loc.commonDir, headTree, entries, lines, rootNames, agentNames };
}

export function readRepoGitSnapshot(cwd, opts = {}) {
  const fast = fastGitStatus(cwd, opts);
  if (fast) return { isGit: fast.isGitRepo, hasHeadCommit: fast.hasHeadCommit, head: fast.headSha, statusLines: fast.lines, entries: fast.entries };
  let statusLines = [];
  const uFlag = opts.untrackedAll ? "--untracked-files=all" : opts.forceShowUntracked ? "--untracked-files=normal" : null;
  try {
    statusLines = execFileSync("git", ["-C", cwd, "-c", "core.quotepath=false", "status", "--porcelain", ...(uFlag ? [uFlag] : [])], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split(/\r?\n/).filter((l) => l.trim().length > 0);
  } catch { return { isGit: false, hasHeadCommit: false, head: "", statusLines: [], entries: [] }; }
  let head = "";
  try { head = execFileSync("git", ["-C", cwd, "rev-parse", "--verify", "--quiet", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch {}
  const entries = statusLines.map((l) => ({ statusCode: l.slice(0, 2), file: l.slice(3).trim().split(" -> ").pop().replace(/^"|"$/g, "").replace(/\\/g, "/") }));
  return { isGit: true, hasHeadCommit: Boolean(head), head, statusLines, entries };
}

export function diffAddedLinesPure(oldText, newText) {
  if (!newText) return [];
  const a = oldText ? oldText.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n") : [];
  const b = newText.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  let [p, sa, sb] = [0, a.length - 1, b.length - 1];
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  while (sa >= p && sb >= p && a[sa] === b[sb]) { sa--; sb--; }
  const [ma, mb] = [sa - p + 1, sb - p + 1];
  if (mb <= 0) return [];
  if (ma <= 0) return Array.from({ length: mb }, (_, i) => ({ lineNumber: p + i + 1, line: b[p + i] }));
  if (ma * mb > 400_000) return null;
  const W = mb + 1;
  const dp = new Int32Array((ma + 1) * W);
  for (let i = ma - 1; i >= 0; i--) for (let j = mb - 1; j >= 0; j--) dp[i * W + j] = a[p + i] === b[p + j] ? dp[(i + 1) * W + j + 1] + 1 : Math.max(dp[(i + 1) * W + j], dp[i * W + j + 1]);
  const added = [];
  for (let i = 0, j = 0; j < mb; ) {
    if (i < ma && a[p + i] === b[p + j]) { i++; j++; }
    else if (i < ma && dp[(i + 1) * W + j] >= dp[i * W + j + 1]) i++;
    else { added.push({ lineNumber: p + j + 1, line: b[p + j] }); j++; }
  }
  return added;
}

export function parseUnifiedDiffHunks(diffText, onAddedLine) {
  let [curFile, inHunk, ln] = ["", false, 1];
  for (const line of String(diffText || "").split(/\r?\n/)) {
    if (line.startsWith("diff --git ") || line.startsWith("--- ")) inHunk = false;
    else if (line.startsWith("+++ ")) {
      inHunk = false;
      const t = line.slice(4).trim().replace(/^"|"$/g, "");
      curFile = t === "/dev/null" ? "" : t.replace(/^[ab]\//, "");
    } else if (line.startsWith("@@ ")) {
      inHunk = true;
      ln = Number(line.match(/^@@ -\d+(?:,\d+)? \+(\d+)/)?.[1]) || 1;
    } else if (inHunk) {
      if (line.startsWith("+") && !line.startsWith("+++")) { if (curFile) onAddedLine(curFile, line.slice(1), ln); ln++; }
      else if (line.startsWith(" ")) ln++;
    }
  }
}

function listLocalBranchRefs(absRepo) {
  const loc = locateGitDirs(absRepo);
  if (!loc?.commonDir) return null;
  const heads = new Set();
  const walkRefs = (dir, prefix) => {
    let list;
    try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of list) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) walkRefs(path.join(dir, e.name), rel);
      else if (e.isFile()) heads.add(rel);
    }
  };
  walkRefs(path.join(loc.commonDir, "refs", "heads"), "");
  for (const k of readPackedRefs(loc.commonDir).keys()) if (k.startsWith("refs/heads/")) heads.add(k.slice(11));
  return heads;
}

export function resolveSafeWorktreeBranch(absRepo, rawBranch) {
  let [candidate, flattened] = [String(rawBranch || "").trim().replace(/^refs\/heads\//, "").replace(/^\/+|\/+$/g, ""), false];
  const fastHeads = listLocalBranchRefs(absRepo);
  const refExists = (b) => fastHeads ? fastHeads.has(b) : (() => { try { execFileSync("git", ["-C", absRepo, "show-ref", "--verify", "--quiet", `refs/heads/${b}`], { stdio: "ignore" }); return true; } catch { return false; } })();
  const hasChild = (p) => fastHeads ? [...fastHeads].some((h) => h.startsWith(`${p}/`)) : (() => { try { return execFileSync("git", ["-C", absRepo, "for-each-ref", "--format=%(refname)", `refs/heads/${p}/`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().length > 0; } catch { return false; } })();
  for (let g = 0; g < 8; g++) {
    const parts = candidate.split("/").filter(Boolean);
    const col = parts.findIndex((_, i) => i > 0 && refExists(parts.slice(0, i).join("/")));
    if (col > 0) { candidate = [...parts.slice(0, col - 1), `${parts[col - 1]}-${parts[col]}`, ...parts.slice(col + 1)].join("/"); flattened = true; }
    else if (candidate && hasChild(candidate)) { candidate = `${candidate}-wt`; flattened = true; }
    else break;
  }
  return { branch: candidate, flattened };
}

const REGEN_SEGS = new Set(["node_modules", "dist", "build", "out", "coverage", ".next", ".nuxt", ".svelte-kit", ".turbo", ".cache", ".parcel-cache", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", "target", ".gradle", ".venv", "venv"]);
const REGEN_FILE_RE = /(?:\.(?:log|tmp|pyc|pyo|tsbuildinfo)|^\.DS_Store|^Thumbs\.db)$/i;
const UNSAVED_ARGS = ["-c", "core.quotepath=false", "status", "--porcelain", "--untracked-files=normal", "--ignored=matching"];
const isMountedNm = (wtPath, rel) => { try { return /^node_modules\/?$/.test(rel) && fs.lstatSync(path.join(wtPath, "node_modules")).isSymbolicLink(); } catch { return false; } };

function unsavedEntriesFromStatus(wtPath, raw) {
  if (raw === null) {
    try { return fs.readdirSync(wtPath).some((n) => !isMountedNm(wtPath, n)) ? null : { changed: [], ignored: [] }; } catch { return { changed: [], ignored: [] }; }
  }
  const [changed, ignored] = [[], []];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const rel = line.slice(3).replace(/^"|"$/g, "");
    const parts = rel.replace(/\\/g, "/").split("/").filter(Boolean);
    if (line.startsWith("!! ")) {
      if (!parts.some((p) => REGEN_SEGS.has(p)) && !REGEN_FILE_RE.test(parts[parts.length - 1] || "")) ignored.push(rel);
    } else if (!(line.startsWith("?? ") && isMountedNm(wtPath, rel))) changed.push(line);
  }
  return { changed, ignored };
}

export function listUnsavedWorktreeEntries(wtPath) {
  const f = fastGitStatus(wtPath, { forceShowUntracked: true, includeIgnored: true });
  if (f) return unsavedEntriesFromStatus(wtPath, f.isGitRepo ? f.lines.join("\n") : null);
  let raw = null;
  try { raw = execFileSync("git", ["-C", wtPath, ...UNSAVED_ARGS], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }); } catch {}
  return unsavedEntriesFromStatus(wtPath, raw);
}

export function isWorktreeActiveLocked(wtPath) {
  try {
    const data = JSON.parse(fs.readFileSync(`${wtPath}.zee-lock.json`, "utf8"));
    const [ageMs, ttlRaw] = [Date.now() - Date.parse(data?.createdAt || ""), Number(process.env.ZEE_WORKTREE_LOCK_TTL_MS)];
    const maxTtl = Number.isFinite(ttlRaw) && ttlRaw > 0 ? ttlRaw : 12 * 3600_000;
    if (Number.isFinite(ageMs) && ageMs > maxTtl) return false;
    const pid = Number(data?.pid);
    if (Number.isInteger(pid) && pid > 0) { try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; } }
    return Number.isFinite(ageMs) && ageMs < Math.min(2 * 3600_000, maxTtl);
  } catch { return false; }
}

export function unmountNodeModulesLink(wtPath) {
  if (!wtPath) return false;
  const nm = path.join(wtPath, "node_modules");
  try { if (!fs.lstatSync(nm).isSymbolicLink()) return false; try { fs.unlinkSync(nm); } catch { fs.rmdirSync(nm); } return true; } catch { return false; }
}

export function ensureNodeModulesMount(absRepo, wtPath) {
  const [src, dst] = [path.join(absRepo, "node_modules"), path.join(wtPath, "node_modules")];
  if (!pathExists(src)) return false;
  try { fs.lstatSync(dst); return false; } catch {}
  try {
    const locRepo = locateGitDirs(absRepo);
    const idx = locRepo?.gitDir ? fastParseIndex(locRepo.gitDir) : null;
    if (idx) { for (const k of idx.entries.keys()) if (k === "node_modules" || k.startsWith("node_modules/")) return false; }
    else if (execFileSync("git", ["-C", absRepo, "ls-files", "node_modules"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()) return false;
    const locWt = locateGitDirs(wtPath);
    const exFile = locWt?.gitDir ? path.join(locWt.gitDir, "info", "exclude") : path.resolve(wtPath, execFileSync("git", ["-C", wtPath, "rev-parse", "--git-path", "info/exclude"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
    fs.mkdirSync(path.dirname(exFile), { recursive: true });
    withFileLock(exFile, () => {
      const cur = pathExists(exFile) ? fs.readFileSync(exFile, "utf8") : "";
      if (!cur.split(/\r?\n/).some((l) => l.trim() === "/node_modules" || l.trim() === "node_modules")) {
        fs.appendFileSync(exFile, `${cur && !cur.endsWith("\n") ? "\n" : ""}/node_modules\n`, "utf8");
        gitFileCache.delete(exFile);
      }
    });
    fs.symlinkSync(src, dst, process.platform === "win32" ? "junction" : undefined);
    return true;
  } catch { return false; }
}

const mkErr = (code, extra) => Object.assign(new Error(code), { code, ...extra });

function writeSimpleIndex(gitDir, entries) {
  const sorted = [...entries].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const hdr = Buffer.alloc(12);
  hdr.write("DIRC", 0, 4, "ascii"); hdr.writeUInt32BE(2, 4); hdr.writeUInt32BE(sorted.length, 8);
  const chunks = [hdr];
  for (const e of sorted) {
    const nb = Buffer.from(e.rel, "utf8");
    const b = Buffer.alloc((62 + nb.length + 8) & ~7);
    b.writeUInt32BE(e.ctimeSec, 0); b.writeUInt32BE(e.ctimeNano, 4); b.writeUInt32BE(e.mtimeSec, 8); b.writeUInt32BE(e.mtimeNano, 12);
    b.writeUInt32BE(e.mode, 24); b.writeUInt32BE(e.size >>> 0, 36); Buffer.from(e.sha, "hex").copy(b, 40); b.writeUInt16BE(Math.min(nb.length, 0x0fff), 60);
    nb.copy(b, 62); chunks.push(b);
  }
  const body = Buffer.concat(chunks);
  fs.writeFileSync(path.join(gitDir, "index"), Buffer.concat([body, crypto.createHash("sha1").update(body).digest()]));
}

export function fastExportCommitTree(commonDir, absRepo, targetDir, sha, writeIdxGitDir = "") {
  if (!commonDir || hasWtFilterAttrs(absRepo)) return false;
  const tree = fastReadHeadTree(commonDir, sha);
  if (!tree) return false;
  const blobs = [];
  for (const [rel, info] of tree.entries()) {
    const obj = fastReadLooseObject(commonDir, info.sha);
    if (!obj || obj.type !== "blob") return false;
    blobs.push([rel, info, obj.body]);
  }
  fs.mkdirSync(targetDir, { recursive: true });
  const idx = [];
  for (const [rel, info, body] of blobs) {
    const dst = path.join(targetDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    if (info.mode === "120000") fs.symlinkSync(body.toString("utf8"), dst); else fs.writeFileSync(dst, body);
    if (writeIdxGitDir) {
      const st = fs.lstatSync(dst, { bigint: true });
      idx.push({ rel, ctimeSec: Number(st.ctimeNs / 1_000_000_000n), ctimeNano: Number(st.ctimeNs % 1_000_000_000n), mtimeSec: Number(st.mtimeNs / 1_000_000_000n), mtimeNano: Number(st.mtimeNs % 1_000_000_000n), mode: parseInt(info.mode, 8), size: body.length, sha: info.sha });
    }
  }
  if (writeIdxGitDir) writeSimpleIndex(writeIdxGitDir, idx);
  return true;
}

function fastAddWorktree(loc, absRepo, wtPath, branch, createBranch, sha) {
  if (!loc?.commonDir || hasWtFilterAttrs(loc.workTree || absRepo)) return false;
  if (branch) {
    const refLine = `ref: refs/heads/${branch}`;
    const heads = [path.join(loc.gitDir, "HEAD")];
    try { for (const n of fs.readdirSync(path.join(loc.commonDir, "worktrees"))) heads.push(path.join(loc.commonDir, "worktrees", n, "HEAD")); } catch {}
    for (const hp of heads) { try { if (fs.readFileSync(hp, "utf8").trim() === refLine) return false; } catch {} }
  }
  const baseName = path.basename(wtPath).replace(/[^a-zA-Z0-9._-]/g, "-") || "wt";
  let adminName = baseName;
  for (let n = 1; pathExists(path.join(loc.commonDir, "worktrees", adminName)); n++) adminName = `${baseName}-${n}`;
  const adminDir = path.join(loc.commonDir, "worktrees", adminName);
  fs.mkdirSync(adminDir, { recursive: true });
  if (!fastExportCommitTree(loc.commonDir, absRepo, wtPath, sha, adminDir)) { fs.rmSync(adminDir, { recursive: true, force: true }); return false; }
  if (createBranch && branch) { const bf = path.join(loc.commonDir, "refs", "heads", branch); fs.mkdirSync(path.dirname(bf), { recursive: true }); fs.writeFileSync(bf, `${sha}\n`, "utf8"); }
  fs.writeFileSync(path.join(adminDir, "gitdir"), `${path.join(wtPath, ".git").replace(/\\/g, "/")}\n`, "utf8");
  fs.writeFileSync(path.join(adminDir, "commondir"), "../..\n", "utf8");
  fs.writeFileSync(path.join(adminDir, "HEAD"), branch ? `ref: refs/heads/${branch}\n` : `${sha}\n`, "utf8");
  fs.writeFileSync(path.join(wtPath, ".git"), `gitdir: ${adminDir.replace(/\\/g, "/")}\n`, "utf8");
  clearRepoCaches({ keepRealpath: true });
  return true;
}

export function pruneWorktreesFast(absRepo) {
  const loc = locateGitDirs(absRepo);
  if (!loc?.commonDir) return false;
  try {
    for (const n of fs.readdirSync(path.join(loc.commonDir, "worktrees"))) {
      const ad = path.join(loc.commonDir, "worktrees", n);
      try { const gd = fs.readFileSync(path.join(ad, "gitdir"), "utf8").trim(); if (gd && !pathExists(gd)) fs.rmSync(ad, { recursive: true, force: true }); } catch {}
    }
  } catch {}
  clearRepoCaches({ keepIndex: true });
  return true;
}

export function removeWorktreeFast(absRepo, wtPath) {
  unmountNodeModulesLink(wtPath);
  const wtLoc = locateGitDirs(wtPath);
  if (wtLoc?.gitDir && wtLoc.commonDir && wtLoc.gitDir !== wtLoc.commonDir) {
    try { fs.rmSync(wtLoc.gitDir, { recursive: true, force: true }); fs.rmSync(wtPath, { recursive: true, force: true }); clearRepoCaches({ keepRealpath: true }); return !pathExists(wtPath); } catch {}
  }
  try { execFileSync("git", ["-C", absRepo, "worktree", "remove", "--force", wtPath], { stdio: "ignore" }); clearRepoCaches({ keepRealpath: true }); return true; } catch { return false; }
}

export function listWorktreesFast(absRepo) {
  const loc = locateGitDirs(absRepo);
  if (!loc?.gitDir || !loc.commonDir) return null;
  const readHeadInfo = (gd) => {
    const raw = readCachedText(path.join(gd, "HEAD"))?.trim() || "";
    const branchRef = raw.startsWith("ref:") ? raw.slice(4).trim() : undefined;
    return { head: (branchRef ? fastResolveRef(gd, loc.commonDir, branchRef) : raw) || undefined, branchRef };
  };
  const out = [{ idx: 0, rawWtPath: loc.workTree, ...readHeadInfo(loc.gitDir) }];
  let names = [];
  try { names = fs.readdirSync(path.join(loc.commonDir, "worktrees")).sort(); } catch {}
  for (const n of names) {
    const ad = path.join(loc.commonDir, "worktrees", n);
    const gdRaw = readCachedText(path.join(ad, "gitdir"))?.trim();
    if (gdRaw) out.push({ idx: out.length, rawWtPath: path.dirname(path.resolve(ad, gdRaw)), ...readHeadInfo(ad) });
  }
  return out;
}

export function fastCheckSquashTreeMatch(commonDir, absRepo, mergeBase, baseSha, branchSha) {
  if (!commonDir || !mergeBase || !baseSha || !branchSha || pathExists(path.join(absRepo, ".gitattributes"))) return null;
  const [mbTree, brTree] = [fastReadHeadTree(commonDir, mergeBase), fastReadHeadTree(commonDir, branchSha)];
  if (!mbTree || !brTree) return null;
  const deltaOf = (a, b) => {
    const keys = [...new Set([...a.keys(), ...b.keys()])].sort();
    const d = [];
    for (const k of keys) { const [va, vb] = [a.get(k), b.get(k)]; if (va?.sha !== vb?.sha || va?.mode !== vb?.mode) d.push(`${k}\0${va ? `${va.mode}:${va.sha}` : "-"}\0${vb ? `${vb.mode}:${vb.sha}` : "-"}`); }
    return d;
  };
  const brDelta = deltaOf(mbTree, brTree);
  if (!brDelta.length) return true;
  const [brSig, brPaths] = [brDelta.join("\n"), brDelta.map((x) => x.split("\0")[0]).join("\n")];
  let [cur, samePathsSeen] = [baseSha, false];
  for (let n = 0; cur && cur !== mergeBase && n < 50; n++) {
    const ps = readCommitParents(commonDir, cur);
    if (!ps || ps.length !== 1) return null;
    const [cTree, pTree] = [fastReadHeadTree(commonDir, cur), fastReadHeadTree(commonDir, ps[0])];
    if (!cTree || !pTree) return null;
    const cd = deltaOf(pTree, cTree);
    if (cd.join("\n") === brSig) return true;
    if (cd.map((x) => x.split("\0")[0]).join("\n") === brPaths) samePathsSeen = true;
    cur = ps[0];
  }
  return cur === mergeBase && !samePathsSeen ? false : null;
}

export function fastDiffCommitFiles(targetRepo, shortSha, existingFiles, diffFiles) {
  const loc = locateGitDirs(targetRepo);
  if (!loc?.commonDir || !/^[0-9a-f]{4,40}$/i.test(shortSha) || hasWtFilterAttrs(targetRepo)) return null;
  const fullSha = fastResolveRef(loc.gitDir, loc.commonDir, shortSha);
  if (fullSha === "") return { status: "unknown-commit", changedFiles: [] };
  const tree = fullSha ? fastReadHeadTree(loc.commonDir, fullSha) : null;
  if (!tree) return null;
  const covered = diffFiles.filter((f) => tree.has(f) || existingFiles.includes(f));
  if (!covered.length) return { status: "no-coverage", changedFiles: [] };
  const changedFiles = covered.filter((f) => {
    const info = tree.get(f);
    try { return !info || blobSha(fs.readFileSync(path.join(targetRepo, f))) !== info.sha; } catch { return Boolean(info); }
  });
  return { status: changedFiles.length ? "stale" : "in-sync", changedFiles };
}

export function rollbackWorktreePaths(wtPath, preHead, postHead, rels, untracked, resetHead) {
  const loc = locateGitDirs(wtPath);
  const targetSha = resetHead && preHead ? preHead : postHead;
  const headTree = targetSha && loc?.commonDir && !hasWtFilterAttrs(wtPath) ? fastReadHeadTree(loc.commonDir, targetSha) : null;
  if (loc?.gitDir && headTree && rels.every((rf) => !headTree.has(rf) || Boolean(fastReadLooseObject(loc.commonDir, headTree.get(rf).sha)))) {
    if (!resetHead) for (const rf of rels) if (!headTree.has(rf)) untracked.add(rf);
    if (fastExportCommitTree(loc.commonDir, wtPath, wtPath, targetSha, loc.gitDir)) {
      if (resetHead && preHead) {
        const raw = readCachedText(path.join(loc.gitDir, "HEAD"))?.trim() || "";
        fs.writeFileSync(raw.startsWith("ref:") ? path.join(loc.commonDir, raw.slice(4).trim()) : path.join(loc.gitDir, "HEAD"), `${preHead}\n`, "utf8");
      }
      for (const rf of untracked) { const fp = path.resolve(wtPath, rf); if (fp.startsWith(path.resolve(wtPath) + path.sep)) fs.rmSync(fp, { recursive: true, force: true }); }
      clearRepoCaches();
      return;
    }
  }
  if (rels.length) {
    if (postHead) {
      try { execFileSync("git", ["-C", wtPath, "reset", "HEAD", "--", ...rels], { stdio: "ignore" }); } catch {}
      for (const rf of rels) { try { execFileSync("git", ["-C", wtPath, "checkout", "HEAD", "--", rf], { stdio: "ignore" }); } catch { untracked.add(rf); } }
    } else { try { execFileSync("git", ["-C", wtPath, "rm", "--cached", "-f", "--", ...rels], { stdio: "ignore" }); } catch {} rels.forEach((r) => untracked.add(r)); }
  }
  for (const rf of untracked) { const fp = path.resolve(wtPath, rf); if (fp.startsWith(path.resolve(wtPath) + path.sep)) fs.rmSync(fp, { recursive: true, force: true }); }
  if (resetHead && preHead) try { execFileSync("git", ["-C", wtPath, "reset", "--hard", preHead], { stdio: "ignore" }); } catch {}
}

/** @param {{ runsRoot: string, repoRoot: string, slug: string, lane: string, baseRef: string, branch?: string, verifyCommit?: boolean, realpathRoot?: boolean }} options */
export function createOrReuseWorktree({ runsRoot, repoRoot, slug, lane, baseRef, branch: rawBranch, verifyCommit = false, realpathRoot = false }) {
  const absRepo = path.resolve(repoRoot);
  if (!pathExists(absRepo)) throw mkErr("REPO_NOT_FOUND", { absRepo });
  const loc = locateGitDirs(absRepo);
  let baseSha = loc?.gitDir ? fastResolveRef(loc.gitDir, loc.commonDir, baseRef) || "" : "";
  if (!baseSha) {
    try { baseSha = execFileSync("git", ["-C", absRepo, "rev-parse", "--verify", "--quiet", verifyCommit ? `${baseRef}^{commit}` : baseRef], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim(); }
    catch { throw mkErr("BASE_REF_NOT_FOUND"); }
  }
  const baseWtRoot = path.join(resolveRepoRunDir(runsRoot, absRepo), sanitizeSlug(slug), "worktrees");
  const wtRoot = realpathRoot ? resolveRealPath(baseWtRoot) : baseWtRoot;
  const wtPath = path.join(wtRoot, sanitizeSlug(lane));
  fs.mkdirSync(wtRoot, { recursive: true });

  if (pathExists(wtPath)) {
    if (isWorktreeActiveLocked(wtPath)) throw mkErr("WORKTREE_LOCKED", { wtPath });
    const unsaved = listUnsavedWorktreeEntries(wtPath);
    if (!unsaved || unsaved.changed.length > 0 || unsaved.ignored.length > 0) throw mkErr("WORKTREE_DIRTY", { wtPath, unsaved });
    if (!removeWorktreeFast(absRepo, wtPath) && pathExists(wtPath)) { fs.rmSync(wtPath, { recursive: true, force: true }); pruneWorktreesFast(absRepo); }
  }

  const trimmed = typeof rawBranch === "string" && rawBranch.trim() ? rawBranch.trim() : null;
  const resolved = trimmed ? resolveSafeWorktreeBranch(absRepo, trimmed) : null;
  const branch = resolved?.branch;
  let [reusedExistingBranch, targetSha] = [false, baseSha];
  if (branch) {
    const brSha = loc?.gitDir ? fastResolveRef(loc.gitDir, loc.commonDir, `refs/heads/${branch}`) : "";
    if (brSha) { reusedExistingBranch = true; targetSha = brSha; }
    else if (!loc?.gitDir) try { targetSha = execFileSync("git", ["-C", absRepo, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); reusedExistingBranch = Boolean(targetSha); } catch { targetSha = baseSha; }
  }
  if (!fastAddWorktree(loc, absRepo, wtPath, branch, Boolean(branch && !reusedExistingBranch), targetSha)) {
    const gitArgs = ["-C", absRepo, "worktree", "add", ...(branch ? (reusedExistingBranch ? [wtPath, branch] : ["-b", branch, wtPath, baseRef]) : ["--detach", wtPath, baseRef])];
    execFileSync("git", gitArgs, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  }
  const mountedNodeModules = ensureNodeModulesMount(absRepo, wtPath);
  const wtLoc = locateGitDirs(wtPath);
  const head = (wtLoc?.gitDir && fastResolveRef(wtLoc.gitDir, wtLoc.commonDir, "HEAD")) || targetSha;
  return { absRepo, wtPath, branch, flattened: Boolean(resolved?.flattened), reusedExistingBranch, mountedNodeModules, baseSha, head };
}

export const stripAnsiAndControl = (input) => String(input ?? "").replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[@-Z\\-_]|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "");

export function killProcessTree(proc, { force = false } = {}) {
  if (!proc) return;
  const pid = Number(proc.pid);
  if (process.platform === "win32" && Number.isInteger(pid) && pid > 0) {
    const res = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 3000 });
    if (!res.error && res.status === 0) return;
  }
  try { proc.kill(force ? "SIGKILL" : "SIGTERM"); } catch {}
}

const MAY_NEED_REDACT_RE = /:\/\/|PRIVATE KEY|bearer\s|sk-|gh[pousr]_|github_pat_|glpat-|AKIA|ASIA|AIza|xox[baprs]-|passw|secret|api_?key|access_token|private_key/i;
const REDACT_RULES = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED]"],
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[^\r\n]*/g, "[REDACTED]"],
  [/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, "$1[REDACTED]@"],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi, "Bearer [REDACTED]"],
  [/\b(?:sk-ant-[A-Za-z0-9_-]{12,}|sk-proj-[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|glpat-[A-Za-z0-9_-]{12,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z\-_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g, "[REDACTED]"],
  [/([`"']?(?:password|passwd|secret|client_secret|api_key|apikey|access_token|private_key)[`"']?\s*[:=]\s*[`"'])(?!\[REDACTED\]|<REDACTED>|(?:null|true|false|none|undefined)[`"'])([^`"'\r\n]{4,})([`"'])/gi, "$1[REDACTED]$3"],
  [/(\b(?:password|passwd|secret|client_secret|api_key|apikey|access_token|private_key)\s*[:=]\s*)(?!\[REDACTED\]|<REDACTED>|["'`]|(?:null|true|false|none|undefined)\b)([^\s&"',;}{]{4,})/gi, "$1[REDACTED]"],
];
const SENSITIVE_KEY_RE = /^(?:password|passwd|secret|client_secret|api_key|apikey|access_token|private_key)$/i;

export function redactSensitiveText(text) {
  if (text === null || text === undefined) return "";
  let out = String(text);
  if (out.length < 8 || !MAY_NEED_REDACT_RE.test(out)) return out;
  for (const [re, rep] of REDACT_RULES) out = out.replace(re, rep);
  return out;
}

export function redactSensitiveValue(value, depth = 0) {
  if (depth > 8 || value === null || value === undefined) return value;
  if (typeof value === "string") return redactSensitiveText(value);
  if (Array.isArray(value)) return value.map((x) => redactSensitiveValue(x, depth + 1));
  if (typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, typeof v === "string" && SENSITIVE_KEY_RE.test(k) ? (v && !/^(?:\[REDACTED\]|<REDACTED>|null|none)$/i.test(v) ? "[REDACTED]" : v) : redactSensitiveValue(v, depth + 1)]));
  }
  return value;
}

export function appendBusEvent(busDir, eventObj) {
  try {
    if (!busDir || typeof busDir !== "string") return false;
    const s = redactSensitiveValue(eventObj && typeof eventObj === "object" && !Array.isArray(eventObj) ? eventObj : { message: String(eventObj ?? "") });
    fastAppendFile(path.join(path.resolve(busDir), "events.jsonl"), `${JSON.stringify({ ts: typeof s.ts === "string" && s.ts.trim() ? s.ts.trim() : new Date().toISOString(), ...s })}\n`);
    return true;
  } catch { return false; }
}

export function detectHostConversationId(explicitCid) {
  if (typeof explicitCid === "string" && explicitCid.trim()) return /^(?:none|null)$/i.test(explicitCid.trim()) ? null : explicitCid.trim();
  for (const k of ["ANTIGRAVITY_CONVERSATION_ID", "PI_SESSION_ID", "T3CODE_THREAD_ID"]) if (typeof process.env[k] === "string" && process.env[k].trim()) return process.env[k].trim();
  return null;
}
