# CoDot Dashboard v0.2.4

> **【我们认为，5小时额度就应该能使用5小时】**  
> 仍在为codex额度不足而烦恼？还在被5小时限制所禁锢？总在抱怨Dot空有额度无法真正干活？或许你需要......

轻量、零外部依赖的**本地多代理中转与可视化仪表盘**，面向 **Codex（指挥）× Dots 本体（纯传话）× 1 号（首验）+ 2–6 号（执行）** 协作流。

- **只监测 + 可终止，派工与验收全回 Codex**；
- **内置真实 Codex 用量与 5h/7d 配额监控**（只读增量扫描 `~/.codex/sessions/**/*.jsonl`）；
- **首次打开自动注入当前版本宪章**，支持从 GitHub Release **一键更新软件与宪章**；
- **一键安装器 `CoDot-Setup-v0.2.4.exe`**：双击即可完成安装、桌面/开始菜单快捷方式、**自动安全配置 Codex MCP** 与插件暂存。

> 配套通用宪章见 [CHARTER.md](CHARTER.md)（v0.2.4），架构说明见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

---

## 多项目管理与调度

- 在看板点击「新建项目」，填写项目 ID 和现有目录的绝对路径。项目视图控制任务、队列、历史、消息与日志导出。「设为默认」只影响后续未指定项目的新任务。
- 六席、审查能力、实际写入路径和资源锁全局共享。「本项目停工」只终止选中项目的未完成任务。「全局停工」覆盖所有项目。
- MCP 使用 `codot_save_project` 注册项目，`codot_status` 可按 `project_id` 筛选。并行会话派工时显式传入 `project_id`，可省略已登记的目录。任务 ID 全局唯一，建议使用项目名前缀或自动编号。回执按任务 ID 追溯原项目。
- 同一轮就绪任务按优先级、等待时间及解除阻塞的收益排序，在六席上组合分配，保留更高优先级任务。已派发任务不抢占。点名超时改派保留人数和技能要求。
- 执行席提交 `BLOCKED` 时可填写 `payload.block_kind` 为 `ERROR` 或 `AWAITING_EVIDENCE`。终审返工自动生成下一修订并排队，执行席等待新 `ASSIGN`。终审通过需要本修订的成果及独立首验记录。

## Windows 一键安装（推荐）

从 [GitHub Release](https://github.com/25121596/CoDot-Dashboard/releases/latest) 下载 **`CoDot-Setup-v0.2.4.exe`**，双击运行即可（需要 Node.js >= 22.13，推荐 Node 24 LTS）：

也可以一行命令安装：

- **Windows PowerShell**：`irm https://github.com/25121596/CoDot-Dashboard/releases/latest/download/install.ps1 | iex`
- **macOS / Linux**：`curl -fsSL https://github.com/25121596/CoDot-Dashboard/releases/latest/download/install.sh | sh`

1. 解压安装到 `%LOCALAPPDATA%\Programs\codot\` 并加入 User `PATH`；
2. 创建桌面与开始菜单快捷方式 **CoDot Dashboard**；
3. 自动备份 `~/.codex/config.toml` 后写入 `[mcp_servers.codot]`（若你已手动配置过，则保留原配置不覆盖）；
4. 暂存 Codex 原生插件包至 `~/.codex/plugins/local/codot`；
5. 自动启动托盘 App 并注入 `v0.2.4` 宪章。

---

## 关于唤醒 Dot（Wakeup Ping）

- **状态、任务信封、代码、数据与审计日志** 100% 留在本机（`127.0.0.1` + SQLite + Spool + 共享目录）。
- **休眠唤醒**：若执行端平台（如 Dot）处于休眠状态且不监听本地文件事件，需要由用户自行配置**极简唤醒邮件**（仅发不含代码/正文的 `[CoDot][WAKE]` 通知），醒来后再从本地 `spool/inbox/` 或 MCP/CLI 读取任务。

---

## Linux 安装与使用

需要 Node.js >= 22.13（推荐 Node 24 LTS）。支持从源码本地安装或从 Release 一行安装：

```bash
# 方式 1：从本仓库源码直接安装（推荐本地开发/适配）
./scripts/install.sh --local

# 可选：同时开启登录自启托盘 / systemd 用户后台服务
./scripts/install.sh --local --autostart
./scripts/install.sh --local --systemd

# 方式 2：从 GitHub Release 一行安装
curl -fsSL https://github.com/25121596/CoDot-Dashboard/releases/latest/download/install.sh | sh
```

Linux 端适配特性：
1. 安装到 `~/.local/share/codot`，并在 `~/.local/bin` 生成 `codot` 与 `codot-tray` 启动器；
2. 写入 XDG 应用菜单入口（`~/.local/share/applications/codot-dashboard.desktop`）与 256px 图标，支持从 KDE/GNOME 应用启动器直接打开；
3. **原生 Linux 系统托盘**（`desktop/codot-tray.py`，零 pip 依赖）：自动适配 **PySide6/PyQt（KDE Plasma / Wayland StatusNotifierItem）** 或 **GTK3 + AyatanaAppIndicator3 / AppIndicator3（GNOME / XFCE）**，具备单实例锁、实时 ON/OFF 绿灰状态角标、一键切换开关、回环自检、打开 Spool 目录与全部停工；
4. **独立应用窗口与无头兼容**：有桌面环境时自动检测 Edge / Chrome / Chromium / Brave / Vivaldi 并以 `--app=` 独立窗口打开（回退 `xdg-open`）；SSH/无图形环境自动降级为无头日志提示，不崩溃；
5. 完整支持 `CODEX_HOME` 环境变量（统一作用于 MCP 配置、`AGENTS.md` 同步与 `~/.codex/sessions` 用量扫描）；
6. 卸载命令：`~/.local/share/codot/scripts/uninstall.sh`（加 `--remove-data` 可同时清理 `~/.codot`）。

---

## 常用 CLI

```bash
codot              # 启动服务并打开独立仪表盘窗口（无头环境自动输出 URL）
codot tray         # 启动系统托盘 App（Linux/Windows）并托管后台服务
codot serve        # 仅启动无头后台守护进程（127.0.0.1:4782）
codot mcp-install  # 自动安全写入 [mcp_servers.codot]
codot usage        # 查看本机真实 Codex Tokens 与 5h/7d 配额
codot heartbeat --agent worker-2 --scope other --activity "处理其他项目"
codot charter      # 查看当前受管宪章版本与 SHA-256
codot update check # 检查 GitHub Release 更新
codot doctor       # 环境、浏览器、托盘、systemd 与服务体检
```

---

## 从源码构建与发布

```powershell
npm test                                                         # 运行全部测试
powershell -ExecutionPolicy Bypass -File .\scripts\build-installer.ps1  # 构建 CoDot.exe + zip + CoDot-Setup.exe
git tag v0.2.4 && git push --tags                                # 触发 GitHub Actions 自动发版
```

## License

MIT — 见 [LICENSE](LICENSE)。


## 本地待命与返工通知

在每个执行端的常驻进程中接入 `node src/cli.mjs standby --agent worker-2`，替换为实际席位。标准输出每行一条 JSON 提醒，客户端按 task_id、revision、next_seq 查本地信封，确认仍为自己负责的有效任务后才执行并回 ACK。处理完后继续读下一行。断线自动重连，进程重启用 `--after 已处理序号` 恢复。监听本身不代表代理已接单。不要用脚本代替真实代理确认执行。

- MCP 客户端也可反复调用 `codot_standby`，指定 seat 和 after_seq，返回的 next_seq 用于续读。commander 默认只接收结果、评审、阻塞、超时和停工。自定义筛选用 `codot_wait_event` 的 recipient、types 与 compact=true。不同筛选条件分别维护游标。
- 任务 90 秒未响应，服务在下一次后台检查向原席位与 relay 投递 WAKE。180 秒仍未响应，向 commander 投递 ACK_TIMEOUT。每席每修订各一次，不改变任务状态，不重发邮件。宿主不监听本地通知时不能唤起休眠模型。
- 验收依 REVIEW_REQUEST 为准。收到 REVIEW_RELEASE 停止旧首验。CANCEL 优先，旧修订不得继续。待命客户端只读通知，实际任务仍需按授权执行。


## 六席全局调度

不传 assignees 或指定 auto，系统自动选席。点名时等待指定席位。默认技能是可修改的偏好配置，不代表实测能力。队列随空闲、终审、开关和后台调度更新。执行与首验互斥，最多三席并行首验，原作者跨修订回避。只用历史参与记录判定作者，请为同一任务保留 task_id。

- MCP：codot_create_task 支持 priority（0—100）、difficulty（1—5）、required_tags、depends_on、supports（被支援的受阻单号）。支援须单独授权，不自动拆分或扩大写入范围。依赖须终审 DONE。队列每等待一分钟加一分，受阻支援加20分。先按可用性、硬标签和难度筛选，再按关键词匹配、历史派单数和上次使用顺序分配。
- codot_pool 查询调度原因；codot_pool_profile 调整能力。CLI 示例：node src/cli.mjs pool，node src/cli.mjs profile --agent worker-2 --tags code,python --max 5，node src/cli.mjs assign --objective demo --tags code --priority 30。
- QUEUED 时 message 为 null，真正出队才生成 ASSIGN。按最新 REVIEW_REQUEST 领取首验；实际执行仍需代理监听。
- 看板默认展开最近完成的 5 条。清除仅隐藏当前浏览器里的 DONE 修订，可恢复；不删除审计记录、其他状态或后续新修订。
