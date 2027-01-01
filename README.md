# Claude App Server 0.1

通过本机 Unix socket 向 [CoCell Web](https://github.com/cocell-ai/cocell-web) 提供 Claude Agent SDK 的会话、历史、流式响应和审批。可在 CoCell 的设备管理页先安装 Claude Code，再安装本服务。

## 单独运行

需要 Linux 或 WSL、Node.js 22.18+、pnpm 10 和已登录的 Claude Code。请使用运行 Connector 的普通用户。确认 `claude agents --json` 可用。执行以下命令启动服务。

```sh
pnpm install --frozen-lockfile --no-optional
pnpm typecheck
pnpm test
CLAUDE_CODE_EXECUTABLE="$(command -v claude)" node src/main.ts serve
```

在另一个终端用以下命令验证连通性。未打开会话时返回空的 `sessions` 数组。

```sh
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"session/status","params":{}}' | node src/main.ts proxy
```

默认套接字为 `~/.claude-app-server/server.sock`，父目录权限 700，套接字权限 600。自定义路径时给服务与代理设置相同的绝对路径 `CLAUDE_APP_SERVER_SOCKET`。只允许可信用户访问。Web 设备命令 `claude-app-server` 应执行 `proxy`。手工安装请从源码目录运行，Node.js 无法直接执行 `node_modules` 下的 TypeScript 入口。

恢复和发送时检查同一会话的活动进程，继续发送时还会核对历史。错误码 `-32004` 表示会话已占用，`-32005` 表示无法确认状态，`-32006` 表示历史已变化。先结束原客户端任务，再重新载入会话。升级前确认没有生成和待确认请求。受管安装支持按完整提交 SHA 切换和回退。

[MIT 许可证](LICENSE)
