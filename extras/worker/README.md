# 独立执行端（可选）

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
- 可选本地图片须在任务 track_inputs 中声明。再为本地配置添加 image_root 绝对路径与 images_by_task 字典，例如 `{"check-01":["captures/frame.png"]}`。每项至多 4 张 PNG/JPEG，每张至多 8 MiB，读取前校验路径及派工时的摘要。远程禁用图片。
