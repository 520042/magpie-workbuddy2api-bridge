// magpie.page 引导页：把页面跳到托管网关的面板（/panel/）。
//
// 通过 magpie web 远程访问时，window.magpie.service 是 magpie 代理出的本地服务地址
// （同一个公网入口、带 magpie 登录态）；桌面窗口里为空，回落到 http://127.0.0.1:<port>。
// 写法参照 @magpie-community/opencode-atomcode-auth/page/boot.js。
(async () => {
  const fallbackPort = 7863;
  const said = document.getElementById("said");
  let service = "";
  let port = fallbackPort;

  try {
    await window.magpie?.ready;
    if (typeof window.magpie?.service === "string") service = window.magpie.service;
  } catch {}
  try {
    const options = await window.magpie?.options?.get?.();
    const configured = Number(options?.port);
    if (Number.isInteger(configured) && configured >= 1024 && configured <= 65535) port = configured;
  } catch {}

  const loopback = /^(?:127(?:\.\d+){3}|localhost|\[::1\])$/i.test(location.hostname);
  if (!service && !loopback) {
    if (said) {
      said.textContent =
        "面板只监听运行 Magpie 的那台电脑。请从 Magpie 的页面入口打开，或用 SSH 端口转发：" +
        "ssh -N -L " + port + ":127.0.0.1:" + port + " <user>@" + location.hostname;
    }
    return;
  }

  const base = service ? service.replace(/\/+$/, "") : `http://127.0.0.1:${port}`;
  location.replace(base + "/panel/");
})();
