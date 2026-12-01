# ECC 远程工作台部署

远程工作台为会话和 ECC 原版网页工具提供同一个登录入口。配置会话前端后，ECC 使用 T3Code 0.1.12 的原版侧栏、聊天界面和模型菜单。侧栏的「ECC 工具」打开技能目录、控制面板、评审、记忆库和终端。ECC 直接连接本机 Codex，会话通过同源 SSE 更新。

| 页面 | 可用操作 |
| --- | --- |
| `/`、`/sessions` | ECC 会话、消息队列、审批、附件、历史和归档 |
| `/sessions/workflows` | 工作流定义、手动运行、人工确认和日志 |
| `/classic-sessions` | 旧版会话界面与在该界面保存的浏览器草稿 |
| `/catalog` | 原版能力目录，查看代理、技能、命令、规则、MCP、钩子和活动 |
| `/control` | 原版 Control Pane，查看会话、工作树、任务看板、知识图谱、平面视图和 3D 协作空间 |
| `/review` | 原版 Plan Canvas 和 UI Canvas，打开项目文稿、批注、反馈、确认修改和导出 |
| `/memory` | 按项目、团队或用户作用域使用 ECC Memory Vault |
| `/terminal` | 通过浏览器操作原版 `ecc-tui dashboard` |


## 运行条件

- Node.js 22.13 或更新版本。
- Codex CLI 0.172 或更新版本，并已在服务运行用户下完成登录。
- 运行 `npm ci` 安装项目依赖。终端面板使用 Node 22 对应的 `node-pty`。
- 使用仓库 `ecc2/rust-toolchain.toml` 声明的 Rust 工具链构建 ECC2。图谱操作和终端面板共用这个可执行文件。
- 项目目录、Codex 配置目录和会话状态目录可由该用户访问。
- 使用独立端口和独立 HTTPS 域名，隧道回源地址指向本机监听端口。

先在服务运行用户下检查环境。

```bash
node --version
codex --version
codex login status
```

在 checkout 内运行以下命令，安装原版 ECC2 可执行文件。

```bash
npm ci
cargo build --manifest-path ecc2/Cargo.toml --locked --release
install -D -m 755 ecc2/target/release/ecc-tui "$HOME/.local/bin/ecc-tui"
```

## 配置服务

把配置和访问密钥放在 checkout 以外的用户配置目录。访问密钥用于浏览器登录。登录态通过浏览器 Cookie 与 `stateDir/remote.sqlite` 保存，有效期为 30 天。同一浏览器关闭后重开，或 ECC 服务重启后，仍可访问同一地址。主动退出登录会立即撤销该浏览器的登录态。请求修改操作还需携带服务器签发的 CSRF 值。密钥应以文件保存，通过受控渠道交给使用者。

```bash
install -d -m 700 "$HOME/.config/ecc-remote"
install -d -m 700 "$HOME/.local/share/ecc-remote"
node - <<'NODE'
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const file = path.join(os.homedir(), '.config/ecc-remote/access.key');
fs.writeFileSync(file, crypto.randomBytes(32).toString('base64url') + '\n', {
  mode: 0o600,
  flag: 'wx',
});
NODE
```

在 `~/.config/ecc-remote/config.json` 写入下面的结构，并替换用户目录、checkout 路径、项目路径和实际域名。所有文件路径均使用绝对路径。

```json
{
  "port": 3456,
  "publicOrigin": "https://ecc.example.com",
  "accessKeyFile": "/home/alice/.config/ecc-remote/access.key",
  "stateDir": "/home/alice/.local/share/ecc-remote",
  "codexHome": "/home/alice/.codex",
  "codexCommand": "/home/alice/.local/bin/codex",
  "sessionClientDir": "/home/alice/.local/share/ecc-session-client",
  "control": {
    "command": "/home/alice/.local/bin/ecc-tui",
    "cwd": "/home/alice/code/ecc-remote"
  },
  "projects": [
    {
      "id": "project",
      "name": "我的项目",
      "path": "/home/alice/code/my-project"
    }
  ]
}
```

`projects` 决定页面中可选择的项目。`codexHome` 决定使用的登录、模型、技能和原生会话存储。修改这些目录后，需核对服务运行用户的访问权限。Dashboard 会话记录、附件和评审状态保存在 `stateDir`，备份时同时保存此目录与所用 Codex 会话存储。

`control.cwd` 决定原版 ECC2 的项目配置解析位置。Control Pane 与终端应使用同一套 ECC2 数据库配置。ECC2 的默认会话库为 `~/.claude/ecc2.db`，ECC 工作项使用独立的本机状态库。记忆库采用原版项目和团队目录，用户记忆位于 `~/.ecc/memory/`。

```bash
chmod 600 "$HOME/.config/ecc-remote/config.json"
node scripts/remote-dashboard.js "$HOME/.config/ecc-remote/config.json"
```

服务监听 `127.0.0.1`。从配置的公网域名访问时，HTTP `Host` 和浏览器 `Origin` 应与 `publicOrigin` 对应。若只在本机使用，省略 `publicOrigin`，然后从 `http://127.0.0.1:3456` 登录。

## 构建会话前端

使用 Node.js 26.13.1 和 pnpm 12.14.0 在新目录构建固定版本的 T3Code 前端。在 `sessionClientDir` 填写产物目录的绝对路径。ECC 服务仍使用上述 Node.js 22 或更高版本。省略 `sessionClientDir` 时使用仓库附带的经典界面。[T3Code MIT 许可](../scripts/lib/remote-dashboard/t3-client/T3-LICENSE.txt)

```bash
bash scripts/lib/remote-dashboard/t3-client/build.sh \
  --output-dir "$HOME/.local/share/ecc-session-client"
```

内置浏览器打开网页时启动 Chromium，关闭最后一个标签或空闲后回收。可用 `ECC_PREVIEW_CHROMIUM` 指定可执行文件。支持 Chromium 内核沙箱的主机可直接运行。在限制非特权用户命名空间的 Linux 主机上，`ECC_PREVIEW_SYSTEMD=1` 使用独立动态用户和内存上限运行预览进程。该模式要求运行 ECC 的用户具备非交互式 `sudo systemd-run` 权限。

工作流定义采用 JSON。通过「工作流」的「定义」页面新建定义，选择已配置项目，再添加 `agent` 任务或 `approval` 确认步骤。运行记录和定义保存在 `stateDir/workflows`。步骤里的 Codex 任务按 ECC 的项目权限运行。

## 会话与工作树存储

点击「新建会话」先打开草稿。可以在标题里换项目，在输入框下方选择本地目录或新的工作树。可以在同一区域搜索并选择工作树起始分支。发送首条消息时，ECC 创建会话和所选工作树，并根据消息或附件生成会话标题。浏览器会保存草稿供刷新后继续编辑。

输入框底部的模型菜单可搜索和收藏模型，在同一个菜单中设定思考强度和运行速度。新建草稿时优先使用该项目最近设置的模型，否则采用 Codex 的默认配置。可选档位由 Codex 返回的模型列表决定。

ECC 会话存储在 `stateDir/remote.sqlite` 和 `codexHome`。新建隔离工作树位于 `stateDir/worktrees`，对应的 Git 分支与工作树由原项目登记。备份 ECC 会话时应包含这些工作树。

从旧版升级时，可清理 ECC 配置中的 `t3` 和 `t3History`。T3Code 会话使用独立 T3Code 入口。曾由 ECC 内置实例创建的资料可从 `stateDir/t3-code` 恢复。

## 使用 systemd 保持运行

仓库提供 [用户服务示例](../scripts/remote-dashboard.service.example)。示例使用 `~/code/ecc-remote` 作为 checkout，使用 `~/.config/ecc-remote/config.json` 作为配置。实际路径不同就修改 `WorkingDirectory` 和 `ExecStart`。

```bash
install -d -m 700 "$HOME/.config/systemd/user"
install -m 600 scripts/remote-dashboard.service.example \
  "$HOME/.config/systemd/user/ecc-remote.service"
systemctl --user daemon-reload
systemctl --user enable --now ecc-remote.service
systemctl --user status ecc-remote.service
```

服务器需在用户退出登录后继续运行时，为该用户启用 linger。

```bash
loginctl enable-linger "$USER"
```

查看运行日志和本机监听。

```bash
journalctl --user -u ecc-remote.service -n 80 --no-pager
ss -ltn 'sport = :3456'
```

## 配置 Cloudflare 命名隧道

为 Dashboard 添加独立的完整域名，例如 `ecc.example.com`，并将整站请求转发到 `http://127.0.0.1:3456`。浏览器页面、附件和 `/api/remote/` API 使用同一域名。命名隧道可复用已有连接，也可单独运行，按实际隧道管理方式添加路由。

远程管理的隧道，在 Cloudflare 控制台的 Networking → Tunnels 中选择目标隧道，在 Routes 中新增 Published application。填写独立子域名和本机 Service URL。保留公网 `Host`，让它与 `publicOrigin` 相符。 [Cloudflare 回源配置](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/origin-parameters/)

本地管理的隧道可添加下面的 ingress 规则。已有配置中应保留其他应用路由，将 Dashboard 规则放在末尾 catch-all 之前。

```yaml
ingress:
  - hostname: ecc.example.com
    service: http://127.0.0.1:3456
  - service: http_status:404
```

隧道的 UUID 和 credentials-file 按原有配置保存。命名隧道的 ingress 以最后一条 catch-all 结束。 [Cloudflare 配置文件](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/local-management/configuration-file/)

ECC 页面使用流式响应传输会话和工具更新，工作台域名跳过代理缓存。Cloudflare Quick Tunnel 缺少 SSE 支持，部署使用命名隧道。 [Cloudflare Quick Tunnel 限制](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/#limitations)

可在域名前再加一层 Cloudflare Access，限定允许登录的邮箱或身份提供者。Access 应覆盖整个域名；启用 Tunnel 的 Protect with Access 或在回源前验证 Access JWT，保证该规则覆盖页面和 API。Dashboard 自己的访问密钥仍按配置保留。 [Cloudflare Access 部署说明](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/)

## 验证远程使用

使用实际公网域名登录后检查完整操作。

从主入口检查新会话选择项目和模型、工作树与基准分支、实时输出、搜索、置顶、重命名和归档。刷新后确认同一条会话可继续。在顶部切换主题，再依次打开各页面确认配色一致。

1. 选择项目，新建会话，发出请求并观察实时输出。
2. 任务运行时发送追问，检查立即追加与排队操作，再取消一条排队消息。
3. 处理一次工具审批，刷新页面，核对待处理审批和会话状态。
4. 停止正在执行的任务，在同一会话继续发送消息。
5. 切换网络或关闭页面后重新打开，核对历史、当前任务和排队消息。
6. 上传附件，检查会话能读取附件，登录后的浏览器能查看或下载对应文件。
7. 检查更名、置顶、归档、恢复、项目切换、技能选择、目标和代码变更。
8. 打开 Control Pane，核对原生会话和工作项，执行知识召回并打开两种协作视图。
9. 通过评审打开计划或 HTML，将一条批注发回并确认评审状态。
10. 检查记忆搜索、原文阅读与交接记录的作用域。在终端页启动原版 ECC2 并检查键盘操作。
11. 退出登录后打开 API 和附件地址，核对服务器要求重新登录。

本机 HTTP 成功只证明本机服务可达。公网验收需通过域名实际完成登录、实时输出和网络恢复，记录所用版本、时间与结果。

## 更新与恢复

更新前备份配置目录、Dashboard 状态目录和所用 Codex 会话存储。服务停止会断开正在执行的 Codex 进程，更新安排在当前任务结束后进行。更新 checkout 后重启用户服务，并按上面的流程核对新建、继续和审批。

```bash
systemctl --user stop ecc-remote.service
git pull --ff-only
npm ci --omit=dev
systemctl --user start ecc-remote.service
journalctl --user -u ecc-remote.service -n 80 --no-pager
```

如果 systemd 使用独立 Git worktree 作为发布目录，先在该目录安装锁定的运行依赖，再切换服务。用服务所用的 Node.js 版本安装依赖，验证线上控制面板能加载数据。控制面板读取已有 ECC2 数据库时会加载 `sql.js`，可用终端还需要 `node-pty` 的原生模块。

更换访问密钥后重启服务，并通过受控渠道交付新密钥。重启会撤销旧密钥签发的登录态。模型认证由配置的 Codex 用户环境管理，可在该环境下重新执行 `codex login`，再启动服务。
