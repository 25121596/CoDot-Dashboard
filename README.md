# CoDot Dashboard v0.3.2

在 Codex 里交代任务，用一个本地看板查看多个项目、执行席和验收进度。支持按项目停工、断线恢复和本机 Codex 用量统计。看板通过本地服务协调工作，基础功能无需下载 AI 模型。

> **v0.3.2 新增**　直连模型适配器放宽支持任意合法准确模型 ID（如 `deepseek-v4.1-flash`、`deepseek-r1:1.5b` 等），统一本机 Ollama 云端标签拦截与 `<think>` 处理口径；CI 新增 Arch Linux 回归测试。详见 [模型接入指南](docs/DEEPSEEK.md)。

[使用要点](#coordination) · [MCP 工具索引](docs/MCP.md) · [模型接入指南](docs/DEEPSEEK.md) · [从源码构建](#build-from-source)

### [下载 Windows 正式版 ↓](https://github.com/25121596/CoDot-Dashboard/releases/latest)

[Linux 与 macOS](#unix-quickstart) · [其他下载与校验值](https://github.com/25121596/CoDot-Dashboard/releases/latest) · [使用手册](docs/v0.3.0.md)

以下步骤适用于 v0.3.2。若发布页显示较早版本，可按[该版说明](https://github.com/25121596/CoDot-Dashboard/releases/latest)安装，或从[本分支源码构建](#build-from-source)体验新功能。

1. **下载**发布页 Assets 中的 `CoDot-Setup-v版本号.exe`。Windows 只需要这一个文件。`CoDot.exe` 是托盘程序，不能单独安装。
2. **双击并确认安装**。看板会自动打开。已有可用的 Node.js 会直接复用，缺少时安装器会在确认后下载并校验专用运行文件。首次补齐需要联网。
3. **连接项目**。打开 Codex 的项目对话。如果安装时 Codex 已经在运行，先重启一次。在看板「快速开始」点「复制接入指令」，粘贴到对话并发送。看到「项目已接入」即可确认连接成功。

![首次启动时的快速开始面板](.github/assets/quick-start.png)

看板跟随系统切换明暗主题。桌面端可在左侧切换六个视图，窄屏下使用顶部导航，点「工具」可打开快速开始、接入配置和日志导出。在「任务与日志」中，可用 Tab 选中任务或消息，按 Enter 或空格查看详情，按 Esc 关闭。

**准备好开始协作了吗？** 看板会显示实际在线待命席位。已有执行端时，可以直接在 Codex 里说「用 CoDot 检查这个项目的测试覆盖情况，只给建议，不修改文件」。尚未接入 Dot 时，点「复制 Dot 指令」，发给有本机文件权限的 Dot。执行席需要由你自己的客户端提供。单独安装看板不会创建六个代理或自动唤醒休眠中的客户端。

<details>
<summary>首次打开遇到问题</summary>

- **找不到 codot_connect**　先点「快速开始」中的「自动配置」（未配置时显示），重启 Codex，再打开项目对话。已有手动配置时请在「接入配置」核对路径，自动安装会保留手动设置。
- **浏览器让我输入令牌**　从桌面快捷方式或托盘菜单重新打开，启动器会自动带入本机凭据。不要把令牌发给别人。
- **0 席在线**　说明尚未收到有效监听或心跳。请让执行客户端访问看板标出的本机收件箱。回环自检只验证本地中转。
- **下载运行环境失败**　可自行安装支持内置 SQLite 的 Node.js 24，再双击原安装器。已有 Node.js 时安装器无需下载运行文件。

</details>

[协作宪章](CHARTER.md) · [架构说明](docs/ARCHITECTURE.md)

<a id="coordination"></a>

## 本分支使用要点

**从旧版切换时先核对实际运行的代码。** 升级到 v0.3.2 后请先确认本机中转和 MCP 都指向新版。运行 `node src/cli.mjs charter` 查看受管宪章路径，核对内容并备份个人改动。若需刷新，可运行 `node src/cli.mjs charter inject`。同版本不会自动重写已有宪章。另行安装的插件技能也要核对来源。

**先核对项目和派工计划。** 用 `codot_connect` 或 `codot_save_project` 登记项目，派工时显式传 `project_id`。CLI 单项派工支持 `--project`，批量预演直接读取文件中的项目。未知标志、未登记项目和相互冲突的路径会被拒绝。项目改址后使用新任务 ID，原单仍保留历史路径。

1. 将下方示例中的 `demo` 替换为已登记的项目 ID，保存为 `batch.json`，先运行 `node src/cli.mjs preview --file batch.json` 或调用 `codot_preview_batch`。查看任务的项目、工作目录、排队原因和可选首验席。预演不派单，实际结果会随席位状态变化。
2. 用 `codot_create_batch` 正式提交。一张单指定多人时，每位执行者分别提交 `RESULT`，交齐后统一首验。需要动用全部六席时，将五个独立输入和一个集成任务拆成六张单。预留独立审核人。
3. 对可重试的创建请求提供稳定的 `message_id`，CLI 用 `--message-id`。建议按原参数重发整批请求，每项沿用原 `message_id`。重试集成任务时，须同时提交其输入项。改变目标或主动发起下一修订时使用新 ID。
4. 普通 `depends_on` 等待上游终审，并保存上游修订。若仅要求先后顺序，可设 `dependency_mode="order_only"`。上游取消会提示受影响的普通下游，指挥端可重建上游、替换依赖或单独取消下游。

**写入范围与停工。** `allowed_paths` 和 `track_outputs` 都参与跨项目冲突检查。目录、通配符、已解析路径和同名 `resource_locks` 会影响能否并行。收到 `CANCEL` 后先停止写入和相关子进程。已开始工作的执行席可能继续占用路径和资源，超时提醒不会替代停写确认。

```sh
node src/cli.mjs pending-stops --project demo
# 实际核实写入停止后，用返回的任务、修订和席位替换示例值
node src/cli.mjs confirm-stopped --project demo --task export-1 --rev 1 --seat worker-2 --from worker-2 --stopped
```

对应 MCP 工具为 `codot_pending_stops` 和 `codot_confirm_stopped`。执行席可以确认自己已停止，指挥端可以在核实后代为确认。暂停期间仍可确认。服务重启后继续保留未确认的占用。

**验收与返工。** 终审收件箱与总览按相同顺序选取本批任务。用 `codot_detail` 传入项目、任务和当前修订，核对验收条件、每席原始风险、产物、首验意见和终审证据。`require_evidence=true` 要求提交可核对的证据或通过已跟踪输出的检查。指挥端处理已升级的任务时，明确提交 `REWORK`、当前 `revision` 和升级记录的 `review_seq`。

**在线与用量。** 连接、派发、接单和报告进度分别统计。项目的 `require_online` 与 `require_review_online` 可独立设置，任务可显式覆盖。默认允许文件收件箱。启用后需要相应的在线席位。Codex 配额以实际采样窗口为准，本机日志可能包含其他会话。执行端用量来自各自回执，缺失和过期会单独标记。两者都不能推算 Dot 账户余额。

**历史与导出。** 「任务与日志」保留当前任务并按页读取历史，每页默认 20 条。`GET /api/state?view=classic&project_id=demo&limit=20` 的 `history.next_cursor` 用作下一页的 `cursor`。切换项目时重置游标。完整导出独立于可见页，不带 `view` 的状态查询保留兼容行为。

---

## 0.3.0 轻量看板与协作恢复

首页按需展示项目决策、席位连接和交接记录。依赖图、时间线、效率分析、证据核对及完整日志分开加载。连续消息合并刷新，返回后台标签页时自动同步。指挥端可只取新增事件和精简回执，需要验收时再调取原始证据。默认安装沿用一个本地服务，无需模型或额外依赖。

**验收不必等整批交齐。** 极速模式下，空闲的独立席可以在联合构建期间只读预阅。首验完成即通知指挥端，打开总览即可看到谁在等、等了多久、哪些后续任务会解锁。Windows 托盘在终审积压 30 秒后提醒，可在菜单关闭。「复制 Codex 核验指令」只带任务标识，指挥端仍逐项核对成果并决定。

详见 [使用说明与派工示例](docs/v0.3.0.md)，包含简报、检查点、断线恢复、并行预核、历史调度和可选证据复用。

## 流水线调度

默认启用极速模式。通过看板顶部选择模式，设置随服务重启保留。切换不会抢占已经开始的工作。

|模式|并发席位上限|每次批量派工上限|项目选择|
|---|---:|---:|---|
|极速 turbo|6|24|全项目按优先级、等待时间及解除阻塞收益调度|
|均衡 balanced|6|12|默认项目加 100 分，有空位时承接其他项目|
|节能 eco|3|3|仅向默认项目新派执行任务，继续处理待验成果|

在项目视图中打开「配额与在线要求」，设置执行席上限、优先保障数、优先级与在线要求。保障是优先分配可用席位，允许借用，不会越过技能、依赖、路径或资源锁限制。首验按负载在 1–3 席之间动态分配，集成任务使用常规执行席。看板继续只管理调度策略与停工，派工通过 Codex。

### 批量派工与联合集成

使用 `codot_create_batch` 投递整批新任务。每项提供全局唯一 ID 和具体目标。独立任务可以提前排队，执行席交付即参与下一次调度。普通 `depends_on` 仍等待终审通过。示例请求如下。

```json
{"tasks":[
  {"project_id":"demo","task_id":"scene-ground","message_id":"scene-ground-req-1","objective":"调整地面材质并提交文件","allowed_paths":["ground"]},
  {"project_id":"demo","task_id":"scene-light","message_id":"scene-light-req-1","objective":"调整环境光并提交文件","allowed_paths":["light"]},
  {"project_id":"demo","task_id":"scene-build","message_id":"scene-build-req-1","objective":"集成并提交同机位对比图","integrates":["scene-ground","scene-light"],"allowed_paths":["preview"],"resource_locks":["gpu"],"preferred_seat":"worker-6"}
]}
```

联合集成要求同批、同项目、互相独立、无前置依赖的输入。写入路径和资源锁应互不重叠。把共用构建锁只放在集成任务上。所有输入到达 RESULT 后，集成席收到一次 ASSIGN 和 `shared_inputs`。提交构建结果后，首验请求携带共享证据 `bundle`。优先分配同一独立审核人，若六席全部参与则按单排除各自作者。每个修订仍需各自的首验、终审。阻塞时指挥端可要求返工。取消尚未集成的输入会取消排队中的构建并释放其他输入的首验。

### 首验与调度接口

- `codot_review_claim` 传入 task_id、revision、seat 和最新 REVIEW_REQUEST 的 request_seq（使用 standby 的 request_seq，提醒消息的 next_seq 仅用于续读）。action 为 claim 时认领或续期 10 分钟，release 时主动释放。长任务须在到期前续期。失去资格、到期或释放后可重新派发。读取通知本身不会代替确认。
- `codot_review_batch` 传入 from 和 reviews，按当前队首顺序逐条提供 task_id、revision、verdict 和证据。逐条检查返回值，部分成功时仅重试未通过的项。指挥端使用独立的终审调用。
- `codot_speed` 设置 mode，或传入 project_id、priority、min、max、require_online、require_review_online。使用 `codot_status` 检查 speed 和项目列表。
- 对应 HTTP POST 接口为 `/api/batch`、`/api/review-claim`、`/api/review-batch`、`/api/speed`。升级后重启后台与 MCP 连接以载入新工具。

## 多项目管理与调度

- 在看板点击「新建项目」，填写项目 ID 和现有目录的绝对路径。项目视图控制任务、队列、历史、消息与日志导出。「设为默认」只影响后续未指定项目的新任务。
- 六席、审查能力、实际写入路径和资源锁全局共享。「本项目停工」只终止选中项目的未完成任务。「全局停工」覆盖所有项目。
- MCP 使用 `codot_save_project` 注册项目，`codot_status` 可按 `project_id` 筛选。并行会话派工时显式传入 `project_id`，可省略已登记的目录。任务 ID 全局唯一，建议使用项目名前缀或自动编号。回执按任务 ID 追溯原项目。
- 同一轮就绪任务按优先级、等待时间及解除阻塞的收益排序，在六席上组合分配，保留更高优先级任务。已派发任务不抢占。点名超时改派保留人数和技能要求。
- 执行席提交 `BLOCKED` 时可填写 `payload.block_kind` 为 `ERROR` 或 `AWAITING_EVIDENCE`。终审返工自动生成下一修订并排队，执行席等待新 `ASSIGN`。终审通过需要本修订的成果及独立首验记录。

## 安装细节

Windows 安装器将程序写入 `%LOCALAPPDATA%\Programs\codot`，创建桌面和开始菜单快捷方式，配置 Codex MCP，暂存本地插件。首次向已有配置追加托管区块前会创建备份。自定义 Codex 目录可用 `CODEX_HOME` 指定。升级前先等正在运行的工作结束，再运行新安装器。

<a id="unix-quickstart"></a>

## Linux 与 macOS 快速安装

请先准备 Node.js 22.13 或更高版本，推荐 24。运行以下命令安装并启动看板。

```sh
curl -fsSL https://github.com/25121596/CoDot-Dashboard/releases/latest/download/install.sh | sh
"$HOME/.local/bin/codot" ui
```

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

[v0.3.0 的发布附件](https://github.com/25121596/CoDot-Dashboard/releases/tag/v0.3.0) 提供通用压缩包和安装脚本。Debian / Ubuntu 用户可从源码构建 `.deb`。后续版本请检查相应发布页的附件。获得本地包后可用 `sudo apt install ./codot-dashboard_*_all.deb` 安装，系统需提供满足版本要求的 `nodejs` 软件包。安装后从应用菜单或运行 `codot ui` 打开看板。如需配置 Codex MCP，请用普通用户运行 `codot mcp-install`。

在 Linux 上安装 Node.js 和 `dpkg-deb` 后，运行 `./scripts/build-linux.sh` 即可在 `dist/linux/` 构建上述 deb 和 `codot-v<版本>-universal.tar.gz`。解压通用包后，在解压出的项目目录运行 `./scripts/install.sh --local`。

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
codot usage        # 查看本机全部 Codex 会话的用量与实际采样窗口
codot deepseek status --provider r1    # 列出本机已安装的 R1 模型
codot deepseek status --provider dsh   # 检查连接，不唤醒会话
codot heartbeat --agent worker-2 --scope other --activity "处理其他项目"
codot charter      # 查看当前受管宪章版本与 SHA-256
codot update check # 检查 GitHub Release 更新
codot doctor       # 环境、浏览器、托盘、systemd 与服务体检
```

---

<a id="build-from-source"></a>

## 从源码构建与发布

```powershell
npm test                                                         # 源码包含可选执行端时一并测试
npm run test:ci                                                  # 要求完整源码并检查 MCP 文档
npm run docs:mcp                                                 # 工具定义变化后更新索引
powershell -ExecutionPolicy Bypass -File .\scripts\build-installer.ps1  # 构建 CoDot.exe + zip + CoDot-Setup.exe
```

从源码启动看板可运行 `node src/cli.mjs ui`。Windows 安装包位于 `dist/`，文件名沿用 `package.json` 中的版本号。拉取请求在 Windows 和 Linux 分别运行 Node.js 22.13.0、24.x 的回归测试。发布工作流由维护者另行触发。

## License

MIT — 见 [LICENSE](LICENSE)。


## 本地待命与返工通知

在每个执行端的常驻进程中接入 `node src/cli.mjs standby --agent worker-2`，替换为实际席位。标准输出每行一条 JSON 提醒，用 `task_id`、`revision` 和消息序号查本地信封。优先使用 `notification_seq`，缺省时使用 `next_seq`。暂停时紧急通知可越序到达，始终用 `next_seq` 续读。确认派工仍有效且属于自己后才执行并回 ACK。处理完后继续读下一行。断线自动重连，进程重启用 `--after 已处理序号` 恢复。监听本身不代表代理已接单。不要用脚本代替真实代理确认执行。

- MCP 客户端也可反复调用 `codot_standby`，指定 seat 和 after_seq，返回的 next_seq 用于续读。commander 默认只接收结果、评审、阻塞、超时和停工。自定义筛选用 `codot_wait_event` 的 recipient、types 与 compact=true。不同筛选条件分别维护游标。
- 任务 90 秒未响应，服务在下一次后台检查向原席位与 relay 投递 WAKE。180 秒仍未响应，向 commander 投递 ACK_TIMEOUT。每席每修订各一次，不改变任务状态，不重发邮件。宿主不监听本地通知时不能唤起休眠模型。
- 验收依 REVIEW_REQUEST 为准。收到 REVIEW_RELEASE 停止旧首验。收到 `CANCEL` 或 `STOP_REQUEST` 时优先停写，核实子进程已经停止后再按上文逐席确认。旧修订不得继续。待命客户端只读通知，实际任务仍需按授权执行。


## 六席全局调度

不传 assignees 或指定 auto，系统自动选席。点名时等待指定席位。默认技能是可修改的偏好配置，不代表实测能力。队列随空闲、终审、开关和后台调度更新。执行与首验互斥，最多三席并行首验，原作者跨修订回避。只用历史参与记录判定作者，请为同一任务保留 task_id。

- MCP：codot_create_task 支持 priority（0—100）、difficulty（1—5）、required_tags、depends_on、supports（被支援的受阻单号）。支援须单独授权，不自动拆分或扩大写入范围。依赖须终审 DONE。队列每等待一分钟加一分，受阻支援加20分。先按可用性、硬标签和难度筛选，再按关键词匹配、历史派单数和上次使用顺序分配。
- codot_pool 查询调度原因；codot_pool_profile 调整能力。CLI 示例：node src/cli.mjs pool，node src/cli.mjs profile --agent worker-2 --tags code,python --max 5，node src/cli.mjs assign --objective demo --tags code --priority 30。
- QUEUED 时 message 为 null，真正出队才生成 ASSIGN。按最新 REVIEW_REQUEST 领取首验；实际执行仍需代理监听。
- 看板默认展开当前页最近完成的 5 条。隐藏操作只影响当前浏览器的本页 DONE 修订，可随时恢复，审计记录和后续新修订保留。
