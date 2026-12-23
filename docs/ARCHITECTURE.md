# CoDot Relay 架构与 GitHub Release 封装方案

> 目标：用**零外部邮件依赖、本地优先、安全审计、一键下载安装**的本地中转软件（CoDot Relay）替代 Gmail ↔ Dotmail 邮件链路，实现任意指挥端与多执行代理团队之间的可靠协作。

---

## 1. 为什么用本地中转替代 Gmail？

| 维度 | 原 Gmail ↔ Dotmail 方案 | CoDot Relay 本地中转方案 |
| --- | --- | --- |
| 投递延迟 | 受邮件到达与定时轮询限制（无法 30s 轮询） | 本机事件驱动（SSE / 长轮询 / 文件监听），毫秒级 |
| 隐私与合规 | 标题、正文与元信息经过外部邮件服务器 | 100% 留在本机 `127.0.0.1`，不联网也可运行 |
| 协议可靠性 | 依赖自由文本解析、邮件线程兼容、易循环 ACK | 强类型 JSON 信封 + 幂等去重 + 修订号状态机 |
| 可观测性 | 翻邮件线程查进度 | 内置本地 Web 看板，实时看任务板、消息流与证据 |
| 通用性与分发 | 绑定个人邮箱账号与平台连接 | 一键下载安装，开箱即用，开源可复用 |

---

## 2. 总体架构：单核多适配器（Core-First）

```text
                ┌──────────────────────────────┐
                │   Human User (Web UI / CLI)  │
                │    http://127.0.0.1:4782     │
                └──────────────┬───────────────┘
                               │ HTTP + SSE (Bearer Token)
┌────────────────┐   MCP/CLI   ▼   CLI / HTTP / Spool   ┌────────────────┐
│   Commander    │ ◄───────► ┌────────────────┐ ◄─────► │  Relay / Team  │
│ (Codex / etc.) │           │  codot-relay   │         │ (Dot / Workers)│
└────────────────┘           │   本地核心守护   │         └────────────────┘
                             │                │
                             │ • 状态机与路由  │
                             │ • 幂等去重      │
                             │ • 写边界校验    │
                             │ • SQLite/JSONL │
                             │ • 纯透传无决策  │
                             └───────┬────────┘
                                     │
                             ┌───────▼────────┐
                             │ Local Workspace│
                             │  (共享项目目录) │
                             └────────────────┘
```

### 核心设计原则
1. **总线绝对哑化（Dumb Pipe）**：守护进程只做校验、去重、路由、存储、推送与冲突检查，不调用任何大模型，不做摘要改写，不替人决策。
2. **单核多入口**：一份核心二进制/服务，同时暴露四种接入协议，兼容不同能力的代理：
   - **MCP Server（`codot mcp`）**：最适合 Codex、Claude Code、Antigravity、Cursor 等支持 MCP 的指挥端/代理。
   - **CLI（`codot assign / next / report / review / cancel / status / watch`）**：最适合拥有 Shell 权限的任何代理或脚本。
   - **Local HTTP + SSE API**：供 Web 看板、桌面托盘壳或自定义适配器实时订阅事件。
   - **Filesystem Spool（`~/.codot/spool` 或 `<workspace>/.codot/spool`）**：专门兜底**仅具备文件读写权限**的桌面代理（例如未开放 MCP/Shell 的代理）。
3. **单一真相源**：消息与任务状态持久化到本地 SQLite（附带可导出的 `events.jsonl` 审计日志），进程重启不丢单、不重派。

---

## 3. 核心模块划分

| 模块 | 职责 |
| --- | --- |
| `core/schema` | 定义 `MessageEnvelope`、`TaskRecord`、`ProjectConfig`、`AgentSlot` 与状态转移合法性校验（`ASSIGN` → `ACK` → `PROGRESS/BLOCKED` → `RESULT` → `REVIEW` → `DONE/REWORK`） |
| `core/store` | 本地 SQLite 持久化（WAL 模式），按 `(project_id, task_id, revision)` 管理任务快照，按 `message_id` 与业务键幂等去重 |
| `core/router` | 纯透传路由器：校验权限与写边界（检测并行任务 `allowed_paths` 重叠告警）、写入目标代理队列、通过 SSE/EventEmitter 唤醒等待者 |
| `core/guard` | 安全守卫：仅监听 `127.0.0.1`、首次启动生成随机 Token、校验 `workspace_root` 规范路径防穿越、限制消息体大小防大文件塞入总线 |
| `adapters/http` | 本地 REST API + SSE 事件流 + 嵌入静态 Web 看板 |
| `adapters/mcp` | 标准 stdio MCP Server，暴露 `codot_assign`、`codot_wait`、`codot_report`、`codot_review`、`codot_status`、`codot_cancel` |
| `adapters/spool` | 文件系统投递箱监听（`outbox/*.json` 校验入库后移入 `processed/` 或 `rejected/`；按目标写入 `inbox/<agent_id>/` 供无 Shell 代理读取） |
| `adapters/cli` | 人类与脚本统一的 CLI 入口（含 `codot init`、`codot up`、`codot ui`、`codot doctor`、`codot test-loop`） |
| `ui/` | 极简零构建依赖（或轻量静态打包）本地看板：项目切换、任务泳道、修订时间线、实时消息流、一键停工、Token 复制与接入命令生成 |

---

## 4. 关键 MCP 工具与 CLI 命令示例

### MCP 工具（Commander 零轮询省 Token）
- `codot_create_task`：创建并派发 `ASSIGN`（校验 `allowed_paths` 冲突）
- `codot_wait_event`：**阻塞式长等待**（支持按 `task_id` / `type` 过滤与超时），一旦 `RESULT` / `BLOCKED` / `REVIEW` 到达立即返回，彻底告别高频轮询
- `codot_get_task`：查询任务当前状态、修订历史与证据路径
- `codot_submit_review`：记录终审决定（`PASS` / `REWORK` / `ESCALATE`）
- `codot_cancel_task`：下发 `CANCEL` 停工指令
- `codot_send_report`：供作为 Worker/Reviewer 接入的代理回传 `ACK` / `PROGRESS` / `BLOCKED` / `RESULT`

### 极简 CLI 闭环（示例）
```bash
# 1. 初始化项目与宪章模板
codot init --workspace ./my-project

# 2. 启动本地中转与 Web 看板（默认 http://127.0.0.1:4782）
codot up

# 3. 跑通“单代理回环自检”（不接真实大模型，先验证链路）
codot doctor
```

---

## 5. 与 Dot / 桌面代理对接的现实边界

- **完全本地化直连**：只要目标代理具备本地终端、MCP 或授权文件夹读写能力，就能直接走 `codot CLI`、`codot MCP` 或 `spool/inbox + outbox`，完全摆脱 Gmail。
- **关于“唤醒机制”的诚实设计**：
  - 对于支持 MCP / CLI 长等待的代理（如 Codex 会话）：`codot_wait_event` 或 `codot watch` 可以在事件到达时**毫秒级即时唤醒**。
  - 对于仅在用户发话或平台自身调度时才读取本地目录的代理（如部分桌面云端代理）：CoDot Relay 负责**可靠持久投递、去重、看板提醒与可选桌面通知**；未来若该代理支持本地 webhook / 插件触发，只需新增一个 `adapters/<agent>` 即可平滑升级，无需改动核心协议。

---

## 6. 技术栈对比与 GitHub 一键 Release 方案

### 候选技术栈

| 方案 | 优点 | 缺点 | 推荐度 |
| --- | --- | --- | --- |
| **A. Node.js 24 + TypeScript（内置 `node:sqlite` + `node:http`）** | 当前本机已安装 Node v24.18，零重型依赖，开发测试最快；可发 `npm/npx` 包；CI 用 Bun compile 或 Node SEA 打包跨平台单文件可执行程序 | 单文件二进制体积略大（约 40–90 MB） | ★★★★★ **MVP 首选** |
| **B. Go 单文件二进制（+ embedded Web UI）** | 真正的零依赖小体积单文件（~10 MB）、启动极快、内存 <20 MB、交叉编译极稳、极适合 GitHub Release | 需先在本机安装 Go 工具链（或完全依赖 CI 构建） | ★★★★★ **长期发行最优** |
| **C. Tauri 桌面应用（`.msi` / `.dmg` / `.AppImage`）** | 原生托盘图标、开机自启、系统弹窗通知、标准安装包 | 编译链重（Rust + MSVC + WebView2），MVP 周期长 | ★★★☆☆ **Phase 2 外壳** |

### GitHub 一键下载安装 Release 流水线

1. **Tag 触发**：推送 `v0.1.0` 标签，GitHub Actions 自动矩阵构建：
   - `codot-windows-x64.exe`（便携单文件，双击即开服务 + 自动弹浏览器看板）
   - `codot-windows-x64-setup.exe`（Inno Setup 可选安装包：开始菜单 + 加入 PATH + 卸载器）
   - `codot-darwin-arm64.tar.gz` / `codot-darwin-x64.tar.gz`
   - `codot-linux-x64.tar.gz`
   - `SHA256SUMS.txt`（完整性校验）
2. **一行安装脚本**（放在 Release / README 顶部）：
   - Windows PowerShell：`irm https://github.com/25121596/CoDot-Dashboard/releases/latest/download/install.ps1 | iex`
   - macOS / Linux：`curl -fsSL https://github.com/25121596/CoDot-Dashboard/releases/latest/download/install.sh | sh`
3. **版本内自检与文档**：随包附带通用版 `CHARTER.md`、MCP 配置片段一键复制（看板内显示，自动填入本机路径与端口），让新用户 3 分钟内完成第一次 `codot doctor` 自检。

---

## 7. 安全与开源卫生清单

- [ ] 默认仅监听 `127.0.0.1`，拒绝非回环来源请求
- [ ] 随机生成 256-bit 本地 Token，保存在用户数据目录（如 `%LOCALAPPDATA%/codot/auth.token`），限制文件权限
- [ ] 仓库与示例不包含任何个人邮箱、用户名、绝对本机路径或私有项目名
- [ ] 写边界校验：规范化路径（`realpath`）并阻止 `..` 路径穿越与 symlink 越界
- [ ] 可选 HMAC / Token 校验 spool 消息来源，明确文档说明本地文件投递箱的安全假设（与当前 OS 用户同权限）
- [ ] 提供 MIT / Apache-2.0 License、README、`SECURITY.md` 与 GitHub Release 校验和

---

## 8. 建议落地路线图

- **M1（本地 MVP，可跑通闭环）**：Core schema + SQLite store + HTTP/SSE + CLI + MCP Server + File Spool + `codot doctor` 回环自检。
- **M2（可视化控制台）**：内置轻量 Web 看板（任务泳道、消息时间线、一键生成 Codex/代理接入配置、紧急停工按钮）。
- **M3（GitHub 一键 Release）**：GitHub Actions 自动打包 Win/Mac/Linux 可执行文件 + `install.ps1` / `install.sh` + `SHA256SUMS.txt` + 示例演示。
- **M4（可选桌面壳）**：在保持 `codot` 核心不变的前提下，用 Tauri 套一层托盘常驻、原生通知与 `.msi` 安装包。
