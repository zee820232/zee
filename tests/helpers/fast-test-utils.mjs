import { execFileSync as realExecFileSync, spawn as realSpawn } from "node:child_process";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import module from "node:module";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import nodeTest from "node:test";
import { Worker, isMainThread, parentPort, threadId, workerData } from "node:worker_threads";
import zlib from "node:zlib";
import { flushAppendPool } from "../../skills/zee/scripts/lib/fs-atomic.mjs";
import { clearProjectConfigCache } from "../../skills/zee/scripts/lib/zee-config.mjs";
import { clearRepoCaches, fastMergeBase, fastReadLooseObject, fastResolveRef, listWorktreesFast, locateGitDirs } from "../../skills/zee/scripts/lib/repo-utils.mjs";

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
try { module.enableCompileCache?.(path.join(os.tmpdir(), "zee-v8-compile-cache")); } catch {}

const POOL_SIZE = 1024;
const POOL_DIR = path.join(os.tmpdir(), "zee-repopool-v2");
const PROCESS_TRASH_ROOT = path.join(os.tmpdir(), `zee-testwork-${process.pid}`);
const THREAD_WORK_ROOT = path.join(PROCESS_TRASH_ROOT, `work-${threadId}`);
let [trashReady, workReady, trashSeq, exitHooked] = [false, false, 0, false];
let poolStep = ((process.pid * 73 + threadId * 131) >>> 0) & (POOL_SIZE - 1);
let [poolHits, poolMisses] = [0, 0];

function ensureExitSweeper() {
  if (!trashReady) { trashReady = true; fs.mkdirSync(PROCESS_TRASH_ROOT, { recursive: true }); }
  if (isMainThread && !exitHooked) {
    exitHooked = true;
    process.once("exit", () => {
      try {
        if (process.platform === "win32") {
          realSpawn("cmd.exe", ["/d", "/c", "rd", "/s", "/q", PROCESS_TRASH_ROOT], { detached: true, stdio: "ignore", windowsHide: true }).unref();
        } else {
          realSpawn(process.execPath, [
            "-e",
            "const fs=require('fs'),p=require('path'),r=process.argv[1];const u=(d)=>{try{for(const e of fs.readdirSync(d,{withFileTypes:true})){const f=p.join(d,e.name);if(e.isSymbolicLink()){try{fs.unlinkSync(f)}catch{try{fs.rmdirSync(f)}catch{}}}else if(e.isDirectory())u(f)}}catch{}};u(r);try{fs.rmSync(r,{recursive:true,force:true})}catch{}",
            PROCESS_TRASH_ROOT,
          ], { detached: true, stdio: "ignore", windowsHide: true }).unref();
        }
        if (poolMisses > 8) {
          const lock = path.join(POOL_DIR, ".refill.lock");
          let claim = false;
          try { fs.mkdirSync(POOL_DIR, { recursive: true }); fs.writeFileSync(lock, String(Date.now()), { flag: "wx" }); claim = true; }
          catch { try { if (Date.now() - fs.statSync(lock).mtimeMs > 15000) { fs.unlinkSync(lock); fs.writeFileSync(lock, String(Date.now()), { flag: "wx" }); claim = true; } } catch {} }
          if (claim) {
            realSpawn(process.execPath, ["-e", `import(${JSON.stringify(import.meta.url)}).then(m=>{try{m.refillRepoPool()}finally{try{require('fs').unlinkSync(${JSON.stringify(lock)})}catch{}}})`], { detached: true, stdio: "ignore", windowsHide: true }).unref();
          }
        }
      } catch {}
    });
  }
}
function allocWorkPath(prefix = "zee-tmp-") {
  ensureExitSweeper();
  if (!workReady) { workReady = true; fs.mkdirSync(THREAD_WORK_ROOT, { recursive: true }); }
  return path.join(THREAD_WORK_ROOT, `${prefix}${++trashSeq}`);
}
export function fastMkdtemp(prefix = "zee-tmp-") {
  const dir = allocWorkPath(prefix);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
export function fastRmDir(targetPath, { forceMove = false } = {}) {
  if (!targetPath) return;
  const abs = path.resolve(targetPath);
  if (!forceMove && path.dirname(abs) === THREAD_WORK_ROOT) return;
  flushAppendPool();
  ensureExitSweeper();
  try { fs.renameSync(abs, path.join(PROCESS_TRASH_ROOT, `rm-${threadId}-${++trashSeq}`)); }
  catch (e) { if (e?.code !== "ENOENT") try { fs.rmSync(abs, { recursive: true, force: true }); } catch {} }
}

if (!isMainThread && workerData?.zeeToolPool) {
  const { run, dispatchCommand } = await import("../../skills/zee/scripts/zee-tool.mjs");
  let cliChain = Promise.resolve();
  parentPort.on("message", (msg) => {
    if (!msg.cli) {
      run(msg.args).then((r) => parentPort.postMessage({ id: msg.id, code: r.code, stdout: r.stdout, stderr: r.stderr }));
      return;
    }
    cliChain = cliChain.then(async () => {
      const [out, err] = [[], []];
      const [origOut, origErr, origStdin, savedEnv] = [process.stdout.write, process.stderr.write, process.stdin, { ...process.env }];
      for (const k of Object.keys(process.env)) if (!(k in msg.env)) delete process.env[k];
      Object.assign(process.env, msg.env);
      const fakeIn = Readable.from(msg.input !== undefined ? [Buffer.from(String(msg.input), "utf8")] : []);
      fakeIn.isTTY = msg.input === undefined;
      process.stdout.write = (c) => { out.push(String(c)); return true; };
      process.stderr.write = (c) => { err.push(String(c)); return true; };
      Object.defineProperty(process, "stdin", { value: fakeIn, configurable: true });
      let status = 1;
      try { status = await dispatchCommand(msg.args); flushAppendPool(); }
      finally {
        process.stdout.write = origOut;
        process.stderr.write = origErr;
        Object.defineProperty(process, "stdin", { value: origStdin, configurable: true });
        for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
        Object.assign(process.env, savedEnv);
      }
      parentPort.postMessage({ id: msg.id, status, stdout: out.join(""), stderr: err.join("") });
    });
  });
}
let [sharedPoolW, sharedPoolSeq] = [null, 0];
const sharedPoolWaiters = new Map();
function callSharedPool(payload) {
  if (!sharedPoolW) {
    sharedPoolW = new Worker(new URL(import.meta.url), { workerData: { zeeToolPool: true } });
    sharedPoolW.on("message", (m) => {
      const fn = sharedPoolWaiters.get(m.id);
      if (fn) { sharedPoolWaiters.delete(m.id); if (sharedPoolWaiters.size === 0) sharedPoolW.unref(); fn(m); }
    });
    sharedPoolW.unref();
  }
  return new Promise((resolve) => {
    const id = ++sharedPoolSeq;
    sharedPoolWaiters.set(id, resolve);
    sharedPoolW.ref();
    sharedPoolW.postMessage({ ...payload, id });
  });
}
export const runZeeToolInSharedWorker = (args) => callSharedPool({ args });
export const runZeeCliInSharedWorker = (args, { env, input }) => callSharedPool({ cli: true, args, env, input }).then(({ status, stdout, stderr }) => ({ status, stdout, stderr }));
if (!isMainThread && workerData?.zeeToolArgs) {
  const { run } = await import("../../skills/zee/scripts/zee-tool.mjs");
  const r = await run(workerData.zeeToolArgs);
  parentPort.postMessage(r);
  process.exit(0);
}
export function runZeeToolWorker(args) {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL(import.meta.url), { workerData: { zeeToolArgs: args } });
    w.on("message", (r) => { w.unref(); r.code === 0 ? resolve(r) : reject(new Error(`exit=${r.code}: ${r.stderr}`)); });
    w.on("error", reject);
  });
}

function writeLooseObj(commonDir, type, bodyBuf) {
  const full = Buffer.concat([Buffer.from(`${type} ${bodyBuf.length}\0`, "utf8"), bodyBuf]);
  const sha = crypto.createHash("sha1").update(full).digest("hex");
  const objPath = path.join(commonDir, "objects", sha.slice(0, 2), sha.slice(2));
  try { if (fs.statSync(objPath).size > 0) return sha; } catch {}
  ensureExitSweeper();
  if (!workReady) { workReady = true; fs.mkdirSync(THREAD_WORK_ROOT, { recursive: true }); }
  const tmpObj = path.join(THREAD_WORK_ROOT, `obj-${++trashSeq}`);
  fs.writeFileSync(tmpObj, zlib.deflateSync(full, { level: 0 }));
  try { fs.renameSync(tmpObj, objPath); } catch (e) {
    if (e?.code === "ENOENT") {
      fs.mkdirSync(path.dirname(objPath), { recursive: true });
      try { fs.renameSync(tmpObj, objPath); } catch { try { fs.unlinkSync(tmpObj); } catch {} }
    } else { try { fs.unlinkSync(tmpObj); } catch {} }
  }
  return sha;
}

function readIndexMap(gitDir) {
  const idxPath = path.join(gitDir, "index");
  let buf;
  try { buf = fs.readFileSync(idxPath); } catch { return new Map(); }
  if (buf.length < 12 || buf.toString("ascii", 0, 4) !== "DIRC") return new Map();
  const [ver, count] = [buf.readUInt32BE(4), buf.readUInt32BE(8)];
  const map = new Map();
  for (let i = 0, off = 12; i < count; i++) {
    const start = off;
    const ctimeSec = buf.readUInt32BE(off);
    const ctimeNano = buf.readUInt32BE(off + 4);
    const mtimeSec = buf.readUInt32BE(off + 8);
    const mtimeNano = buf.readUInt32BE(off + 12);
    const mode = buf.readUInt32BE(off + 24);
    const size = buf.readUInt32BE(off + 36);
    const sha = buf.subarray(off + 40, off + 60).toString("hex");
    const flags = buf.readUInt16BE(off + 60);
    const ext = ver >= 3 && (flags & 0x4000) !== 0;
    const nul = buf.indexOf(0, off + (ext ? 64 : 62));
    const rel = buf.subarray(off + (ext ? 64 : 62), nul).toString("utf8");
    map.set(rel, { ctimeSec, ctimeNano, mtimeSec, mtimeNano, mode, size, sha });
    off = start + ((nul - start + 8) & ~7);
  }
  return map;
}

function writeIndexMap(gitDir, map) {
  const keys = [...map.keys()].sort((a, b) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")));
  const chunks = [];
  const hdr = Buffer.alloc(12);
  hdr.write("DIRC", 0, "ascii");
  hdr.writeUInt32BE(2, 4);
  hdr.writeUInt32BE(keys.length, 8);
  chunks.push(hdr);

  for (const rel of keys) {
    const e = map.get(rel);
    const pathBuf = Buffer.from(rel, "utf8");
    const entryLen = (62 + pathBuf.length + 8) & ~7;
    const b = Buffer.alloc(entryLen);
    b.writeUInt32BE(e.ctimeSec >>> 0, 0);
    b.writeUInt32BE(e.ctimeNano >>> 0, 4);
    b.writeUInt32BE(e.mtimeSec >>> 0, 8);
    b.writeUInt32BE(e.mtimeNano >>> 0, 12);
    b.writeUInt32BE(e.mode >>> 0, 24);
    b.writeUInt32BE(e.size >>> 0, 36);
    Buffer.from(e.sha, "hex").copy(b, 40);
    b.writeUInt16BE(Math.min(0x0fff, pathBuf.length), 60);
    pathBuf.copy(b, 62);
    chunks.push(b);
  }
  const body = Buffer.concat(chunks);
  const sum = crypto.createHash("sha1").update(body).digest();
  fs.writeFileSync(path.join(gitDir, "index"), Buffer.concat([body, sum]));
}

function buildTreeFromMap(commonDir, map) {
  const root = new Map();
  for (const [rel, info] of map.entries()) {
    const parts = rel.split("/");
    let cur = root;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!cur.has(parts[i]) || !(cur.get(parts[i]) instanceof Map)) cur.set(parts[i], new Map());
      cur = cur.get(parts[i]);
    }
    cur.set(parts[parts.length - 1], info);
  }
  const writeNode = (nodeMap) => {
    const items = [];
    for (const [name, val] of nodeMap.entries()) {
      if (val instanceof Map) {
        const subSha = writeNode(val);
        items.push({ name, sortKey: `${name}/`, modeStr: "40000", sha: subSha });
      } else {
        const modeStr = (val.mode & 0xf000) === 0xa000 ? "120000" : (val.mode & 0o111) ? "100755" : "100644";
        items.push({ name, sortKey: name, modeStr, sha: val.sha });
      }
    }
    items.sort((a, b) => Buffer.compare(Buffer.from(a.sortKey, "utf8"), Buffer.from(b.sortKey, "utf8")));
    const parts = items.map((it) => Buffer.concat([Buffer.from(`${it.modeStr} ${it.name}\0`, "utf8"), Buffer.from(it.sha, "hex")]));
    return writeLooseObj(commonDir, "tree", Buffer.concat(parts));
  };
  return writeNode(root);
}

function readTreeToFlatMap(commonDir, treeSha, prefix = "", out = new Map()) {
  const obj = fastReadLooseObject(commonDir, treeSha);
  if (!obj || obj.type !== "tree") return null;
  const b = obj.body;
  for (let off = 0; off < b.length; ) {
    const [sp, nul] = [b.indexOf(0x20, off), b.indexOf(0x00, off + 1)];
    if (sp < 0 || nul < sp || nul + 21 > b.length) return null;
    const modeStr = b.subarray(off, sp).toString("ascii");
    const name = b.subarray(sp + 1, nul).toString("utf8");
    const [rel, sha] = [prefix ? `${prefix}/${name}` : name, b.subarray(nul + 1, nul + 21).toString("hex")];
    off = nul + 21;
    if (modeStr === "40000") { if (!readTreeToFlatMap(commonDir, sha, rel, out)) return null; }
    else out.set(rel, { modeStr, mode: modeStr === "120000" ? 0o120000 : modeStr === "100755" ? 0o100755 : 0o100644, sha });
  }
  return out;
}

function readCommitTreeMap(commonDir, commitSha) {
  const obj = fastReadLooseObject(commonDir, commitSha);
  const m = obj?.type === "commit" ? obj.body.toString("utf8").match(/^tree ([0-9a-f]{40})$/m) : null;
  return m ? readTreeToFlatMap(commonDir, m[1]) : null;
}

function parseIgnoreRules(workTree) {
  const raw = (() => { try { return fs.readFileSync(path.join(workTree, ".gitignore"), "utf8"); } catch { return ""; } })();
  if (!raw.trim()) return [];
  return raw.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).map((pat) => {
    if (pat.includes("!") || pat.includes("**")) return null;
    const dirOnly = pat.endsWith("/");
    const clean = pat.replace(/^\/+|\/+$/g, "");
    const re = new RegExp(`^${clean.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]")}$`);
    return { dirOnly, anchored: pat.startsWith("/") || clean.includes("/"), re };
  });
}

function isIgnoredBySimpleRules(rel, isDir, rules) {
  if (!rules) return null;
  for (const r of rules) {
    if (!r) return null;
    if (r.dirOnly && !isDir) continue;
    if (r.anchored ? r.re.test(rel) : r.re.test(path.posix.basename(rel))) return true;
  }
  return false;
}

function stageEntryFromDisk(commonDir, workTree, map, rel) {
  const abs = path.join(workTree, rel);
  let st;
  try { st = fs.lstatSync(abs, { bigint: true }); } catch { map.delete(rel); return true; }
  if (st.isDirectory()) return false;
  const buf = st.isSymbolicLink() ? Buffer.from(fs.readlinkSync(abs), "utf8") : fs.readFileSync(abs);
  const sha = writeLooseObj(commonDir, "blob", buf);
  const mtimeSec = Number(st.mtimeNs / 1_000_000_000n);
  const mtimeNano = Number(st.mtimeNs % 1_000_000_000n);
  const ctimeSec = Number(st.ctimeNs / 1_000_000_000n);
  const ctimeNano = Number(st.ctimeNs % 1_000_000_000n);
  map.set(rel, { ctimeSec, ctimeNano, mtimeSec, mtimeNano, mode: st.isSymbolicLink() ? 0o120000 : 0o100644, size: buf.length, sha });
  return true;
}

function popPoolSlot(kind, dstPath) {
  for (let n = 0; n < 12; n++) {
    const slot = (poolStep + n * 29) & (POOL_SIZE - 1);
    try {
      fs.renameSync(path.join(POOL_DIR, `${kind}-${slot}`), dstPath);
      poolStep = (slot + 1) & (POOL_SIZE - 1);
      poolHits++;
      return true;
    } catch {}
  }
  poolMisses++;
  return false;
}

export function refillRepoPool(limit = POOL_SIZE) {
  const seed = ensureSharedInitPack();
  fs.mkdirSync(POOL_DIR, { recursive: true });
  const existing = new Set(fs.readdirSync(POOL_DIR));
  for (let i = 0; i < limit; i++) {
    const gn = `g-${i}`;
    if (!existing.has(gn)) {
      const g = path.join(POOL_DIR, gn);
      fs.mkdirSync(path.join(g, "refs", "heads"), { recursive: true });
      fs.symlinkSync(seed.objectsDir, path.join(g, "objects"), process.platform === "win32" ? "junction" : "dir");
      fs.writeFileSync(path.join(g, "HEAD"), "ref: refs/heads/main\n", "utf8");
    }
    const rn = `r-${i}`;
    if (!existing.has(rn)) {
      const r = path.join(POOL_DIR, rn);
      const g = path.join(r, ".git");
      fs.mkdirSync(path.join(g, "refs", "heads"), { recursive: true });
      fs.symlinkSync(seed.objectsDir, path.join(g, "objects"), process.platform === "win32" ? "junction" : "dir");
      fs.writeFileSync(path.join(g, "HEAD"), "ref: refs/heads/main\n", "utf8");
      const rp = path.join(r, "README.md");
      fs.writeFileSync(rp, "init\n", "utf8");
      const st = fs.statSync(rp, { bigint: true });
      writeIndexMap(g, new Map([["README.md", {
        ctimeSec: Number(st.ctimeNs / 1_000_000_000n), ctimeNano: Number(st.ctimeNs % 1_000_000_000n),
        mtimeSec: Number(st.mtimeNs / 1_000_000_000n), mtimeNano: Number(st.mtimeNs % 1_000_000_000n),
        mode: 0o100644, size: 5, sha: seed.blobSha,
      }]]));
      fs.writeFileSync(path.join(g, "refs", "heads", "main"), `${seed.commitSha}\n`, "utf8");
    }
  }
}

export function fastGitInit(repoDir, { branch = "main", autocrlf = false } = {}) {
  const g = path.join(repoDir, ".git");
  if (branch === "main" && !autocrlf && poolMisses < 16 && !fs.existsSync(g)) {
    fs.mkdirSync(repoDir, { recursive: true });
    if (popPoolSlot("g", g)) { clearRepoCaches({ keepRealpath: true }); return repoDir; }
  }
  fs.mkdirSync(path.join(g, "refs", "heads"), { recursive: true });
  const seed = ensureSharedInitPack();
  try { fs.symlinkSync(seed.objectsDir, path.join(g, "objects"), process.platform === "win32" ? "junction" : "dir"); }
  catch { fs.mkdirSync(path.join(g, "objects"), { recursive: true }); }
  fs.writeFileSync(path.join(g, "HEAD"), `ref: refs/heads/${branch}\n`, "utf8");
  if (autocrlf) {
    fs.writeFileSync(path.join(g, "config"), `[core]\n\trepositoryformatversion = 0\n\tfilemode = false\n\tbare = false\n\tlogallrefupdates = true\n\tautocrlf = true\n[user]\n\tname = zee\n\temail = zee@example.com\n`, "utf8");
  }
  clearRepoCaches({ keepRealpath: true });
  return repoDir;
}

export function fastGitStage(repoOrWtDir, addPaths = ["."]) {
  clearRepoCaches({ keepIndex: false });
  const loc = locateGitDirs(repoOrWtDir);
  if (!loc?.gitDir) return false;
  const rules = parseIgnoreRules(loc.workTree);
  if (rules.includes(null)) return false;
  const map = readIndexMap(loc.gitDir);

  const walkDir = (absDir, relPrefix) => {
    for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (ent.name === ".git") continue;
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      const ign = isIgnoredBySimpleRules(rel, ent.isDirectory(), rules);
      if (ign === null) return false;
      if (ign && !map.has(rel)) continue;
      const abs = path.join(absDir, ent.name);
      if (ent.isDirectory() && !ent.isSymbolicLink()) { if (!walkDir(abs, rel)) return false; }
      else stageEntryFromDisk(loc.commonDir, loc.workTree, map, rel);
    }
    return true;
  };

  for (const raw of addPaths) {
    const clean = String(raw || ".").replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
    if (!clean || clean === ".") {
      for (const k of [...map.keys()]) if (!fs.existsSync(path.join(loc.workTree, k))) map.delete(k);
      if (!walkDir(loc.workTree, "")) return false;
    } else {
      const abs = path.join(loc.workTree, clean);
      let st = null;
      try { st = fs.lstatSync(abs); } catch {}
      if (st?.isDirectory() && !st.isSymbolicLink()) {
        for (const k of [...map.keys()]) if (k.startsWith(`${clean}/`) && !fs.existsSync(path.join(loc.workTree, k))) map.delete(k);
        if (!walkDir(abs, clean)) return false;
      } else stageEntryFromDisk(loc.commonDir, loc.workTree, map, clean);
    }
  }
  writeIndexMap(loc.gitDir, map);
  clearRepoCaches({ keepRealpath: true });
  return true;
}

let commitSeq = 0;
export function fastGitCommit(repoOrWtDir, { files = null, addPaths = null, message = "init" } = {}) {
  if (files && typeof files === "object") {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(repoOrWtDir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, "utf8");
    }
    addPaths ??= Object.keys(files);
  }
  if (addPaths && !fastGitStage(repoOrWtDir, addPaths)) return null;
  clearRepoCaches({ keepRealpath: true });
  const loc = locateGitDirs(repoOrWtDir);
  if (!loc?.gitDir) return null;
  const map = readIndexMap(loc.gitDir);
  const treeSha = buildTreeFromMap(loc.commonDir, map);
  const parentSha = fastResolveRef(loc.gitDir, loc.commonDir, "HEAD");
  if (parentSha === null) return null;
  const sec = 1700000000 + (++commitSeq);
  const commitBody = `tree ${treeSha}\n${parentSha ? `parent ${parentSha}\n` : ""}author zee <zee@example.com> ${sec} +0000\ncommitter zee <zee@example.com> ${sec} +0000\n\n${message}\n`;
  const commitSha = writeLooseObj(loc.commonDir, "commit", Buffer.from(commitBody, "utf8"));
  const headRaw = fs.readFileSync(path.join(loc.gitDir, "HEAD"), "utf8").trim();
  const targetFile = headRaw.startsWith("ref:") ? path.join(loc.commonDir, headRaw.slice(4).trim()) : path.join(loc.gitDir, "HEAD");
  try { fs.writeFileSync(targetFile, `${commitSha}\n`, "utf8"); }
  catch { fs.mkdirSync(path.dirname(targetFile), { recursive: true }); fs.writeFileSync(targetFile, `${commitSha}\n`, "utf8"); }
  clearRepoCaches({ keepRealpath: true });
  return commitSha;
}

let sharedInitSeed = null;
function encodePackEntryHeader(typeNum, size) {
  const out = [];
  let b = ((typeNum & 7) << 4) | (size & 0x0f);
  let rem = Math.floor(size / 16);
  while (rem > 0) { out.push(b | 0x80); b = rem & 0x7f; rem = Math.floor(rem / 128); }
  out.push(b);
  return Buffer.from(out);
}
function ensureSharedInitPack() {
  if (sharedInitSeed) return sharedInitSeed;
  const objectsDir = path.join(os.tmpdir(), "zee-shared-gitobjects-v1");
  const packDir = path.join(objectsDir, "pack");
  const blobBody = Buffer.from("init\n", "utf8");
  const hashObj = (type, body) => crypto.createHash("sha1").update(`${type} ${body.length}\0`).update(body).digest("hex");
  const blobSha = hashObj("blob", blobBody);
  const treeBody = Buffer.concat([Buffer.from("100644 README.md\0", "utf8"), Buffer.from(blobSha, "hex")]);
  const treeSha = hashObj("tree", treeBody);
  const commitBody = Buffer.from(`tree ${treeSha}\nauthor zee <zee@example.com> 1700000000 +0000\ncommitter zee <zee@example.com> 1700000000 +0000\n\ninit\n`, "utf8");
  const commitSha = hashObj("commit", commitBody);
  const idxFile = path.join(packDir, "pack-init.idx");
  const packFile = path.join(packDir, "pack-init.pack");
  const looseCommit = path.join(objectsDir, commitSha.slice(0, 2), commitSha.slice(2));
  if (!fs.existsSync(looseCommit)) {
    fs.mkdirSync(packDir, { recursive: true });
    for (let h = 0; h < 256; h++) fs.mkdirSync(path.join(objectsDir, h.toString(16).padStart(2, "0")), { recursive: true });
    for (const [t, b, s] of [["blob", blobBody, blobSha], ["tree", treeBody, treeSha], ["commit", commitBody, commitSha]]) {
      const lp = path.join(objectsDir, s.slice(0, 2), s.slice(2));
      if (!fs.existsSync(lp)) {
        const tmp = `${lp}.${process.pid}.${threadId}`;
        fs.writeFileSync(tmp, zlib.deflateSync(Buffer.concat([Buffer.from(`${t} ${b.length}\0`, "utf8"), b]), { level: 1 }));
        try { fs.renameSync(tmp, lp); } catch { try { fs.unlinkSync(tmp); } catch {} }
      }
    }
  }
  if (!fs.existsSync(idxFile) || !fs.existsSync(packFile)) {
    fs.mkdirSync(packDir, { recursive: true });
    const objs = [
      { sha: blobSha, typeNum: 3, body: blobBody },
      { sha: treeSha, typeNum: 2, body: treeBody },
      { sha: commitSha, typeNum: 1, body: commitBody },
    ];
    const packHdr = Buffer.alloc(12);
    packHdr.write("PACK", 0, "ascii"); packHdr.writeUInt32BE(2, 4); packHdr.writeUInt32BE(objs.length, 8);
    const packChunks = [packHdr];
    let offset = 12;
    for (const o of objs) {
      o.offset = offset;
      const entryBuf = Buffer.concat([encodePackEntryHeader(o.typeNum, o.body.length), zlib.deflateSync(o.body, { level: 1 })]);
      o.crc = zlib.crc32 ? zlib.crc32(entryBuf) >>> 0 : 0;
      packChunks.push(entryBuf);
      offset += entryBuf.length;
    }
    const packData = Buffer.concat(packChunks);
    const packSha = crypto.createHash("sha1").update(packData).digest();
    const packTmp = `${packFile}.${process.pid}.${threadId}`;
    fs.writeFileSync(packTmp, Buffer.concat([packData, packSha]));
    try { fs.renameSync(packTmp, packFile); } catch { try { fs.unlinkSync(packTmp); } catch {} }

    const sorted = [...objs].sort((a, b) => (a.sha < b.sha ? -1 : 1));
    const idxHdr = Buffer.from([0xff, 0x74, 0x4f, 0x63, 0, 0, 0, 2]);
    const fanout = Buffer.alloc(1024);
    let count = 0;
    for (let fb = 0; fb < 256; fb++) {
      while (count < sorted.length && parseInt(sorted[count].sha.slice(0, 2), 16) <= fb) count++;
      fanout.writeUInt32BE(count, fb * 4);
    }
    const shas = Buffer.concat(sorted.map((o) => Buffer.from(o.sha, "hex")));
    const crcs = Buffer.alloc(sorted.length * 4);
    const offs = Buffer.alloc(sorted.length * 4);
    sorted.forEach((o, i) => { crcs.writeUInt32BE(o.crc, i * 4); offs.writeUInt32BE(o.offset, i * 4); });
    const idxBody = Buffer.concat([idxHdr, fanout, shas, crcs, offs, packSha]);
    const idxSha = crypto.createHash("sha1").update(idxBody).digest();
    const idxTmp = `${idxFile}.${process.pid}.${threadId}`;
    fs.writeFileSync(idxTmp, Buffer.concat([idxBody, idxSha]));
    try { fs.renameSync(idxTmp, idxFile); } catch { try { fs.unlinkSync(idxTmp); } catch {} }
  }
  sharedInitSeed = { objectsDir, packDir, blobSha, commitSha };
  return sharedInitSeed;
}

export function initFastGitRepo(prefix = "zee-tool-repo-", files = { "README.md": "init\n" }, opts = {}) {
  const keys = files && typeof files === "object" ? Object.keys(files) : [];
  const isDefaultMain = keys.length === 1 && keys[0] === "README.md" && files["README.md"] === "init\n" && !opts?.autocrlf && (!opts?.branch || opts.branch === "main");
  if (isDefaultMain && poolMisses < 16) {
    const dst = allocWorkPath(prefix);
    if (popPoolSlot("r", dst)) { clearRepoCaches({ keepRealpath: true }); return dst; }
  }
  const repo = fastMkdtemp(prefix);
  fastGitInit(repo, opts);
  if (keys.length === 1 && keys[0] === "README.md" && files["README.md"] === "init\n" && !opts?.autocrlf) {
    const seed = ensureSharedInitPack();
    const g = path.join(repo, ".git");
    const branch = opts?.branch || "main";
    const readmePath = path.join(repo, "README.md");
    fs.writeFileSync(readmePath, "init\n", "utf8");
    const st = fs.statSync(readmePath, { bigint: true });
    writeIndexMap(g, new Map([["README.md", {
      ctimeSec: Number(st.ctimeNs / 1_000_000_000n), ctimeNano: Number(st.ctimeNs % 1_000_000_000n),
      mtimeSec: Number(st.mtimeNs / 1_000_000_000n), mtimeNano: Number(st.mtimeNs % 1_000_000_000n),
      mode: 0o100644, size: 5, sha: seed.blobSha,
    }]]));
    const refFile = path.join(g, "refs", "heads", branch);
    fs.writeFileSync(refFile, `${seed.commitSha}\n`, "utf8");
    clearRepoCaches({ keepRealpath: true });
    return repo;
  }
  if (files) fastGitCommit(repo, { files, message: "init" });
  return repo;
}

function checkoutCommitIntoDir(commonDir, gitDir, targetDir, commitSha) {
  const flat = readCommitTreeMap(commonDir, commitSha);
  if (!flat) return false;
  fs.mkdirSync(targetDir, { recursive: true });
  const idxMap = new Map();
  for (const [rel, info] of flat.entries()) {
    const obj = fastReadLooseObject(commonDir, info.sha);
    if (!obj || obj.type !== "blob") return false;
    const dst = path.join(targetDir, rel);
    if (rel.includes("/")) fs.mkdirSync(path.dirname(dst), { recursive: true });
    if (info.modeStr === "120000") fs.symlinkSync(obj.body.toString("utf8"), dst);
    else fs.writeFileSync(dst, obj.body);
    const st = fs.lstatSync(dst, { bigint: true });
    idxMap.set(rel, {
      ctimeSec: Number(st.ctimeNs / 1_000_000_000n), ctimeNano: Number(st.ctimeNs % 1_000_000_000n),
      mtimeSec: Number(st.mtimeNs / 1_000_000_000n), mtimeNano: Number(st.mtimeNs % 1_000_000_000n),
      mode: info.mode, size: obj.body.length, sha: info.sha,
    });
  }
  writeIndexMap(gitDir, idxMap);
  return true;
}

export function fastGitWorktreeAdd(repoDir, wtPath, { branch = "", createBranch = false, detach = false, baseRef = "HEAD" } = {}) {
  clearRepoCaches({ keepRealpath: true });
  const loc = locateGitDirs(repoDir);
  if (!loc?.commonDir) return false;
  const refToResolve = !createBranch && branch && !detach ? branch : baseRef || "HEAD";
  const sha = fastResolveRef(loc.gitDir, loc.commonDir, refToResolve);
  if (!sha || sha.length !== 40) return false;
  const absWt = path.resolve(repoDir, wtPath);
  if (createBranch && branch) {
    const brFile = path.join(loc.commonDir, "refs", "heads", branch);
    if (branch.includes("/")) fs.mkdirSync(path.dirname(brFile), { recursive: true });
    fs.writeFileSync(brFile, `${sha}\n`, "utf8");
  }
  const baseName = path.basename(absWt).replace(/[^a-zA-Z0-9._-]/g, "-") || "wt";
  let adminName = baseName;
  for (let n = 1; fs.existsSync(path.join(loc.commonDir, "worktrees", adminName)); n++) adminName = `${baseName}-${n}`;
  const adminDir = path.join(loc.commonDir, "worktrees", adminName);
  fs.mkdirSync(adminDir, { recursive: true });
  fs.mkdirSync(absWt, { recursive: true });
  fs.writeFileSync(path.join(adminDir, "gitdir"), `${path.join(absWt, ".git").replace(/\\/g, "/")}\n`, "utf8");
  fs.writeFileSync(path.join(adminDir, "commondir"), "../..\n", "utf8");
  fs.writeFileSync(path.join(adminDir, "HEAD"), detach || !branch ? `${sha}\n` : `ref: refs/heads/${branch}\n`, "utf8");
  fs.writeFileSync(path.join(absWt, ".git"), `gitdir: ${adminDir.replace(/\\/g, "/")}\n`, "utf8");
  if (!checkoutCommitIntoDir(loc.commonDir, adminDir, absWt, sha)) return false;
  clearRepoCaches({ keepRealpath: true });
  return true;
}

export function fastGitWorktreeRemove(repoDir, wtPath) {
  const absWt = path.resolve(repoDir, wtPath);
  const loc = locateGitDirs(absWt);
  if (loc?.gitDir && loc.commonDir && loc.gitDir !== loc.commonDir) fastRmDir(loc.gitDir, { forceMove: true });
  try {
    const nm = path.join(absWt, "node_modules");
    if (fs.lstatSync(nm).isSymbolicLink()) try { fs.unlinkSync(nm); } catch { fs.rmdirSync(nm); }
  } catch {}
  fastRmDir(absWt, { forceMove: true });
  clearRepoCaches({ keepRealpath: true });
}

export function fastGitExec(cmd, rawArgs = [], opts = {}) {
  if (cmd !== "git") return realExecFileSync(cmd, rawArgs, opts);
  const args = [...rawArgs];
  let cwd = opts?.cwd ? path.resolve(opts.cwd) : process.cwd();
  while (args[0] === "-C" && args.length >= 2) { cwd = path.resolve(cwd, args[1]); args.splice(0, 2); }
  const sub = args[0];

  if (sub === "init") {
    const bIdx = args.indexOf("-b");
    const branch = bIdx >= 0 && args[bIdx + 1] ? args[bIdx + 1] : "main";
    fastGitInit(cwd, { branch });
    return opts?.encoding ? "" : Buffer.alloc(0);
  }
  if (sub === "config" && args.length === 3 && !args[1].startsWith("-") && !/[\r\n]/.test(args[2])) {
    if (args[1] === "user.email" || args[1] === "user.name") return opts?.encoding ? "" : Buffer.alloc(0);
    const loc = locateGitDirs(cwd);
    if (loc?.commonDir) {
      const cfgFile = path.join(loc.commonDir, "config");
      const dot = args[1].indexOf(".");
      if (dot > 0) {
        const [secRaw, key] = [args[1].slice(0, dot), args[1].slice(dot + 1)];
        const lastDot = args[1].lastIndexOf(".");
        const hdr = lastDot > dot ? `[${secRaw} "${args[1].slice(dot + 1, lastDot)}"]` : `[${secRaw}]`;
        const leafKey = lastDot > dot ? args[1].slice(lastDot + 1) : key;
        const val = args[2].replace(/\\/g, "\\\\").replace(/"/g, '\\"');
        fs.appendFileSync(cfgFile, `${hdr}\n\t${leafKey} = ${val}\n`, "utf8");
        clearRepoCaches({ keepRealpath: true });
        return opts?.encoding ? "" : Buffer.alloc(0);
      }
    }
  }
  if (sub === "ls-tree" && args.join(" ") === "ls-tree -r --name-only HEAD") {
    const loc = locateGitDirs(cwd);
    const sha = loc?.commonDir ? fastResolveRef(loc.gitDir, loc.commonDir, "HEAD") : "";
    const map = sha ? readCommitTreeMap(loc.commonDir, sha) : null;
    if (map) {
      const out = [...map.keys()].sort().map((k) => `${k}\n`).join("");
      return opts?.encoding ? out : Buffer.from(out, "utf8");
    }
  }
  if (sub === "diff" && args.join(" ") === "diff --cached --name-only") {
    const loc = locateGitDirs(cwd);
    if (loc?.gitDir) {
      const sha = fastResolveRef(loc.gitDir, loc.commonDir, "HEAD");
      const headMap = sha ? readCommitTreeMap(loc.commonDir, sha) : new Map();
      if (headMap) {
        const idxMap = readIndexMap(loc.gitDir);
        const changed = [...new Set([...headMap.keys(), ...idxMap.keys()])].sort().filter((k) => headMap.get(k)?.sha !== idxMap.get(k)?.sha);
        const out = changed.map((k) => `${k}\n`).join("");
        return opts?.encoding ? out : Buffer.from(out, "utf8");
      }
    }
  }
  if (sub === "add" && args.length >= 2 && !args.slice(1).some((a) => a.startsWith("-"))) {
    if (fastGitStage(cwd, args.slice(1))) return opts?.encoding ? "" : Buffer.alloc(0);
  }
  if (sub === "commit") {
    let msg = "";
    for (let i = 1; i < args.length; i++) {
      if ((args[i] === "-m" || args[i] === "-qm" || args[i] === "-am") && args[i + 1]) {
        if (args[i] === "-am" && !fastGitStage(cwd, ["."])) msg = "";
        else msg = args[++i];
      } else if (args[i] !== "-q") { msg = ""; break; }
    }
    if (msg) {
      const sha = fastGitCommit(cwd, { message: msg });
      if (sha) return opts?.encoding ? "" : Buffer.alloc(0);
    }
  }
  if (sub === "branch") {
    const loc = locateGitDirs(cwd);
    if (loc?.commonDir) {
      if (args[1] === "-M" && args[2] && args.length === 3) {
        const headSha = fastResolveRef(loc.gitDir, loc.commonDir, "HEAD");
        const headRaw = fs.readFileSync(path.join(loc.gitDir, "HEAD"), "utf8").trim();
        if (headRaw.startsWith("ref: refs/heads/")) try { fs.unlinkSync(path.join(loc.commonDir, headRaw.slice(4).trim())); } catch {}
        const dst = path.join(loc.commonDir, "refs", "heads", args[2]);
        if (args[2].includes("/")) fs.mkdirSync(path.dirname(dst), { recursive: true });
        if (headSha) fs.writeFileSync(dst, `${headSha}\n`, "utf8");
        fs.writeFileSync(path.join(loc.gitDir, "HEAD"), `ref: refs/heads/${args[2]}\n`, "utf8");
        clearRepoCaches({ keepRealpath: true });
        return opts?.encoding ? "" : Buffer.alloc(0);
      }
      if (args.length === 2 && !args[1].startsWith("-")) {
        const sha = fastResolveRef(loc.gitDir, loc.commonDir, "HEAD");
        if (sha && sha.length === 40) {
          const dst = path.join(loc.commonDir, "refs", "heads", args[1]);
          if (args[1].includes("/")) fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.writeFileSync(dst, `${sha}\n`, "utf8");
          clearRepoCaches({ keepRealpath: true });
          return opts?.encoding ? "" : Buffer.alloc(0);
        }
      }
    }
  }
  if (sub === "checkout") {
    const clean = args.slice(1).filter((a) => a !== "-q");
    if (clean[0] === "-b" && clean[1] && clean.length === 2) {
      const loc = locateGitDirs(cwd);
      const sha = loc?.commonDir ? fastResolveRef(loc.gitDir, loc.commonDir, "HEAD") : "";
      if (sha && sha.length === 40) {
        const dst = path.join(loc.commonDir, "refs", "heads", clean[1]);
        if (clean[1].includes("/")) fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.writeFileSync(dst, `${sha}\n`, "utf8");
        fs.writeFileSync(path.join(loc.gitDir, "HEAD"), `ref: refs/heads/${clean[1]}\n`, "utf8");
        clearRepoCaches({ keepRealpath: true });
        return opts?.encoding ? "" : Buffer.alloc(0);
      }
    }
  }
  if (sub === "rev-parse") {
    const clean = args.slice(1).filter((a) => a !== "--verify" && a !== "--quiet");
    if ((clean.length === 1 && clean[0] === "HEAD") || (clean.length === 2 && clean[0] === "--short" && clean[1] === "HEAD")) {
      const loc = locateGitDirs(cwd);
      const sha = loc?.gitDir ? fastResolveRef(loc.gitDir, loc.commonDir, "HEAD") : null;
      if (sha && sha.length === 40) {
        const out = `${clean[0] === "--short" ? sha.slice(0, 7) : sha}\n`;
        return opts?.encoding ? out : Buffer.from(out, "utf8");
      }
    }
  }
  if (sub === "reset") {
    const clean = args.slice(1).filter((a) => a !== "-q");
    if (clean[0] === "--hard" && clean[1] && clean.length === 2) {
      const loc = locateGitDirs(cwd);
      const sha = loc?.commonDir ? fastResolveRef(loc.gitDir, loc.commonDir, clean[1]) : "";
      if (sha && sha.length === 40 && checkoutCommitIntoDir(loc.commonDir, loc.gitDir, loc.workTree, sha)) {
        const headRaw = fs.readFileSync(path.join(loc.gitDir, "HEAD"), "utf8").trim();
        const targetFile = headRaw.startsWith("ref:") ? path.join(loc.commonDir, headRaw.slice(4).trim()) : path.join(loc.gitDir, "HEAD");
        fs.writeFileSync(targetFile, `${sha}\n`, "utf8");
        clearRepoCaches({ keepRealpath: true });
        return opts?.encoding ? "" : Buffer.alloc(0);
      }
    }
  }
  if (sub === "merge") {
    const clean = args.slice(1).filter((a) => a !== "-q");
    const ga = (() => { try { return fs.readFileSync(path.join(cwd, ".gitattributes"), "utf8"); } catch { return ""; } })();
    if (clean[0] === "--squash" && clean[1] && clean.length === 2 && !/(?:^|\s)(?:-?text|eol|crlf|filter)\b/i.test(ga)) {
      const loc = locateGitDirs(cwd);
      const headSha = loc?.commonDir ? fastResolveRef(loc.gitDir, loc.commonDir, "HEAD") : "";
      const brSha = loc?.commonDir ? fastResolveRef(loc.gitDir, loc.commonDir, clean[1]) : "";
      const mbSha = headSha && brSha ? fastMergeBase(loc.commonDir, headSha, brSha) : "";
      if (headSha && brSha && mbSha) {
        const [mbTree, hdTree, brTree] = [readCommitTreeMap(loc.commonDir, mbSha), readCommitTreeMap(loc.commonDir, headSha), readCommitTreeMap(loc.commonDir, brSha)];
        if (mbTree && hdTree && brTree) {
          let conflict = false;
          const touched = [];
          for (const k of new Set([...mbTree.keys(), ...brTree.keys()])) {
            const [m, h, b] = [mbTree.get(k), hdTree.get(k), brTree.get(k)];
            if (m?.sha === b?.sha && m?.modeStr === b?.modeStr) continue;
            if (h?.sha !== m?.sha || h?.modeStr !== m?.modeStr) { conflict = true; break; }
            touched.push([k, b]);
          }
          if (!conflict) {
            const idxMap = readIndexMap(loc.gitDir);
            for (const [rel, info] of touched) {
              const dst = path.join(loc.workTree, rel);
              if (!info) { fs.rmSync(dst, { force: true }); idxMap.delete(rel); continue; }
              const obj = fastReadLooseObject(loc.commonDir, info.sha);
              if (!obj) { conflict = true; break; }
              fs.mkdirSync(path.dirname(dst), { recursive: true });
              fs.writeFileSync(dst, obj.body);
              const st = fs.statSync(dst, { bigint: true });
              idxMap.set(rel, {
                ctimeSec: Number(st.ctimeNs / 1_000_000_000n), ctimeNano: Number(st.ctimeNs % 1_000_000_000n),
                mtimeSec: Number(st.mtimeNs / 1_000_000_000n), mtimeNano: Number(st.mtimeNs % 1_000_000_000n),
                mode: info.mode || 0o100644, size: obj.body.length, sha: info.sha,
              });
            }
            if (!conflict) { writeIndexMap(loc.gitDir, idxMap); clearRepoCaches(); return opts?.encoding ? "" : Buffer.alloc(0); }
          }
        }
      }
    }
  }
  if (sub === "worktree") {
    if (args[1] === "list" && args[2] === "--porcelain" && args.length === 3) {
      const wts = listWorktreesFast(cwd);
      if (wts) {
        const out = wts.map((w) => [`worktree ${w.rawWtPath.replace(/\\/g, "/")}`, ...(w.head ? [`HEAD ${w.head}`] : []), w.branchRef ? `branch ${w.branchRef}` : "detached"].join("\n")).join("\n\n") + "\n\n";
        return opts?.encoding ? out : Buffer.from(out, "utf8");
      }
    }
    if (args[1] === "prune") {
      const loc = locateGitDirs(cwd);
      if (loc?.commonDir) {
        const wtsDir = path.join(loc.commonDir, "worktrees");
        try {
          for (const name of fs.readdirSync(wtsDir)) {
            const gd = path.join(wtsDir, name, "gitdir");
            try { const p = fs.readFileSync(gd, "utf8").trim(); if (p && !fs.existsSync(p)) fs.rmSync(path.join(wtsDir, name), { recursive: true, force: true }); } catch {}
          }
        } catch {}
        clearRepoCaches();
        return opts?.encoding ? "" : Buffer.alloc(0);
      }
    }
    if (args[1] === "remove") {
      const target = args.slice(2).find((a) => !a.startsWith("-"));
      if (target) { fastGitWorktreeRemove(cwd, target); return opts?.encoding ? "" : Buffer.alloc(0); }
    }
    if (args[1] === "add") {
      let [branch, createBranch, detach] = ["", false, false];
      const pos = [];
      for (let i = 2; i < args.length; i++) {
        const a = args[i];
        if (a === "-q") continue;
        if (a === "--detach") detach = true;
        else if ((a === "-b" || a === "-qb") && args[i + 1]) { createBranch = true; branch = args[++i]; }
        else if (!a.startsWith("-")) pos.push(a);
        else { pos.length = 0; break; }
      }
      if (pos.length >= 1) {
        const wtPath = pos[0];
        const baseRef = createBranch || detach ? (pos[1] || "HEAD") : "HEAD";
        if (!createBranch && !detach && pos[1]) branch = pos[1];
        if (fastGitWorktreeAdd(cwd, wtPath, { branch, createBranch, detach, baseRef })) return opts?.encoding ? "" : Buffer.alloc(0);
      }
    }
  }
  return realExecFileSync(cmd, rawArgs, opts);
}

export function findDeadPid() {
  for (let cand = 543210; cand < 544000; cand += 7) {
    try { process.kill(cand, 0); } catch (e) { if (e?.code === "ESRCH") return cand; }
  }
  return 999999;
}

class FakeExit extends Error { constructor(code) { super(`exit ${code}`); this.code = code; } }

const fakePiFileCache = new Map();
const fakePiFnCache = new Map();

function loadCompiledFakePi(scriptPath) {
  let st;
  try { st = fs.statSync(scriptPath, { bigint: true }); } catch { return null; }
  const hit = fakePiFileCache.get(scriptPath);
  if (hit && hit.mtimeNs === st.mtimeNs && hit.size === st.size) return hit.fn;
  const stripped = fs.readFileSync(scriptPath, "utf8").replace(/^\s*import\s+[^\n;]+;\s*$/gm, "");
  let fn = fakePiFnCache.get(stripped);
  if (!fn) {
    fn = new AsyncFunction("fs", "path", "execFileSync", "process", "console", "setTimeout", "clearTimeout", stripped);
    fakePiFnCache.set(stripped, fn);
  }
  fakePiFileCache.set(scriptPath, { mtimeNs: st.mtimeNs, size: st.size, fn });
  return fn;
}

export function createInProcessFakePiSpawner() {
  return function fastSpawn(command, args = [], opts = {}) {
    const scriptPath = command === process.execPath && args[0] && /\bfake-pi\.mjs$/i.test(args[0]) ? args[0] : "";
    const compiledFn = scriptPath ? loadCompiledFakePi(scriptPath) : null;
    if (!compiledFn) return realSpawn(command, args, opts);

    const proc = new EventEmitter();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.pid = 0;
    proc.exitCode = null;
    proc.signalCode = null;
    let finished = false;
    const timers = new Set();

    const finishProc = (code, sig = null) => {
      if (finished) return;
      finished = true;
      for (const h of timers) { if (h.imm) clearImmediate(h.id); else clearTimeout(h.id); }
      timers.clear();
      proc.exitCode = code;
      proc.signalCode = sig;
      queueMicrotask(() => {
        proc.stdout.end();
        proc.stderr.end();
        proc.emit("exit", code, sig);
        proc.emit("close", code, sig);
      });
    };
    proc.kill = (sig = "SIGTERM") => { finishProc(null, typeof sig === "string" ? sig : "SIGTERM"); return true; };

    const childCwd = opts.cwd ? path.resolve(opts.cwd) : process.cwd();
    const childEnv = { ...(opts.env || process.env) };
    const fakeSetTimeout = (fn, ms = 0, ...rest) => {
      if (finished) return 0;
      const runCb = () => {
        timers.delete(entry);
        if (finished) return;
        try { fn(...rest); } catch (e) { if (e instanceof FakeExit) finishProc(e.code, null); else finishProc(1, null); }
      };
      const entry = { imm: ms < 1000, id: null };
      if (ms < 1000) {
        let hops = ms === 160 ? 4 : ms >= 100 ? 2 : 1;
        const step = () => { if (finished || !timers.has(entry)) return; if (--hops <= 0) runCb(); else entry.id = setImmediate(step); };
        entry.id = setImmediate(step);
      } else {
        entry.id = setTimeout(runCb, ms);
        entry.id.unref?.();
      }
      timers.add(entry);
      return entry;
    };
    const fakeClearTimeout = (entry) => {
      if (entry && timers.delete(entry)) { if (entry.imm) clearImmediate(entry.id); else clearTimeout(entry.id); }
    };
    const fakeProcess = {
      argv: [command, ...args],
      env: childEnv,
      pid: 700000 + Math.floor(Math.random() * 90000),
      cwd: () => childCwd,
      stdout: { write: (s) => { if (!finished) proc.stdout.write(String(s)); return true; } },
      stderr: { write: (s) => { if (!finished) proc.stderr.write(String(s)); return true; } },
      exit: (code = 0) => { throw new FakeExit(Number(code) || 0); },
      on: () => fakeProcess,
    };
    const fakeConsole = {
      log: (...xs) => fakeProcess.stdout.write(`${xs.join(" ")}\n`),
      error: (...xs) => fakeProcess.stderr.write(`${xs.join(" ")}\n`),
    };
    const childExecFileSync = (c, a, o = {}) => fastGitExec(c, a, { cwd: childCwd, ...o });

    queueMicrotask(async () => {
      if (finished) return;
      try {
        await compiledFn(fs, path, childExecFileSync, fakeProcess, fakeConsole, fakeSetTimeout, fakeClearTimeout);
        if (!finished && timers.size === 0) finishProc(0, null);
      } catch (e) {
        if (e instanceof FakeExit) finishProc(e.code, null);
        else { fakeProcess.stderr.write(`${e?.stack || e}\n`); finishProc(1, null); }
      }
    });
    return proc;
  };
}

export async function ensureShared2100SrcFixture() {
  const sharedDir = path.join(os.tmpdir(), "zee-shared-2100src-v1");
  const marker = path.join(sharedDir, "d2099", "a.ts");
  if (fs.existsSync(marker)) return sharedDir;
  fs.mkdirSync(sharedDir, { recursive: true });
  await fs.promises.writeFile(path.join(sharedDir, "a.ts"), "x", "utf8");
  const batchSize = 300;
  for (let base = 0; base < 2100; base += batchSize) {
    const end = Math.min(2100, base + batchSize);
    await Promise.all(Array.from({ length: end - base }, async (_, k) => {
      const d = path.join(sharedDir, `d${base + k}`);
      await fs.promises.mkdir(d, { recursive: true });
      await fs.promises.writeFile(path.join(d, "a.ts"), "x", "utf8");
    }));
  }
  return sharedDir;
}

export function withTempEnv(overrides, fn) {
  const prev = new Map();
  for (const [k, v] of Object.entries(overrides || {})) {
    prev.set(k, process.env[k]);
    if (v === undefined || v === null) delete process.env[k];
    else process.env[k] = String(v);
  }
  clearRepoCaches({ keepIndex: true, keepRealpath: true });
  clearProjectConfigCache();
  const restore = () => {
    for (const [k, v] of prev.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  try {
    const res = fn();
    if (res && typeof res.then === "function") return res.finally(restore);
    restore();
    return res;
  } catch (e) { restore(); throw e; }
}

export function ensureSharedLru129Fixture() {
  const lruDir = path.join(os.tmpdir(), "zee-shared-lru129-v1");
  if (!fs.existsSync(path.join(lruDir, "128.json"))) {
    fs.mkdirSync(lruDir, { recursive: true });
    for (let i = 0; i < 129; i++) fs.writeFileSync(path.join(lruDir, `${i}.json`), `{"i":${i}}`, "utf8");
  }
  return Array.from({ length: 129 }, (_, i) => path.join(lruDir, `${i}.json`));
}

export function createShardedTestRegistrar(fileUrl, { workers = 0, mainMatch = null, soloMatch = null } = {}) {
  const flatSpec = !isMainThread && typeof workerData?.zeeFlatShard === "number" && workerData?.zeeFlatFile === fileUrl
    ? { shard: workerData.zeeFlatShard, total: workerData.zeeFlatTotal, onMain: false }
    : isMainThread && globalThis.__zeeFlatMain?.file === fileUrl
      ? { shard: 0, total: globalThis.__zeeFlatMain.total, onMain: true, done: globalThis.__zeeFlatMain.resolve }
      : null;
  const isShardChild = !isMainThread && typeof workerData?.zeeShard === "number" && workerData?.zeeShardFile === fileUrl;
  const [entries, beforeFns, afterFns] = [[], [], []];

  if (flatSpec) {
    if (!flatSpec.onMain) {
      const origEmit = process.emitWarning;
      process.emitWarning = (w, ...r) => (r[0] === "ExperimentalWarning" || w?.name === "ExperimentalWarning" ? undefined : origEmit.call(process, w, ...r));
    }
    let scheduled = false;
    const reg = (name, fn) => {
      entries.push({ idx: entries.length, name, fn });
      if (!scheduled) {
        scheduled = true;
        queueMicrotask(async () => {
          const failures = [];
          try {
            const K = Math.max(1, flatSpec.total || 1);
            const buckets = Array.from({ length: K }, () => []);
            const mainPinned = mainMatch ? entries.filter((e) => mainMatch(e.name)) : [];
            if (soloMatch) mainPinned.sort((a, b) => Number(Boolean(soloMatch(b.name))) - Number(Boolean(soloMatch(a.name))));
            const pinnedSet = new Set(mainPinned.map((e) => e.idx));
            for (const e of mainPinned) buckets[0].push(e.idx);
            let curB = mainPinned.length > 0 && K > 1 ? 1 : 0;
            const extraSolos = soloMatch ? entries.filter((e) => !pinnedSet.has(e.idx) && soloMatch(e.name)) : [];
            for (const e of extraSolos) {
              if (curB < K - 1) { pinnedSet.add(e.idx); buckets[curB++].push(e.idx); }
            }
            const span = Math.max(1, K - curB);
            let rr = 0;
            for (const e of entries) {
              if (!pinnedSet.has(e.idx)) buckets[curB + (rr++ % span)].push(e.idx);
            }
            const assigned = buckets[flatSpec.shard] || [];
            for (const b of beforeFns) await b();
            const runIdx = async (idx) => {
              try { await entries[idx].fn(); }
              catch (e) { failures.push(`${entries[idx].name}: ${e?.message || e}`); }
            };
            if (flatSpec.onMain && assigned.length > 1 && soloMatch?.(entries[assigned[0]].name)) {
              const pSolo = runIdx(assigned[0]);
              await new Promise((r) => setTimeout(r, 25));
              for (let i = 1; i < assigned.length; i++) await runIdx(assigned[i]);
              await pSolo;
            } else {
              for (const idx of assigned) await runIdx(idx);
            }
            for (const a of afterFns) await a();
          } catch (e) {
            failures.push(`${path.basename(fileUrl)}: ${e?.message || e}`);
          }
          flushAppendPool();
          if (flatSpec.onMain) flatSpec.done(failures);
          else { parentPort.postMessage(failures); process.exit(0); }
        });
      }
    };
    reg.before = (fn) => { beforeFns.push(fn); };
    reg.after = (fn) => { afterFns.push(fn); };
    reg.isShardChild = !flatSpec.onMain;
    return reg;
  }

  if (workers <= 0 && !isShardChild) {
    const reg = (name, fn) => nodeTest(name, fn);
    reg.before = (fn) => nodeTest.before(fn);
    reg.after = (fn) => nodeTest.after(fn);
    reg.isShardChild = false;
    return reg;
  }

  if (isShardChild) {
    const origEmit = process.emitWarning;
    process.emitWarning = (w, ...r) => (r[0] === "ExperimentalWarning" || w?.name === "ExperimentalWarning" ? undefined : origEmit.call(process, w, ...r));
    let scheduled = false;
    const reg = (name, fn) => {
      entries.push({ idx: entries.length, name, fn });
      if (!scheduled) {
        scheduled = true;
        queueMicrotask(async () => {
          try {
            for (const b of beforeFns) await b();
            for (const idx of workerData.zeeAssigned || []) {
              try {
                await entries[idx].fn();
                parentPort.postMessage({ idx, ok: true });
              } catch (e) {
                parentPort.postMessage({ idx, ok: false, message: e?.message || String(e), stack: e?.stack || "" });
              }
            }
            for (const a of afterFns) await a();
            parentPort.postMessage({ shardDone: true });
          } catch (e) {
            parentPort.postMessage({ fatal: true, message: e?.message || String(e), stack: e?.stack || "" });
            process.exit(1);
          }
        });
      }
    };
    reg.before = (fn) => { beforeFns.push(fn); };
    reg.after = (fn) => { afterFns.push(fn); };
    reg.isShardChild = true;
    return reg;
  }

  const [resolvers, settled] = [new Map(), new Set()];
  let [hooked, resolveAfterDone] = [false, null];
  const afterDone = new Promise((r) => { resolveAfterDone = r; });
  const resolveIdx = (idx, payload) => {
    if (settled.has(idx)) return;
    settled.add(idx);
    resolvers.get(idx)?.(payload);
  };

  const startParent = () => {
    const [shard0Indices, soloBuckets, workerExits] = [[], [], []];
    const poolBuckets = Array.from({ length: Math.max(1, workers) }, () => []);
    let rr = 0;
    for (const e of entries) {
      if (mainMatch && mainMatch(e.name)) shard0Indices.push(e.idx);
      else if (soloMatch && soloMatch(e.name)) soloBuckets.push([e.idx]);
      else if (!mainMatch && rr % (workers + 1) === 0) { shard0Indices.push(e.idx); rr++; }
      else { poolBuckets[(mainMatch ? rr : rr - 1 - Math.floor((rr - 1) / (workers + 1))) % poolBuckets.length].push(e.idx); rr++; }
    }
    if (soloMatch) shard0Indices.sort((a, b) => Number(Boolean(soloMatch(entries[b].name))) - Number(Boolean(soloMatch(entries[a].name))));
    const allWorkerBuckets = [...soloBuckets, ...poolBuckets].filter((b) => b.length > 0);
    allWorkerBuckets.forEach((assigned, i) => {
      const shardId = i + 1;
      workerExits.push(new Promise((done) => {
        const w = new Worker(new URL(fileUrl), { workerData: { zeeShard: shardId, zeeShardFile: fileUrl, zeeAssigned: assigned } });
        let finished = false;
        const finish = () => { if (!finished) { finished = true; w.unref(); done(); } };
        w.on("message", (msg) => {
          if (msg?.shardDone) finish();
          else if (msg?.fatal) { for (const idx of assigned) resolveIdx(idx, { ok: false, message: msg.message, stack: msg.stack }); finish(); }
          else if (typeof msg?.idx === "number") resolveIdx(msg.idx, msg);
        });
        w.on("error", (err) => { for (const idx of assigned) resolveIdx(idx, { ok: false, message: err.message, stack: err.stack }); finish(); });
        w.on("exit", (code) => {
          for (const idx of assigned) resolveIdx(idx, { ok: false, message: `Shard ${shardId} exited early (code=${code})` });
          finish();
        });
      }));
    });
    (async () => {
      try {
        for (const b of beforeFns) await b();
        const run0 = async (sIdx) => {
          try { await entries[sIdx].fn(); resolveIdx(sIdx, { ok: true }); }
          catch (e) { resolveIdx(sIdx, { ok: false, message: e?.message || String(e), stack: e?.stack || "" }); }
        };
        if (shard0Indices.length > 1 && soloMatch?.(entries[shard0Indices[0]].name)) {
          const pSolo = run0(shard0Indices[0]);
          await new Promise((r) => setTimeout(r, 25));
          for (let i = 1; i < shard0Indices.length; i++) await run0(shard0Indices[i]);
          await pSolo;
        } else {
          for (const sIdx of shard0Indices) await run0(sIdx);
        }
        await Promise.all(workerExits);
        for (const a of afterFns) await a();
      } catch (e) {
        for (const ent of entries) resolveIdx(ent.idx, { ok: false, message: e?.message || String(e), stack: e?.stack || "" });
      } finally {
        resolveAfterDone();
      }
    })();
  };

  const reg = (name, fn) => {
    const idx = entries.length;
    entries.push({ idx, name, fn });
    const p = new Promise((r) => resolvers.set(idx, r));
    if (!hooked) {
      hooked = true;
      queueMicrotask(startParent);
    }
    nodeTest(name, async () => {
      const r = await p;
      if (idx === entries.length - 1) await afterDone;
      if (!r.ok) {
        const err = new Error(r.message);
        if (r.stack) err.stack = r.stack;
        throw err;
      }
    });
  };
  reg.before = (fn) => { beforeFns.push(fn); };
  reg.after = (fn) => { afterFns.push(fn); };
  reg.isShardChild = false;
  return reg;
}
