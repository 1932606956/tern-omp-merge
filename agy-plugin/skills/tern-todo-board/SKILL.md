---
name: tern-todo-board
description: >-
  Manage the main-branch single-writer TODO.md kanban board integrated with the Tern merge
  queue from Antigravity (agy). Use when the user asks to view board status (/todo-status),
  add or batch-dispatch tasks (/todo-add, /todo-dispatch), sync TODO.md (/todo-sync),
  unbind tasks, or configure auto-dispatch cooldown (/todo-auto).
---

# Tern TODO.md Kanban Board (AGY Native Workflow)

`TODO.md` is a **main-branch single-writer** board managed through SQLite + `scripts/todo_board.py`. Never hand-edit `TODO.md` directly from an agent turn when the MCP tools can perform lossless atomic updates, and **never touch `TODO.md` from a feature branch**.

## Command Intent Mapping

| User Intent / OMP Equivalent | Role | MCP Tool |
| :--- | :--- | :--- |
| View board & eligible worktrees (`/todo-status`) | Any branch (read-only) | `todo_list_board` |
| Create task(s) & optionally assign (`/todo-add`) | Main branch (bound) | `todo_create_and_assign` |
| Dispatch existing card (`/todo-dispatch`) | Main branch (bound) | `todo_assign_existing` |
| Bidirectional sync (`/todo-sync`) | Main branch (bound) | `todo_sync_board` |
| Unbind task from worktree | Main branch (bound) | `todo_unbind` |
| Toggle auto-dispatch / cooldown (`/todo-auto`) | Main branch (bound) | `merge_config_update` (`todo_auto_dispatch`, `todo_cooldown_sec`) |
| Launch missing dev member | Main branch (bound) | `merge_start_member` |

## Dispatch Procedure (Main Branch Only)

1. Always call `todo_list_board` first to inspect:
   - Tracked `PENDING` tasks (dispatch using `task_id`).
   - Untracked manual cards under `untracked_cards` (dispatch using both `card_line` and exact `card_fingerprint`; refresh via `todo_list_board` if line or content changed).
   - Dev worktrees where `dispatchable === true` (all 5 conditions satisfied: non-main non-detached branch, bound session online & idle, completely clean `git status` including untracked files, no active MR, no active TODO task).
2. Never assign more tasks in a single turn than the count of currently `dispatchable === true` worktrees.
3. For batch creation via `todo_create_and_assign({ items: [...] })`: items execute sequentially. If partial failures occur (`ok: false`), already-created cards remain valid—only retry or report the failed entries without resubmitting the whole batch.
4. If no eligible dev worktrees are online, either report the exact `ineligible_reason` or call `merge_start_member` to resume/create a dev member and wait for it to come online before dispatching.
5. If eligible worktrees exist but no pending card can be safely dispatched right now (e.g., write-scope conflict), call `merge_collab(action="defer_dispatch", reason="...")` to suppress identical repeat wakes until the board or worktree state changes.

## Sync & Unbind

- Call `todo_sync_board({ init_board: true })` to initialize the default four-column `TODO.md` template if missing and reconcile manual check-offs or deletions. Pass `init_board: false` to avoid creating a missing file.
- Call `todo_unbind({ task_id, requeue_board: true|false, note })` to release a worktree lock (`requeue_board: true` moves the card back to Todo; `false` cancels management in place).

## Troubleshooting & Fallback

- Read-only `todo_list_board` works from any branch and even in unbound or uninitialized repos.
- If a main-branch write tool reports missing `TERN_PANE` inside a bound Tern ACP pane and returns `fallback_command`, invoke `team-action.ts --json-stdin` via shell with `{"op":"add|assign|sync|unbind","args":{...}}` on stdin.
