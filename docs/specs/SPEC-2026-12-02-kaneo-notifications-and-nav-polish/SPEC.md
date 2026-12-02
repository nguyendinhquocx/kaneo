---
artifact_type: "completed-spec"
spec_id: "SPEC-2026-12-02-kaneo-notifications-and-nav-polish"
status: "archived"
title: "Kaneo notification + project navigation polish (SPEC-2026-12-02)"
archived_at: "2026-12-02T18:22:46+07:00"
source_file: "SPEC-2026-12-02-kaneo-notifications-and-nav-polish.md"
source_sha256: "e4a35e565b1d4b0be26e507319ff1e619d95e37ccf4147f8c1c35756c89e9b85"
implementation_ref: "fef7d6e2396ee06105b082e6bfbb56e1de16d564"
working_tree: "dirty"
related_paths: ["apps/api/src/agent-session/agent-comment-service.ts", "apps/api/src/agent-session/agent-comment-notifications.ts", "apps/web/src/components/common/project-layout.tsx", "apps/web/src/components/calendar/calendar-view.tsx", "apps/web/src/components/activity/agent-actor-identity.tsx", "apps/web/src/routes/_layout/_authenticated/dashboard/workspace/$workspaceId/project/$projectId/docs.tsx", "apps/web/src/routes/_layout/_authenticated/dashboard/workspace/$workspaceId/project/$projectId/goals.tsx", "apps/web/src/routes/_layout/_authenticated/dashboard/workspace/$workspaceId/project/$projectId/calendar.tsx", "i18n/schema.json", "tests/api-integration/agent-session-comment-notification.test.ts"]
---

# Spec: Kaneo notification + project navigation polish (SPEC-2026-12-02)

**Spec ID:** SPEC-2026-12-02-kaneo-notifications-and-nav-polish  
**State:** Owner-approved 2026-12-02. T1–T4 and the three parent-review repairs are committed and deployed from `kaneo/prodesk-production` at source `0619ef40`; the guarded R10 no-R2 rollout passed 8/8 and migration head 0059 stayed unchanged. Owner reports UAT items 1–4 completed and item 5 PASS (card Activity comment `u7bvareck1ddd1f2wptdu8gb`). R2 mirror was not run. Spec archive is the remaining documentation step.  
**Project root:** `D:\pcloud\workspace\code\kaneo`  
**Card:** TOD-382 “tối ưu kaneo” (`p1iqds7v4esmvba07zky3mxt`, project maiii)  
**Baseline:** branch `kaneo/prodesk-production`; agent-comment-r1 is live at source `8b5d099f`, migration head 0059.

## Context Snapshot

Kaneo là PM web app (React/Vite/TanStack Router + Hono/Drizzle/PostgreSQL). Feature `agent-comment-r1` đã ship + UAT PASS: comment có attribution agent/session/host, snapshot card lúc tạo, cross-card comment-only và Send-to-Pi giữ tác giả gốc.

Việc hiện tại gồm 4 thay đổi độc lập trong cùng project:

1. Comment agent: thêm notification chọn lọc vào chuông hiện có.
2. Agent comment: bỏ nền của chip snapshot “Lúc gửi: #…”, không bỏ nền của toàn comment card.
3. Project shell: thêm đường tắt Mục tiêu + Lịch khi đang ở project; sidebar vẫn giữ link hiện tại.
4. Docs: không làm mất dải tab project khi mở Docs; đổi project khi đang ở Docs vẫn giữ view Docs.

### Current flow và friction (đã đối chiếu screenshot + source)

- Board → phải mở sidebar → Mục tiêu/Lịch → rời project shell; đây là thêm bước và mất ngữ cảnh project.
- Board → Docs → `docs.tsx` truyền `showViewSwitcher={false}`; header chỉ còn breadcrumb workspace/project, không thể chuyển nhanh sang các view project khác.
- Agent comment có một chip nền xám bao quanh source-card link dù đó chỉ là metadata/link, không phải control dạng pill.
- `ProjectLayout` hiện có Backlog/Tasks/Gantt/Docs/Mind Map; mobile dùng picker 2 cột. Goals data là workspace-scoped. Calendar view lấy cấu hình dịch vụ theo workspace rồi nhúng/mở Mitra URL; nội dung và quyền của lịch do Mitra/session của Mitra quyết định, không được suy ra phạm vi chỉ từ `workspaceId`.

### Relevant files to read

- API: `apps/api/src/agent-session/agent-comment-service.ts`, `apps/api/src/activity/controllers/create-comment.ts`, `apps/api/src/notification/controllers/create-notification.ts`, `apps/api/src/notification-preferences/delivery.ts`, `apps/api/src/utils/parse-mentions.ts`, `apps/api/src/utils/require-workspace-permission.ts`.
- Web: `apps/web/src/components/common/project-layout.tsx`, `apps/web/src/components/common/header/mobile-project-nav.tsx`, project `docs.tsx`, workspace `goals.tsx`/`calendar.tsx`, `GoalsMatrix`, `CalendarView`, `agent-actor-identity.tsx`, `comment-card.tsx`.
- Tests/config: `tests/api-integration/agent-session-delivery.test.ts`, `tests/api-integration/helpers/fixtures.ts`, `apps/api/package.json`, `apps/web/package.json`, `scripts/i18n/check.mjs`, `apps/api/src/database/schema.ts`, `apps/api/src/embedded-integration/index.ts`.

### Existing constraints

- Server permission is authority. Agent attribution remains trusted only through `externalSource="agent-session"`; do not use raw `agentActor` as notification payload.
- No migration/new notification type needed. Reuse `task_comment` and `task_mention` and existing bell, WebSocket and preferences.
- Goals remains workspace-wide data. Calendar uses per-workspace integration configuration, but embedded content and its authorization are controlled by Mitra, not Kaneo. Project URLs do not grant permissions or filter either service.
- No preference UI, no comment-human behavior changes, no new design system or visual direction.

## Objective

Ít bước hơn khi đi giữa các view mà không làm user quên đang ở project nào; chip nguồn trong comment chỉ còn thông tin cần thiết, không giả làm pill; agent comment chỉ làm chuông reo cho người thực sự cần biết.

## Scope

### In

- **T1:** Notification cho agent comment theo luật chọn lọc đã chốt, an toàn recipient và không tạo duplicate khi idempotency retry.
- **T2:** Bỏ surface/padding của pill snapshot trong header agent comment; giữ source-link behavior và outer comment card.
- **T3:** Thêm Goals + Calendar vào dải project view trên desktop và project picker trên mobile; route project-level bọc lại workspace-level views hiện có.
- **T4:** Bật view switcher ở Docs; preserve Docs khi đổi project.

### Out

- Notification center/realtime/preferences mới; migration; notification mới cho Send-to-Pi/delivery.
- Lọc Goals theo project; đổi quyền/nội dung của Mitra Calendar; claim rằng Calendar content bị giới hạn trong workspace/project.
- Redesign sidebar hoặc toàn bộ header; bỏ nền outer comment card; đổi trust/attribution model.
- Surf visual tournament hoặc OpenPencil — đây là Quick change trong app shell hiện có, direction và thứ tự tab đã rõ từ source + ảnh owner.

## UX Baseline

1. Navigation dùng đúng project view hiện hành; `aria-current`/active state phải trùng route sau click, direct URL và reload.
2. Keyboard: Tab đi theo thứ tự nhìn thấy, Enter/Space kích hoạt, Escape đóng mobile picker và trả focus về trigger; focus cue phải nhìn thấy theo Owner UI Baseline, không dùng underline làm hover/focus cue cho button.
3. Coarse-pointer target tối thiểu 44×44 CSS px; project picker có accessible name; mọi view vẫn truy cập được bằng keyboard/touch.
4. Không có horizontal page overflow 320–1440px, nội dung/tab không bị đè lên breadcrumb hoặc `headerActions`; vùng tab riêng có thể scroll ngang nếu thật sự thiếu chỗ, nhưng không được clip/mất destination.
5. Text contrast ≥4.5:1 ở light/dark theme; không chỉ dùng màu để biểu đạt active view.
6. Giữ loading/error/empty behavior hiện có của Goals/Calendar; route mới phải render trong layout có scroll đúng, không cắt view.
7. Dùng icon/spacing/token theo project siblings. Bỏ surface không mang ý nghĩa; không bỏ focus, link affordance hoặc accessible feedback.
8. Localize nav/accessible labels qua i18n; không thêm key thiếu đồng bộ giữa các locale.

## Thuật ngữ và quyết định đã chốt

- **Account sở hữu agent:** `input.userId` truyền vào agent-comment service; đây là user mà agent đang thực hiện comment dưới quyền.
- **Recipient hợp lệ:** user có membership row hiện tại trong workspace của **target task** VÀ effective `task:read` tại thời điểm chọn recipient. Kiểm tra membership riêng trước `hasUserWorkspacePermission`; helper cho global admin bypass membership. Không có membership thì skip kể cả global admin; có membership nhưng thiếu `task:read` cũng skip.
- **Luật notification owner chốt:** (a) @mention user → `task_mention`, kể cả mention chính account sở hữu agent; (b) assignee khác account sở hữu agent → `task_comment`, trừ khi đã được mention thì chỉ gửi `task_mention`; (c) same-account không mention → im. Tất cả chịu existing notification preferences và quyền đọc.
- **Workspace-wide view:** Goals hiển thị dữ liệu workspace được truyền vào, bất kể route nằm dưới project nào.
- **External Calendar:** `workspaceId` chọn cấu hình/enablement Mitra; không chứng minh nội dung iframe hoặc quyền truy cập bị giới hạn trong workspace. Giữ nguyên external auth/access semantics.
- **At-most-once best-effort:** chỉ thử tạo notification cho lần insert comment mới; retry idempotent không thử lại. Không có outbox nên crash/failure sau commit có thể làm mất notification; không hứa exactly-once/durable delivery.

## Assumptions / Open Questions

- Owner đã chọn luật “chọn lọc” và xác nhận ví dụ agent của B/C/D comment vào task assignee A thì A nhận chuông. Tự-mention của chính account agent được hiểu là một @mention hợp lệ và nhận `task_mention`, trừ khi preference hoặc permission chặn.
- Existing user preference `taskCommentEnabled=false` suppresses cả bell row cho `task_comment` và `task_mention`; workspace notification rules tiếp tục quyết định external channel delivery. Không override lựa chọn preference của user.
- Existing route-level/project/workspace permissions tiếp tục áp dụng; project route mới không cấp quyền mới.
- Không còn decision blocker trước owner review/implement. Recipient membership + permission là guard riêng cho notification này; không đổi helper permission dùng toàn hệ. Calendar vẫn là dịch vụ ngoài; không thêm policy hoặc tích hợp Mitra.

## Diagram

```mermaid
sequenceDiagram
    participant A as Agent session
    participant S as Agent comment service
    participant DB as PostgreSQL
    participant P as Permission helper
    participant N as Existing notification service
    participant W as WebSocket / bell

    A->>S: Create comment (target task, content, idempotency key)
    S->>DB: Resolve/lock and insert comment transaction
    DB-->>S: row + inserted/existing
    S-->>A: Comment is committed (comment remains source of truth)
    opt inserted=true only
        S->>S: Deduplicate mentions; select mention + different assignee
        loop each candidate recipient
            S->>DB: Check current workspace_member row for target workspace
            alt member exists
                S->>P: Check effective task:read
                alt allowed and preference enabled
                    S->>N: createNotification(task_mention/task_comment)
                    N->>DB: Insert notification row
                    N-->>W: notification.created
                else permission denied / preference off
                    S->>S: Skip recipient
                end
            else no membership (including global admin)
                S->>S: Skip recipient
            end
        end
    end
```

## Approach và Task List

### T1 — Agent comment → notification chọn lọc

**Approach.** `agent-comment-service.ts` hiện insert trực tiếp trong transaction rồi publish event. Sau commit, chỉ khi transaction báo `inserted=true` mới thử notifications; giữ comment là source of truth. Dùng service `createNotification` hiện có để tái dùng DB, WebSocket, bell và preferences.

**Recipient rules:**

1. `parseMentionIds(trimmedContent)` trả ID unique. Với mỗi mentioned user (kể cả `input.userId`), trước tiên query membership row trong workspace target; nếu không có row thì skip kể cả global admin. Chỉ sau membership mới gọi `hasUserWorkspacePermission(userId, targetWorkspaceId, { task: ["read"] })`; chỉ recipient pass cả hai guard mới nhận `task_mention`.
2. Assignee lấy từ **target task** (`taskTable.userId`, có thể alias thành `assigneeId`), không lấy từ source/binding snapshot. Nếu khác `input.userId`, có membership row + effective `task:read`, và không nằm trong mentions → `task_comment`.
3. Nếu assignee đã được mention thì chỉ tạo một `task_mention` cho recipient đó. Thiếu membership, `task:read` fail hoặc ID không tồn tại → skip. Global-admin bypass của permission helper không thay thế membership check. Lỗi một recipient không chặn recipient khác.
4. `resourceId`, `taskTitle`, `projectId`, `workspaceId` đều lấy từ target task đã lock/xác nhận trong transaction; cross-card khác project không dùng metadata của source card.
5. Payload chỉ chứa data tối thiểu cần cho type hiện hữu: target title/project/workspace, preview tối đa 160 ký tự và display name một dòng. Dựng tên theo thứ tự: clamp title ≤120 ký tự → đổi control characters/CR/LF thành khoảng trắng → collapse whitespace và trim → nếu rỗng dùng fallback cố định “Pi agent” → ghép `principal.hostId`. Không dùng `externalUserName` fallback vì nó có 8 ký tự session ID; không truyền `sessionId`, `agentActor`, principal ID, raw presence hay raw actor metadata. Test title rỗng, chỉ whitespace/control chars và title có newline.
6. Isolate error per recipient; notification insert/publish/delivery lỗi không được fail comment đã commit. Không retry notification cho idempotent existing comment (at-most-once best-effort).

**Acceptance:**

- Agent khác account comment lên task assignee A có current workspace membership + effective `task:read` → A có đúng một `task_comment`; `resourceId`/eventData chỉ ra target task.
- @mention user hợp lệ tạo một `task_mention`, gồm self-mention của `input.userId`; mention lặp bị dedupe. Nếu cùng user vừa assignee vừa mention thì chỉ `task_mention`.
- Same-account không mention → không có notification; task không assignee + mention hợp lệ → chỉ mention notification.
- Mention ID không tồn tại, user không có membership row hoặc thiếu effective `task:read` bị bỏ qua; global admin không membership cũng bị bỏ qua, global admin có membership được xét theo permission helper hiện tại. Một recipient lỗi/invalid không làm mất notification của recipient khác.
- `taskCommentEnabled=false` suppress cả hai type theo behavior hiện có; preference external-channel theo workspace vẫn được giữ nguyên.
- Cross-card comment lấy title/project/workspace/resource từ target; không leak session id/raw actor metadata vào eventData.
- Retry cùng idempotency key (tuần tự và concurrent, cùng session/channel/task) giữ một comment và tối đa một lần notification attempt mỗi recipient; hai comment độc lập vẫn có notifications độc lập.
- Failure injection tại notification boundary: comment vẫn trả success/đã commit; lỗi notification không biến thành comment failure. Ghi rõ best-effort: crash sau commit có thể làm notification mất.

**Files / reference pattern:**

- `apps/api/src/agent-session/agent-comment-service.ts` — insert/idempotency và transaction result `{ row, inserted }`.
- `apps/api/src/activity/controllers/create-comment.ts` — pattern eventData/types cho mention + assignee; không copy phần thiếu permission-check.
- `apps/api/src/notification/controllers/create-notification.ts` — reuse existing service/preferences; không insert thẳng notification table.
- `apps/api/src/utils/parse-mentions.ts`, `apps/api/src/utils/require-workspace-permission.ts`, `apps/api/src/database/schema.ts` — mention parsing, `workspaceUserTable` membership query và `hasUserWorkspacePermission`.
- `tests/api-integration/agent-session-comment-notification.test.ts` (mới) — DB-backed test theo fixture/setup của `tests/api-integration/agent-session-delivery.test.ts`: self-mention; assignee khác account; mention+assignee dedupe; no assignee; unauthorized/removed/invalid recipient; global admin không membership bị skip + global admin có membership được xét; preference off; cross-project target metadata; retry tuần tự/cạnh tranh; comment độc lập; empty/whitespace/control title; failure injection.

**Reproduce / Verify:** `pnpm --filter @kaneo/api test:integration`; trước đó test DB/PostgreSQL phải được setup theo `tests/api-integration/setup.ts`. Chạy thêm `pnpm --filter @kaneo/api test:unit`, `pnpm --filter @kaneo/api exec tsc --noEmit -p tsconfig.json`, `pnpm --filter @kaneo/api build`.

**Risk:** notification best-effort có thể mất nếu process chết/failure sau commit; outbox exactly-once là out-of-scope, không âm thầm thêm migration.

### T2 — Bỏ nền chip source-card trong comment

**Approach.** Trong `SnapshotCardChip` (`agent-actor-identity.tsx`), bỏ nền `bg-muted/60`, pill radius và padding bao quanh chip. Giữ icon Link2, nội dung “Lúc gửi: #…”, snapshot navigation và outer comment-card surface. Không biến link thành text không tương tác.

**Acceptance:** không còn pill background/padding; cả comment card không bị làm trong suốt/đổi nền; source chip vẫn mở đúng snapshot card; keyboard focus perceivable, hover không underline button; pointer-coarse hit area ≥44×44px; light/dark contrast đạt baseline.

**UX Contract:** state chỉ gồm bình thường / hover / keyboard focus / touch; link giữ accessible name hiện có và `focus-visible` theo Owner UI Baseline. No loading/error state (navigation thường).

**Skills:** `ui-design` (Quick), `mobile-responsive`, `impeccable` (detector only; no `new-work`).

**Visual Ref:** ảnh owner trỏ đúng pill — `C:\Users\quocn\Downloads\3bf425e0-26f0-41b7-a62a-81972ff0afe4.png`; đây là bằng chứng hiện trạng, outer comment card không thuộc scope bỏ nền. Visual direction kế thừa project shell, không tạo concept mới.

**Files / reference pattern:** `apps/web/src/components/activity/agent-actor-identity.tsx` (`SnapshotCardChip`), `apps/web/src/components/activity/agent-actor-identity.test.tsx` (assert snapshot link navigation + touch target); giữ convention `focus-visible`/token của sibling activity controls.

**Reproduce / Verify:** `pnpm --filter @kaneo/web test -- src/components/activity/agent-actor-identity.test.tsx`; tiếp theo `pnpm --filter @kaneo/web typecheck`, `pnpm --filter @kaneo/web build`; browser capture comment tại 320/375px, light/dark.

### T3 — Thêm Mục tiêu + Lịch vào project navigation

**Approach.** Giữ nhanh và giữ context bằng route project-level mới `…/project/$projectId/goals` và `…/project/$projectId/calendar`; mỗi route bọc `ProjectLayout`, tái dùng `GoalsMatrix(workspaceId)` và `CalendarView(workspaceId)`. Goals vẫn là dữ liệu toàn workspace nên view Goals có nhãn “Toàn workspace”. Calendar chỉ dùng `workspaceId` để lấy cấu hình/enablement của Mitra; iframe mở `mitra.baseUrl`, URL không mang workspaceId. Nội dung và quyền Calendar do Mitra/session của nó quyết định — không gắn nhãn “Toàn workspace” và không hứa dữ liệu bị giới hạn theo workspace/project. Project route chỉ là entry point/context, không thêm policy hoặc tích hợp Mitra.

- Desktop order: Backlog → Tasks → Gantt → Docs → Mind Map (nếu enabled) → Mục tiêu → Lịch.
- Mở rộng `activeView`/`resolvedView`, handlers và `handleProjectSwitch` cho Goals/Calendar; đổi project giữ view hiện hành.
- Mobile `MobileProjectNav` thêm cùng destinations trong picker hiện tại, không tạo thêm sidebar.
- Nếu desktop không đủ bề ngang, chỉ vùng view navigation được scroll ngang; tab đang focus/active phải tự cuộn vào vùng nhìn thấy, không được đè breadcrumb/headerActions hoặc tạo page overflow. Mobile picker phải giới hạn theo viewport và scroll được toàn nội dung khi màn hình thấp; trigger có accessible name.
- New routes set localized `PageTitle`. Goals hiển thị scope `goals:workspaceScopeLabel` (vi-VN: “Toàn workspace”). Calendar giữ PageTitle “Lịch” và status copy hiện có: dịch vụ ngoài (`embeddedNotice`), `open-only` notice, disabled-by-workspace, loading/config error; không thêm copy khẳng định dữ liệu Calendar thuộc riêng workspace. Mobile picker trigger có localized `embedded:projectNavigationLabel`; nếu các key chưa tồn tại thì thêm đúng 2 keys vào đủ 13 locale bundles, dịch tự nhiên theo locale và `pnpm i18n:check` phải pass.
- Project switch từ Docs cũng giữ Docs. Nếu đang ở Docs detail, chuyển sang project khác thì mở Docs list của project mới (không mang document ID cũ sang project mới). Mind Map tiếp tục obey feature flag hiện tại.

**Acceptance:**

- Goals/Calendar xuất hiện trên desktop và mobile picker; click đưa tới đúng project URL, active state đúng; sidebar Goals/Calendar cũ không đổi. Goals cho biết nội dung toàn workspace; Calendar giữ thông báo dịch vụ ngoài/enablement hiện có.
- Goals hiển thị localized `goals:workspaceScopeLabel` (“Toàn workspace” trong vi-VN); Calendar không mang nhãn đó. Calendar lấy config/enablement theo workspace nhưng external content/access thuộc Mitra. Direct URL/reload giữ workspace/project/view đúng; project route không đổi quyền.
- Đổi project khi đang ở Goals/Calendar giữ view; Goals tiếp tục cùng workspace-wide dataset, Calendar tiếp tục dùng Mitra config hiện tại. Đổi project từ Docs giữ Docs; Docs detail vào list mới, không lỗi do document ID cũ.
- Không horizontal overflow hoặc overlap ở 320, 375, 768, 1024, 1280, 1440px; kiểm sidebar mở/đóng, tên workspace/project dài, locale dài. Tại 1280px trong locale vi-VN phải thấy đủ view tabs khi không có `headerActions`; ở bề rộng thiếu chỗ, scroll vùng tab phải làm mọi destination reachable qua touch/keyboard.
- Mobile picker hoạt động ở 320×568 và 375×812: toàn picker scroll được khi cần, focus/keyboard/Escape đúng, trigger có accessible name và touch targets ≥44×44.
- Goals loading/empty/error behavior không bị cắt trong `ProjectLayout`; Calendar giữ đúng các state hiện có: loading, config error, not configured, disabled, open-only và embedded. PageTitle/localized notices không bị clip.

**UX Contract:**

- Journey: đang ở board → một lần chạm Mục tiêu hoặc Lịch → view mở trong cùng project shell, active tab cho biết vị trí; Backlog/Tasks/Gantt/Docs/Mind Map vẫn còn; sidebar vẫn là đường truy cập song song.
- State matrix: project views (backlog/board/gantt/docs/mindmap/goals/calendar) × user có quyền vào project × loaded/default; Goals additionally loading/empty/error; Calendar loading/config-error/not-configured/disabled/open-only/embedded (external content/permissions do not become Kaneo workspace-scoped); Docs list + detail; desktop/mobile view navigation.
- Keyboard: tất cả tab/picker buttons reachable theo thứ tự thị giác; Enter/Space chọn; Escape đóng picker và trả focus.
- Responsive: matrix nêu trên; tab group không wrap thành nhiều hàng lộn xộn, không che breadcrumb/actions; mobile dùng picker có scroll.
- Scope: Goals label “Toàn workspace”. Calendar chỉ nói rõ trạng thái dịch vụ ngoài theo các notice hiện có; không claim data/access bị giới hạn bởi Kaneo workspace/project.

**Skills:** `ui-design` (Quick), `flow` (`optimize-existing`), `mobile-responsive`, `impeccable` (detector only; no `new-work`).

**Visual Ref:** ảnh owner chỉ sidebar Goals/Calendar + vùng header trống — `C:\Users\quocn\Downloads\3f6fbcd8-a622-496f-a3e9-3aff854e82da.png`; header project hiện hành — `C:\Users\quocn\Downloads\b0ea85f4-af80-474f-abe1-78eb720b9c0f.png`. Dùng placement/context reference, không tạo visual world mới.

**Files / reference pattern:**

- `apps/web/src/components/common/project-layout.tsx` — hiện view buttons, route selection và project switch.
- `apps/web/src/components/common/header/mobile-project-nav.tsx` — 2-column picker và touch targets.
- New routes `apps/web/src/routes/_layout/_authenticated/dashboard/workspace/$workspaceId/project/$projectId/goals.tsx` và `calendar.tsx` — pattern từ workspace `goals.tsx`/`calendar.tsx` và project `docs.tsx`.
- `apps/web/src/components/goals/goals-matrix.tsx`, `apps/web/src/components/calendar/calendar-view.tsx` — workspaceId data scope.
- Tests: `apps/web/src/components/common/project-layout.test.tsx`, `apps/web/src/components/common/header/mobile-project-nav.test.tsx`, new route tests nếu chưa có.

**Reproduce / Verify:** `pnpm --filter @kaneo/web test -- src/components/common/project-layout.test.tsx src/components/common/header/mobile-project-nav.test.tsx`; sau đó `pnpm --filter @kaneo/web typecheck`, `pnpm --filter @kaneo/web build`, `pnpm i18n:check`. Browser dev server (API + test DB đã chạy, browser authenticated): `pnpm --filter @kaneo/web dev -- --host 127.0.0.1 --port 4173`.

### T4 — Docs giữ dải view project

**Approach.** Bỏ `showViewSwitcher={false}` khỏi project `docs.tsx`; `activeView="docs"` giữ nguyên. Tái dùng cùng `ProjectLayout`; không tạo Docs header riêng.

**Acceptance:** Docs list và document detail đều có dải project views, Docs active; click Tasks/Backlog chuyển đúng route; đổi project ở Docs list/detail giữ Docs (detail về list project mới). Backlog/Board/Gantt/Mind Map không regress; Mind Map vẫn tuân feature flag.

**UX Contract:** Docs không được làm user hiểu rằng đã rời project; breadcrumb và Docs active tab cùng hiện. Keyboard/touch theo UX Baseline của project navigation; document content giữ state hiện có khi chỉ chuyển qua view khác/back.

**Skills:** `ui-design` (Quick), `flow` (`optimize-existing`), `mobile-responsive`, `impeccable` (detector only; no `new-work`).

**Visual Ref:** Docs header lỗi và header project đúng theo owner screenshots `C:\Users\quocn\Downloads\e22c91fb-0dfb-4550-af85-f1e1000fbdba.png` + `C:\Users\quocn\Downloads\b0ea85f4-af80-474f-abe1-78eb720b9c0f.png`.

**Files / reference pattern:** `apps/web/src/routes/_layout/_authenticated/dashboard/workspace/$workspaceId/project/$projectId/docs.tsx` (uses `ProjectLayout`, currently hides switcher), `apps/web/src/components/common/project-layout.tsx` (view routing/project switch), `apps/web/src/components/common/project-layout.test.tsx`.

**Reproduce / Verify:** `pnpm --filter @kaneo/web test -- src/components/common/project-layout.test.tsx`; browser flow: Docs list → Tasks/Backlog; Docs detail → đổi project → Docs list dự án mới; reload direct Docs URL. Run T3 web typecheck/build as shared checkpoint.

## Parent Review — implementation final gate

- Owner approval and original EP launch are recorded in bound-card comment `kruvz0ftovbpn067p5wd4abv`. Feature commits: `9058175a`, `8236ad31`, `d51f569f`, `07736816`; follow-up repair commit: `0619ef40`. Production-release bundle and receipt commits: `12cb7ab3`, `fef7d6e2`; final branch `kaneo/prodesk-production` was pushed normally to `github-main/kaneo/prodesk-production`.
- Parent verified API integration 35 files/408 tests, API unit/TSC/build, web full tests/typecheck/build, focused post-repair tests 18/18, `pnpm i18n:check`, schema-generator parity and `git diff --check`. No migration or new notification type. Evidence/logs are under `D:\pcloud\workspace\code\kaneo\.agent-workbench\notifications-nav-r1\` and the release wave receipt is `D:\pcloud\workspace\code\kaneo\.wave-notifications-nav-r1\APPLY-RECEIPT.md`.
- Independent review findings were fixed in `0619ef40`: Calendar toolbar wraps at narrow widths; generated `i18n/schema.json` includes both required keys; active Mind Map tab reveal reruns when async config enables it. Calendar review accepted; Mind Map/schema re-review found no reproducible blocker.
- Production rollout: exact digest-pinned image was built from source `0619ef40`, label verified; guarded R10 no-R2 apply passed 8/8. Container and public API health PASS; migration head 0059 unchanged; encrypted pre/post snapshots verified. R2 mirror remains a separate gate and was not run.
- Owner UAT report in card Activity comment `u7bvareck1ddd1f2wptdu8gb`: items 1–4 completed, item 5 PASS; no findings reported. This is owner-reported acceptance, not an independent capture of the owner's authenticated browser. Earlier no-bell observation on a same-account, unmentioned Pi comment is expected under the recipient rule; realtime UAT must use a distinct agent account and assignee.

## Risks

- **Privacy:** mention ID tự do trong comment không chứng minh quyền đọc; với từng recipient, xác nhận có membership row hiện tại trong target workspace (kể cả global admin), rồi kiểm tra effective `task:read`; không đổi helper permission toàn hệ.
- **At-most-once trade-off:** chống duplicate retry nhưng có thể mất notification sau commit; muốn bền vững phải có outbox riêng, không thuộc scope này.
- **Preference semantics:** “mention luôn báo” chỉ là luật recipient, subject to permission + existing `taskCommentEnabled`/workspace-channel preferences.
- **Data scope:** project route cho Goals có workspace-wide data nên cần scope label. Calendar chỉ đọc per-workspace integration config rồi render Mitra external URL; workspace không chứng minh content/access scope, nên giữ notice dịch vụ ngoài hiện có và không gắn nhãn workspace-wide.
- **Responsive:** thêm hai destinations có thể làm tab row/picker tràn; mọi viewport test phải bảo đảm không mất tab và không tạo horizontal page scroll.
- **Fallback identity:** không tái dùng `externalUserName` làm notification author vì fallback chứa session ID.

## Checkpoints

1. **Sau T1:** API integration + unit + `tsc --noEmit` + build pass; review eventData, permission, idempotency và failure isolation; không migration.
2. **Sau T2–T4:** web focused tests + typecheck/build + i18n pass; capture desktop/mobile screenshots tại các view/state/viewport nêu trên.
3. **Final Gate trước UAT:** independent diff/scope review; `pnpm --filter @kaneo/api test:integration`, API unit/typecheck/build, Web focused test/typecheck/build, `pnpm i18n:check`; browser matrix; no notification user ngoài permission, no duplicate retry, tabs không mất route/view.

## External Review Brief (integrated re-review — một vòng)

- Phán T1 trust/privacy: self-mention, target-task metadata, task:read per recipient, active/removed member, preferences, per-recipient failure, at-most-once retry và bounded display identity.
- Phán T3/T4 route semantics: Goals workspace-wide label/data; Calendar external Mitra boundary (workspace config vs external content/access); direct URL/reload, Docs list/detail khi đổi project, Mind Map feature flag. Kiểm tra `goals:workspaceScopeLabel` và `embedded:projectNavigationLabel` đủ 13 locale nếu thêm.
- Phán UX contract: no overflow/overlap at 320/375/768/1024/1280/1440, sidebar open/closed, long locale/name, mobile picker scroll/focus/touch target, T2 source chip không nền nhưng vẫn accessible.
- Files nên đọc: các file ở “Relevant files to read” + `tests/api-integration/setup.ts` + web layout/mobile tests + screenshot refs.
- Không cần review notification architecture mới, schema/migration, redesign sidebar hoặc đề xuất style tournament; chỉ advisory, không implement.

## Verify Commands and UI Gate

- API: `pnpm --filter @kaneo/api test:unit`; `pnpm --filter @kaneo/api test:integration` (PostgreSQL test DB + migrations theo integration setup); `pnpm --filter @kaneo/api exec tsc --noEmit -p tsconfig.json`; `pnpm --filter @kaneo/api build`.
- Web: focused test command T2/T3; `pnpm --filter @kaneo/web typecheck`; `pnpm --filter @kaneo/web build`; `pnpm i18n:check`.
- **B1 — Serve:** API + test DB đã chạy, browser authenticated; start web bằng `pnpm --filter @kaneo/web dev -- --host 127.0.0.1 --port 4173`.
- **B2 — Capture:** T2 comment tại 320/375 light/dark; project views desktop 1280×800 và widths 320, 375, 768, 1024, 1440; Docs list/detail, Goals, Calendar disabled/open-only/embedded, sidebar open/closed, long name/locale. Save screenshots vào `D:\pcloud\workspace\code\kaneo\.agent-workbench\notifications-nav-r1\`.
- **B3 — Overflow:** `$env:NODE_PATH="D:\pcloud\workspace\code\kaneo\node_modules"; node "D:\.claude\skills\mobile-responsive\scripts\check-overflow.js" "<authenticated-local-route>" 320,375,768,1024,1280,1440`; chạy cho Board, Docs, Goals, Calendar; exit 0 required. Nếu harness không giữ auth, ghi limitation và dùng authenticated browser screenshots + DOM measurements; redirect login không phải evidence cho view.
- **B4 — Detector:** `D:\.claude\skills\impeccable\scripts\impeccable.cmd detect --json apps/web/src/components/activity/agent-actor-identity.tsx apps/web/src/components/common/project-layout.tsx apps/web/src/components/common/header/mobile-project-nav.tsx apps/web/src/routes/_layout/_authenticated/dashboard/workspace/$workspaceId/project/$projectId/docs.tsx apps/web/src/routes/_layout/_authenticated/dashboard/workspace/$workspaceId/project/$projectId/goals.tsx apps/web/src/routes/_layout/_authenticated/dashboard/workspace/$workspaceId/project/$projectId/calendar.tsx`; contrast/label/overflow failures block PASS.
- Realtime bell smoke: mở bell trước; account A và B đều có membership + effective task:read trên target workspace, A là assignee; B agent comment vào target A → A thấy notification không reload, click mở target. Same-account comment không mention im; recipient không membership/permission (kể cả global admin không membership) không tăng unread. Preferences off suppresses theo behavior hiện có.

## User Test (sau implementation, trước DONE)

| Hành động | Kết quả mong đợi | Chuẩn nhìn / kết quả nhị phân |
|---|---|---|
| Đang ở board, bấm Mục tiêu rồi Lịch | Mỗi view mở ngay trong project shell; sidebar vẫn hoạt động | Goals ghi “Toàn workspace”; Calendar hiển thị trạng thái dịch vụ lịch ngoài, không khẳng định scope của Mitra |
| Từ board bấm Docs rồi chuyển sang Tasks/Backlog | Docs được highlight, chuyển view không cần mở sidebar | Dải tabs vẫn hiện cả ở Docs list/detail; không quay về project root |
| Đang ở Docs detail, đổi project | Sang Docs list của project mới | Không lỗi document ID cũ; Docs vẫn active |
| Mở Goals/Calendar ở điện thoại 320/375px và cuộn picker | Chạm được mọi view, không cắt khỏi màn hình | Không tràn ngang; picker scroll; Goals có scope label; Calendar giữ đúng state dịch vụ; nút ≥44×44 |
| Mở comment agent có source snapshot | Link nguồn vẫn bấm được nhưng không còn pill nền | Chỉ bỏ nền chip; outer comment card giữ nguyên |
| Agent khác comment task của mày; sau đó agent của mày self-mention | Chuông của mày cập nhật realtime theo đúng từng rule | Assignee nhận `task_comment`; mention nhận `task_mention`; same-account không mention im |

**5 câu Y/N:**

1. Mọi view/tab cần dùng có truy cập được ở desktop và mobile, không mất hoặc bị cắt không?
2. Navigation còn giữ workspace/project context, Docs có active tab rõ không?
3. Goals có ghi “Toàn workspace”, còn Calendar không khiến mày tưởng dữ liệu/quyền Mitra bị Kaneo workspace giới hạn không?
4. Comment chip có tối giản mà vẫn nhận ra và mở được snapshot bằng keyboard/touch không?
5. Notification tới đúng người, realtime, không lặp khi retry và không lộ cho người thiếu quyền không?

## Completion Gates

- [x] External integrated re-review hoàn tất; parent đã đối chiếu source và xử lý findings trước owner approval.
- [x] Owner review spec + explicit approval trước implementation (bound-card comment `kruvz0ftovbpn067p5wd4abv`).
- [x] T1/T2/T3/T4 acceptance và ba follow-up repairs đã implement; focused tests PASS.
- [x] API/Web typecheck/build/i18n/integration PASS; schema không đổi migration.
- [x] Production deploy R10 no-R2 PASS; health và encrypted pre/post snapshot PASS.
- [x] Owner báo UAT items 1–4 hoàn tất và item 5 PASS; evidence ghi trong card Activity comment `u7bvareck1ddd1f2wptdu8gb`.
- [x] Parent `/verify` PASS trên code/diff/test/deployment evidence; authenticated runtime UI được owner xác nhận qua UAT (card Activity comment `u7bvareck1ddd1f2wptdu8gb`).
