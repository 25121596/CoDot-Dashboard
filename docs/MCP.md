# CoDot MCP 工具索引

由实际的 `tools/list` 生成。修改工具定义后运行 `npm run docs:mcp` 更新本页。下表列出顶层字段，批次内的每条任务及审批仍须满足各自的约束。

| 工具 | 必填字段 | 可选字段 |
| --- | --- | --- |
| `codot_brief` | — | `project_id`、`after_seq`、`limit`、`resume` |
| `codot_cancel_task` | `task_id` | `revision`、`reason`、`compact` |
| `codot_checkpoint` | `project_id` | `goal`、`decisions`、`next`、`after_seq` |
| `codot_confirm_stopped` | `task_id`、`revision`、`seat`、`from`、`stopped` | `project_id`、`message_id` |
| `codot_connect` | `workspace_root` | `project_id` |
| `codot_create_batch` | `tasks` | `compact` |
| `codot_create_task` | `objective` | `task_id`、`title`、`priority`、`difficulty`、`message_id`、`project_id`、`workspace_root`、`revision`、`assignees`、`preferred_seat`、`pin_timeout_min`、`resource_locks`、`supports`、`required_tags`、`depends_on`、`reviewer_id`、`inputs`、`allowed_paths`、`deliverables`、`acceptance`、`kind`、`estimate_min`、`model`、`effort`、`allow_remote`、`require_online`、`require_review_online`、`require_evidence`、`dependency_mode`、`track_inputs`、`track_outputs`、`cache_key`、`forbidden_paths`、`compact` |
| `codot_deepseek_ask` | `provider`、`text` | `request_id`、`model`、`allow_remote`、`timeout_seconds` |
| `codot_deepseek_status` | `provider` | `request_id` |
| `codot_detail` | `task_id` | `project_id`、`revision` |
| `codot_evidence` | — | `project_id`、`file` |
| `codot_get_charter` | — | — |
| `codot_pending_stops` | — | `project_id` |
| `codot_pool` | — | — |
| `codot_pool_profile` | `agent_id` | `tags`、`max_difficulty` |
| `codot_preview_batch` | `tasks` | — |
| `codot_pulse` | `seat` | `session`、`sleep`、`effort` |
| `codot_recover` | `task_id`、`revision`、`stopped` | `assignees` |
| `codot_report_activity` | `agent_id`、`scope` | `activity`、`project`、`task_id` |
| `codot_reuse` | `task_id`、`revision`、`seat` | — |
| `codot_review_batch` | `from`、`reviews` | — |
| `codot_review_claim` | `task_id`、`revision`、`seat`、`request_seq` | `action` |
| `codot_review_inbox` | `seat` | `project_id`、`task_ids`、`claim`、`limit`、`timeout_ms` |
| `codot_save_project` | `project_id`、`workspace_root` | `make_default` |
| `codot_send_message` | `task_id`、`type`、`from`、`to` | `revision`、`message_id`、`project_id`、`payload`、`compact` |
| `codot_set_enabled` | `enabled` | — |
| `codot_set_reviewers` | `max_reviewers` | — |
| `codot_speed` | — | `mode`、`project_id`、`priority`、`min`、`max`、`require_online`、`require_review_online` |
| `codot_standby` | `seat` | `after_seq`、`timeout_ms`、`max_events`、`claim_review` |
| `codot_status` | — | `project_id` |
| `codot_submit_review` | `task_id`、`verdict` | `revision`、`request_seq`、`review_seq`、`message_id`、`from`、`evidence`、`notes`、`issues`、`compact` |
| `codot_wait_event` | — | `after_seq`、`recipient`、`compact`、`task_id`、`types`、`timeout_ms` |
