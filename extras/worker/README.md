# 独立执行端（可选）

使用 DeepSeek 或其他直连模型时请参考 [模型与 DSH 接入指南](../../docs/DEEPSEEK.md)。独立执行端接收指定型号的任务。直接对话使用 MCP 或 CLI，不需要启动执行端。

与 Dashboard 分开分发。没有模型权重，不会自动启动。需自备兼容接口。请为它分配空闲专用席位。运行时使用本机 CoDot 凭据，不要把此目录和配置提交到项目仓库。

本地 profile.json 示例

```json
{
  "protocol":"ollama",
  "endpoint":"http://127.0.0.1:11434/api/chat",
  "model":"your-exact-model:tag",
  "max_tokens":1024
}
```

用 Node.js 24 运行 `node run.mjs --agent worker-5 --profile profile.json`。加 `--once` 仅检查一次，最多执行一个已派单任务。任务的 model 需精确匹配。只交付文字，不执行命令，不修改项目。退出后用原生端 codot_pulse 重新登记席位。先停掉旧执行端，若未正常释放请等 45 秒。中断中的任务须先确认停写再由指挥端恢复。

- protocol 也可为 chat，endpoint 填完整的兼容 Chat Completions URL。可配置 effort、input_usd_per_million、output_usd_per_million。后两者仅用于估算。密钥只通过 api_key_env 指定环境变量名。
- 远程必须用 HTTPS，并在配置和任务上同时设置 allow_remote=true。只发 objective，勿写入敏感内容。计费由接口提供方决定。未配置时不会发请求。
- 本地 Ollama 的 R1 请求会先检查已安装标签，拒绝标有远程来源的条目。R1 回复必须带匹配的型号和完整最终正文。截断、错误和仅推理内容都会阻止交付。执行期间取消时，本次运行在退出生成后核对停写记录，只确认本席位对应的任务和修订。
- 请为每个任务保留不同的独立首验席位。执行端按实际回执上报模型及可获得的用量。未返回可用计数时保持未知。
- 可选本地图片须在任务 track_inputs 中声明。再为本地配置添加 image_root 绝对路径与 images_by_task 字典，例如 `{"check-01":["captures/frame.png"]}`。每项至多 4 张 PNG/JPEG，每张至多 8 MiB，读取前校验路径及派工时的摘要。远程禁用图片。
