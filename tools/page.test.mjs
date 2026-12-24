// magpie.page 侧栏页（WorkBuddy2API 面板）：声明、引导脚本与「无内联」约束的静态检查。
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));

test("magpie.page 声明 + 文件齐全（service 7863 / option port）", () => {
  const page = pkg.magpie?.page;
  assert.ok(page, "magpie.page");
  assert.equal(page.file, "page/index.html");
  assert.equal(page.icon, "page/icon.svg");
  assert.equal(page.service?.port, 7863);
  assert.equal(page.service?.option, "port");
  for (const f of ["page/index.html", "page/boot.js", "page/icon.svg"]) {
    assert.ok(existsSync(path.join(root, f)), f);
  }
});

test("boot.js 优先走 window.magpie.service 到 /panel/，无 service 回落 127.0.0.1:<port>", () => {
  const boot = readFileSync(path.join(root, "page/boot.js"), "utf8");
  assert.match(boot, /window\.magpie\?\.service/);
  assert.match(boot, /\/panel\//);
  assert.match(boot, /127\.0\.0\.1:\$\{port\}/);
});

test("index.html 无内联脚本、无内联事件（page 沙箱禁内联）", () => {
  const html = readFileSync(path.join(root, "page/index.html"), "utf8");
  assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), "inline script");
  assert.ok(!/\son[a-z]+\s*=/i.test(html), "inline event");
});

test("consoleUrl 选项存在，且 index.mjs 有 consoleUrlOf 解析", () => {
  assert.ok("consoleUrl" in (pkg.magpie?.options || {}));
  const src = readFileSync(path.join(root, "index.mjs"), "utf8");
  assert.match(src, /function consoleUrlOf\(/);
});
