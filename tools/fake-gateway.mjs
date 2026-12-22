/**
 * 假 workbuddy2api —— 只用于本地验证插件的托管启动链路。
 *
 * 行为对齐真实网关的关键点（都从上游源码抄的）：
 *   · -config <path> 命令行参数，配置里有 listen / api_key / state_file
 *   · GET /healthz   免鉴权，返回 {"service":"workbuddy2api", ...}
 *   · GET /status    要 Bearer，返回顶层 credits{available,snapshot,quota,by_realm} + accounts[]
 *   · GET /v1/models 要 Bearer，OpenAI 形状 {"data":[...]}
 *   · GET /panel/    免鉴权（面板自己弹密钥门）
 *
 * 用法：node fake-gateway.mjs -config <path>
 */
import fs from "node:fs";
import http from "node:http";

const args = process.argv.slice(2);
const i = args.indexOf("-config");
const cfgPath = i >= 0 ? args[i + 1] : "config.json";

if (!fs.existsSync(cfgPath)) {
  console.error(`config not found: ${cfgPath}`);
  process.exit(1);
}
const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));

const listen = cfg.listen || "127.0.0.1:7863";
const idx = listen.lastIndexOf(":");
const host = listen.slice(0, idx) || "127.0.0.1";
const port = Number(listen.slice(idx + 1)) || 7863;
const API_KEY = cfg.api_key || "";

const authOK = (req) => {
  if (!API_KEY) return true;
  const h = req.headers.authorization || "";
  return h === `Bearer ${API_KEY}`;
};

const send = (res, code, body, headers = {}) => {
  const text = JSON.stringify(body);
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", ...headers });
  res.end(text);
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

  if (url.pathname === "/healthz") {
    return send(res, 200, {
      service: "workbuddy2api",
      healthy: 2,
      total: 4,
      realm_servable: { cn: true, global: false },
    }, { "x-service": "workbuddy2api" });
  }

  if (url.pathname === "/panel/" || url.pathname === "/panel") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    return res.end("<!doctype html><title>fake panel</title><h1>假网关面板</h1>");
  }

  if (!authOK(req)) return send(res, 401, { error: "invalid_api_key" });

  if (url.pathname === "/status") {
    return send(res, 200, {
      credits: {
        available: 5420,
        snapshot: 6120,
        quota: 7000,
        by_realm: {
          cn: { available: 5420, quota: 7000 },
          global: { available: 0, quota: 0 },
        },
      },
      accounts: [
        { uid: "u1", disabled: false, cooling: false },
        { uid: "u2", disabled: false, cooling: false },
        { uid: "u3", disabled: false, cooling: true },
        { uid: "u4", disabled: true, cooling: false },
      ],
    });
  }

  if (url.pathname === "/v1/models") {
    return send(res, 200, {
      object: "list",
      data: [
        { id: "deepseek-v4.1-flash", object: "model", owned_by: "workbuddy", context_window: 128000, max_tokens: 8192, reasoning: true, reasoning_efforts: ["low", "medium", "high"] },
        { id: "glm-5.3", object: "model", owned_by: "workbuddy", context_window: 200000, max_tokens: 8192, tool_call: true },
      ],
    });
  }

  send(res, 404, { error: "not_found", path: url.pathname });
});

server.listen(port, host, () => {
  console.log(`fake gateway listening on http://${host}:${port} (key=${API_KEY ? "set" : "none"})`);
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    server.close(() => process.exit(0));
  });
}
