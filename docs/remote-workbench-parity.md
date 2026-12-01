# ECC 远程工作台功能对照

工作台从同一域名访问原版 ECC 能力目录、Control Pane、Plan Canvas、UI Canvas、Memory Vault 和 ECC2 终端。浏览器登录覆盖这些页面及其 API。新增的 Codex 会话页使用同一导航，模型任务仍在服务器配置的项目目录中执行。

| 原版组件 | 远程入口 | 保留的操作 | 主要实现 |
| --- | --- | --- | --- |
| Web Dashboard | `/catalog` | 代理、技能、命令、规则、MCP、钩子、活动列表，搜索、筛选、详情、复制、主题和语言选择 | `scripts/dashboard-web.js` |
| Control Pane | `/control` | 会话状态、工作树、任务看板、领取和移动任务、知识图谱同步与检索 | `scripts/lib/control-pane/` |
| 控制平面视图 | `/control/control-plane` | 原版任务投影、事件、邻近关系和资源清单 | `scripts/lib/control-pane/control-plane-view-ui.js` |
| 代理空间视图 | `/control/proximity` | 原版三维空间、代理位置和关联信息 | `scripts/lib/control-pane/proximity-viz.js` |
| Plan Canvas | `/review` | 打开项目计划、批注、聊天、批准、要求修改、结束和重新打开，与代理的等待和回复 | `scripts/lib/plan-canvas/` |
| UI Canvas | `/review` 选择界面编辑 | 打开 HTML、选择元素、编辑和提交变更、交接与导出 | `scripts/lib/ui-canvas/` |
| Unified Memory | `/memory` | 初始化、保存、交接、按范围和工具检索、读取原文与关联、检查记忆库 | `scripts/lib/memory-vault.js` |
| ECC2 终端 | `/terminal` | 运行原版 `ecc-tui dashboard`，键盘输入、调整尺寸、重连、分离和停止 | `ecc2/src/tui/` |
| Codex 会话 | `/sessions` | 新建、继续、实时输出、审批、追问、排队、停止、附件、工作树、置顶、归档、目标和导出 | `scripts/lib/remote-dashboard/sessions.js` |
| 独立 T3Code 会话 | 会话侧栏 | T3Code 在线时只读查看会话列表和消息 | `scripts/lib/remote-dashboard/t3-history.js` |

Control Pane 使用配置指定的 ECC2 数据库和 ECC 状态库。Codex 远程会话以真实记录加入控制面板，原生 ECC 任务与状态继续读取各自的数据源。知识图谱操作和终端使用相同的服务器端 ECC2 程序及配置。

Plan Canvas 和 UI Canvas 只打开配置项目中的 Markdown 或 HTML 文件。原版评审界面继续运行在挂载后的路径下，产物保留沙箱，附件和同目录资源受项目路径约束。代理通过工作台注入的本地环境连接同一个评审进程。

Memory Vault 通过原版函数保存 Markdown 记忆。项目、团队和用户范围可明确选择，网页显示来源文件和原生审核状态。用户个人范围需要主动选择，保存和交接沿用原版创建条目的规则。

## 验证方式

`tests/remote-dashboard/workbench.test.js` 使用临时项目、数据库和记忆目录，验证共享登录、返回地址、六个导航入口、跨页面请求校验和真实 ECC 存储操作。浏览器用例通过手机尺寸 Chromium 验证导航、保存和读取记忆，以及 Plan Canvas 反馈刷新保留。

```bash
node --test tests/remote-dashboard/workbench.test.js
```

运行浏览器用例时，设置 `ECC_REMOTE_PLAYWRIGHT` 为可加载的 Playwright 模块绝对路径，设置 `ECC_REMOTE_CHROMIUM` 为 Chromium 程序绝对路径。

```bash
ECC_REMOTE_PLAYWRIGHT=/absolute/path/to/playwright-core \
ECC_REMOTE_CHROMIUM=/absolute/path/to/chromium \
node --test tests/remote-dashboard/workbench.test.js
```

终端的 PTY 行为、各原版页面的细节操作和会话生命周期另外由对应模块测试验证。测试结果应同时记录真实程序、浏览器和公网连接的检查范围。

GitHub App、外部连接器和云端算力依赖相应服务的安装与账号授权。原版的入口和配置继续按该服务的要求使用，数据来源与执行结果由实际连接返回。
