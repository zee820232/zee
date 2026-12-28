// Offline, paired CLI experiments. Run from a checkout with the pinned Git history.
// Usage: node tests/eval/workflow-ab.mjs <trusted baseline root> [candidate root]
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const history = "5fe9db0eadcb112cb7b5b162dc72fad5043dc0b2";
const tool = "skills/zee/scripts/zee-tool.mjs";
const [baseline, candidate] = process.argv.slice(2).map((p) => path.resolve(p));
assert(baseline && fs.existsSync(path.join(baseline, tool)), "请指定第一阶段副本的根目录");
const questions = JSON.parse(fs.readFileSync(new URL("./recall-queries.json", import.meta.url), "utf8"));
const options = { windowsHide: true, encoding: "utf8", timeout: 20000, maxBuffer: 16 * 1024 * 1024 };
const git = (...args) => execFileSync("git", args, options).trimEnd();
const read = (p) => fs.readFileSync(p, "utf8");
const stats = (values) => {
  const sorted = values.toSorted((a, b) => a - b), m = Math.floor(values.length / 2);
  const median = (sorted[m] + sorted[values.length - 1 - m]) / 2;
  return { median: +median.toFixed(3), min: +sorted[0].toFixed(3), max: +sorted.at(-1).toFixed(3) };
};

function corpus() {
  const entries = git("log", "--format=%H%x09%s", history).split(/\r?\n/).map((s) => ({ id: s.slice(0, 7), title: s.slice(41) }));
  const titles = (s) => Array.from(s.matchAll(/^test\("(.+?)",/gm), (m) => m[1]);
  const files = git("ls-tree", "-r", "--name-only", history, "tests").split(/\r?\n/).filter((f) => f.endsWith(".test.mjs"));
  const live = files.flatMap((f) => titles(git("show", history + ":" + f)));
  const origins = new Map();
  const changes = git("log", "--reverse", "--no-merges", "--format=@@ZEE%H", "-U0", history, "--", "tests/*.test.mjs");
  for (const block of changes.split("@@ZEE").slice(1)) {
    for (const t of titles(block.replace(/^\+test\("/gm, 'test("'))) if (!origins.has(t)) origins.set(t, block.slice(0, 7));
  }
  const stress = live.filter((t) => origins.has(t)).map((t) => ["titles", origins.get(t), t]);
  assert.deepEqual([entries.length, stress.length], [77, 101], "需要完整历史，浅克隆会改变题目或标签");
  const queries = [...questions, ...stress];
  for (const [, wanted] of queries) assert(!wanted || entries.some((e) => e.id === wanted));
  return { entries, queries };
}

const { entries, queries } = corpus();
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "zee-ab-")));
const repo = path.join(root, "小 项目");
const env = { ...process.env, ZEE_RUNS_ROOT: path.join(root, "runs"), ZEE_CONFIG_PATH: path.join(root, "missing.json"), ZEE_PROVIDER_HEALTH_PATH: path.join(root, "health.json") };
const opts = { ...options, cwd: repo, env };
const init = (slug) => ["init-run", repo, slug, "--conversation-id", "none"];
const invoke = (base, ...args) => JSON.parse(execFileSync(process.execPath, [path.join(base, tool), ...args], opts));
const open = async (dir) => {
  const { run } = await import(pathToFileURL(path.join(dir, tool)));
  const cli = async (...args) => {
    const result = await run(args, { env });
    assert.equal(result.code, 0, result.stderr || result.stdout);
    return JSON.parse(result.stdout);
  };
  return { dir, cli };
};

const roles = ["coder", "ui", "verifier", "reviewer"];
const unit = { id: "U2", title: "导出订单列表 QW14", files: ["src/receipt-91.mjs"], dependsOn: ["prior-456"],
  acceptance: ["空列表输出 [] AX97", "旧文本逐字节不变 BX68"], verifyCommand: "node check-fixture-481.mjs", hiddenRubric: "SECRET-888" };

async function briefs(impls) {
  const rows = [];
  const fields = [unit.title, ...unit.files, ...unit.acceptance, unit.verifyCommand, unit.dependsOn[0]];
  for (const position of ["tail", "head"]) {
    for (const role of roles) {
      const noise = "历史说明：旧版保留。\n".repeat(165);
      const body = fields.join("\n");
      const plan = "订单报表\n" + (position === "head" ? body + "\n" + noise : noise + "\n" + body);
      const row = { position, role, planBytes: Buffer.byteLength(plan) };
      for (const key of rows.length % 2 ? Object.keys(impls).reverse() : Object.keys(impls)) {
        const { cli } = impls[key];
        const { busDir } = await cli(...init([key, position, role].join("-")));
        await cli("update-state", busDir, "--units", JSON.stringify([{ id: "prior-456", title: "OTHER-713", status: "done" }, { ...unit, role }]));
        fs.writeFileSync(path.join(busDir, "plan.md"), plan);
        const result = await cli("resolve-model", "--harness", "codex", "--role", role, "--bus", busDir, "--unit", unit.id, "--allow-standalone", "--config", env.ZEE_CONFIG_PATH);
        const prompt = read(result.briefFile);
        const event = JSON.parse(read(path.join(busDir, "events.jsonl")).trim().split(/\r?\n/).at(-1));
        const record = JSON.parse(read(path.join(busDir, "state.json")));
        assert.deepEqual(record.units[1].acceptance, unit.acceptance);
        const present = fields.map((f) => prompt.includes(f));
        row[key] = { present, complete: present.every(Boolean), bytes: Buffer.byteLength(prompt), planLink: prompt.includes(path.join(busDir, "plan.md")),
          leaked: /SECRET-888|OTHER-713/.test(prompt), loaded: result.loadedFiles ?? null, tracked: Boolean(result.briefDigest && result.briefDigest === event.briefDigest && event.unitId === unit.id),
          traceFields: ["harness", "selectedModel", "requestedEffort", "unitId", "loadedFiles", "briefDigest"].filter((k) => Object.hasOwn(event, k)) };
      }
      rows.push(row);
    }
  }
  return rows;
}

async function seed(cli) {
  const { busDir } = await cli(...init("history"));
  for (const { id, title } of entries.toReversed()) await cli("log-decision", busDir, "--unit", id, "--phase", "note", "--decision", title);
  const log = path.join(busDir, "decisions.tsv"), now = Date.now();
  fs.writeFileSync(log, read(log).split("\n").map((line, i) => i && line ? line.replace(/^[^\t]+/, new Date(now - (entries.length - i) * 1000).toISOString()) : line).join("\n") + "\n");
  const docs = (await cli("recall", "--repo", repo, "--limit", "100")).capsule.decisions;
  assert.deepEqual(docs.map((d) => d.unit), entries.map((e) => e.id));
}

async function search(impls) {
  const rows = [];
  const lookup = async (key, q, ...flags) => impls[key].cli("recall", "--repo", repo, "--limit", "3", "--topic", q, ...flags);
  const ids = (result) => {
    const { decisions, relatedDecisions = [] } = result.capsule;
    assert(decisions.length + relatedDecisions.length <= 3, "同一问题总计最多取 3 条");
    return [...decisions, ...relatedDecisions].map((d) => d.unit);
  };
  for (const [split, wanted, query, keywords] of queries) {
    const base = await lookup("A", query);
    const row = { split, wanted, query, A: ids(base) };
    if (keywords) row.manual = ids(await lookup("A", keywords));
    if (impls.B) {
      assert.deepEqual(await lookup("B", query), base, "默认路径的完整 JSON 必须不变");
      const related = await lookup("B", query, "--related");
      assert.deepEqual(related.capsule.decisions, base.capsule.decisions);
      row.B = ids(related);
    }
    rows.push(row);
  }
  const summary = {};
  for (const split of new Set(rows.map((q) => q.split))) {
    const group = rows.filter((q) => q.split === split), pos = group.filter((q) => q.wanted), neg = group.filter((q) => !q.wanted);
    const hit = (r, k) => r[k].includes(r.wanted);
    const measure = (k) => ({ top1: pos.filter((r) => r[k][0] === r.wanted).length, top3: pos.filter((r) => hit(r, k)).length, noise: neg.filter((r) => r[k].length).length });
    summary[split] = { positive: pos.length, negative: neg.length, A: measure("A"), ...(group[0].manual ? { manual: measure("manual") } : {}),
      ...(impls.B ? { B: measure("B"), gained: pos.filter((r) => !hit(r, "A") && hit(r, "B")).length, lost: pos.filter((r) => hit(r, "A") && !hit(r, "B")).length } : {}) };
  }
  return { summary, rows };
}


// Scan counters are measured separately from timings. Restore fs before any timed sample.
async function countSkillReads(dir, action) {
  const prefix = path.join(dir, "skills") + path.sep;
  const original = { readFileSync: fs.readFileSync, readdirSync: fs.readdirSync };
  const hits = { files: [], dirs: [] };
  try {
    for (const [name, fn] of Object.entries(original)) {
      fs[name] = function (file, ...args) {
        if (typeof file === "string" && file.startsWith(prefix)) {
          const rel = file.slice(prefix.length).split(path.sep).join("/");
          if (name === "readdirSync") hits.dirs.push(rel);
          else if (/\.(md|json|yaml)$/i.test(rel)) hits.files.push(rel);
        }
        return fn.call(this, file, ...args);
      };
    }
    await action();
    return hits;
  } finally { Object.assign(fs, original); }
}

async function pairedCalls(arms) {
  const samples = [], keys = Object.keys(arms);
  for (let i = -2; i < 18; i++) {
    const order = i % 2 ? keys.toReversed() : keys;
    const sample = { order };
    for (const key of order) {
      const t = performance.now();
      await arms[key](i);
      sample[key] = +(performance.now() - t).toFixed(3);
    }
    if (i >= 0) samples.push(sample);
  }
  const summary = Object.fromEntries(keys.map((k) => [k, stats(samples.map((s) => s[k]))]));
  if (keys.includes("B")) summary.pairedExtraMs = stats(samples.map((s) => s.B - s.A));
  return { summary, samples };
}

// Measure side effects of the optimizations too. Isolate initialization from dispatch.
async function overhead(impls) {
  const lookup = {}, start = {}, dispatch = {}, calls = {};
  for (const [key, { cli }] of Object.entries(impls)) {
    lookup[key] = () => cli("recall", "--repo", repo, "--topic", "子命令能不能在进程内执行", "--limit", "3", ...(key === "B" ? ["--related"] : []));
    start[key] = (i) => cli(...init("init-" + key + "-" + i));
  }
  const recall = await pairedCalls(lookup);
  for (const [key, { cli, dir }] of Object.entries(impls)) {
    let data;
    const scans = await countSkillReads(dir, async () => { data = await start[key]("docs"); });
    await cli("update-state", data.busDir, "--unit-upsert", JSON.stringify({
      id: "U2", title: "导出订单", files: ["src/receipt.mjs"], acceptance: ["空列表输出 []", "旧文本逐字节不变"], verifyCommand: "node check.mjs",
    }));
    dispatch[key] = (i) => cli("resolve-model", "--bus", data.busDir, "--harness", "codex", "--role", "coder", "--unit", "U2",
      "--config", env.ZEE_CONFIG_PATH, "--allow-standalone", "--delegate-id", "send-" + i);
    const sent = await countSkillReads(dir, () => dispatch[key]("cold"));
    const again = await countSkillReads(dir, () => dispatch[key]("warm"));
    const manifestBytes = data.bundleFile ? fs.statSync(data.bundleFile).size : 0;
    calls[key] = { warmInitReads: scans.files.length, warmInitDirs: scans.dirs.length, sent, again, manifestBytes };
  }
  const repeatedDispatch = await pairedCalls(dispatch);
  const initRun = await pairedCalls(start);
  return { calls, recall, repeatedDispatch, initRun };
}

// A small cold-start workflow including the extra work of attribution and brief persistence.
// The history is cloned before timing. Each arm starts with exactly the same decisions.
function workflow(impls) {
  const input = JSON.stringify([{ id: "prior-456", status: "done" }, unit]);
  const repoArgs = ["--repo", repo], query = ["--topic", "配置", "--limit", "5"];
  const samples = [];
  for (let i = -2; i < 18; i++) {
    const order = i % 2 ? Object.keys(impls).reverse() : Object.keys(impls);
    const row = { order };
    for (const key of order) {
      const runs = path.join(root, "flow-" + key + "-" + i);
      fs.cpSync(env.ZEE_RUNS_ROOT, runs, { recursive: true });
      const config = { ...opts, env: { ...env, ZEE_RUNS_ROOT: runs } };
      const script = path.join(impls[key].dir, tool);
      const call = (...args) => JSON.parse(execFileSync(process.execPath, [script, ...args], config));
      const start = performance.now();
      const doctor = call("doctor", ...repoArgs, ...(key === "B" ? ["--with-recall", ...query] : []));
      const recall = key === "A" ? call("recall", ...repoArgs, ...query) : doctor.recall;
      const t1 = performance.now();
      const { busDir } = call(...init("flow"));
      const t2 = performance.now();
      call("update-state", busDir, "--units", input);
      const responses = roles.map((role) => call("resolve-model", "--harness", "codex", "--role", role, "--unit", "U2",
        "--bus", busDir, "--delegate-id", role, "--config", env.ZEE_CONFIG_PATH, "--allow-standalone"));
      const end = performance.now();
      assert(doctor.ok && recall.ok && recall.capsule.decisions.length);
      assert.equal(JSON.parse(read(path.join(busDir, "state.json"))).delegatesDispatched, roles.length);
      const bodies = responses.map(({ briefFile }) => read(briefFile));
      assert(bodies.every((b) => b.includes(unit.title) && b.includes(unit.files[0])));
      row[key] = { ms: +(end - start).toFixed(3), preflightMs: +(t1 - start).toFixed(3), initMs: +(t2 - t1).toFixed(3),
        complete: bodies.filter((b) => [...unit.acceptance, ...unit.dependsOn, unit.verifyCommand].every((word) => b.includes(word))).length };
    }
    if (i >= 0) samples.push(row);
  }
  const summary = {};
  for (const key of Object.keys(impls)) summary[key] = { totalMs: stats(samples.map((s) => s[key].ms)), initMs: stats(samples.map((s) => s[key].initMs)),
    complete: samples.reduce((n, s) => n + s[key].complete, 0), briefs: samples.length * roles.length };
  if (impls.B) {
    summary.pairedMsSaved = stats(samples.map((s) => s.A.ms - s.B.ms));
    summary.faster = samples.filter((s) => s.B.ms < s.A.ms).length;
  }
  return { summary, samples };
}

async function fingerprints(dir, key) {
  const copy = path.join(root, "copy-" + key);
  fs.cpSync(path.join(dir, "skills"), path.join(copy, "skills"), { recursive: true, filter: (p) => !fs.lstatSync(p).isSymbolicLink() });
  const { cli } = await open(copy);
  let i = 0;
  const next = () => init("digest-" + key + "-" + ++i);
  const digest = (r) => r.bundleDigest ?? r.skillsDigest;
  const current = async () => digest(await cli(...next()));
  const fresh = () => digest(invoke(copy, ...next()));
  const control = fresh(), changes = [];
  assert.equal(await current(), control);
  const files = ["zee/SKILL.md", "zee/principles.md", "zee/playbooks/bug-fix.md", "zee/roles/reviewer.md",
    "zee/worker.md", "zee-verify/SKILL.md", "zee/agents/openai.yaml", "zee/models.json"];
  for (const rel of files) {
    const p = path.join(copy, "skills", rel), original = read(p);
    fs.writeFileSync(p, rel.endsWith(".json") ? JSON.stringify({ ...JSON.parse(original), probe: "rev2" }) : original + "\n# Changed for a controlled test\n");
    const changed = fresh(), same = await current();
    fs.writeFileSync(p, original);
    assert.equal(await current(), control);
    changes.push({ rel, changed, detected: control !== changed, inProcess: control !== same });
  }
  const p = path.join(copy, "skills", files[0]), original = read(p);
  fs.writeFileSync(p, original.includes("\r\n") ? original.replace(/\r\n/g, "\n") : original.replace(/\n/g, "\r\n"));
  const eolStable = fresh() === control;
  fs.writeFileSync(p, original);
  assert.equal(fresh(), control);
  return { control, eolStable, changes, fresh: changes.filter((c) => c.detected).length, inProcess: changes.filter((c) => c.inProcess).length };
}

// Time the full CLI, including process startup and parsing. Never fail on timing noise.
function timing(impls) {
  const doctor = ["doctor", "--repo", repo], recall = ["recall", "--repo", repo, "--topic", "配置", "--limit", "5"];
  const single = (key, args) => invoke(impls[key].dir, ...args);
  const separate = (key) => [single(key, doctor), single(key, recall)];
  const control = separate("A");
  assert(control[0].projectProfile.isGitRepo);
  assert.equal(control[1].capsule.decisions.length, Math.min(5, entries.filter((e) => e.title.includes("配置")).length));
  const combined = (key) => {
    const { recall: history, ...profile } = single(key, [...doctor, "--with-recall", ...recall.slice(3)]);
    return [profile, history];
  };
  const bad = (key) => spawnSync(process.execPath, [path.join(impls[key].dir, tool), "doctor", "--repo", path.join(root, "missing"), "--with-recall"], opts).status;
  const arms = { A: () => separate("A"), ...(impls.B ? { B: () => separate("B"), merged: () => combined("B") } : {}) };
  for (const func of Object.values(arms)) assert.deepEqual(func(), control);
  const samples = [];
  // Six possible orders, each used three times. No always-first or always-last variant.
  const orders = [["A", "B", "merged"], ["merged", "B", "A"], ["B", "merged", "A"], ["A", "merged", "B"], ["merged", "A", "B"], ["B", "A", "merged"]];
  for (let i = 0; i < 18; i++) {
    const order = impls.B ? orders[i % orders.length] : ["A"];
    const sample = { order };
    for (const name of order) {
      const t = performance.now(), result = arms[name]();
      sample[name] = +(performance.now() - t).toFixed(3);
      assert.deepEqual(result, control);
    }
    samples.push(sample);
  }
  const summary = Object.fromEntries(Object.keys(arms).map((k) => [k, stats(samples.map((s) => s[k]))]));
  if (impls.B) {
    summary.pairedVsA = stats(samples.map((s) => s.A - s.merged));
    summary.pairedVsB = stats(samples.map((s) => s.B - s.merged));
    summary.fasterThanA = samples.filter((s) => s.merged < s.A).length;
    summary.fasterThanB = samples.filter((s) => s.merged < s.B).length;
    summary.invalidExit = bad("B");
    assert.equal(summary.invalidExit, 1);
  }
  return { summary, samples };
}

try {
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "demo-app", scripts: { test: "node --test" } }));
  git("-C", repo, "init", "--quiet");
  const impls = { A: await open(baseline), ...(candidate ? { B: await open(candidate) } : {}) };
  const coldReads = {};
  const meter = path.join(root, "read-count");
  fs.mkdirSync(meter);
  for (const [key, { dir, cli }] of Object.entries(impls)) {
    const scan = await countSkillReads(dir, () => cli("init-run", meter, "measure-" + key, "--conversation-id", "none"));
    coldReads[key] = { files: scan.files.length, dirs: scan.dirs.length };
  }
  await seed(impls.A.cli);
  const report = { history, platform: process.platform, node: process.version, records: entries.length, coldReads,
    recall: await search(impls), timing: timing(impls), workflow: workflow(impls), overhead: await overhead(impls), briefs: await briefs(impls), fingerprints: {} };
  for (const [key, { dir }] of Object.entries(impls)) report.fingerprints[key] = await fingerprints(dir, key);
  console.log(JSON.stringify(report, null, 2));
} finally {
  assert(path.basename(root).startsWith("zee-ab-") && fs.realpathSync(root) === root && root !== process.cwd());
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
}
