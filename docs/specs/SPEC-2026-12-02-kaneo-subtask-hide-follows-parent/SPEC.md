---
artifact_type: "completed-spec"
spec_id: "SPEC-2026-12-02-kaneo-subtask-hide-follows-parent"
status: "archived"
title: "Kaneo subtask ẩn theo cha khi cha planned/archived"
archived_at: "2026-12-02T19:45:03+07:00"
source_file: "SPEC-2026-12-02-kaneo-subtask-hide-follows-parent.md"
source_sha256: "bbf4d86de02a3a05b12f1f4eb6794e5634c1c5cf99330c72aa8631105b6aaa24"
implementation_ref: "7d68e67d4a722d873f36dde1b88cae97e5de6ea1"
working_tree: "dirty"
related_paths: []
---

# Spec: Kaneo subtask ẩn theo cha khi cha planned/archived

## Context Snapshot

- **Spec ID:** SPEC-2026-12-02-kaneo-subtask-hide-follows-parent
- **Date:** 2026-12-02
- **Project root:** `D:\pcloud\workspace\code\kaneo` (branch `kaneo/prodesk-production`)
- **Origin:** Owner báo card con của card cha đã lưu trữ vẫn hiện trên board Tasks dù đã bật "Ẩn card công việc con". Owner chốt behavior mới (ask_user 2026-12-02): con ẩn theo cha.
- **Reverse:** thay đổi một rule của SPEC-2026-10-27-kaneo-subtask-board-focus-markers ("planned/archived parents must NOT hide their children").

## Objective

Card con cùng project của một cha bất kỳ status nào (kể cả `planned`/`archived`) luôn nhận cờ `isSubtask: true` trong API `GET /task/tasks/:projectId`, để projection "ẩn card công việc con" trên web board ẩn nó theo cha.

## Scope

- `apps/api/src/task/controllers/get-tasks.ts` — vòng lặp projection:
  - `childRelationByTaskId` (cờ ẩn): đánh dấu mọi child cùng project, bỏ điều kiện `isBoardVisibleStatus(parent.status)`.
  - `subtaskChildrenByParentId` (dữ liệu `nextSubtaskPreview`): giữ nguyên chỉ nhận cha board-visible — không đổi behavior preview.
- Tests: `tests/api-integration/task-subtask-order.test.ts` — 2 expect đổi (planned parent child, archived parent child).
- Share board (`full-access.ts`) không đổi — đã ẩn mọi subtask từ trước (`isSubtaskTaskId.add` không lọc parent status).

## Out of scope

- Không đổi UI web (board projection đã filter theo `isSubtask`).
- Không đổi `nextSubtaskPreview`, share API, backlog view, schema, migration.

## Acceptance

1. Integration test: child của parent `planned` và child của parent `archived` đều có `isSubtask === true` trong payload; preview cha planned/archived vẫn null.
2. Không regression: các test còn lại của `task-subtask-order`, `full-share`, `public-share` pass.
3. API typecheck/build pass.

## Verify

- `pnpm --filter @kaneo/api test tests/api-integration/task-subtask-order.test.ts` (theo runner hiện hành của repo) + full API integration suite + `pnpm --filter @kaneo/api build`.

## External Review Brief

- Trade-off đã nêu owner: con của cha planned/archived không còn thấy ngoài board; phải vào Backlog hoặc mở card cha. Owner đã chọn phương án này ( Recommended trong ask_user).
- Rủi ro thấp: chỉ đổi 1 điều kiện projection + 2 test expect; share board và preview giữ nguyên.
