---
artifact_type: "completed-spec"
spec_id: "SPEC-2026-12-04-kaneo-workspace-tools-agent-presence"
status: "archived"
title: "Kaneo — Ứng dụng nhúng, điều hướng tùy chỉnh và Agent trên card"
archived_at: "2026-12-04T21:36:29+07:00"
source_file: "SPEC-2026-12-04-kaneo-workspace-tools-agent-presence.md"
source_sha256: "08f5ecd4be8c812a1d5917b686fafde8c9ffe60ad0f46cbb301fcabde8a7f51b"
implementation_ref: "ec93d08b44478746990715ea54ee19fdcab1b182"
working_tree: "dirty"
related_paths: ["apps/web/src/components/embedded", "apps/web/src/components/list-view", "apps/web/src/store/embedded-view-preferences.ts", "apps/web/src/hooks/queries/task/use-get-tasks.ts", "apps/web/src/hooks/mutations/task/use-reorder-project-tasks.ts"]
---

# Spec: Kaneo — Ứng dụng nhúng, điều hướng tùy chỉnh và Agent trên card

**Spec ID:** `SPEC-2026-12-04-kaneo-workspace-tools-agent-presence`

**Project root:** `D:\pcloud\workspace\code\kaneo`

**Trạng thái:** ĐÃ ĐÓNG (2026-12-04). Revision 1+2 release qua wave `uat-r1r2-r1` sau 9 vòng Terra review; owner production UAT PASS cùng ngày (restore, drag, WSS/Yjs/Access). Không rollback.

**Spec gộp:** Sheet + Docs + ẩn/hiện navigation + Agent assignment summary. Không tạo spec riêng cho từng app.

## Context Snapshot

- Kaneo là React/Vite + TanStack Router, API Hono/Drizzle/PostgreSQL, package manager pnpm.
- `ProjectLayout` hiện có Backlog, Tasks, Gantt, Docs, Mind Map, Mục tiêu, Lịch. Docs hiện tại là tài liệu trong project; owner muốn đổi nhãn thành **Vault**, giữ nguyên đường dẫn nội bộ `/docs`.
- Calendar và Mind Map chạy trong project shell qua `EmbeddedFrame`. Sheet và Docs là hai app độc lập, nhưng full app root có thể nhúng: Sheet `https://sheet.quoc.app/` mở owner workspace; Docs `https://docs.quoc.app/` vào `/home` khi đã đăng nhập.
- Sheet và Docs đều có Cloudflare Access. Owner đăng nhập ở tab cấp cao nhất trước; hai subdomain cùng `quoc.app` nên cookie `SameSite=Lax` dùng được trong iframe sau đăng nhập. Trang challenge của Access tự chặn iframe; đây là lý do cần nút mở riêng + reload, không phải lý do bỏ iframe.
- Source owners không tìm thấy embedder production nào khác ngoài `self`; Docs `/embed` là scaffold chưa được production-wiring. CSP mới chỉ whitelist `self` và `https://kaneo.quoc.app`; không dùng wildcard.
- Agent detail hiện gọi `/agent-session/tasks/:taskId/binding-status` theo từng card và refresh mỗi 30 giây. Không dùng hook đó trong card list: board có thể nhiều card.
- `GET /tasks/:projectId` đã là nguồn dữ liệu Kanban/List và được refresh 30 giây; ProjectDisplayPreferences hiện lưu local theo user + project. Có thể thêm batch projection vào cùng response khi display preference bật.

### Relevant files to read

- Kaneo nav: `D:\pcloud\workspace\code\kaneo\apps\web\src\components\common\project-layout.tsx`, `D:\pcloud\workspace\code\kaneo\apps\web\src\components\common\header\mobile-project-nav.tsx`.
- Embedded pattern: `D:\pcloud\workspace\code\kaneo\apps\web\src\components\embedded\embedded-frame.tsx`, `D:\pcloud\workspace\code\kaneo\apps\web\src\components\mindmap\mind-map-view.tsx`, `D:\pcloud\workspace\code\kaneo\apps\web\src\components\calendar\calendar-view.tsx`.
- Board projection: `D:\pcloud\workspace\code\kaneo\apps\api\src\task\index.ts`, `D:\pcloud\workspace\code\kaneo\apps\api\src\task\controllers\get-tasks.ts`, `D:\pcloud\workspace\code\kaneo\apps\api\src\agent-session\presence-service.ts`.
- Board UI: `D:\pcloud\workspace\code\kaneo\apps\web\src\components\board\project-display-menu.tsx`, `D:\pcloud\workspace\code\kaneo\apps\web\src\components\kanban-board\task-card.tsx`, `D:\pcloud\workspace\code\kaneo\apps\web\src\components\list-view\task-row.tsx`, `D:\pcloud\workspace\code\kaneo\apps\web\src\store\project-display-preferences.ts`.
- Existing feature contracts: `D:\pcloud\workspace\code\kaneo\docs\specs\SPEC-2026-11-25-kaneo-ui-agent-binding\SPEC.md`, `D:\pcloud\workspace\code\kaneo\docs\specs\SPEC-2026-12-02-kaneo-notifications-and-nav-polish\SPEC.md`.
- Source roots: `D:\pcloud\workspace\code\website\sheet.quoc.app`, `D:\pcloud\workspace\code\website\docs.quoc.app`.

## Objective

Đang làm việc trên card Kaneo thì mở Sheet/Docs ngay trong project shell, gọn các view ít dùng mà vẫn tìm lại được, và nhìn card là biết Pi session nào đang giữ nó. Board không được biến thành một đống request theo số card.

## Scope

### In

1. Đổi nhãn Docs nội bộ thành **Vault**; giữ route `/docs` để không phá bookmark/deep link.
2. Thêm view **Sheet** và **Docs** vào project navigation. Nhúng full app root của từng sản phẩm bằng iframe; nút mở app riêng chỉ là đường đăng nhập/phục hồi.
3. Thêm tùy chỉnh ẩn/hiện riêng từng view/app trên desktop và mobile. Các view/route có thể gồm Backlog, Tasks, Gantt, Vault, Mind Map, Mục tiêu, Lịch, Sheet, Docs. Nút tùy chỉnh luôn còn để khôi phục mục đã ẩn.
4. Giữ riêng hai khái niệm: service enablement trong workspace settings và visibility preference của user. Ẩn tab không tắt dịch vụ, không đổi quyền hoặc xóa dữ liệu.
5. Thêm toggle **Hiện Agents được giao** vào menu Hiển thị; render session title + trạng thái online/offline trong Kanban và List.
6. Batch status theo project task-list response, chỉ trả cho human request đã qua project/task access; API-key agents và share/public không nhận field này; không thêm query/timer cho từng card.
7. Đặt CSP `frame-ancestors 'self' https://kaneo.quoc.app` trên owner app responses của Sheet và Docs; không thay đổi Cloudflare Access hay cookie flags.

### Out

- Không liên kết hay tạo tài liệu/bảng tính từ task, không truyền task/project ID vào Sheet/Docs, không sync dữ liệu giữa ba app.
- Không nhúng share URL/token, không chia sẻ cookie, không tạo SSO hoặc thay đổi Cloudflare Access.
- Không hiện trạng thái worker của formal execution run; phiên bản này chỉ đọc active `agent_session_binding` trực tiếp trên task.
- Không đổi các công tắc enablement Mitra/WiseMapping, permission hoặc behavior share/public.
- Không deploy production trong spec này; production release cần approval riêng sau verify/UAT.

## UX Baseline

1. Keyboard: tab order theo thứ tự thị giác; Enter/Space kích hoạt; Escape đóng menu và trả focus về trigger.
2. Focus-visible rõ, không dùng underline hoặc color đơn độc để biểu đạt focus/selection.
3. Touch target ≥44px trên mobile; iframe có title/accessibility name; agent summary có accessible label nêu trạng thái.
4. Không page-level horizontal overflow tại 320–1440px; vùng tab có thể cuộn nội bộ, không che breadcrumb/actions.
5. Loading/slow/auth-error có đường phục hồi; nút mở riêng và reload luôn dùng được bên ngoài iframe.
6. Dùng component/tokens hiện có trong `apps/web/DESIGN.md`; không thêm framework/dependency hoặc tạo visual system mới.
7. Agent indicator chỉ xuất hiện trên owner Kanban/List, không xuất hiện ở share/public surfaces.
8. Copy hiển thị đúng product names `Vault`, `Sheet`, `Docs`; nhóm Apps có nhãn localized.

## Thuật ngữ

- **Vault:** view tài liệu nội bộ của Kaneo, hiện đang hiển thị nhãn “Docs” và route `/docs`.
- **Docs app / Sheet app:** hai app độc lập ở `docs.quoc.app` và `sheet.quoc.app`; trong Kaneo được render bằng iframe của full app root.
- **Access challenge:** trang đăng nhập Cloudflare Access. Trang này không được iframe; owner mở app riêng để đăng nhập rồi quay lại reload iframe.
- **Agent assignment:** một active row trong `agent_session_binding`, không phải `task.userId` assignee và không phải formal execution run.
- **Navigation visibility:** preference cá nhân chỉ ẩn/hiện entry point; khác với enablement service trong Workspace Settings.

## Assumptions

- Default: mọi navigation entry đều hiện; Apps là một nhóm riêng trong mobile picker. User có thể ẩn bất kỳ entry nào; control tùy chỉnh luôn còn.
- Sheet/Docs root URL là hằng số của deployment này, không dùng embedded-services config; navigation visibility cá nhân là cách duy nhất ẩn hai app này.
- Navigation visibility lưu local theo `userId + workspaceId`, không sync giữa thiết bị. Project display preference cho Agent tiếp tục theo pattern `userId + projectId` hiện có.
- Agent summary mặc định bật, giống các display preference hiện tại; owner có thể tắt. Nếu không có active binding thì card không render badge/placeholder.
- `online` dùng đúng ngưỡng server hiện tại: heartbeat không quá 90 giây. Offline vẫn hiện last-known session title; nếu không có title thì fallback host, tuyệt đối không lộ raw `sessionId`.
- Presence row của session được giữ khi binding còn active để offline title không biến mất sau cleanup 7 ngày. Khi unbind, row lại đủ điều kiện dọn theo cơ chế hiện tại.
- `frame-ancestors` chỉ cho phép `self` và Kaneo; owner source sessions không tìm thấy production embedder khác. Nếu implementation phát hiện client production thật khác, dừng thay header và báo parent trước.
- Access challenge có thể hết hạn theo policy của Cloudflare; không hứa đăng nhập một lần vĩnh viễn.

## Open Questions

Không còn product decision blocker. Owner/browser UAT vẫn phải xác nhận hai trạng thái Access: đã đăng nhập và cần đăng nhập lại.

## Approach

- Trong Kaneo, Sheet/Docs là project views dùng lại `EmbeddedFrame`, nhưng mỗi view trỏ tới full app root; không dùng SDK `/embed`, guest share route hoặc app-specific data API.
- Iframe toolbar luôn có `Mở riêng` và `Tải lại`. Nếu Access cần login, owner sign-in trên tab riêng rồi quay lại Kaneo reload frame. Không đổi SameSite hoặc đẩy credential qua URL/postMessage.
- Navigation preferences tách khỏi service enablement. Service chưa cấu hình/tắt thì vẫn không mở view đó; preference cá nhân không ghi đè admin setting.
- Khi toggle Agent bật, `GET /tasks/:projectId` nhận một flag và thêm một batch projection cho toàn bộ task của project trong cùng response. Dùng polling 30 giây hiện có; không gọi `/binding-status` theo từng card và không thêm polling loop thứ hai.
- Online/offline lấy từ `agent_session_binding.lastHeartbeatAt`; tên lấy từ last-known presence title. API không trả sessionId/principal/bindingId cho board card.

## Diagram

```mermaid
sequenceDiagram
    participant U as Owner
    participant K as Kaneo
    participant A as Sheet/Docs
    participant CF as Cloudflare Access
    U->>K: Chọn Sheet hoặc Docs
    K->>A: Iframe GET app root
    alt Access session còn hiệu lực
        A-->>K: App shell/Home
        K-->>U: Render editor trong project shell
    else Cần đăng nhập
        A-->>K: Redirect Access challenge
        CF-->>K: Challenge không cho iframe
        K-->>U: Nút Mở riêng vẫn dùng được
        U->>CF: Đăng nhập top-level
        U->>K: Quay lại và Tải lại iframe
        K->>A: Iframe GET app root
        A-->>K: App shell/Home
    end
```

```mermaid
flowchart TD
    P[Display preference bật?] -->|Không| N[Task list bình thường]
    P -->|Có| Q[GET tasks: include agent summary]
    Q --> H{Human có project access?}
    H -->|Không| N
    H -->|Có| B[Batch query active bindings + presence]
    B --> C[Map taskId → title, host, online]
    C --> R[Kanban/List render status]
    R -->|Heartbeat ≤90s| G[Dot xanh + title]
    R -->|Heartbeat cũ| O[Dot xám + title]
    R -->|Không binding| N
```

## Task List

### T1 — CSP cho owner app Sheet

- `id`: T1; `depends_on`: `[]`; `wave`: 1; `risk`: T3; parent-only security header change. Sheet owner đã cung cấp evidence read-only, không dispatch worker viết.
- Chỉ sửa owner listener `sheet.quoc.app` tại `D:\pcloud\workspace\code\website\sheet.quoc.app\opencalc\deploy\nginx.prodesk.conf`; không sửa guest listener `sheets.quoc.app`.
- Thêm `add_header Content-Security-Policy "frame-ancestors 'self' https://kaneo.quoc.app" always;` ở server scope trong owner conf. `always` giữ header trên cả các location trả 404 hiện có; không dùng wildcard và không thay cookie/Access config.
- Acceptance: CSP header trên owner app cho phép `self` + `https://kaneo.quoc.app`, chặn frame ancestor origin lạ; existing same-origin embed không gãy; guest share host không nhận header mới; Access challenge của Cloudflare vẫn chỉ login ở top-level.
- Reproduce (test đúng file source, độc lập Compose chain): `docker run --rm --add-host host:127.0.0.1 --add-host collab:127.0.0.1 --mount "type=bind,source=D:\pcloud\workspace\code\website\sheet.quoc.app\opencalc\deploy\nginx.prodesk.conf,target=/etc/nginx/conf.d/default.conf,readonly" nginx:1.27-alpine nginx -t`.
- Verify: sau khi sync/reload owner proxy, kiểm CSP trên authenticated 200 owner page; không đòi CSP origin header trên Access 302 (challenge do Cloudflare phát và giữ `frame-ancestors 'none'`). Guest `/share` không nhận header mới. Trên ProDesk deploy dir `/home/quoc/apps/sheet.quoc.app`, xác nhận Compose mount trỏ tới `nginx.prodesk.conf`, chạy `docker compose exec -T proxy nginx -t` PASS trước reload; sau reload kiểm header bằng `curl -s -o /dev/null -D - http://127.0.0.1:8081/ | grep -i content-security-policy`. Không dùng `docker compose run` vì đụng static IP khi stack up và thiếu service DNS khi stack down.
- Files: `D:\pcloud\workspace\code\website\sheet.quoc.app\opencalc\deploy\nginx.prodesk.conf` (owner Nginx listener; pattern `D:\pcloud\workspace\code\website\sheet.quoc.app\opencalc\deploy\nginx.guest.conf` là guest boundary, không sửa); deployment mapping đã verify trên ProDesk: `/home/quoc/apps/sheet.quoc.app/docker-compose.prod-override.yml` mount file này vào proxy (chỉ đọc).

### T2 — CSP cho owner app Docs

- `id`: T2; `depends_on`: `[]`; `wave`: 1; `risk`: T3; parent-only security header change. Docs owner đã cung cấp evidence read-only, không dispatch worker viết.
- Thêm CSP owner-only trong Fastify `onSend` hook tại `D:\pcloud\workspace\code\website\docs.quoc.app\collab\src\index.ts`. Hook hiện chạy cho cả owner/guest nên bắt buộc gate theo `hostGate` owner classification; `docx.quoc.app` share không được nhận CSP mới.
- Thêm `frame-ancestors 'self' https://kaneo.quoc.app`; giữ `cs_session` SameSite=Lax/Secure và Cloudflare Access auth như hiện tại.
- Acceptance: authenticated owner HTML response allow Kaneo, block origin lạ; `docx.quoc.app` guest/share không nhận header; CF Access challenge tự phát giữ frame-deny và được xử lý bằng Mở riêng/Tải lại.
- Reproduce: `cd /d/pcloud/workspace/code/website/docs.quoc.app/collab && npm test && npm run typecheck`.
- Verify: unit/integration test owner-host CSP present + foreign origin blocked + guest host header absent; runtime sau top-level Access login `/` → `/home` tải trong iframe. CF Access challenge 302 không được kỳ vọng mang origin CSP; nút Mở riêng vẫn hoạt động.
- Files: `D:\pcloud\workspace\code\website\docs.quoc.app\collab\src\index.ts` (Fastify `onSend` response headers; host boundary có owner/guest classification), new `D:\pcloud\workspace\code\website\docs.quoc.app\collab\src\iframe-policy.unit.test.ts`, `D:\pcloud\workspace\code\website\docs.quoc.app\collab\package.json` (npm test/typecheck).

### T3 — Kaneo project views: Vault + Sheet + Docs iframe

- `id`: T3; `depends_on`: `[T1, T2]`; `wave`: 2; `risk`: T2.
- Giữ route `/docs` nhưng đổi visible label thành `Vault`. Tạo route Kaneo riêng cho Sheet `/sheet` và Docs app `/docs-app`; iframe `https://sheet.quoc.app/` và `https://docs.quoc.app/`.
- Dùng project shell/`EmbeddedFrame` pattern; mở rộng `EmbeddedFrameProps.allow` và pass-through thành iframe attribute. Route đổi project vẫn giữ active view. Không truyền project/task ID vào external app và không mount SDK `embed.js`. Cấp `allow="clipboard-read; clipboard-write"` chỉ cho Sheet/Docs; không thêm `sandbox` và không mở rộng clipboard permission sang Calendar/Mind Map.
- Iframe toolbar luôn có link mở standalone và nút reload; copy rõ “Mở riêng để đăng nhập” khi phù hợp. Không cố đọc DOM của iframe hoặc tự động đổi cookie.
- Desktop order theo header hiện tại: Backlog → Tasks → Gantt → Vault → Mind Map → Mục tiêu → Lịch → Sheet → Docs. Mobile có nhóm `Ứng dụng` chứa Sheet/Docs; thêm hai mục tạo một hàng trong picker 2 cột ở ảnh tham chiếu.
- Route mechanics: thêm `sheet`/`docsApp` vào `activeView`; route mới pass activeView tường minh; fallback `resolvedView` match route segment chính xác (không `includes('/docs')`, vì `/docs-app` chứa `/docs`); `handleProjectSwitch` map đúng hai view này.
- Acceptance: Vault vẫn mở tài liệu Kaneo qua URL cũ; Sheet/Docs render full app root trong shell; iframe không sandbox; chỉ Sheet/Docs có clipboard allow; copy/paste sau user gesture hoạt động; Sheet `/d/<id>` mở workbook và WSS `/collab` kết nối; Docs mở tài liệu và `/yjs` kết nối; first Access login làm ở tab riêng rồi reload; Access hết hạn giữa lúc edit thì sau re-login/reload thấy bản mới nhất đã persist; lỗi iframe không làm kẹt Kaneo; đổi project/reload deep link giữ đúng view và active tab.
- UX Contract: loading dùng skeleton của EmbeddedFrame; slow/auth challenge giữ toolbar Mở riêng/Tải lại; không có page-level overflow; mobile picker cuộn trong panel, không che/cắt toàn màn hình.
- Skills: `ui-design` (Quick), `flow`, `mobile-responsive`.
- Visual Ref: ảnh nav mobile `D:\pcloud\workspace\obsidian\archive\images\20261204000321.png`; ảnh app Sheet `C:\Users\quocn\Downloads\ffa12359-e970-4265-8123-5e2c96af38ff.png`; ảnh app Docs `C:\Users\quocn\Downloads\e572c4d8-5182-4169-9064-292dc565416b.png`.
- Reproduce: `pnpm --filter @kaneo/web test -- src/components/common/project-layout.test.tsx src/components/common/header/mobile-project-nav.test.tsx src/components/embedded/embedded-frame.test.tsx`.
- Verify: unit test xác nhận Sheet/Docs iframe có đúng `allow` và không có `sandbox`, Calendar/Mind Map không được thêm clipboard permission; typecheck/build; authenticated browser test tại 320×568, 375×812, 1280×800; test Access signed-in/expired, workbook WSS, Docs Yjs, rich paste và share-link copy; no overflow.
- Files: `D:\pcloud\workspace\code\kaneo\apps\web\src\components\common\project-layout.tsx` (tab/order/project switch); `D:\pcloud\workspace\code\kaneo\apps\web\src\components\common\header\mobile-project-nav.tsx` (2-column picker); `D:\pcloud\workspace\code\kaneo\apps\web\src\components\embedded\embedded-frame.tsx` (loading/recovery); current route `D:\pcloud\workspace\code\kaneo\apps\web\src\routes\_layout\_authenticated\dashboard\workspace\$workspaceId\project\$projectId\docs.tsx`; new routes `D:\pcloud\workspace\code\kaneo\apps\web\src\routes\_layout\_authenticated\dashboard\workspace\$workspaceId\project\$projectId\sheet.tsx` and `D:\pcloud\workspace\code\kaneo\apps\web\src\routes\_layout\_authenticated\dashboard\workspace\$workspaceId\project\$projectId\docs-app.tsx` (reuse ProjectLayout); iframe siblings `D:\pcloud\workspace\code\kaneo\apps\web\src\components\calendar\calendar-view.tsx` and `D:\pcloud\workspace\code\kaneo\apps\web\src\components\mindmap\mind-map-view.tsx`; new regression test `D:\pcloud\workspace\code\kaneo\apps\web\src\components\embedded\embedded-frame.test.tsx`.

### T4 — Tùy chỉnh visibility của project navigation

- `id`: T4; `depends_on`: `[T3]`; `wave`: 3; `risk`: T1.
- Thêm preference local theo `userId + workspaceId`, mặc định tất cả mục hiện; có reset default. Ẩn/hiện chỉ điều khiển shortcut, không đổi route/permission/service enablement.
- Entry point cố định: desktop có nút `Tùy chỉnh` ở cuối dải view; mobile có action `Tùy chỉnh điều hướng` ở cuối nhóm View trong picker. Cả hai mở popover/checkbox list nhóm View và Ứng dụng. Nút này không bao giờ bị ẩn, kể cả khi mọi view entry đều tắt. Toggle service trong Workspace Settings vẫn là authority về availability; user preference không bật service đã disabled.
- Acceptance: mỗi view/app có toggle riêng; state giữ khi đổi project trong cùng workspace và tách giữa workspace/user; direct URL vẫn mở; ẩn active entry không làm crash hoặc điều hướng bất ngờ.
- UX Contract: danh sách gọn theo nhóm `View` và `Ứng dụng`; active item không mất focus khi toggle; dialog/popover Escape trả focus; 320/375px không overflow.
- Skills: `ui-design` (Quick), `flow`, `mobile-responsive`.
- Visual Ref: mobile picker cùng ảnh T3; settings workspace embed hiện tại `C:\Users\quocn\Downloads\6644fcb2-9876-4b79-b38b-debd6d943366.png` chỉ làm reference cho distinction enablement vs visibility.
- Reproduce: `pnpm --filter @kaneo/web test -- src/components/common/project-layout.test.tsx src/components/common/header/mobile-project-nav.test.tsx`.
- Verify: preference tests (workspace/user isolation, corrupted localStorage fallback, reset); route tests; typecheck/build/i18n; 320–1440 viewport matrix.
- Files: `D:\pcloud\workspace\code\kaneo\apps\web\src\store\project-navigation-preferences.ts` (new local preference store, pattern `D:\pcloud\workspace\code\kaneo\apps\web\src\store\project-display-preferences.ts`); `D:\pcloud\workspace\code\kaneo\apps\web\src\components\common\project-layout.tsx`; `D:\pcloud\workspace\code\kaneo\apps\web\src\components\common\header\mobile-project-nav.tsx`; navigation tests + `D:\pcloud\workspace\code\kaneo\i18n\*.json`.

### T5 — Batch agent assignment summary ở project task API

- `id`: T5; `depends_on`: `[]`; `wave`: 1; `risk`: T3; **parent-owned security boundary**.
- Khi `includeAgentAssignments=true`, batch query active bindings + presence cho tập task IDs của project trong `GET /tasks/:projectId`; trả mỗi task tối đa `{title, host, online}`. Online dùng threshold 90s như binding-status.
- Mọi human session-cookie request đã qua project/task access guard đều được nhận projection, không lọc theo principal của binding requester. Điều này khớp audience của binding-status detail hiện có; projection mới ít nhạy cảm hơn vì chỉ có `{title, host, online}`. API-key/agent call phải bỏ qua flag; share endpoints không bao giờ trả assignment. Không trả `sessionId`, `bindingId`, `agentPrincipalId`.
- Giữ title offline: stale sweep không xóa presence row nếu session còn active binding. Nếu binding cũ không có title, fallback host; không render UUID.
- Acceptance/performance: Agent toggle off → không chạy batch join/không thêm field; toggle on → tối đa một batch SQL projection cho cả project response; tuyệt đối không `useGetTaskBindingStatus()` theo từng card, không thêm timer/poll ngoài task-list refresh 30s hiện có. Với ≥50 task, một board refresh vẫn là một GET task-list; web test phải assert không có request `/binding-status` theo card, API test assert mapping đúng cho toàn bộ binding trong response; code review xác nhận query là một `inArray` batch ngoài vòng lặp.
- Reproduce: `pnpm --filter @kaneo/api test:integration`.
- Verify: tests preference on/off, hai human member có task-read với binding thuộc member khác, API key, share, no binding, online/offline, title retention qua >7 ngày; 50-card board không gọi `/binding-status` theo card và nhận đúng projection từ một GET. API unit/integration/typecheck/build.
- Files: `D:\pcloud\workspace\code\kaneo\apps\api\src\task\index.ts` (owner vs agent audience gate); `D:\pcloud\workspace\code\kaneo\apps\api\src\task\controllers\get-tasks.ts` (optional batch projection); `D:\pcloud\workspace\code\kaneo\apps\api\src\agent-session\presence-service.ts` (stale sweep); new test `D:\pcloud\workspace\code\kaneo\tests\api-integration\agent-session-board-summary.test.ts`. Pattern: existing batch subtask projection in `get-tasks.ts` and owner-only binding status in `D:\pcloud\workspace\code\kaneo\apps\api\src\agent-session\index.ts`.

### T6 — Toggle Agent + badge trên Kanban/List

- `id`: T6; `depends_on`: `[T5]`; `wave`: 2; `risk`: T2.
- Thêm mục thứ năm `Hiện Agents được giao` vào ProjectDisplayMenu; default bật, user tắt thì card/list không hiện khác biệt so với hiện tại. Preference theo user + project, dùng localStorage store hiện có.
- Kanban card và List row render cùng compact summary: dot xanh + title online; dot xám + title offline; không binding thì không render. Accessible label/tooltip nêu online/offline; không dùng màu làm tín hiệu duy nhất cho assistive tech.
- Acceptance: data đến cùng project task response; no per-card hook/poll; share/public mapping không render; long title truncate có cách xem full name; fallback host không lộ raw ID.
- UX Contract: không thêm card surface/badge nền nặng; fit card row và list row; tên dài truncate an toàn, tooltip/focus có accessible full name; giữ hit area/focus của card.
- Skills: `ui-design` (Quick), `mobile-responsive`.
- Visual Ref: mock Agent trên board `C:\Users\quocn\Downloads\138d5dc1-e68e-4054-8500-bc2d2187e164.png`.
- Reproduce: `pnpm --filter @kaneo/web test -- src/components/board/project-display-menu.test.tsx`.
- Verify: tests toggle, online/offline/unassigned, Kanban/List, share surface; typecheck/build; screenshots desktop 1280×800 + mobile 375×812 and 320 stress.
- Files: `D:\pcloud\workspace\code\kaneo\apps\web\src\components\board\project-display-menu.tsx`, `D:\pcloud\workspace\code\kaneo\apps\web\src\store\project-display-preferences.ts`, `D:\pcloud\workspace\code\kaneo\apps\web\src\components\kanban-board\task-card.tsx`, `D:\pcloud\workspace\code\kaneo\apps\web\src\components\list-view\task-row.tsx`, `D:\pcloud\workspace\code\kaneo\apps\web\src\types\project\index.ts` plus new component tests.

### T7 — Parent integration, final verify và owner UAT

- `id`: T7; `depends_on`: `[T1, T2, T3, T4, T5, T6]`; `wave`: 4; `risk`: T3; parent-only.
- Chạy toàn bộ project gate: API integration/unit/typecheck/build; Web tests/typecheck/build; `pnpm i18n:check`; `git diff --check`; review chính sách CSP; no secrets/Access changes.
- Manual owner UAT checklist bên dưới; production deploy là approval riêng, không thuộc acceptance của spec.
- Reproduce: `pnpm --filter @kaneo/api test:integration && pnpm --filter @kaneo/api test:unit && pnpm --filter @kaneo/web test && pnpm --filter @kaneo/web typecheck && pnpm --filter @kaneo/web build && pnpm i18n:check`.

## Risks

- Access challenge page chặn iframe khi chưa đăng nhập/đã hết hạn; luôn giữ external sign-in + reload fallback, không thử iframe hóa trang challenge.
- Owner app hiện thiếu frame policy; chỉ allow `self` + Kaneo, không wildcard. Không chỉnh guest/share door hoặc nới cookie flags.
- Query per-card sẽ tạo N+1 network/database load; hard requirement là một batch cùng task-list request và chỉ khi preference bật.
- Presence row bị dọn có thể làm mất title offline; giữ row khi còn active binding, dọn lại sau unbind.
- API task list dùng cho agent audiences; `includeAgentAssignments` phải bị bỏ qua với API key và share paths để không lộ identity.
- Visibility preference localStorage không sync cross-device; reset/default luôn còn. Đây là trade-off được chấp nhận để tránh migration/settings API mới.
- Header có 9 destinations; desktop giữ internal horizontal scroll, mobile group apps riêng; `Tùy chỉnh` không được ẩn theo preference.

## Checkpoints

1. T1–T2: CSP syntax + runtime response header đúng owner origin, guest/share behavior unchanged; iframe challenge fallback còn dùng được.
2. T3–T4: route/name/nav preferences pass; tabs reachable/restore; mobile 320/375 no overflow.
3. T5–T6: API query flag, human-with-project-access projection, 50 cards = one task-list request + one batch SQL query, online/offline/empty rendering; no calls per card.
4. Final: all tests/build/i18n, visual screenshots, authenticated owner UAT; no production deploy until separately approved.

## External Review Brief

### Reviewer cần phán

- Security: `frame-ancestors` scope có thật sự chỉ giới hạn owner app; Access challenge/login không bị nhúng; CSP không làm gãy guest/share.
- Architecture/performance: board query trả batch agent status chỉ khi bật; không per-card query/poll; title offline bền; audience human có project access; API-key/share không nhận raw identity.
- Flow/UI: phân biệt Vault nội bộ với Docs app; view/app visibility dễ khôi phục; mobile app group không làm menu chật; iframe login fallback rõ.

### Reviewer nên đọc trước

- Working spec này; Kaneo `ProjectLayout`, `MobileProjectNav`, `EmbeddedFrame`, project display preferences, task-list API và presence cleanup.
- Sheet `nginx.prodesk.conf`, owner root route/auth; Docs `collab/src/index.ts`, personal cookie route, route `/` → `/home`.
- Owner UI baseline và Kaneo `apps/web/DESIGN.md`; mobile screenshot reference ở spec.

### Reviewer không cần phán

- Chọn lại visual direction; sync/import tài liệu giữa app; Cloudflare SSO; formal run worker lifecycle; đổi share/public permissions.

## User Test

| Hành động | Kết quả kỳ vọng | Chuẩn nhìn / kết quả nhị phân |
|---|---|---|
| Mở tab nội bộ cũ | Nhãn hiện `Vault`, URL `/docs` vẫn dùng được | Không tạo hai tab cùng nhãn Docs |
| Mở Sheet khi Access đã đăng nhập | App owner home; mở workbook `/d/<id>`, sửa ô, paste rich HTML, dùng share-copy | WSS `/collab` connected; thay đổi lưu; clipboard sau user gesture hoạt động; header Kaneo còn dùng được |
| Mở Docs khi Access đã đăng nhập | Docs `/home` hiện trong Kaneo; mở tài liệu, sửa text, copy nội dung | `/yjs` connected; thay đổi lưu; clipboard dùng được; không mất project shell |
| Mở Sheet/Docs khi Access cần đăng nhập hoặc hết hạn giữa lúc edit | Challenge bị chặn trong frame; bấm Mở riêng, hoàn tất login cần thiết, quay lại Tải lại | Recovery luôn nhìn thấy; sau reload nội dung vừa edit còn nguyên |
| Logout app-session của Docs khi Access vẫn còn | Docs hiển thị login/recovery hợp lệ trong frame hoặc nút Mở riêng; đăng nhập lại rồi mở tài liệu | Không blank/treo; nội dung đã lưu vẫn còn |
| Ẩn/hiện vài view (vd Backlog, Board, Vault) và Sheet/Docs rồi đổi project | Quick navigation đổi theo preference; view hiện tại không tự nhảy | Tùy chỉnh luôn còn; đổi visibility không bật/tắt integration |
| Bật Hiện Agents được giao trên card có binding online/offline | Dot xanh/xám + tên session; unbound không có dòng | Tắt lại thì card không khác hiện trạng; không có UUID |
| Mở public/share hoặc API key task list | Không thấy agent assignment | Response không chứa agent identity projection |

5 câu Y/N:

1. Mọi view/app cần dùng có mở được trên desktop và mobile, không tràn ngang/cắt mất không?
2. Vault nội bộ có phân biệt rõ với app Docs bên ngoài không?
3. Khi Access yêu cầu đăng nhập, mày có lối mở riêng và quay lại refresh iframe dễ hiểu không?
4. Toggle navigation có ẩn đúng shortcut mà không tắt service, và có đường khôi phục luôn còn không?
5. Agent trên card có đúng tên/trạng thái, không hiện khi unbound, không làm board lag hoặc lộ trong share không?

## Implementation Handoff

- Đây là **một spec**; không tạo working spec riêng ở Sheet hoặc Docs.
- Owner duyệt implementation ngày 2026-12-04; không bao gồm production deploy.
- T1/T2 là chỉnh CSP bảo vệ owner app; parent sở hữu source changes. `sheet` và `docs` sessions chỉ làm read-only source/runtime assessment và peer review.
- T5 là human-project-reader API projection/privacy boundary; parent giữ code review và acceptance. T3/T4/T6 implement trong Kaneo theo task boundary ở trên.
- Sau implementation, parent phải hoàn tất browser/access UAT và scope/security review. Production deployment vẫn cần explicit approval riêng.

## Completion Gates

- [x] Owner duyệt spec trước code (2026-12-04).
- [x] T1–T6 acceptance và runtime CSP/header checks pass. Runtime sau deploy 2026-12-04: Sheet owner 8081 trả CSP `frame-ancestors 'self' https://kaneo.quoc.app`, guest 8082 không có; Docs owner host có CSP, guest host không, host lạ 421; app-specific changes đã qua peer review Sheet/Docs.
- [x] Kaneo API/Web/i18n/tests/build pass: API integration 38 files/438 tests; API unit 42 files/264; Web 65 files/276; typecheck, builds, i18n check pass. Post-handoff API/security review approved; web review findings fixed in parent working tree.
- [ ] UI evidence desktop/mobile đủ view/state; no horizontal overflow; owner UAT PASS.
- [x] Production deploy được owner duyệt và hoàn tất 2026-12-04: Kaneo wave `workspace-tools-r1` 8/8 PASS (receipt `D:\pcloud\workspace\code\kaneo\.wave-workspace-tools-r1\APPLY-RECEIPT.md`); Sheet CSP live; Docs collab `b70da50` live. Health public OK; backup pre/post có receipt. Owner UAT vẫn pending.

## Current Execution Record

- Owner approval đã nhận; T1–T2 CSP source changes và T3–T6 Kaneo implementation đang local. Không push, không deploy.
- T1 `nginx -t` PASS khi bind-mount đúng `nginx.prodesk.conf`. T2 owner-host CSP dùng `hostGate` classification; collab suite 190/190 + typecheck PASS. Chưa xác minh response headers production vì production deploy chưa được duyệt.
- T3–T6 có năm EP commits `4df7967f`, `6971868e`, `1ff1704b`, `b0ecdedf`, `a71941e6`; parent sửa thêm API task-read gate, flag-driven query, nav reset/grouping, mobile customize action, iframe sign-in hint, indicator keyboard focus và locale labels. Parent changes chưa commit.
- Final verification sau task-read gate: API integration 38 files/438 tests PASS; T5 focused integration 10/10; API unit 42/264; Web 65/276; API/Web typecheck/build và i18n check PASS.
- Post-handoff review đã bắt và vá: không project agent status khi toggle off; chỉ direct task binding trong một query `taskId IN pageTaskIds`; online theo `lastHeartbeatAt` 90s; fallback binding host; summary chỉ cho human có `task:read`; nav reset/grouped checklist; keyboard focus cho title dài.
- Browser smoke mở local Vite nhưng app báo `Failed to fetch`; chưa có authenticated dev UAT account được dùng trong phiên này. Screenshot blocker: `D:\pcloud\workspace\code\kaneo\.agent-workbench\workspace-tools-uat\auth-sign-in.png`. Vì vậy mobile/desktop runtime matrix, Access signed-in/expired, WSS `/collab`, Docs `/yjs`, clipboard và persisted-edit UAT vẫn pending owner/browser environment.
- Production deploy chưa thực hiện; cần approval riêng sau owner UAT.

## Deployment Record (2026-12-04)

- Owner duyệt deploy ("deploy đi"); cả ba lane đã release cùng ngày.
- Kaneo: wave `workspace-tools-r1`, image `2.14.1-candidate-edd45b78-workspace-tools-r1@sha256:77bf2695…`, compose `69a6b8ee…`, 8/8 PASS, migration head giữ 0060 (63 migrations, 86/86 columns, 9/9 constraints), snapshot pre `kaneo-20261204T042614Z` / post `kaneo-20261204T042643Z`, container healthy, `/api/health` OK. Rollback pin: image b546535c + compose d2485d57. Branch pushed `github-main` (`e6c09366..edd45b78`).
- Sheet: `nginx.prodesk.conf` CSP live qua bind mount (backup `.bak-20261204`); `nginx -t` + reload PASS; owner 8081 có header, guest 8082 sạch.
- Docs: collab `b70da50` (iframe-policy, unit tests) build vào `casual-editor:docs-quoc-app` (`4015ff73d912`); backup `backups/pre-csp-20261204/` + rollback tag `rollback-20261204-csp` (`71fe27aa`); Host-header checks: docs có CSP, docx không, host lạ 421; public docs 302 Access, guest share 200. Parent pointer `f4bef5ba` pushed.
- Còn lại: owner UAT trên production (Access recovery, Sheet WSS, Docs Yjs, clipboard, persisted edits, viewport 320/375/1280); R2 mirror vẫn gated.

## Revision 1 (UAT vòng 1 — 2026-12-04)

Owner UAT production: (1) header PASS; (2) chữ rác trong khung nhúng phải bỏ; (3) embedded view phải giữ đúng file đang mở qua tab switch/reload; (4) agent badge bỏ nền + bỏ text trạng thái (đang lộ raw key `agentBinding.online`). Đã deployed mới làm revision này; xong sẽ deploy lại để owner UAT tiếp.

## T-r1: Bỏ helper text trong khung nhúng (parent làm trực tiếp)

- Root cause: `EmbeddedFrame` toolbar luôn render `embedded.frameAuthHint`; banner Calendar/MindMap render `embedded.embeddedNotice`.
- Fix: bỏ span `frameAuthHint` trong toolbar (giữ nút Reload + Open); bỏ banner `embeddedNotice` ở `calendar-view.tsx` + `mind-map-view.tsx` (giữ nút Open).
- i18n: xoá `embedded.frameAuthHint` + `embedded.embeddedNotice` ở cả 14 locale; sửa tests tham chiếu nếu có.
- Acceptance: toolbar Sheet/Docs chỉ còn nút Reload + Open; header Calendar/MindMap chỉ còn nút Open; `pnpm i18n:check` PASS; web tests PASS.

## T-r2: Agent indicator chỉ còn chấm + tên (parent làm trực tiếp)

- Root cause: indicator render `${title} — t("agentBinding.online")` nhưng key thật ở `tasks.detail.agentBinding.*` → raw key lộ UI; pill có nền/border rườm.
- Fix: visible text chỉ còn tên session (fallback host); dot xanh/xám giữ; bỏ `rounded border bg-muted px-1.5 py-1`; aria-label/title giữ host hint (key sửa đúng `detail.agentBinding.host`); không có title lẫn host → không render. Sửa tests.
- Acceptance: không còn raw key, không nền; dot + tên đúng; tests PASS.

## T-r3: Embedded view giữ file đang mở (worker dispatch)

- Root cause: iframe src reset về root mỗi lần mount lại view; full-app root của Sheet/Docs không beacon URL cho parent; cross-origin nên kaneo không tự đọc được.
- Design: (a) Sheet client + Docs SPA thêm postMessage beacon lên `window.parent` trên route/file change: `{ channel: "kaneo-embed", type: "route" | "not-found", url }` (fire-and-forget, không bắt buộc handshake); (b) kaneo `EmbeddedFrame` nghe message, chỉ nhận origin khớp src, persist last URL theo (view key, workspaceId, userId) vào localStorage theo pattern `project-navigation-preferences`; (c) mount lại → restore URL đã lưu, không có → root; (d) clear khi user chủ động navigate về home (route change tới home) hoặc nhận `not-found` từ app; (e) đổi user/workspace → khoá khác, không rò.
- Acceptance: mở file → switch tab → quay lại vẫn đúng file; reload trang → vẫn đúng file; back về home rồi vào lại → về root; mở file không còn → về root; tests kaneo (EmbeddedFrame/restore logic) + docs SPA beacon + sheet beacon pass; không đổi route/permission API.

## Revision 1 bổ sung (UAT vòng 1 — feedback tiếp theo)

- List view "Danh sách" bị cùng lỗi badge (nền + raw key) như Board — root cause chung: cả `task-row.tsx` và `task-card.tsx` render cùng `AgentAssignmentIndicator`; T-r2 phủ cả hai view, không cần sửa thêm. Đã xác nhận bằng grep (2026-12-04).
- Owner yêu cầu: trước khi deploy Revision 1, spawn 2 reviewer Terra (`openai-codex/gpt-6.1-terra`, read-only) review diff; PASS mới deploy.
- Deploy Revision 1 sẽ gồm: Kaneo image mới (T-r1/T-r2/T-r3), Docs image mới (beacon), Sheet host image mới (beacon + home/404 inject). Sau deploy owner UAT tiếp.

## Revision 1 review + hardening (2026-12-04)

Initial independent Terra reviews both returned NEEDS REVISION. Findings were concrete and are addressed in the current dirty tree before re-review:

- **Security Terra:** mount URL could outlive user/workspace context; both beacon receivers accepted hello by origin without checking source; not-found did not validate URL; Sheet treated every non-2xx as deleted. Fixes: EmbeddedFrame now keys its stateful instance by `[userId,workspaceId,view]`; Docs and Sheet require `event.source === window.parent`; Kaneo checks not-found URL is same-origin; Sheet reports not-found only for HTTP 404, transient/auth/server errors stay `unknown`.
- **Behavior Terra:** Docs effect depended only on route kind, so `/document/A` → `/document/B` did not persist B; Sheet could beacon before session confirmation or classify transient failure as deleted; reload/open-external targeted stale mount URL; context switch could reuse old frame; Docs deleted-file path did not notify parent. Fixes: beacon effect depends on serialized full route; Sheet starts unknown, hello answer stays silent until confirmed, retains 404 across catch/handshake race, only 404 clears; Kaneo tracks latest route separately from pinned iframe src (avoids duplicate reload), Reload/Open use latest route; context key forces clean re-mount; Docs personal-file open status 404 emits not-found, other errors preserve URL.
- Sheet beacon has injectable controller tests for top-level silence, real-parent + exact-origin gate, unknown-before-confirmation, pre-hello 404 preservation, transient unknown and dispose.
- Verification after hardening: Kaneo web full suite 68 files/304 tests PASS (`--maxWorkers=4`), API/Web TSC PASS; targeted persistence cases 34/34. Docs: beacon 8/8, router 13/13, App new-document 3/3, Home 2/2, seedYText 4/4 (each file isolated because combined Bun runner has known module-cache failures reproducible with clean stash); docs production `bun run build && bun run build:demo` PASS. `bunx tsc --noEmit` remains blocked only by existing untouched `src/desk-bridge-bootstrap.ts` diagnostics (unused ts-expect-error, getProfile type, undefined `inv`). Sheet beacon 6/6, `cargo check` PASS, `cargo test` 69/69 PASS; inline HTML JS syntax check still required before new reviewer wave.
- **Deployment gate:** both Terra reviews initially NEEDS REVISION; no Revision 1 deploy yet. Spawn two fresh Terra reviews over current full diff after final parent verification; deploy only when both approve and all findings are resolved.
- **Remaining UAT coverage:** runtime cross-origin + Cloudflare Access in production cannot be simulated locally; owner must re-UAT Sheet/Docs file restore, tabs/reload/home/deleted flows after deploy. R2 mirror remains separately gated.

Latest execution status (supersedes earlier pre-deployment wording in this spec): previous workspace-tools r1 is live; Revision 1 T-r1/T-r2 commit `9fad7766` is local/unpushed; T-r3 + Terra fixes remain uncommitted across Kaneo/Docs/Sheet. No Revision 1 source has been pushed/deployed.

### Revision 1 review follow-up (2026-12-04, supersedes prior review note)

Fresh Terra re-review #2 found two remaining security/behavior issues; both are now fixed in the current tree before another review round:

- Docs beacon now stores the latest pending route outcome before hello. A 404/unknown that resolves before handshake is answered as `not-found` when hello arrives; a subsequent valid route replaces that state. Unit tests cover 404-before-hello and route-after-not-found.
- Beacon URLs are canonicalized before transmission AND by Kaneo before persistence/read: Sheet drops all query/fragment; Docs keeps only `room` + `file` needed for collab reopen and drops every other query + fragment. Kaneo rewrites legacy stored values on read, so `share=...`, `token=...`, or fragment bearer strings cannot remain in localStorage or reach iframe/Open link.
- Sheet only emits `route` after a 200 session payload has the required document data; unknown/malformed/transient responses stay pending `unknown`; definitive not-found is HTTP 404 only. (Validation now in the current uncommitted source; add corresponding unit coverage if reviewer requests.)
- Prior Revision 1 review items remain fixed: source must be real parent on both beacon senders; not-found URL same-origin; Docs dependency is full route identity; current route drives Reload/Open; iframe instance is keyed to `[userId,workspaceId,view]`; Docs file-open 404 emits not-found.
- Current gates after latest changes: Kaneo web 68 files/307 tests PASS (`--maxWorkers=4`) + API/Web TSC PASS; Docs relevant tests 32/32 PASS when run file-by-file (10 beacon + 8 router index + 3 App + 2 Home + 4 seedYText + 5 router.parse); Docs `bun run build` + `bun run build:demo` PASS; Sheet beacon 7/7, `cargo check` PASS, `cargo test` 69/69, HTML module syntax checks PASS.
- The combined Bun `bun test src` still shows pre-existing `parseRoute` module-cache errors; clean-stash reproduction was done earlier. Individual relevant files pass. Browser real-origin/access verification still waits for deploy + owner UAT.
- Second fresh Terra round is required on this final diff because review round #2 still returned NEEDS REVISION; no Revision 1 deploy yet.

## Revision 2 (UAT vòng 2 — drag & drop board, 2026-12-04)

Owner reports two issues: cross-column drag/drop is not immediately reflected in the board (e.g. task `cliodo` IMPLEMENT → UAT appears to stay in IMPLEMENT until reload), and drag interactions feel less smooth than Trello.

## T-r4: Fix stale board projection after drag (bug)

- User-first expected flow: pointer-up on destination → card moves to that lane immediately; API persists; refresh keeps the same lane. Failed API → card returns to its prior lane with visible error.
- Root-cause hypothesis to verify: `useGetTasks` query key includes `includeAgentAssignments` boolean, but `useReorderProjectTasks` reads/writes/invalidates only exact key `['tasks', projectId]`; route renders from `['tasks', projectId, includeAgentAssignments]`. Also verify reorder intent uses unfiltered project data and does not drop hidden/filtered cards.
- Acceptance: board and list update optimistically for both assignment-summary query variants; no refresh needed; successful refetch agrees with server; API failure restores prior ordering/status; hidden/filtered card positions remain valid; one batch API request per drag.

## T-r5: Make board drag feel direct and smooth

- Current flow: card uses dnd-kit sortable + DragOverlay; batch reorder hook has R4 optimistic projection. Inspect actual frame/perceived friction before changing animation.
- Acceptance: dragged card remains attached to pointer; destination shows the card/order before network response; drop settles without blank/stale frame, overlay/double animation, or layout jump; motion is bounded (target ≤300ms) and honors `prefers-reduced-motion`; keyboard and touch drag remain usable. No decorative motion or new dependency.
- Verify with existing DnD tests plus new regression test for includeAgentAssignments query-key variant, rollback test, and a browser smoke on board if authenticated browser session available. If runtime smoke remains unavailable, report it as unverified; do not claim Trello parity from unit tests alone.

Latest status: Revision 1 (helper text/badge + embedded persistence) is still uncommitted/unpushed/undeployed pending two fresh Terra approvals; all working-tree changes must be preserved while adding this drag/drop revision. After T-r4/T-r5, run the same two Terra lenses on the aggregate Revision 1+2 diff before any deployment.

### Revision 2 investigation result (2026-12-04)

- Confirmed root cause: `useGetTasks` uses `['tasks', projectId, includeAgentAssignments]`; the reorder hook read, wrote, canceled and invalidated only exact `['tasks', projectId]`. The board route renders from the three-part key, so the API write succeeded while the visible query stayed stale until reload. Regression test first failed on both `true` and `false` variants, then passed after fix.
- T-r4 implementation: Board and List source reorder intent from a cached full-project variant (not filtered display props); mutation now cancels/optimistically updates/rolls back/invalidates the whole project key prefix, recalculating reorder independently for each variant so `agentAssignment` projection metadata is preserved. Batch remains one API request per drag; error rollback preserves both variants.
- T-r5 bounded motion: dnd-kit sortable/drop transition reduced from 250–300ms to 180ms; cross-column card enter/exit from 350ms spring/bounce to 180ms ease-out; `prefers-reduced-motion` now disables overlay settle and sortable/motion duration. No new dependency, no API behavior change.
- Current focused reorder tests: 3/3 PASS, including in-flight optimistic update, both cache variants with metadata intact, and rollback of both variants. Full Web suite/TSC still to run after final polish.

### Revision 2 verification result (2026-12-04)

- Reproduced with a regression test: the real cache variants `['tasks', projectId, false]` and `['tasks', projectId, true]` remained stale while reorder hook wrote only exact `['tasks', projectId]`. After the fix, the same test moves the card in both variants while the batch request is in flight; agent projection data remains intact; rejected batch rolls both caches back.
- Final implementation: reorder intent is computed from the unfiltered `sourceProject`/cached project so filtered-out cards keep lane ranks; hook cancels, snapshots, optimistically reorders, rolls back, and invalidates the full `['tasks', projectId, ...]` query family. Batch remains one API request per drag.
- Interaction polish: dnd-kit sortable/drop overlay and cross-column enter/exit settle reduced to 180ms; `prefers-reduced-motion` disables these motions. Drop overlay clears after optimistic reorder invocation to settle in destination, not the old lane.
- Verify: focused reorder + task-reorder tests 7/7 PASS; full Web 68 files/308 tests PASS (`--maxWorkers=4`); API/Web TSC PASS; touched-file Biome PASS; `git diff --check` PASS. Production browser UAT remains after deployment.
- Shared issue `iss_20261204070442_afe961b553` resolved `fixed_verified` using the regression test + full Web evidence. No source committed/pushed/deployed yet; Revision 1 and Revision 2 stay together for the requested dual-Terra gate.

Revision 2 final local gate (2026-12-04): focused reorder tests 7/7 PASS; Kaneo full web suite 68 files/308 tests PASS, `pnpm exec tsc -b` PASS, `pnpm --filter @kaneo/web build` PASS (existing >500KB chunk warnings only); Docs affected tests 32/32 pass file-by-file and `bun run build:demo` PASS; Sheet beacon/session tests 9/9, `cargo check` PASS, `cargo test` 69/69 PASS, embedded inline/module JS syntax PASS. Full browser drag/restore smoke remains pending because no authenticated owner session was available in this run. Source changes are local/uncommitted; no push/deploy.

### Owner meaning of “back to home” (Revision 1, clarified 2026-12-04)

- “Back to home” includes either an explicit home action inside the embedded app (Sheet document → Sheet home list; Docs document → Docs Home/library) or leaving the project to the Kaneo workspace home. The embedded app root route is therefore valid state and replaces its previous file URL; Kaneo workspace home clears both view keys. Switching only to another Kaneo project tab does neither. This follows the owner’s original “trừ khi tao back ra home” wording; the Terra behavior reviewer’s root-route observation is expected under this clarified contract, not a bug.

Revision 2 concurrency decision: Board temporarily disables another drag only while the current batch request is pending, matching the existing List behavior. Each individual drop remains optimistic/immediate; background refetch does not retain the lock, and a new drag cancels any refetch before writing. This avoids older failure/refetch snapshots erasing a newer move without introducing a rebase queue; chosen as the lowest-complexity safe trade-off after Jev judgment (lock 0.89 vs queued/rebased concurrency 0.11).

### Revision 1+2 Terra round-3 findings fixed (2026-12-04; re-review pending)

- **Docs not-found-before-hello / route-before-load:** beacon now holds `route | not-found | unknown` pending state. App marks document and file-backed room routes unknown until `fileSource.open` succeeds, sends route only after successful open, sends not-found only for typed HTTP 404, and leaves prior restore URL untouched for 401/403/5xx/network errors. A later hello receives the most recently confirmed state.
- **Legacy token in other view record:** every `getEmbeddedViewUrl` read canonicalizes both `sheet` and `docs-app` entries and rewrites the full record; actual fixed app origins are enforced. Tokens/query fragments/userinfo are stripped even when only the other view is opened.
- **Overlapping drag race (P1):** Jev selected a short per-board write lock over an optimistic rebase queue (lock probability 0.89; queue 0.11). Board now disables another drag while the current batch mutation is in flight; each single drop still updates the board optimistically before network completion. Invalidation/refetch starts in background so the drag lock is released after the server mutation, and the next drop cancels stale refetch before writing. List already used a pending lock. This avoids failed older snapshots or out-of-order lane batches erasing newer moves without adding a queue state machine.
- Owner phrase “back to home” is interpreted as both explicit Sheet/Docs in-app home and Kaneo workspace home; the former persists the app root URL, the latter clears both view keys. Switching only a Kaneo project tab preserves the file.
- Final local gates after these fixes: Kaneo Web 68 files/308 tests PASS + TSC + Web build; Docs beacon 11/11, App test 3/3, other relevant per-file tests 19/19, Vite production build PASS; Sheet beacon/session 9/9, cargo check + 69/69 Rust tests + module syntax PASS. Full production browser UAT remains after release.
- Terra round 3 found additional findings and was NEEDS REVISION; all findings above were patched. A new pair of independent Terra reviewers over the aggregate final diff is required before deploy. No Revision 1/2 commits, push, or production deploy yet.

### Revision 1+2 Terra round-4 findings fixed (2026-12-04; another approval round pending)

- Docs only beacons a document route as valid after `PersonalFileSource.open(fileId)` succeeds. Parsing `/document/<id>` or file-backed `room` first sets beacon state to unknown; 404 emits pending not-found, transient 401/403/5xx/network errors stay unknown, success emits route after the file is confirmed. Hello replies with the latest pending outcome.
- Any read of embedded-view storage canonicalizes BOTH view entries; fixed origins are enforced and query/fragment/userinfo credentials are removed. This scrubs a legacy Docs token even when only Sheet is opened.
- Concurrent Board drags: Jev chose a short mutation lock (0.89) over an optimistic rebase queue. Board now disables additional drags only while a batch write is pending; the single card drop remains immediate/optimistic. Refetch/invalidation runs in the background after server response, and a next drop cancels stale refetch before updating cache. This prevents old rollback/refetch from erasing a newer drag; List already locks during pending writes.
- Internal embedded-app Home is an explicit user back-to-home action and intentionally resets that view to its app root; Kaneo workspace Home clears both view URLs; switching only project tabs preserves the file.
- Verification since round-4 fixes: focused Kaneo embedded+store 31/31 PASS + TSC PASS; Docs beacon 11/11 + App 3/3 + Vite production build PASS; Sheet beacon/session 9/9 + cargo check + cargo test 69/69 PASS. Full Web suite 308/308 + build was PASS before these final R1 beacon refinements; rerun full suite/build before deployment/re-review.
- Terra reviewers round 3 returned NEEDS REVISION; all specific findings are now addressed in source/tests. A final fresh Terra security + behavior pair must approve the entire aggregate R1+R2 diff before commit/push/deploy.

Final aggregate local gates after Revision 1 beacon, Revision 2 drag fix, and round-4 review repairs: Kaneo Web 68 files/308 tests PASS (`--maxWorkers=4`), `pnpm exec tsc -b` PASS, `@kaneo/web build` PASS (existing large-chunk warnings only), targeted Biome PASS; Docs relevant tests 33/33 file-by-file + `bun run build:demo` PASS (combined Bun runner retains the known clean-stash-reproduced module-cache quirk); Sheet beacon/session 9/9 + Rust 69/69 + cargo check + inline module syntax PASS; all three repo `git diff --check` PASS. Production browser UAT for both R1/R2 remains pending.

### Terra round-4 findings fixed (2026-12-04; fresh re-review still required)

- Sheet session validation now rejects an empty/whitespace-only title as well as missing token, mismatched document ID, invalid role/flags, or non-ws(s) collab URL. Regression added for empty title.
- Restore URLs now use explicit safe path allowlists in both senders and the Kaneo store: Sheet root/index and `/d/<server-safe-id>` only; Docs owner home/embed/draft, `/document/f-<16 hex>`, and the documented room/file root route only. Docs share-token query URLs, arbitrary `/share/<token>` paths, fragments, userinfo, and invalid IDs never persist or beacon; a not-found from an unsafe path falls back to the safe app root. Legacy records are scrubbed across both views on any storage read.
- WebSocket race: reorder mutation has stable mutation key + projectId filter; `useProjectWebSocket` suppresses project task-list invalidation while that project has a reorder in flight. Reorder `onSettled` always starts a background refetch after commit/rollback; later drag cancels any still-running refetch. Thus neither an unrelated pre-commit GET nor failure rollback can overwrite a newer optimistic state. Board lock prevents overlapping drags until the batch response; the lock releases before background refetch.
- Tests added: Docs share-path/query token suppression + pending outcome, store allowlisted route/path + legacy other-view cleanup, Sheet unsafe path fallback and non-empty session title. Current affected suites: Kaneo embedded/store 31/31 + TSC, Docs beacon 12/12 + demo build, Sheet beacon/session 10/10 + cargo check; WebSocket race test added and verified in the focused suite before these URL-only changes.
- Reviewer round 4 also marked NEEDS REVISION; these findings are patched. A new independent Terra pair is required on the current aggregate diff before commit/push/deploy.

### Terra round-5 repair record (2026-12-04; fresh approval pair still required)

- Sheet session title must now be non-empty after trim; incomplete 200 envelope is unknown, never a valid route. Test covers whitespace title.
- URL pathname allowlists now exist at both senders and Kaneo storage: Sheet `/`, `/index.html`, `/d/<ASCII-safe-id>` only; Docs `/`, `/home`, `/embed`, `/document/new`, `/document/f-<16 hex>` only; room/file reopen uses validated `r-<18 hex>` + `f-<16 hex>`. Unknown/share-token path emits no route; not-found falls back to safe app root. Store drops invalid paths and scrubs both entries.
- Board query can still be overwritten by a WebSocket task-list refetch during a pending batch. A stable mutation key + project-scoped `isMutating` filter now suppresses project task-list invalidation while reorder is pending; `onSettled` performs the authoritative background invalidation after success/rollback, and next drags cancel any ongoing stale refetch. New WebSocket unit covers skip-during-pending and normal invalidation after settle. Combined with Board’s pending-drag lock, this closes stale-refetch and whole-snapshot rollback race.
- Current final local gates after these repairs: Kaneo full Web 68 files/309 tests PASS + TSC/build/Biome; Docs beacon 12/12, router 8/8, App 3/3, Home 2/2, seedYText 4/4, router.parse 5/5 (individual runs; combined Bun tests retain module-cache quirk) + demo build PASS; Sheet 10/10, cargo check, Rust 69/69, JS syntax + diff checks PASS.
- No production deployment. The current round-4 Terra reviewers found additional issues; this round-5 source tree must receive a new security + behavior Terra approval pair before commit/push/deploy. Owner browser UAT is still required after release.

### Terra round-5 behavior findings fixed (2026-12-04)

- P1 project-scoped drag lock now survives Board/List route component unmount: reorder mutation key includes projectId and `useProjectTaskReorderPending(projectId)` reads the global MutationCache with `useIsMutating`, so a newly mounted List sees the Board's pending write (and vice versa). A regression test starts a deferred reorder, unmounts the first observer, mounts the other view's lock observer, verifies it stays locked until batch response, then unlocks.
- P2 Docs unknown routes/share paths no longer masquerade as deleted documents. Valid beacons/storage are allowlisted to actual Docs owner routes and server-issued file/room ID formats. Unknown/share bearer paths produce no route; an explicit not-found outcome falls back to safe app root. Only successful personal file `open()` or actual 404 can replace/clear the restore target. The “back to home” contract covers explicit embedded app Home plus Kaneo workspace Home as owner originally phrased.
- Visual overlay flight is still not verified in a real browser; single-drop optimistic/cache behavior is source + test verified. Owner production UAT after deploy remains required before final closure.

### Terra round-5 findings fixed (2026-12-04; fresh round-6 approvals pending)

- Sheet share-token collision: create/upload routes generate 16 lowercase hex IDs (`uuid()[..16]`); Sheet sender + Kaneo store now allowlist only `/d/<16 hex>` (plus root/index), so the 64-hex bearer share token cannot masquerade as a document. Both create and upload use this format since the initial host commit `d6b66db` (verified with `git blame`); `doc_path`'s broader predicate is only filesystem-safe validation, not an ID generator. Docs only allow server-issued `/document/f-<16 hex>` and approved owner routes; arbitrary `/share/<token>` or 64-hex path is discarded. Regression tests exercise a 64-hex token in both sender/store paths. No evidence of legacy owner IDs outside the API generator format; such manually provisioned IDs intentionally will not persist through embedded restore.
- Project lock across view unmount: mutation key now includes projectId, and Board/List use global `useIsMutating` for that key; switching Board→List or leaving/re-entering the project while the batch is pending preserves the lock. Regression test unmounts the first observer, mounts the other view's pending-lock observer, then verifies unlock after response.
- Docs only emits a file `route` after `PersonalFileSource.open` success; not-found/share-unknown routes cannot clear the prior URL unless a definitive 404 is observed. File open transient errors remain unknown.
- Current gates: Kaneo Web 68 files/311 tests PASS, TSC + Web build PASS, Biome 13 touched files PASS; Docs beacon 13/13 + router/App/Home/etc individual tests + Vite demo build PASS; Sheet beacon/session 11/11, cargo check + 69 Rust tests + syntax PASS; all repo diff checks PASS.
- Terra round 5 still returned NEEDS REVISION on the findings just listed. Spawn a new independent Terra security + behavior pair on this exact final tree before any commit/push/deploy. Production browser visual/interaction UAT remains pending after release (not claimed PASS).

### Terra round-6 findings fixed (2026-12-04; fresh approval pair pending)

- `not-found` receiver now applies the same canonical safe-route validator as `route`, so same-origin share/unknown paths or forbidden query shapes cannot clear the stored restore URL.
- Sheet session endpoint now distinguishes missing metadata/document from unreadable or malformed metadata: only genuine `NotFound` returns 404; I/O/JSON corruption returns 500, and a valid metadata row without workbook bytes returns 500 (store inconsistency, never proof of deletion). A Rust endpoint regression test exercises missing metadata, malformed JSON, unreadable metadata path, missing workbook, and valid session. The client only treats 404 as not-found.
- List `TaskRow` and List `DragOverlay` now use the same 180ms/reduced-motion policy as Board, including `useSortable` transition and Framer Motion row enter/exit. Shared settings are unit-tested for reduced and normal motion.
- Verification after the round-6 fixes: Kaneo focused affected suites 48/48 + TSC + Biome; Sheet 70/70 Rust + 11/11 beacon + `cargo check`/`cargo fmt --check`; Docs relevant files 35/35 run individually + demo build. Three-repo `git diff --check` passes with CRLF-aware config. The earlier full Kaneo Web suite passed 313/313 before the two new motion-policy tests; rerun full suite before release.
- No actual browser animation/overlay UAT is available yet. Source/test fixes are verified, but visual motion remains an explicit post-deploy owner UAT gate.

### Terra round-7 findings fixed (2026-12-04; fresh approval pair pending)

- **Task-list refetch race:** `useGetTasks` disables automatic polling/focus/reconnect fetches while this project's reorder mutation is pending, so external invalidations cannot replace optimistic lanes mid-write. The mutation invalidates after the batch; query re-enables and fetches after settlement. The Board/List drag lock now also observes `useIsFetching(['tasks', projectId])` and stays held through that authoritative response, preventing a second drag from using stale positions. Regression defers the batch and refresh, issues a non-WebSocket invalidation, verifies no stale GET, keeps the lock until fresh server data arrives, and uses a newly returned remote task as the next drag target.
- **Docs unknown route:** App now calls `reportKaneoParsedRoute`, shared with the beacon tests; parser `unknown` and file routes awaiting successful open stay unknown, not not-found. Not-found URL validation no longer falls back to the Docs root for unsafe paths/query/IDs. Only an allowlisted owner file route's actual HTTP 404 can clear the restore URL. Regression covers `parseRoute → App reporting helper → no destructive beacon`; Kaneo receiver regression confirms unknown message types do not clear storage.
- **Sheet false 404:** malformed Sheet IDs are rejected before session lookup; invalid/bearer-shaped paths cannot emit not-found. Session metadata ID mismatch is now HTTP 500 (store inconsistency), not 404; only actual missing metadata/workbook is 404. Rust endpoint regression covers mismatch, corruption, read failure, absence and valid session; existing beacon test confirms 5xx stays unknown.
- Verification after round-7 fixes: Kaneo full Web 316/316 + web typecheck + Biome + build; Sheet beacon 11/11 + Rust 70/70 + `cargo check`/`cargo fmt --check` + JS syntax; Docs changed-area tests 25/25 individually + demo build; three-repo diff checks PASS. Actual browser/production checks remain unverified.
- Two new fresh Terra security + behavior approvals are required on this exact aggregate tree; no Revision 1+2 commit, push, or deployment until both APPROVE.

### Terra round-8 findings fixed (2026-12-04; fresh approval pair pending)

- **Docs route/beacon identity (P1 behavior + P2 security):** App.tsx re-imports `beaconKaneoRoute` for the successful file-open confirmation (a stale import would have thrown ReferenceError inside the open effect). The 404 path now uses `beaconKaneoFileNotFound(fileId)`, which only clears restore state when the URL is the canonical document path naming that exact file (no conflicting `file`/`room`/`share` query) or a canonical room URL with exactly one `room` + one `file` matching it. `/home?file=…` and `/document/f-A?file=f-B` mismatches stay unknown.
- **Kaneo receiver strictness:** `isStrictNotFoundUrl` accepts only Sheet `/d/<16hex>`, Docs `/document/f-<16hex>` (clean query), or Docs `/?room=r-<18hex>&file=f-<16hex>`; the EmbeddedFrame not-found branch additionally requires the normalized not-found URL to equal the stored restore URL, so a different file's 404 or a root/home not-found can never wipe saved state. Frame tests cover root/other-file rejection plus canonical room clearing.
- **Sheet 404 semantics (P1 security):** session now returns 404 only when metadata AND workbook are both confirmed absent. Metadata-without-workbook, workbook-without-metadata, mismatched IDs, malformed/unreadable metadata all return 500. Rust regression updated.
- Verification after round-8 fixes: Kaneo Web 318/318 + typecheck + Biome + build; Sheet Rust 70/70 + beacon 11/11 + cargo check/fmt + JS syntax; Docs beacon 15/15 (including new identity regression), router/App/Home/seedYText/parse individually + demo build. Browser/production UAT remains unverified.
- Spawn a fresh Terra security + behavior pair on this exact tree; both must APPROVE before Revision 1+2 commit/push/deploy.

### Deployed — wave `uat-r1r2-r1` (2026-12-04, owner-approved gate)

- Two fresh Terra reviews (security + behavior) APPROVED the exact tree after round-8 repairs; Sheet production ID inventory checked read-only (11 workbooks: 10 canonical 16-hex + 1 full `smoke` artifact, no legacy-ID risk).
- **Kaneo:** wave `uat-r1r2-r1` 8/8 PASS. Image `2.14.1-candidate-b70e5bef-uat-r1r2-r1@sha256:c087a587…`, compose `fb98dbab…`, migration head unchanged (0060), encrypted pre snapshot `kaneo-20261204T121632Z` / post `kaneo-20261204T121700Z`, container healthy, public `/api/health` OK. Rollback pin: `edd45b78-workspace-tools-r1@sha256:77bf2695…` + compose `69a6b8ee…`. Receipt: `D:\pcloud\workspace\code\kaneo\.wave-uat-r1r2-r1\APPLY-RECEIPT.md`. Branch pushed `edd45b78..d6e1ef4f` → remote `kaneo/prodesk-production` (GitHub `main` intentionally not touched: diverged via upstream-sync workflow).
- **Sheet:** commit `db641cf` pushed; image rebuilt on ProDesk `opencalc-host:latest` `6380e4ad253d` (rollback tag `rollback-pre-uat-r1r2` = `8ddb2f4bc02c`); beacon served, owner CSP live, guest clean, healthy.
- **Docs:** commit `ad45917a` pushed (`f4bef5ba..ad45917a`); image `casual-editor:docs-quoc-app` `444dd36af374` (rollback `rollback-pre-uat-r1r2` = `4015ff73d912`); owner CSP live, guest clean, unknown host 421, server listening.
- **Open:** owner production UAT (embedded restore flows, drag smoothness/reduced-motion, Sheet WSS / Docs Yjs / Access re-login). R2 backup mirror remains gated.

## Deployed + UAT (final, 2026-12-04)

- **Release:** wave `uat-r1r2-r1` (Kaneo image `b70e5bef-uat-r1r2-r1@sha256:c087a587…`, Sheet `opencalc-host 6380e4ad253d`, Docs `casual-editor:docs-quoc-app 444dd36af374`). Rollback pins trong `D:\pcloud\workspace\code\kaneo\.wave-uat-r1r2-r1\APPLY-RECEIPT.md`. Commits: Kaneo `b70e5bef` + receipt `ec93d08b` → `kaneo/prodesk-production`; Sheet `db641cf`, Docs `ad45917a` → main. GitHub `main` của Kaneo cố tình không merge (đã diverge qua upstream-sync workflow).
- **Review gate:** hai Terra r9 (security + behavior) APPROVED đúng tree; 9 vòng review, mọi finding r1–r8 đã fix + regression.
- **Owner production UAT PASS:** embedded restore (tab switch / reload / app Home / Kaneo workspace Home / file bị xoá → về root), drag Board/List qua cột + lane trống, mượt ~180ms, không cần F5, reduced-motion, Sheet WSS / Docs Yjs / Access re-login giữ nguyên.
- **Maintenance:** khôi phục = rollback pins trong receipt; backup mirror R2 vẫn gated (việc riêng, không thuộc spec này). Sheet production đã có 11 workbook ID 16-hex chuẩn + 1 artifact `smoke` (sidecar đầy đủ).
