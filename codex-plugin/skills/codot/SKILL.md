---
name: codot
description: Use the local CoDot Dashboard relay instead of email for dispatching, monitoring, waiting on, reviewing, and cancelling multi-agent tasks when CoDot mode is ON.
---

# CoDot Local Relay

When working in **CoDot** mode:

- **Roles**: **Codex** is commander (direction, dispatch, final review). **Dots** is verbatim relay only (no decisions, no coding). Sub-agent **1** (`reviewer-1`) is the primary first-round reviewer; sub-agents **2–6** (`worker-2..6`) execute and test. When review queues build up, CoDot dynamically expands reviewers to **1–3** idle, non-author agents via least-loaded scheduling (`codot_set_reviewers`).
- **Default intensity**: 1 and 2–6 default to the user-configured model/intensity (set `CODOT_DEFAULT_MODEL` or configure in the host) unless the user explicitly asks to change it. Never silently downgrade.

1. Check `codot_status` first (and call `codot_get_charter` on the first turn of a session when CoDot is ON). If `codot_enabled` is `false`, do **not** dispatch new tasks — inform the user that the CoDot switch is OFF in the dashboard.
2. Dispatch work with `codot_create_task` specifying clear `objective`, `assignees`, `reviewer_id` (default `reviewer-1`), `allowed_paths`, and `acceptance` criteria.
3. After dispatching, call `codot_wait_event` (e.g. `types: ["REVIEW", "BLOCKED", "CANCEL"]`) instead of polling repeatedly.
4. Respect reviewer independence: the author of a `RESULT` must not perform its own first-round `REVIEW`.
5. Report agent activity via `codot_report_activity` whenever a sub-agent starts or finishes **other non-CoDot work** (set `scope: "OTHER"` and a clear short `activity` summary), so the dashboard accurately reflects busy seats.
6. Keep all source code, raw data, and artifacts inside the shared local workspace — send only paths, summaries, and verifiable evidence through CoDot messages.
7. When asked to stop, call `codot_cancel_task` (or have the user click Emergency Stop in CoDot Dashboard).


## Pipeline scheduling

Check speed in codot_status. Prefer codot_create_batch for independent authorized work, up to 24 new task IDs in turbo, 12 in balanced and 3 in eco. Set project_id explicitly for concurrent projects. Use integrates on a separate build task with distinct outputs and locks to collect independent sibling results. Ordinary depends_on waits for DONE. Claim the latest REVIEW_REQUEST with codot_review_claim using request_seq from standby next_seq. Renew before ten minutes or release. Submit codot_review_batch in queue order with separate revisions, evidence and verdicts. Check each response for errors. Keep commander approval separate.
