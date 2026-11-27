# generic-forward-proxy

一个零依赖的本地 HTTP 转发服务：将 `127.0.0.1` 上收到的请求转发到配置的 HTTPS 上游。支持可选的 HTTP CONNECT 前置代理、SSE 流式透传、请求取消传播和基本的请求头清理。

## 特性

- 无第三方依赖，要求 Node.js 20+
- 上游必须是 HTTPS URL（可包含基础路径）
- 可选 HTTP CONNECT 前置代理（如 Clash/Mihomo HTTP 端口）；不配置时直连上游
- 不记录请求体、查询字符串、API Key 或上游错误正文
- 透传请求方法、路径、查询参数、请求体和响应状态码
- 保留 SSE 分块和背压，不缓冲响应体
- 拒绝带 `Origin` 的请求和 `//...` 形式的路径，避免被当作公共 Web 代理

## 启动

```bash
UPSTREAM=https://example.com node proxy.mjs
```

通过前置 HTTP CONNECT 代理转发：

```bash
UPSTREAM=https://example.com PROXY=http://127.0.0.1:7890 node proxy.mjs
```

环境变量：

- `UPSTREAM`：必填，目标 HTTPS 上游，例如 `https://api.example.com` 或 `https://api.example.com/v1`
- `PROXY`：可选，HTTP CONNECT 代理，例如 `http://127.0.0.1:7890`；兼容 `FORWARD_PROXY` / `CLASH_PROXY`
- `PORT`：可选，本地监听端口，默认 `8787`
- `HOST`：可选，本地监听地址，默认 `127.0.0.1`

健康检查（仅检查本地进程，不探测上游）：

```bash
curl --noproxy '*' http://127.0.0.1:8787/healthz
```

## 编程使用

```js
import { createProxy } from './proxy.mjs';

const server = createProxy({
  upstream: 'https://api.example.com/v1',
  proxy: 'http://127.0.0.1:7890', // 可选
  idleTimeout: 300000,             // 可选，默认 300000ms
  ca: undefined,                   // 可选，自定义 CA
});

server.listen(8787, '127.0.0.1');
```

## systemd 用户服务

仓库内提供了 [forward-proxy.service](./forward-proxy.service) 模板。按需修改 `WorkingDirectory` / `ExecStart` / `UPSTREAM` / `PROXY` 后安装：

```bash
mkdir -p ~/.config/systemd/user
cp forward-proxy.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now forward-proxy
systemctl --user status forward-proxy
```

## 测试

```bash
npm test
```

测试仅使用本机临时 HTTPS 服务和模拟 CONNECT 代理，不访问外网，不使用真实密钥。
