# 在 CoDot 中使用 DeepSeek（直连模型）与 DSH

当前源码提供两种显式对话方式。它们共用 `codot_deepseek_status` 和 `codot_deepseek_ask` 两个 MCP 工具，CLI 使用相同的适配器。安装看板不会下载模型、启动 DSH 或使用远程服务。查询状态无需开启 CoDot，发送消息须连接已开启的本机 CoDot 服务。

| 目的 | 选择 | 如何确认 |
| --- | --- | --- |
| 直连本机 Ollama 或兼容 Chat Completions 的指定模型（如 `deepseek-v4.1-flash`、`deepseek-r1:1.5b` 等） | `provider="r1"`（保留历史参数名兼容） | 本机 Ollama 先查本地标签（排除 cloud/remote 标签）；发送时指定完整准确模型 ID，并核对响应 `model` 精确一致 |
| 通过已有桥接联系 DeepSeek Harness | `provider="dsh"` | 先查连接状态，沿用关联会话的模型。桥接本身无法保证对端使用特定型号 |
| 将一个模型的回答作为可审计的任务成果 | 独立执行端，见源码中的 `extras/worker/README.md` | 为指定席位和任务设置相同型号。交付后仍须独立首验和指挥端终审 |

直接对话只发送你提供的文本和必要的协议字段，不会自动读取项目文件、附加聊天历史、执行返回内容或生成审核决定。远程处理需要明确授权，额度和计费由实际执行的客户端或服务决定。CoDot 没有读取 Dot 账户余额的接口。

## 直连模型（Ollama / Chat Completions）

在 Codex 中使用前，先用 `node src/cli.mjs mcp-status` 检查已有配置。要注册本分支的 MCP，可运行 `node src/cli.mjs mcp-install` 并重启 Codex。若已有手动配置，请先核对其路径。该命令只配置 MCP，不更新已安装的插件技能。切换版本时请参阅 [本分支使用要点](../README.md#coordination)。

先启动本地 Ollama 并准备所需模型。以下命令在包含本功能的源码根目录运行。只有安装了从这份源码构建的版本才能改用 `codot`。检查端口上是否有旧版中转运行，避免新旧服务共用同一数据目录。需要时在另一个终端运行 `node src/cli.mjs serve` 并开启 CoDot。

```sh
node src/cli.mjs deepseek status --provider r1
node src/cli.mjs deepseek ask --provider r1 --model deepseek-v4.1-flash --text "只回答 17 加 25 的结果。"
```

直连模式支持任意合法的准确模型 ID（长度 1–100，仅含字母、数字及 `._:/-`，以字母或数字开头，例如 `deepseek-v4.1-flash`、`deepseek-r1:1.5b`、`deepseek-chat` 或 `deepseek-ai/DeepSeek-R1`）。请求和回复的 `model` 标识必须精确一致，服务端负责正确加载该标识对应的权重；不会自动改换模型或转向另一家服务。

- `ready` 会列出识别到的本机 Ollama 标签。明确标为远程/云端的标签（`remote_host` / `remote_model`）会被过滤。`model_missing` 表示没有匹配标签，`unreachable` 表示本机服务或模型列表不可用。
- `codot_deepseek_ask` 的 MCP 参数示例为 `{"provider":"r1","model":"deepseek-v4.1-flash","text":"仅检查这段文字有无歧义。"}`。结果包含 `answer`、`model` 和 `total_tokens`。未提供有效计数时为 `null`。截断、报错、缺少最终答案或型号不符的响应均视为失败。
- 文本上限为 32,768 个 UTF-8 字节。CLI 支持管道输入 `--stdin`，与 `--text` 二选一。直连等待时间默认为 90 秒，可用 `--timeout` 或 MCP 的 `timeout_seconds` 设为 1 至 300 的整数。

### 自定义模型服务

在启动 CLI 或 MCP 客户端的进程环境中配置。修改后重启该客户端。工具参数不能覆盖目标地址。请只使用受信任的端点，尤其要确认回环代理是否会继续向外转发数据。

| 变量 | 作用 |
| --- | --- |
| `CODOT_R1_ENDPOINT` | 默认 `http://127.0.0.1:11434/api/chat`。也可设置完整的兼容 `/v1/chat/completions` 地址。回环主机用 `127.0.0.1` 或 `[::1]` |
| `CODOT_R1_API_KEY` | 仅供显式指定的 Chat Completions 端点使用。不要写入项目、命令参数或消息正文 |
| `CODOT_R1_ALLOW_REMOTE` | 外部服务必须使用 HTTPS，设置此变量为 `1`，且每次发送同时传入 `allow_remote=true` 或 CLI 的 `--allow-remote` |

端点不接受内嵌凭据、查询参数或片段，不跟随重定向。只有本机 Ollama 会探测模型列表。其他端点（包括本机 Chat Completions）的状态仅返回 `configured` 和 `verified:false`，查询时不会发送凭据。请核对供应方实际返回的 `model` 字段与请求一致。

## 使用已关联的 DSH 会话

在 DSH 端独立启动并关联 Codex Bridge。默认从当前用户的 `~/.dsh/codex-bridge/state.json` 获取本机端口与连接凭据。若使用专用配置，可通过客户端环境变量 `DSH_CODEX_BRIDGE_URL` 提供该桥接的完整回环 MCP 地址。地址本身含凭据，不要分享或提交。

```sh
node src/cli.mjs deepseek status --provider dsh
```

看到 `linked:true` 和 `status:"ready"` 后，确认用户同意向该会话发送下面的内容。DSH 可能唤醒关联代理并调用远端模型。忙碌、暂停或未连接时，请保留原会话，等其就绪后再发起新问题。

```sh
node src/cli.mjs deepseek ask --provider dsh --request-id check-001 --allow-remote --timeout 0 --text "仅回复收到，不执行其他操作。"
node src/cli.mjs deepseek status --provider dsh --request-id check-001
```

MCP 异步请求使用下列参数。

```json
{
  "provider": "dsh",
  "request_id": "check-001",
  "text": "仅回复收到，不执行其他操作。",
  "allow_remote": true,
  "timeout_seconds": 0
}
```

1. 每个新问题使用唯一的 `request_id`，长度 1 至 96，以英文字母或数字开头，其余可用英文字母、数字和 `._:-`。同一次请求查询时保持 ID 和 CoDot 数据目录不变。桥接负责记录对应任务。
2. `timeout_seconds` 默认为 25，等待范围为 5 至 100 秒。设为 0 表示异步投递。`completed` 才表示取得了答复。等待超时、连接中断或状态为 `running`、`unknown` 时，用 `codot_deepseek_status` 传入 `{"provider":"dsh","request_id":"check-001"}` 查询原任务。
3. `busy`、`paused`、`conflict` 或 `unknown_task` 都需要先检查桥接状态。避免盲目重发或换 ID 重试。MCP 取消会中断本机等待，已被对端接收的工作可能继续。请在 DSH 端核对。
4. DSH 模式不接受 `model`，不会自动改为直连模式。返回值仅包含本次请求所需的状态或答复，不附带桥接的会话 ID、其他任务或诊断正文。

## 让回答进入验收流程

从仓库源码运行独立执行端。将以下 JSON 保存为项目外的本机文件 `r1-profile.json`，确认其中的型号已安装。默认安装包不附带 `extras/worker`。

```json
{
  "protocol": "ollama",
  "endpoint": "http://127.0.0.1:11434/api/chat",
  "model": "deepseek-r1:1.5b",
  "max_tokens": 2048
}
```

确认 `worker-5` 空闲后，在一个终端运行 `node extras/worker/run.mjs --agent worker-5 --profile ../r1-profile.json`。示例假定配置文件位于仓库的父目录。另一个终端先核实项目已登记，再提交一张只需要文本回答的任务。

```sh
node src/cli.mjs assign --project demo --task check-001 --to worker-5 --model deepseek-r1:1.5b --require-online --objective "给出两条检查空白字段的测试建议。" --require-evidence
```

专用执行端会用同一型号提交 `ACK` 和 `RESULT`，不参与独立首验。执行席只接收当前修订，无法确认任务仍有效时会中止发送。取消后如果出现待停写记录，执行端只在本次生成结束并确认无后续交付时回报本席停止。异常退出后由指挥端核实再解除占用。

更多字段见 [MCP 工具索引](MCP.md)。
