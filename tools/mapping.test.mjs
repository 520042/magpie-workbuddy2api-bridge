// 映射单测：/status → 窗口（到期字段）、/v1/models → 模型元数据（上下文/输出）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { windowsFromStatus, toMagpieModel } from "../index.mjs";

const STATUS = {
  credits: { available: 23174, quota: 25576, snapshot: 23174, by_realm: { cn: { available: 23174, quota: 25576 } } },
  accounts: [
    {
      uid: "u-2",
      nickname: "B",
      credits: 8826,
      credits_total: 9000,
      credits_expiring: 2962,
      credits_earliest_expiry: "2026-12-27T00:28:37+08:00",
      credits_earliest_remaining: 223,
      credits_expiry_buckets: [
        { date: "2026-12-23", expires_at: "2026-12-23T00:09:45+08:00", remain: 164 },
        { date: "2027-02-01", expires_at: "2027-02-01T00:00:00+08:00", remain: 5000 },
      ],
    },
    { uid: "u-1", nickname: "A", credits: 2445, credits_total: 3381, credits_expiring: 0, credits_earliest_expiry: "", credits_expiry_buckets: [] },
  ],
};

const FLASH = {
  id: "cn:deepseek-v4.1-flash",
  name: "DeepSeek-V4.1-Flash",
  context_length: 1000000,
  limit: { context: 1000000, output: 128000 },
  max_output_tokens: 128000,
  context_window: { default: 300000, supported: [300000, 600000, 1000000] },
  modalities: { input: ["text", "image"], output: ["text"] },
  supports_images: true,
  reasoning_supported_efforts: ["low", "high", "max"],
};

test("windowsFromStatus: 按账号返回；amount 是已用，remaining 才是可用", () => {
  const ws = windowsFromStatus(STATUS, { uid: "u-2" });
  assert.equal(ws.length, 2);
  const main = ws[0];
  assert.equal(main.name, "可用积分");
  // Magpie 口径：amount = 已用（9000-8826=174），limit = 总量，used = 百分比
  assert.equal(main.amount, 174);
  assert.equal(main.limit, 9000);
  assert.ok(Math.abs(main.used - (100 * 174) / 9000) < 1e-9);
  // 卡片剩余 = limit × (1 - used/100)，必须等于可用量本身
  const left = main.limit * (1 - main.used / 100);
  assert.ok(Math.abs(left - 8826) < 0.001, `left=${left}`);
  assert.equal(main.runsOutAt, new Date("2026-12-27T00:28:37+08:00").toISOString());
  // runsOut 是最早那批的余量（223），不是一段时间内的合计（2962）
  assert.equal(main.runsOut, 223);
  assert.equal(ws[1].name, "7 天内到期");
  assert.equal(ws[1].balance, 164); // 只有 12-23 那桶在 7 天内
  assert.equal(ws[1].aside, true);
});

test("windowsFromStatus: 找不到账号时回退全局，并挂全局最早到期", () => {
  const ws = windowsFromStatus(STATUS, { uid: "nope" });
  assert.equal(ws[0].name, "总积分");
  assert.equal(ws[0].amount, 25576 - 23174); // 已用 2,402
  assert.equal(ws[0].limit, 25576);
  const left = ws[0].limit * (1 - ws[0].used / 100);
  assert.ok(Math.abs(left - 23174) < 0.001, `left=${left}`);
  assert.ok(ws[0].runsOutAt);
  assert.ok(ws[0].runsOut > 0);
  assert.ok(ws.some((w) => w.name === "7 天内到期" && w.balance > 0));
});

test("toMagpieModel: context_window 是对象时仍取到真实上下文/输出", () => {
  const m = toMagpieModel(FLASH, "http://127.0.0.1:7863/v1");
  assert.equal(m.limit.context, 1000000);
  assert.equal(m.limit.output, 128000);
  assert.equal(m.capabilities.input.image, true);
  assert.ok(m.variants.low && m.variants.high && m.variants.max);
});

test("toMagpieModel: 缺字段时才回落 32768/4096", () => {
  const m = toMagpieModel({ id: "x" }, "http://x/v1");
  assert.equal(m.limit.context, 32768);
  assert.equal(m.limit.output, 4096);
});
