# CoDot Dashboard 本地中转架构

CoDot 用本机服务替代 Gmail 与 Dotmail 之间的邮件转发。指挥端、执行端和看板共享同一份任务记录，按修订号核对交付与验收。源码、原始数据和大文件留在项目目录，消息传递目标、路径、证据和决定。

安装与启动见 [README](../README.md)，工具参数见 [MCP 参考](MCP.md)，可选模型接入见 [DeepSeek（直连模型）与 DSH](DEEPSEEK.md)。

## 进程与数据流

```text
MCP host ⇄ stdio ⇄ codot mcp ┐
CLI ─────────────────────────┼─ HTTP API ⇄ CodotService ⇄ SQLite
Web UI ⇄ HTTP + SSE ─────────┘                  ↑   │
File client → spool/outbox → SpoolWatcher ──────┘   │
File client ← spool/inbox ←─────────────────────────┘
```

- `src/cli.mjs` 的 `serve` 启动服务，`ui` 还会打开看板。`src/adapters/mcp.mjs` 把任务操作转给同一服务。看板通过 `src/adapters/server.mjs` 拉取状态、订阅 SSE 通知和按需加载详情。派工由指挥端发起。
- `src/core/service.mjs` 校验消息、协调调度和通知。`store.mjs` 用 Node.js 内置 SQLite，以 WAL 模式在数据目录的 `codot.db` 保存任务、队列和消息。可按项目导出 JSONL 审计记录。任务 ID 全局唯一，绑定项目和工作目录。
- 服务只监听 `127.0.0.1`，默认端口为 `4782`。除基础健康检查外，API 需要本机令牌。任务消息上限为 128 KiB。文件投递依赖操作系统目录权限，发件箱不接受指挥端派工、终审或代执行席确认停写。

## 六席调度与验收

`commander` 负责派工和终审，`relay` 负责转发。各项目共享六个动态席位，`reviewer-1` 和 `worker-2` 至 `worker-6` 均可在执行与独立首验之间切换。同一席不能同时担任两职，最多三席并行首验。执行端由宿主提供，安装看板不会创建或唤醒代理。

1. **排队与派工**　任务先进入 `QUEUED`。`scheduler.mjs` 综合项目配额、优先级、等待时间、依赖、写入冲突、技能和席位状态，实际分配后才生成 `ASSIGN`。批量预览复用调度逻辑并回滚事务，不发送指令。项目可分别用 `require_online` 和 `require_review_online` 要求执行席和首验席在线，单项任务可覆盖这两项设置。
2. **接单与交付**　执行端核对任务、修订和归属后回 `ACK`，用 `PROGRESS` 更新进度，遇阻回 `BLOCKED`。同一任务指派多席时，每席各交一份 `RESULT`，收齐才进入 `PENDING_REVIEW`。
3. **独立首验**　首验排除该任务历次修订的执行参与者、复用成果的原参与者、远程席和专用模型席。首验席按队首最新的 `REVIEW_REQUEST` 确认归属，认领使用 `request_seq`。收到 `REVIEW_RELEASE` 后停止旧首验。联合构建期间的 `REVIEW_PREVIEW` 只允许预阅。首验席提交 `REVIEW` 后任务进入 `PENDING_FINAL`，上报 `ESCALATE` 则转入阻塞。
4. **终审**　`reviews.mjs` 汇总当前修订的原始交付、风险和独立首验记录。指挥端按修订号与 `review_seq` 核验待审项，逐项决定。`PASS` 完成任务，`REWORK` 生成下一修订重新排队，`ESCALATE` 转入阻塞。启用 `require_evidence` 后，终审通过还需要有效的文字证据或经核验的跟踪输出。

## 写入范围、依赖与停写

- **物理路径**　`writes.mjs` 在入队时记录工作目录身份，派工时复核。调度器跨项目比较 `allowed_paths` 与 `track_outputs` 覆盖的实际路径，并检查 `resource_locks`。同时保留声明的路径、固定前缀的解析路径和已明确列出文件的硬链接身份。通配符不会触发整棵目录树的扫描。若任务要穿过通配子目录下的链接，请将具体文件及其真实路径列入写入范围，或让相关任务使用同名资源锁。目录链接改向后同时保护原路径与当前路径。锁覆盖执行、待首验和待终审阶段。外部进程的实际写权限由宿主控制。
- **依赖修订**　声明 `depends_on` 的任务要等上游进入 `DONE` 才能派发。默认在派工时绑定上游修订，即使只交付文字也会复核。`dependency_mode=order_only` 仅约束开工顺序。联合集成 `integrates` 可在同批输入交齐后开始，集成和预核按交接时的输入修订验收。共享证据的各项仍需分别首验和终审。
- **文件证据**　`ledger.mjs` 在派工时记录 `track_inputs` 的摘要，在交付齐全时记录 `track_outputs` 的摘要，通过验收前重新校验。显式复用已批准的缓存成果仍须重新验收。
- **停写确认**　暂停调度保留任务。取消单项、项目停工或全局停工会发出 `CANCEL`。若任务声明了写入范围或资源锁，`stops.mjs` 会为已接单或报告进度、尚未交付的执行端保留席位和锁。多人任务即使没有声明写入范围也适用。若同伴报告阻塞，服务会向仍在执行的席位发出 `STOP_REQUEST`。受影响的席位或核实后的指挥端按任务、原修订和席位逐一提交 `STOPPED`。暂停期间仍可确认，超时和服务重启都不会自动释放占用。

## 回执与恢复

消息以 `message_id` 和业务键去重。重试应沿用原请求内容和标识。事件序号 `seq` 供长轮询续读，客户端处理完当前页再保存 `next_seq`。原生席的待命长轮询和有效的 `PULSE` 心跳可表明在线，但都不代表接单。服务重启后需重新建立在线状态，断线恢复时可用项目检查点和待验列表核对遗漏。

`spool.mjs` 定期扫描 `spool/outbox/*.json`，将已处理和拒绝的文件分别归入 `processed` 与 `rejected`。服务在同一笔事务中保存消息和待投递记录，提交后向 `spool/inbox/<席位>/` 写入 JSON 和 Markdown 副本。即使在首次写文件前中断，重启后也能继续投递。`runtime.mjs` 按剩余收件人重试，跳过失效的派工和验收请求。文件写成后、投递记录更新前中断，可能再次写入同名文件。客户端应按 `message_id` 去重。

派工后 90 秒仍无响应，服务会在后台检查时发送 `WAKE`，180 秒仍无响应则通知指挥端 `ACK_TIMEOUT`。提醒不会代替回执或验收。

## 模型与用量边界

- 调度服务不主动调用模型。MCP 或 CLI 显式发起的对话由客户端适配器处理，发送前检查 CoDot 开关。对话只发送指定文本，不自动附加项目文件，也不产生任务交付或验收决定。可选的独立执行端另行运行并占用专用席位，见源码中的 `extras/worker/README.md`。安装包不含该执行端。
- `src/adapters/dsh.mjs` 只连接本机 DSH 桥。关联的 Harness 会话可能使用远程处理，提问须显式设置 `allow_remote=true`。投递结果不明时用原 `request_id` 查状态，避免重复发送。DSH 沿用关联会话的模型。
- `deepseek.mjs` 支持 Ollama 和兼容 Chat Completions 的接口。直连模式接受任意合法的准确模型 ID（如 `deepseek-v4.1-flash`、`deepseek-r1:1.5b` 等）并核对响应模型精确一致。本机 Ollama 还会先核实已安装的本地标签（排除 cloud/remote 标签）。远程端点须使用 HTTPS，并同时在环境和本次请求中授权。
- `src/core/codexUsage.mjs` 增量读取本机 Codex 会话日志。配额窗口取自最近的 `rate_limits` 样本，CoDot 开启期间的用量增量包含其他会话。`flow.mjs` 按 `RESULT` 中的 `payload.model_usage` 汇总执行端上报的用量与费用，缺报项保持未知。

## 持续集成与发布

源码中的回归工作流 `.github/workflows/ci.yml` 对拉取请求和推送到主分支的变更使用只读仓库权限，在 Windows 和 Ubuntu 上用 Node.js 22.13.0 与 24.x 运行 `npm run test:ci`，核对生成的 MCP 参考并测试主程序与可选执行端。Windows 的 Node.js 24.x 作业还验证安装器和托盘。

源码中的发布工作流 `.github/workflows/release.yml` 可手动启动或由 `v*` 标签触发。测试后构建 Windows 安装器和托盘、通用 ZIP、Debian 包与通用 tar.gz，检查 Windows 首次运行、托盘提醒和 Linux 包入口，再汇总安装脚本并生成 `SHA256SUMS.txt`。仅在标签与项目版本匹配且构建通过时发布 GitHub Release。
