import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  cleanDanglingZeeSymlinks,
  cleanDups,
  findDanglingZeeSymlinks,
  findDuplicateSkillDirs,
  getCrossHostSkillRoots,
} from "../scripts/install.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const INSTALL_SCRIPT = path.join(REPO_ROOT, "scripts", "install.mjs");
// Windows 未开开发者模式时创建符号链接报 EPERM；目录联接（junction）不需要特权，悬空时 lstat 同样是 isSymbolicLink()
const DANGLING_LINK_TYPE = process.platform === "win32" ? "junction" : undefined;

function pathExistsOrIsSymlink(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

test("Batch R5: findDuplicateSkillDirs 与 cleanDups 检出并清理悬空 zee 软链，保留合法软链与第三方技能", () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "zee-install-r5-dups-"));
  const skillsRoot = path.join(tmpBase, "skills");
  fs.mkdirSync(skillsRoot, { recursive: true });
  try {
    const missingTarget1 = path.join(tmpBase, "deleted-pi-skills", "zee");
    const missingTarget2 = path.join(tmpBase, "deleted-pi-skills", "zee-setup");
    const danglingZee = path.join(skillsRoot, "zee");
    const danglingSetup = path.join(skillsRoot, "zee-setup");
    const validRepoLink = path.join(skillsRoot, "zee-plan");
    const staleCopy = path.join(skillsRoot, "zee-review");
    const thirdPartyDir = path.join(skillsRoot, "third-party-live");
    const thirdPartyBroken = path.join(skillsRoot, "third-party-broken");

    fs.symlinkSync(missingTarget1, danglingZee, DANGLING_LINK_TYPE);
    fs.symlinkSync(missingTarget2, danglingSetup, DANGLING_LINK_TYPE);
    fs.symlinkSync(path.join(REPO_ROOT, "skills", "zee-plan"), validRepoLink, process.platform === "win32" ? "junction" : "dir");
    fs.mkdirSync(staleCopy, { recursive: true });
    fs.mkdirSync(thirdPartyDir, { recursive: true });
    fs.symlinkSync(path.join(tmpBase, "deleted-third-party"), thirdPartyBroken, DANGLING_LINK_TYPE);

    // 确认悬空软链在 fs.existsSync 下为 false，但 lstatSync 为 true
    assert.equal(fs.existsSync(danglingZee), false);
    assert.equal(pathExistsOrIsSymlink(danglingZee), true);

    const dups = findDuplicateSkillDirs(skillsRoot, REPO_ROOT).sort();
    assert.deepEqual(dups, [danglingZee, staleCopy, danglingSetup].sort());

    // dry-run 不得删除任何文件或悬空软链
    cleanDups([skillsRoot], true, REPO_ROOT);
    assert.equal(pathExistsOrIsSymlink(danglingZee), true);
    assert.equal(pathExistsOrIsSymlink(danglingSetup), true);
    assert.equal(pathExistsOrIsSymlink(staleCopy), true);

    // 真实清理移除悬空软链与过期副本，保留指向当前仓的合法软链与第三方技能
    cleanDups([skillsRoot], false, REPO_ROOT);
    assert.equal(pathExistsOrIsSymlink(danglingZee), false);
    assert.equal(pathExistsOrIsSymlink(danglingSetup), false);
    assert.equal(pathExistsOrIsSymlink(staleCopy), false);
    assert.equal(pathExistsOrIsSymlink(validRepoLink), true);
    assert.equal(pathExistsOrIsSymlink(thirdPartyDir), true);
    assert.equal(pathExistsOrIsSymlink(thirdPartyBroken), true);
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("Batch R5: 跨宿主悬空 zee 软链清理覆盖 ~/.agents/skills、~/.claude/skills 与 ~/.codex/skills，且绝不误伤存活或第三方技能", () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "zee-install-r5-home-"));
  const liveThirdPartyTarget = path.join(fakeHome, "live-third-party-src");
  fs.mkdirSync(liveThirdPartyTarget, { recursive: true });

  try {
    const crossRoots = getCrossHostSkillRoots(fakeHome);
    assert.deepEqual(crossRoots, [
      path.join(fakeHome, ".agents", "skills"),
      path.join(fakeHome, ".claude", "skills"),
      path.join(fakeHome, ".codex", "skills"),
    ]);

    const expectedDangling = [];
    const expectedPreserved = [];

    for (const root of crossRoots) {
      fs.mkdirSync(root, { recursive: true });
      const brokenZee = path.join(root, "zee");
      const brokenSetup = path.join(root, "zee-setup");
      const liveZeeLink = path.join(root, "zee-plan");
      const liveZeeDir = path.join(root, "zee-review");
      const thirdPartyDir = path.join(root, "custom-skill");
      const thirdPartyLiveLink = path.join(root, "custom-link");
      const thirdPartyBrokenLink = path.join(root, "custom-broken");

      fs.symlinkSync(path.join(fakeHome, ".pi", "agent", "skills", "zee"), brokenZee, DANGLING_LINK_TYPE);
      fs.symlinkSync(path.join(fakeHome, ".pi", "agent", "skills", "zee-setup"), brokenSetup, DANGLING_LINK_TYPE);
      fs.symlinkSync(path.join(REPO_ROOT, "skills", "zee-plan"), liveZeeLink, process.platform === "win32" ? "junction" : "dir");
      fs.mkdirSync(liveZeeDir, { recursive: true });
      fs.mkdirSync(thirdPartyDir, { recursive: true });
      fs.symlinkSync(liveThirdPartyTarget, thirdPartyLiveLink, process.platform === "win32" ? "junction" : "dir");
      fs.symlinkSync(path.join(fakeHome, "gone-custom"), thirdPartyBrokenLink, DANGLING_LINK_TYPE);

      expectedDangling.push(brokenZee, brokenSetup);
      expectedPreserved.push(liveZeeLink, liveZeeDir, thirdPartyDir, thirdPartyLiveLink, thirdPartyBrokenLink);

      assert.deepEqual(findDanglingZeeSymlinks(root).sort(), [brokenZee, brokenSetup].sort());
    }

    // 1. CLI --target=skills --dry-run 在隔离 HOME 下仅报告失效软链，不执行实际删除
    const dryCli = spawnSync(process.execPath, [INSTALL_SCRIPT, "--target=skills", "--dry-run"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome },
    });
    assert.equal(dryCli.status, 0, `install.mjs --dry-run 异常退出: ${dryCli.stderr}`);
    assert.match(dryCli.stdout, /\[dry-run\] 将清理失效软链:.*\.claude[/\\]skills[/\\]zee/);
    assert.match(dryCli.stdout, /\[dry-run\] 将清理失效软链:.*\.codex[/\\]skills[/\\]zee-setup/);
    for (const p of expectedDangling) {
      assert.equal(pathExistsOrIsSymlink(p), true, `--dry-run 不得删除 ${p}`);
    }

    // 2. cleanDanglingZeeSymlinks dry-run 模式同样只报告不删除
    const reported = cleanDanglingZeeSymlinks(crossRoots, true);
    assert.deepEqual(reported.sort(), expectedDangling.sort());
    for (const p of expectedDangling) {
      assert.equal(pathExistsOrIsSymlink(p), true);
    }

    // 3. 真实执行清理：仅移除悬空 zee 软链，存活 zee 技能与全部第三方技能完好无损
    const removed = cleanDanglingZeeSymlinks(crossRoots, false);
    assert.deepEqual(removed.sort(), expectedDangling.sort());
    for (const p of expectedDangling) {
      assert.equal(pathExistsOrIsSymlink(p), false, `悬空 zee 软链应已移除: ${p}`);
    }
    for (const p of expectedPreserved) {
      assert.equal(pathExistsOrIsSymlink(p), true, `存活或第三方技能不得误删: ${p}`);
    }
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});
