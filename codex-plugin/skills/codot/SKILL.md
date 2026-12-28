---
name: codot
description: Use the local CoDot Dashboard relay instead of email for dispatching, monitoring, waiting on, reviewing, and cancelling multi-agent tasks when CoDot mode is ON.
---

# CoDot Local Relay

For a first connection, call `codot_connect` with the absolute project directory when requested. Use the returned project_id for subsequent calls. Registration alone does not authorize tasks or enable a paused project.

When working in **CoDot** mode:

- **Roles**: **Codex** is commander (direction, dispatch, final review). **Dots** is verbatim relay only (no decisions, no coding). Sub-agent **1** (`reviewer-1`) is the primary first-round reviewer; sub-agents **2–6** (`worker-2..6`) execute and test. When review queues build up, CoDot dynamically expands reviewers to **1–3** idle, non-author agents via least-loaded scheduling (`codot_set_reviewers`).
- **Default intensity**: 1 and 2–6 default to the user-configured model/intensity (set `CODOT_DEFAULT_MODEL` or configure in the host) unless the user explicitly asks to change it. Never silently downgrade.

1. Check `codot_brief` first (and call `codot_get_charter` on the first turn of a session when CoDot is ON). If `enabled` is `false`, do **not** dispatch new tasks — inform the user that the CoDot switch is OFF in the dashboard.
2. Dispatch work with `codot_create_task` specifying clear `objective`, `assignees`, `reviewer_id` (default `reviewer-1`), `allowed_paths`, and `acceptance` criteria.
3. Use `codot_standby` for milestones including stops and blocks. On reconnect check pending finals using `codot_review_inbox`. Do not wait for unrelated tasks to finish.
4. Respect reviewer independence: the author of a `RESULT` must not perform its own first-round `REVIEW`.
5. Report agent activity via `codot_report_activity` whenever a sub-agent starts or finishes **other non-CoDot work** (set `scope: "OTHER"` and a clear short `activity` summary), so the dashboard accurately reflects busy seats.
6. Keep all source code, raw data, and artifacts inside the shared local workspace — send only paths, summaries, and verifiable evidence through CoDot messages.
7. When asked to stop, call `codot_cancel_task` (or have the user click Emergency Stop in CoDot Dashboard).


## Pipeline scheduling

Read mode from codot_brief. Use codot_standby with seat=commander and max_events=12 to drain ready milestones. Process the events before advancing after_seq to the page next_seq. Other seats receive one instruction per call. Fetch codot_status only for full diagnostics. Prefer codot_create_batch for independent authorized work, up to 24 new task IDs in turbo, 12 in balanced and 3 in eco. Set compact=true for batch and single assignments, messages, reviews and cancellations. Include the current revision on cancellation. Use codot_detail to verify evidence. Set project_id explicitly for concurrent projects. Use integrates on a separate build task with distinct outputs and locks to collect independent sibling results. Ordinary depends_on waits for DONE. Reviewers can opt into claim_review=true on standby, or claim explicitly with codot_review_claim. Use the original request_seq returned by standby. REVIEW_NUDGE is a reminder only. Renew before ten minutes or release. Submit codot_review_batch in queue order with separate revisions, evidence and verdicts. Check each response for errors. Keep commander approval separate.

### Acceptance

- An idle reviewer may read a REVIEW_PREVIEW while the build runs. Yield to assigned work. Preview never authorizes a verdict. Check the actual build and current REVIEW_REQUEST, use request_seq for the reviewer decision, and stop on release or cancellation.
- On REVIEW or FINAL_REMINDER check ready items immediately. Use the attached review or codot_review_inbox with seat=commander and project_id. Verify local outputs against acceptance criteria. Read codot_detail when truncated. Submit individual explicit conclusions through codot_review_batch, passing each task_id, revision, review_seq, verdict and evidence. Inspect every response. No timeout or reminder authorizes automatic approval.

Use codot_checkpoint at handoff. Resume with codot_brief(project_id, resume=true), then use after_seq and codot_detail on demand. Preserve stop instructions. Never infer a receipt from connectivity. Use codot_recover only after confirming all old writers have stopped. Prepare independent prerequisites with prepare_for and preflight sibling results with precheck_of. Use explicit track_inputs and track_outputs for reproducible files. Reuse requires an ACK and fresh independent review. Never switch models or enable remote processing without explicit authorization.
