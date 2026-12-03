---
artifact_type: "completed-spec"
spec_id: "SPEC-2026-12-03-kaneo-subtask-va-comment-an-khoi-agent"
status: "archived"
title: "Kaneo — Subtask và comment ẩn khỏi agent"
archived_at: "2026-12-03T19:11:54+07:00"
source_file: "SPEC-2026-12-02-kaneo-agent-hidden-context-items.md"
source_sha256: "6c0e1c844687f95d3a8edbb08716763430959f5ee57bcfdf55e03f4978e61bd6"
implementation_ref: "1740149951472f91ffa1ffec85a20dfc0671c272"
working_tree: "dirty"
related_paths: []
---

# Spec: Kaneo — Subtask và comment ẩn khỏi agent

**Spec ID:** `SPEC-2026-12-02-kaneo-agent-hidden-context-items`
**State:** IN PROGRESS — owner đã ủy quyền implement; T1–T3 và icon-only product decision đã được xác nhận; parent review verdict NEEDS_REVISION (2026-12-03) đã xử xong T5.1–T5.7; owner UAT còn mở.
**Project root:** `D:\pcloud\workspace\code\kaneo`
**Working source:** `D:\pcloud\workspace\code\kaneo\docs\specs\.working\SPEC-2026-12-02-kaneo-agent-hidden-context-items.md`
**Nguồn yêu cầu:** trao đổi owner sau UAT card #382; card #382 vẫn done/archived, spec này là scope mới.

## Context Snapshot

- Kaneo là monorepo `pnpm`: API Hono/Drizzle/PostgreSQL; web React/TanStack/Vite. Task detail hiện có vùng Subtasks và Activity; cả hai sẽ được mở rộng ngay tại chỗ, không tạo màn mới.
- Hiện form subtask tạo task rồi mới nối relation. Khi cha đang bound, relation guard chặn mutation chạm binding tree; xem `D:\pcloud\workspace\code\kaneo\apps\web\src\components\task\task-subtasks.tsx` và `D:\pcloud\workspace\code\kaneo\apps\api\src\agent-session\binding-scope-guard.ts`.
- Bound-card API hiện lấy cây qua `resolveTaskSubtreeScope`; card read liệt kê subtask trực tiếp và comment list trả comment của task. Vì vậy chỉ đổi UI sẽ không ẩn được dữ liệu; phải lọc ở API trước khi serialize response. Xem `D:\pcloud\workspace\code\kaneo\apps\api\src\agent-session\card-tools.ts` và `D:\pcloud\workspace\code\kaneo\apps\api\src\share\task-share-access.ts`.
- `/kaneo-card` hiện chỉ expose scoped card tools, giấu generic task tools khi binding còn active. `kaneo_read_share_link` là ngoại lệ always-on, nên task-share response cũng phải được xét. Xem `D:\pcloud\workspace\code\python\app_presets\pi\extensions\kaneo-mcp\card-binding-state.ts` và `D:\pcloud\workspace\code\python\app_presets\pi\extensions\kaneo-mcp\README.md`.
- Comment đã có hành động gửi thủ công tới Pi, có delivery receipt và binding generation; tái dùng, không dựng chat/delivery mới. Xem `D:\pcloud\workspace\code\kaneo\apps\web\src\components\activity\send-comment-to-pi-action.tsx` và `D:\pcloud\workspace\code\kaneo\apps\api\src\agent-session\delivery-service.ts`.
- Web incumbent: `D:\pcloud\workspace\code\kaneo\apps\web\DESIGN.md`. Placement reference: `D:\pcloud\workspace\obsidian\archive\images\20261202214746.png`. Latest owner UI references (2026-12-03): icon-only subtask `D:\pcloud\workspace\obsidian\archive\images\20261203121852.png`; comment marker/control `...\20261203121942.png` and `...\20261203122004.png`; right-aligned comment actions `...\20261203122146.png`. Icon-only and toolbar order supersede earlier visible-label wording.

## Objective

Khi card đang gắn với Pi agent, owner vẫn thêm được subtask và comment ngay trên card. Mỗi nội dung mới mặc định được chia sẻ như hiện tại; bấm icon mắt để chuyển sang mắt gạch (ẩn với agent), nội dung chỉ hiện trong UI cho người dùng workspace có quyền, không đi vào các lần agent đọc card — kể cả khi card được bind sang agent khác sau này. Owner có thể chủ động gửi riêng một comment ẩn tới Pi đang bound.

## Scope

### In scope

- Owner tạo subtask thường hoặc subtask ẩn trong lúc card đang bound; thao tác append không làm đổi/rewrite các subtask hiện có. Chỉ được đặt subtask hidden trực tiếp dưới binding root hoặc bên trong nhánh đã hidden; subtask dưới parent shared lồng sâu chỉ được tạo dạng shared.
- Owner tạo comment thường hoặc comment ẩn ngay trong composer Activity.
- `agentHidden` áp dụng cho mọi agent binding tương lai, không gắn với session cụ thể.
- Bound-card reads, comment-context, mọi bearer share type và asset reads không trả hidden body, ID, count, relation hay asset reference. Chi tiết audience nằm ở §Visibility Matrix.
- Comment ẩn chỉ vào context agent khi owner bấm gửi tường minh qua delivery hiện có; delivery không đổi cờ ẩn.
- UI có dấu nhận diện kín đáo nhưng không dựa vào màu hoặc italic/bold; mọi locale được cập nhật. Nếu parent đã effectively hidden, child mới inherits hidden và UI không cho tạo lựa chọn “shared” giả.

### Out of scope

- ACL “chỉ tài khoản owner”: thành viên workspace khác đang có quyền đọc card vẫn thấy item ẩn. Không thêm quyền mới.
- Chống process dùng trái phép cookie/OAuth browser session của owner hoặc gọi REST tùy ý ngoài tool contract; đây là MCP visibility policy, không phải sandbox chống credential theft.
- Redesign global RBAC/binding lifecycle. Chỉ thêm gate hẹp từ chối hidden task làm binding/formal-run root; mọi API-key caller hiện bị `requestActorIsAgent` xem là agent và bị filter, còn browser-session human giữ quyền hiện tại.
- Chuyển item cũ từ shared sang hidden, hoặc xóa nội dung đã đi vào transcript/context agent. Cờ được chọn lúc tạo và bất biến trong v1.
- Tự động gửi/steer nội dung mới vào agent. Subtask shared mới chỉ xuất hiện ở lần agent đọc card tiếp theo; dùng comment delivery hiện có nếu cần gửi ngay.

## Thuật ngữ

- **Agent-hidden:** item có `agentHidden=true`; descendants kế thừa trạng thái hidden theo nhánh, dù cờ trực tiếp của chúng là false.
- **Effectively hidden:** task có cờ hidden trực tiếp hoặc ancestor subtask hidden; comment hidden nếu có cờ trực tiếp hoặc task cha effectively hidden. Workspace human vẫn đọc; agent/bearer projection không trả item.
- **Agent-visible tree:** root card và các hậu duệ cùng project mà toàn bộ đường từ root tới item đều không hidden.
- **Bound-card tools:** bộ `kaneo_card_*` chỉ hoạt động cho binding hiện hành; server re-check binding ID, session ID và generation.
- **Explicit delivery:** owner chủ động gửi đúng một comment đã tồn tại tới đúng Pi session/binding đang online; không làm comment xuất hiện trong list đọc.

## UX Baseline

| # | Requirement | Pass condition |
|---|---|---|
| 1 | Keyboard | Subtask list có một row-focus target roving-tabindex riêng với action buttons; Tab vào list, Arrow/J/K chuyển row, Space chọn row, Enter mở, Escape clear; handler bỏ qua mọi child control, DnD handle giữ phím của nó. |
| 2 | Focus | Privacy toggle, Add, Send và action delivery có focus nhìn thấy theo `apps/web/DESIGN.md`; không thêm ring đen cho pointer. |
| 3 | Accessibility | Privacy toggle là button `aria-pressed` có accessible label; marker có accessible name; text contrast ≥4.5:1; touch targets theo component hiện hành, khoảng 44px ở mobile. |
| 4 | Viewport | 320–1440px không tràn ngang; subtask composer desktop xếp một hàng `[input][Eye][Add][Cancel]`, mobile co/wrap an toàn; comment actions không đè nhau. |
| 5 | States | Submit pending chặn double-submit; error giữ nội dung/cờ; success reset về contextual default. Subtask Eye toggle bật dưới binding root; parent hidden thì EyeOff+disabled; parent shared lồng sâu thì disabled với tooltip/accessibility label ngắn. Comment Eye/EyeOff toggle giữ rule visibility theo parent. |
| 6 | Consistency | Tái dùng button, tooltip, icon và semantic tokens hiện có; không tạo component/theme thứ hai. |
| 7 | Platform | Web Operate; giữ theme sáng/tối và `prefers-reduced-motion` hiện có. |
| 8 | Copy | Không render visible label cạnh privacy control/marker; giữ accessible label/tooltip ngắn để người dùng screen reader hiểu. |

## Flow hiện tại và flow đích

### Subtask

**Hiện tại:** bấm `+` → nhập title → `Thêm` → UI tạo task rồi gọi API nối relation. Khi binding active, API từ chối relation; flow tạo task có thể phải dọn task vừa tạo và owner không thêm được.

**Đích:** bấm `+` → nhập title → tùy chọn bấm Eye/EyeOff icon (mặc định Eye/shared) → `Thêm`. Eye toggle hoạt động khi parent là binding root; trong nhánh đã hidden thì EyeOff+disabled; dưới parent shared lồng sâu thì disabled và tooltip/accessibility label ngắn “Chỉ ẩn dưới card gốc”. Không render text cạnh icon. API tạo task + relation trong một transaction. Owner thấy item ngay. Nếu để Eye, agent-visible tree có item mới khi đọc lần sau; nếu chọn EyeOff hợp lệ, item bị loại khỏi toàn bộ agent projection.

### Comment

**Hiện tại:** nhập nội dung trong Activity → gửi; comment hiện trong các list đọc của card. Owner có thể bấm `Gửi cho Pi` để tạo delivery riêng.

**Đích:** nhập nội dung → tùy chọn bấm Eye/EyeOff icon (mặc định Eye/shared) → gửi. Privacy icon, attachment và send nằm cùng nhóm canh phải theo thứ tự `[privacy][attachment][send]`, không render label cạnh icon. Comment xuất hiện trong Activity của người dùng. Nếu ẩn, agent comment-list/context không trả nó. Nút gửi hiện có vẫn gửi đúng comment tới Pi đang bound; cờ ẩn giữ nguyên và agent binding sau không tự thấy nó.

Không thêm wizard, modal hay bước xác nhận mới. Icon-only toggle là lựa chọn ngay trong composer; sau success/cancel reset về contextual default: Eye dưới parent visible, EyeOff+disabled dưới parent effectively hidden.

## Assumptions và Open Questions

1. “Agent-only” nghĩa là user workspace có quyền hiện tại vẫn thấy item; đây không phải owner-only ACL.
2. Mọi bearer share capability bị xem là audience không xác minh danh tính và không được đọc item ẩn; authenticated workspace UI giữ quyền hiện tại. Owner xác nhận áp dụng cho mọi resource type, raw/assets và token đã tồn tại; v1 không có override chia sẻ item hidden.
3. Cờ được chọn lúc tạo và bất biến trong v1. Comment edit giữ cờ; nội dung đã vào transcript/context agent không thể thu hồi.
4. Chỉ authenticated web user có quyền task tương ứng được set `agentHidden=true`. Agent-created task/comment và guest-share writes luôn default false.
5. Kaneo MCP dùng API key và code hiện tại phân loại mọi API-key request là agent (`requestActorIsAgent`); filter áp dụng cả khi generic MCP tools đang bật/unbound và cả automation API key của human. Owner chấp nhận trade-off này cho v1; browser-session workspace users giữ quyền đọc đầy đủ. Agent không được dùng cookie/OAuth user-session token thay API key.
6. Hidden task không thể làm binding root hay formal execution target; task-list, task detail, relations, activity/comments, execution context/runs, binding-status và asset reads có agent-visible filter. Hidden task chỉ là owner context; muốn giao nó cho agent phải tạo shared task mới.
7. Hidden comment không được auto-steer formal `task_run` hoặc ad-hoc Pi. Explicit delivery là ngoại lệ duy nhất; chỉ binding hiện tại nhận và item vẫn hidden khi rebind.
8. Owner create-subtask/comment dùng một `clientActionKey` per draft; retry cùng key trả cùng resource, key/payload mismatch trả conflict. Không xây generic idempotency framework.
9. Private subtask chỉ được tạo trực tiếp dưới binding root hoặc dưới parent đã effectively hidden. Dưới parent shared lồng sâu chỉ được tạo shared child; lựa chọn này giữ agent delete trên shared subtree không bị chặn bởi hidden descendant.

## Visibility Matrix

| Audience / path | Quy tắc |
|---|---|
| Authenticated workspace browser session | Thấy item theo quyền hiện tại; item và comment có marker để nhận ra. |
| Supported API-key Kaneo MCP reads/writes | `requestActorIsAgent` là authority, kể cả generic MCP tools đang bật/unbound: lọc hidden branch/comment khỏi list/get/search/relation/activity/context/execution/binding/asset response; read/write trực tiếp vào hidden ID trả generic 404. Raw REST calls ngoài tool catalog không được quảng cáo là sandbox-protected. |
| Bound-card MCP | Ngoài API-key filter, còn kiểm binding/session/generation; lọc hidden branch/comment trước DTO, count, preview, cursor hay asset list. |
| Comment-context MCP | Chỉ mở source card nếu source và mọi ancestor đều agent-visible; children/comments lọc trước pagination/budget; hidden comment ID trả 404. |
| Bearer share: `project`, `task`, `task_description`, `activity_comment` | Không thấy hidden item/content/relations/assets; direct hidden root/comment/description trả 404. Project link vẫn hoạt động cho phần visible. Áp dụng cả normal/raw routes và token đã tồn tại. |
| Pi delivery | Chỉ đúng comment/attachment owner chọn. `claimed` asset cần live 60s lease; `enqueued` asset đọc tối đa 1h từ `enqueuedAt`, sớm hơn nếu binding generation bị revoke/rebind hoặc comment/asset bị xóa. Không mở list đọc hay share visibility. |
| API-key execution reads/writes | Task hidden/effectively hidden không thể làm binding root hay formal execution target; visible parent vẫn lọc hidden descendants/comments. Browser-session owner vẫn quản lý item theo quyền hiện tại. |

## API Contract

| Operation | Request/response | Authority and invariant |
|---|---|---|
| `POST /api/task/:parentTaskId/subtasks` (new owner route) | Request `{title, agentHidden, expectedParentContentRevision, clientActionKey}`; response `{task, relation, parentContentRevision, replayed}`. Task gets existing default status/priority. | Browser-session human with `task:create` + parent `task:update`; create task/relation/receipt atomically. `agentHidden=true` chỉ hợp lệ nếu parent là binding root hoặc effectively hidden; parent shared lồng sâu trả 422 trước mutation. Same actor+operation+key+fingerprint returns same child; mismatched payload returns 409; deleted/expired result returns 410 without recreating. Shared addition bumps parent revision; effectively hidden addition does not. |
| `POST /api/comment/:taskId` (existing owner route) | Request extends to `{content, agentHidden?, clientActionKey?}`; web composer always sends key; `agentHidden=true` requires key. Response is owner-visible comment DTO including hidden state. | `task:update`; only browser-session human may set `agentHidden=true`; if the task is effectively hidden, server persists comment `agentHidden=true` even if a stale client sends false. API-key/MCP and share writes cannot set it. Keyless legacy callers remain shared-only with old behavior; same receipt key/hash replays the original comment, deleted/expired result returns 410. |
| `DELETE /api/task/:taskId` (existing owner route) | Existing response shape; no new UI flow. | Current generic guard stays. Narrow exception only when the entire physical deletion branch is effectively hidden and owner-authorized; lock/recheck before delete and mark mutation receipts `deleted` in the same transaction. Shared/visible subtree remains blocked while active binding exists. |
| `PUT/DELETE /api/comment/:id` (existing owner routes) | Existing content update/delete; no visibility-toggle field. | Browser-session owner keeps normal permissions; editing preserves `agentHidden`; delete marks the owner mutation receipt `deleted` transactionally. API-key writer targeting hidden comment gets generic 404. |
| Generic API-key/MCP task routes | Existing list/get/search/relation/comment/activity/execution/binding-status/asset routes; no new MCP tool schema needed. | `requestActorIsAgent` is authority: filter hidden resources on reads and return generic 404 for hidden targets on writes. Hidden root cannot bind or become formal execution root. Browser session remains the human view. |
| Share resources | Existing resource types/URLs; no new share token format. | `project`, `task`, `task_description`, `activity_comment`, raw and asset reads re-resolve effective visibility on every request. Direct hidden resource creation/read is denied. |
| Explicit Pi delivery | Existing Send-to-Pi request and receipt; no new delivery system. | Only selected comment/assets for current binding ID/generation. `claimed` asset reads require a live 60s lease; once `enqueued`, `expiresAt` is reset to `enqueuedAt + 1h`, and asset reads require that timestamp still be future plus binding active. Revoke/rebind, expiry, comment/asset deletion or wrong asset returns 404. Receipt/claim cannot enumerate sibling hidden content. |

### Owner-confirmed decisions

- **Bearer links:** ẩn item khỏi mọi bearer resource type, gồm project/task/task_description/activity_comment, raw và assets; token cũ cũng lọc lại theo visibility hiện tại. Người đăng nhập workspace vẫn thấy; v1 không có override chia sẻ item hidden.
- **API keys:** áp agent projection cho mọi API-key request, kể cả automation do human sở hữu; browser-session human giữ quyền hiện tại. Chưa thêm phân loại human-vs-agent API key.
- **Độ sâu subtask hidden:** privacy toggle chỉ bật dưới binding root hoặc parent đã effectively hidden. Dưới parent shared lồng sâu, chỉ tạo shared child được; server từ chối `agentHidden=true` bằng 422, không tạo task/relation/receipt. Nhánh private vẫn cho tạo descendant kế thừa hidden.
- **Icon-only privacy affordance (2026-12-03):** latest owner feedback supersedes earlier visible-label copy. Subtask/comment composer dùng Eye/EyeOff icon button; hidden row/comment chỉ EyeOff, không chữ “Ẩn”. Accessible labels/tooltips vẫn có; comment toolbar đặt `[privacy][attachment][send]` bên phải.
- **Subtask composer layout (2026-12-03):** owner supplied a corrected screenshot after seeing the broken vertical stack. Desktop composer keeps title input, privacy icon, Add and Cancel in one horizontal row; mobile may wrap/co-shrink without overflow.

## Technical Approach

1. Migration additive sau `0059_agent_session_presence_delivery_version` (dự kiến `0060`): thêm `task.agentHidden`, `activity.agentHidden` (default false) và bảng hẹp `owner_mutation_receipt` cho hai owner-create action. Receipt lưu actor, operation, client key hash, request fingerprint, target/result IDs, state, createdAt/expiresAt; không lưu body. Unique `(actorUserId, operation, clientActionKeyHash)`. Result/fingerprint giữ 30 ngày; sau đó chuyển sang `expired`, xóa target/result/fingerprint và giữ tombstone nhỏ (actor, operation, key hash, state) để replay trả 410, không tạo lại. Nếu resource bị xóa trong retention window, delete transaction chuyển receipt sang `deleted` và xóa result ID; cùng key/hash trả 410. Payload khác dùng lại key trước expiry trả 409; sau expiry mọi replay cùng key trả 410. Không dựng generic idempotency framework.
2. Tạo helpers server-side `isTaskEffectivelyAgentHidden(taskId)` và `isCommentEffectivelyAgentHidden(activityId)`: task hidden nếu cờ trực tiếp hoặc ancestor subtask hidden; comment hidden nếu cờ trực tiếp hoặc task cha hidden. Tính trên cây cùng project, fail closed nếu cycle/missing ancestry; expose `effectiveAgentHidden` chỉ cho workspace-human DTO. Không đổi semantics `resolveTaskSubtreeScope` dùng chung.
3. Tạo agent projection cho mọi task/content route mà Kaneo MCP API-key tools đang expose, không chỉ bound-card tools: filter task list/search/get, task relations, activity/comment lists, `kaneo_card_get_comment_context`, execution context/runs, task binding status và asset reads. Root của binding/formal run phải visible; hidden task direct ID trả generic 404 và không được bind/claim làm execution root. Visible parent chỉ trả shared children/comments/counts/previews. Source card của comment-context cùng mọi ancestor phải visible; filter trước SQL pagination/cursor và 32-KiB budget. Không quảng cáo raw REST route ngoài tool catalog là sandbox-protected.
4. Bearer share projection dùng cùng helper ở **mọi** supported audience: project full/reduced, task view/edit, task_description normal/raw, activity_comment normal/raw, share-management create, asset tickets và direct asset read. Đây là owner-confirmed policy cho mọi bearer token, kể cả link tạo trước khi item bị ẩn; không có override item-level trong v1. Hidden task/comment không tạo được link trực tiếp; project/task link cũ re-resolve DB mỗi request, lọc hidden tasks/branches/comments/relations/assets. Authenticated workspace UI/API vẫn thấy item bình thường. `CopyShareLinkButton` không xuất hiện trên hidden task/comment.
5. Owner subtask create là transaction task + relation + flags + `clientActionKey`. Owner có quyền thêm shared child dưới parent bất kỳ trong binding; private child chỉ được thêm trực tiếp dưới binding root hoặc dưới parent đã effectively hidden. Nếu parent shared lồng sâu gửi `agentHidden=true`, trả 422 trước mutation, không tạo receipt/resource. Generic relation mutation vẫn bị guard. Shared child vào agent-visible tree ở lần đọc kế tiếp; hidden child và hậu duệ không vào tree. Nếu parent đã effectively hidden, server persist child `agentHidden=true`, UI khóa Eye/EyeOff toggle ở hidden; không để relation detach/move làm item vô tình visible.
6. **CAS và lock:** giữ lane lock → binding-project lock → task rows theo ID ổn định → relation rows. Request mang `expectedParentContentRevision` + `clientActionKey`; receipt transactionally dedupe cùng hash, mismatch trả 409, deleted/expired result trả 410 không tạo mới. Shared structure change bump parent `contentRevision`; hidden-only add/delete/reorder hoặc thay đổi chỉ trong hidden branch không bump revision agent-visible. Owner reorder so full physical relation ID set sau lock và trả 409 nếu stale; chỉ đổi thứ tự shared children mới bump revision.
7. **Delete/visibility-transition policy:** owner được sửa/xóa private branch trong active binding chỉ khi full physical branch đó effectively hidden; kiểm tra ancestry/subtree dưới lock, không đổi visible parent revision. Khi task/comment bị xóa, đánh dấu các mutation receipt liên quan `deleted` trong cùng transaction, không cascade mất tombstone. Agent được xóa shared subtask theo contract hiện tại chỉ khi physical subtree không chứa hidden descendant. Nếu có, trả conflict chung, không lộ ID/count/reason và không xóa task/relation/asset nào. Xóa shared task vẫn theo active-binding guard; generic delete không được nới. Không route nào được detach/move một effectively-hidden task để vô tình làm nó visible; generic relation đó trả conflict chung tới khi có feature unhide riêng.
8. Comment create từ web nhận `agentHidden` + `clientActionKey`; agent/MCP/share writer không được set cờ. Nếu task cha effectively hidden, server persist comment `agentHidden=true` để việc reparent không làm lộ lại. Hidden comment không auto-steer formal `task_run`, không fallback steer, không tạo Pi delivery; shared human comment giữ policy hiện tại. Bỏ auto-steer ngay tại side effect `create-comment`, không chỉ lọc list/UI.
9. Explicit Send-to-Pi dùng đúng binding generation. Human receipt có thể giữ comment ID; Pi claim chỉ được chứa đúng comment/body/assets owner chọn, không sibling hidden IDs. `kaneo_card_get_asset` cho exact hidden-comment asset khi delivery đang `claimed` với lease 60s còn hạn, hoặc state `enqueued` và trong vòng 1h tính từ `enqueuedAt`; ack phải reset `expiresAt = enqueuedAt + 1h`. Unbind/rebind, delivery revoke, hết 1h, comment/asset delete hoặc asset ID khác trả 404. Agent upload không được gắn asset vào hidden comment.
10. Kiểm tra publisher→consumer của task/comment/relation events. `publishEvent` hiện mang payload nội bộ; project WebSocket chỉ cần refresh type/project/task ID cho browser-session human và không có subscriber Pi. Giữ human refresh/mention policy; hidden comment không gọi formal-run steer và không có Pi/agent-specific push. Nếu một consumer API-key/agent mới được thêm, filter hidden data tại consumer boundary trước payload.
11. UI: subtask/comment composer dùng icon-only Eye/EyeOff button (`aria-pressed` + accessible label/tooltip), mặc định Eye/shared dưới parent visible; binding root cho toggle, hidden parent là EyeOff+disabled, shared parent lồng sâu disabled với tooltip “Chỉ ẩn dưới card gốc”. Hidden task/comment marker chỉ có `EyeOff` tĩnh, không chữ/badge; icon phải rõ trên touch. Comment toolbar canh phải `[privacy][attachment][send]`. Ẩn share action trên hidden comment/task trực tiếp vì bearer view trả 404; parent/project link vẫn dùng được nhưng không trả hidden content.

## Risks and Checkpoints

| Risk | Guard/checkpoint |
|---|---|
| Agent cascade delete làm mất nhánh hidden | T2 đi full physical subtree dưới lock; conflict chung nếu có hidden descendants; owner hidden-branch delete là ngoại lệ riêng. |
| Leak qua bearer share, comment-context hoặc attachment | T1 dùng visibility helper trên mọi resource type; test direct/raw/asset và cursor sau filter. |
| Hidden comment tự vào formal worker | T3 bỏ auto-steer/fallback trong server side effect; shared comment giữ nguyên policy. |
| Gửi comment ẩn nhưng Pi không tải được attachment | T3 chỉ cấp asset read qua exact delivery + binding generation; test asset thật, không chỉ ID. |
| Mất request response tạo duplicate | T2/T3 dùng key+fingerprint trong cùng transaction; retry key cũ không tạo resource thứ hai. |
| Keyboard Space đổi selection thay vì checkbox | T4 sửa focus guard của list handler; test chuyển focus từ row sang composer. |

**Checkpoints:** (1) T1 pass thì khóa ma trận audience/read paths; (2) T2–T3 pass thì chạy delete/rebind/formal-run/delivery race matrix; (3) T4 pass thì đủ paired screenshots và keyboard test; (4) sau T5 mới chuyển spec sang owner UAT. Không deploy ở các checkpoint này.

### Luồng agent

```mermaid
sequenceDiagram
    actor Owner
    participant Web as Kaneo web
    participant API as Bound-card API
    participant DB as PostgreSQL
    participant Pi as Pi session
    Owner->>Web: Tạo subtask hoặc comment
    Web->>API: Gửi nội dung + agentHidden
    API->>DB: Lưu; subtask và relation cùng transaction
    Pi->>API: Đọc card/comment qua binding hiện hành
    API->>DB: Resolve agent-visible projection
    DB-->>API: Shared items; bỏ nhánh/comment hidden
    API-->>Pi: Chỉ trả nội dung shared
    Owner->>Web: Bấm Gửi cho Pi trên comment hidden
    Web->>API: Tạo delivery cho đúng binding generation
    API-->>Pi: Gửi đúng comment đã chọn, không đổi cờ ẩn
```

## Task List

### T1 — Persist flags và dựng visibility projection

- **Acceptance:**
  - Migration additive thêm `task.agentHidden`, `activity.agentHidden` (default false) và `owner_mutation_receipt` không lưu body. Receipt giữ result pointer 30 ngày; sau khi resource bị xóa hoặc hết hạn, giữ tombstone để replay không tạo lại. Owner workspace DTO thấy visibility state; API-key/share DTO không thấy flag.
  - Effectively hidden task không thể được dùng làm binding root hoặc formal `task_run` root; bind/claim fail generic.
  - `effectiveHidden` kế thừa từ mọi ancestor và comment theo task cha. Workspace-human DTO có direct/effective status để vẽ marker; agent/share DTO không lộ flag hoặc hidden item. Hidden root/ancestor/source task không lộ title, description, ID, child count, preview, relation hay cursor.
  - API-key writes (task update/delete, relation create, comment create/edit/delete, asset upload) vào hidden item hoặc nhánh bị ẩn bị từ chối như not-found; hidden task không được bind/claim làm execution root.
  - Mọi supported Kaneo MCP get/list/search/relation/comment/activity/context/execution/binding/asset reader và backing task/content route dùng agent projection trước pagination/serialize. Hidden task/comment/source ID và hidden task làm binding/execution root trả generic 404; count/preview/cursor không lộ hidden branch. Raw REST ngoài tool catalog không được hứa là sandbox.
  - API-key mutations targeting effectively hidden task/comment (update, delete, relation, comment edit/delete, upload) fail with generic 404; hidden resources không bị sửa/xóa vòng qua global MCP.
  - Bearer matrix pass cho project full/reduced + raw, task view/edit, task_description normal/raw, activity_comment normal/raw, share management, asset-ticket và direct asset read. Project/task link hiện có tự lọc hidden branch/comment ở mỗi request; hidden root/comment/description link không tạo được.
  - Share edit không đọc/sửa/xóa hidden branch; asset linked với hidden task/comment không lộ qua project/task/comment share. Không đổi workspace-authenticated human reads.
- **Reproduce:** `pnpm --filter @kaneo/api test:integration`
- **Verify:** cùng fixture đọc bằng browser session và Kaneo MCP API key; browser vẫn thấy, mọi supported MCP list/get/search/relation/comment/activity/execution/binding/asset path lọc đúng. Thêm matrix từng share resource type, direct hidden ID, ancestor-hidden path, hidden asset, token tạo trước hidden descendant, comment-context pagination, generic 404 và không leak count/ID.
- **Files:**
  - `D:\pcloud\workspace\code\kaneo\apps\api\src\database\schema.ts` và migration kế tiếp `D:\pcloud\workspace\code\kaneo\apps\api\drizzle\0060_agent_hidden_context_items.sql` (tên/số cuối theo migration head lúc implement) — pattern Drizzle/migration additive gần nhất là `D:\pcloud\workspace\code\kaneo\apps\api\drizzle\0059_agent_session_presence_delivery_version.sql`.
  - `D:\pcloud\workspace\code\kaneo\apps\api\src\share\task-share-access.ts` — giữ resolver chung; thêm audience projection thay vì làm owner tree bị mất item.
  - `D:\pcloud\workspace\code\kaneo\apps\api\src\share\full-access.ts`, `D:\pcloud\workspace\code\kaneo\apps\api\src\share\full-write.ts`, `D:\pcloud\workspace\code\kaneo\apps\api\src\share\public-write.ts`, `D:\pcloud\workspace\code\kaneo\apps\api\src\share\index.ts`, `D:\pcloud\workspace\code\kaneo\apps\api\src\share\manage.ts` — project full/reduced, raw, task_description, activity_comment, asset checks và share-link create/read management.
  - `D:\pcloud\workspace\code\kaneo\apps\api\src\agent-session\card-tools.ts`, `D:\pcloud\workspace\code\kaneo\apps\api\src\agent-session\binding-scope-guard.ts`, `D:\pcloud\workspace\code\kaneo\apps\api\src\agent-session\comment-context.ts`, `D:\pcloud\workspace\code\kaneo\apps\api\src\agent-session\binding-service.ts`, `D:\pcloud\workspace\code\kaneo\apps\api\src\agent-session\index.ts` — bound projection, safe mutation guard, binding root/status và source-card context.
  - API-key reader surfaces: `D:\pcloud\workspace\code\kaneo\apps\api\src\task\controllers\get-task.ts`, `D:\pcloud\workspace\code\kaneo\apps\api\src\task\controllers\get-tasks.ts`, `D:\pcloud\workspace\code\kaneo\apps\api\src\task-relation\controllers\get-task-relations.ts`, `D:\pcloud\workspace\code\kaneo\apps\api\src\comment\controllers\get-comments.ts`, `D:\pcloud\workspace\code\kaneo\apps\api\src\activity\index.ts`, `D:\pcloud\workspace\code\kaneo\apps\api\src\execution\index.ts`, `D:\pcloud\workspace\code\kaneo\apps\api\src\execution\service.ts`, `D:\pcloud\workspace\code\kaneo\apps\api\src\execution\phase-progress.ts`, `D:\pcloud\workspace\code\kaneo\apps\api\src\index.ts` (asset read).
  - Tests: `D:\pcloud\workspace\code\kaneo\tests\api-integration\agent-session-binding.test.ts`, `D:\pcloud\workspace\code\kaneo\tests\api-integration\agent-session-subtask-activity.test.ts`, `D:\pcloud\workspace\code\kaneo\tests\api-integration\agent-session-review-hardening.test.ts`, `D:\pcloud\workspace\code\kaneo\tests\api-integration\full-share.test.ts`, `D:\pcloud\workspace\code\kaneo\tests\api-integration\share-link-write.test.ts`, `D:\pcloud\workspace\code\kaneo\tests\api-integration\task.test.ts`, `D:\pcloud\workspace\code\kaneo\tests\api-integration\comment.test.ts`, `D:\pcloud\workspace\code\kaneo\tests\api-integration\execution-phase-cards.test.ts`.

### T2 — Owner thêm/xóa subtask an toàn khi binding active

- **Acceptance:**
  - Owner có quyền task thêm shared child dưới parent trong binding; hidden child chỉ được tạo dưới binding root hoặc parent effectively hidden. Gửi `agentHidden=true` dưới parent shared lồng sâu trả 422 trước mutation; task, relation và receipt đều không được tạo. Hợp lệ thì task+relation+idempotency key commit atomically, append cuối. Generic relation API vẫn bị guard.
  - Hidden child hoặc descendant kế thừa hidden không vào agent scope; nếu parent effectively hidden, server persist child flag=true và comment trên parent cũng effectively hidden. Shared child vào scope ở lần đọc tiếp theo. Hidden-only branch mutation không bump visible parent revision; shared structure change thì bump đúng parent.
  - `owner_mutation_receipt` retry cùng actor/operation/key/fingerprint trả cùng child; key dùng cho body/parent khác trả 409; resource đã xóa/hết result-retention trả 410, không tạo lại.
  - Owner sửa/xóa effective-hidden branch trong active binding được phép qua mutation path hẹp sau khi lock/recheck toàn physical branch; không chạm shared/agent-visible subtree. Các generic deletes và shared deletes giữ guard hiện có.
  - Agent xóa shared leaf/shared subtree chỉ khi toàn bộ physical subtree agent-visible. Nếu có hidden descendant, trả conflict chung không có ID/count/reason và không xóa task/relation/asset nào.
  - Agent không thể set `agentHidden=true`; direct read/update/delete hidden ID vẫn generic 404.
- **Reproduce:** `pnpm --filter @kaneo/api test:integration`
- **Verify:** tests cho bound active + visible/private create, `agentHidden=true` under shared nested parent trả 422 và không tạo task/relation/receipt, hidden child create ở binding root hoặc hidden branch, owner private-branch delete, agent delete shared node có/không hidden descendant, race create-vs-delete, concurrent append/reorder, idempotent replay, stale visible CAS, và parent revision không đổi do private-only changes. Simulate commit→mất response→resource bị xóa→retry cùng key; response phải 410, không tạo lại child.
- **Files:**
  - `D:\pcloud\workspace\code\kaneo\apps\api\src\task\index.ts` — pattern: task-create route, workspace permission và Valibot validation.
  - `D:\pcloud\workspace\code\kaneo\apps\api\src\task\controllers\delete-task.ts` — pattern: full physical subtree, execution guard, transaction delete; narrow exception chỉ cho fully hidden owner branch.
  - `D:\pcloud\workspace\code\kaneo\apps\api\src\agent-session\card-tools.ts`, `D:\pcloud\workspace\code\kaneo\apps\api\src\agent-session\binding-scope-guard.ts`, `D:\pcloud\workspace\code\kaneo\apps\api\src\agent-session\binding-service.ts` — pattern: `bindingCardDeleteSubtask`, bind-root validation, scope lock và deletion boundary.
  - `D:\pcloud\workspace\code\kaneo\apps\api\src\task-relation\controllers\create-task-relation.ts`, `D:\pcloud\workspace\code\kaneo\apps\api\src\task-relation\controllers\reorder-subtasks.ts`, `D:\pcloud\workspace\code\kaneo\apps\api\src\task\lock-binding-project-scope.ts`, `D:\pcloud\workspace\code\kaneo\apps\api\src\execution\index.ts`, `D:\pcloud\workspace\code\kaneo\apps\api\src\execution\service.ts` — canonical CAS/lock/order and hidden-root execution denial.
  - `D:\pcloud\workspace\code\kaneo\apps\web\src\components\task\task-subtasks.tsx` — replace two-endpoint create; retain in-flight guard and exact relation refresh.
  - Tests: `D:\pcloud\workspace\code\kaneo\tests\api-integration\task-subtask-order.test.ts`, `D:\pcloud\workspace\code\kaneo\tests\api-integration\agent-session-binding.test.ts`, `D:\pcloud\workspace\code\kaneo\tests\api-integration\execution-phase-cards.test.ts`, `D:\pcloud\workspace\code\kaneo\apps\web\src\components\task\task-subtasks.test.tsx`.

### T3 — Comment privacy, formal-run guard và explicit delivery

- **Acceptance:**
  - Owner comment request có `agentHidden` + `clientActionKey`; receipt cùng actor/operation/key/fingerprint replay trả cùng comment, key/body mismatch trả 409; deleted/expired receipt trả 410, không tạo lại. Edit comment giữ visibility flag.
  - Bound root/subtask list và comment-context lọc hidden comment; context source task/ancestor hidden trả 404. Filter trước cursor, page size và response budget.
  - Hidden comment không gọi `maybeSteerActiveRunFromComment`, không auto-steer/fallback khi formal `task_run` active, không tự delivery. Shared human comment giữ behavior archived hiện tại.
  - Explicit Send-to-Pi chỉ claim đúng comment/assets đã chọn cho binding hiện tại; claim recheck comment updatedAt/content hash và current generation, stale edit/rebind trả no payload. Comment vẫn hidden khỏi list; rebind không auto-send. Receipt/claim chỉ có exact selected resource; không sibling hidden IDs.
  - Hidden-comment attachment không đọc được trước delivery. `claimed` cần lease 60s còn hạn; sau `enqueued`, exact asset đọc được tối đa 1h tính từ `enqueuedAt`, dù claim lease đã hết. Ack set `expiresAt = enqueuedAt + 1h`; unbind/rebind, delivery revoke, hết 1h, comment/asset delete hoặc wrong asset trả 404. Agent upload/asset-owner path không được ghi vào hidden comment.
  - Human workspace mention/assignee notification giữ policy cũ; event inventory chứng minh Pi/formal-run consumers không nhận private payload. Không tắt generic workspace refresh.
- **Reproduce:** `pnpm --filter @kaneo/api test:integration`
- **Verify:** integration cases cho hidden/visible root+child comments, API key/agent không set cờ, formal-run active và race không steer hidden body, shared-comment steer không đổi, explicit delivery/receipt/attachment authorization, stale edited comment, rebind, idempotent replay/delete tombstone, workspace mention/assignee notification giữ policy hiện tại và WebSocket chỉ refresh human UI, không đẩy body cho Pi. Clock-controlled: asset của delivery `enqueued` đọc được sau claim-lease expiry nhưng trước `enqueuedAt+1h`; sau mốc đó trả 404; revoke/rebind/comment-delete/asset-delete làm mất quyền ngay. Simulate commit→mất response→comment bị xóa→retry cùng key; response phải 410, không tạo lại comment.
- **Files:**
  - `D:\pcloud\workspace\code\kaneo\apps\api\src\comment\index.ts`, `D:\pcloud\workspace\code\kaneo\apps\api\src\activity\controllers\create-comment.ts`, `D:\pcloud\workspace\code\kaneo\apps\api\src\activity\controllers\get-activities.ts`, `D:\pcloud\workspace\code\kaneo\apps\api\src\activity\controllers\delete-comment.ts` — authenticated create/delete receipts, steer/notification side effects, human Activity DTO.
  - `D:\pcloud\workspace\code\kaneo\apps\api\src\events\index.ts`, `D:\pcloud\workspace\code\kaneo\apps\api\src\ws\index.ts`, `D:\pcloud\workspace\code\kaneo\apps\api\src\notification\index.ts` — publisher and human workspace event/notification consumers.
  - `D:\pcloud\workspace\code\kaneo\apps\api\src\agent-session\card-tools.ts`, `D:\pcloud\workspace\code\kaneo\apps\api\src\agent-session\comment-context.ts` — paginated MCP reads/context and asset checks.
  - `D:\pcloud\workspace\code\kaneo\apps\api\src\agent-session\delivery-service.ts` — claim only the exact hidden comment/assets selected by the owner.
  - `D:\pcloud\workspace\code\kaneo\apps\web\src\components\activity\comment-input.tsx`, `D:\pcloud\workspace\code\kaneo\apps\web\src\components\activity\comment-card.tsx`, `D:\pcloud\workspace\code\kaneo\apps\web\src\components\activity\send-comment-to-pi-action.tsx` — reuse composer and current generation-fenced delivery action.
  - Tests: `D:\pcloud\workspace\code\kaneo\tests\api-integration\agent-session-delivery.test.ts`, `D:\pcloud\workspace\code\kaneo\tests\api-integration\agent-session-subtask-activity.test.ts`, `D:\pcloud\workspace\code\kaneo\apps\web\src\components\activity\comment-card.test.tsx`.

### T4 — UI controls, marker, recovery và responsive evidence

- **Acceptance:**
  - Subtask/comment composer dùng icon-only Eye/EyeOff toggle (không checkbox/chữ visible): Eye = shared, EyeOff = hidden; accessible label + tooltip vẫn mô tả hành động/trạng thái. Dưới binding root được bật; trong hidden branch EyeOff checked+disabled; dưới shared parent lồng sâu toggle disabled với tooltip “Chỉ ẩn dưới card gốc”. Comment mặc định Eye dưới parent visible và EyeOff+disabled nếu parent effectively hidden. Không có lựa chọn shared giả trong hidden branch.
  - Subtask composer desktop canh một hàng `[title input][Eye/EyeOff][Add][Cancel]`; input co được, controls không rơi thành các hàng dọc. Mobile có thể wrap để giữ ≥44px touch target mà không tràn ngang.
  - Comment toolbar canh phải theo thứ tự [privacy Eye/EyeOff][attachment][send], giữ touch target; không để attachment trôi sang trái.
  - Success reset draft/key và cờ về contextual default: parent visible thì unchecked; parent effectively hidden thì checked+disabled. Cancel/Escape trước submit hoặc sau known no-commit mới reset draft/key. Khi request đang pending/unknown, không cho bỏ key/draft; phải reconcile receipt cùng action key trước.
  - Known 4xx giữ draft để sửa; khi payload đổi, cấp key mới. Uncertain transport result giữ nguyên draft/key/fingerprint; retry cùng key trả kết quả cũ hoặc trạng thái deleted/expired, không tạo duplicate. Cancel/Escape khi outcome còn unknown phải reconcile receipt trước khi xóa key/draft.
  - Hidden row chỉ có `EyeOff` icon tĩnh cạnh metadata; bỏ chữ “Ẩn”, không pill/nền, không italic/bold toàn nội dung. Icon có accessible label; trạng thái phải nhận ra trực tiếp, không cần hover.
  - Subtask list có đúng một row-focus target trong Tab sequence (roving `tabIndex`, không thêm stop cho mọi row); Arrow/J/K chuyển target, Space chọn row, Enter mở row, Escape bỏ selection/focus. Target tách khỏi checkbox hoàn thành, drag handle, status/assignee popover và title action.
  - Document keydown handler chỉ xử lý event khi chính row-focus target đang active; bỏ qua composer và mọi nested interactive control. Space trên privacy icon button đổi cờ đúng một lần, không đổi selection; DnD keyboard sensor giữ Space/Arrows/Escape khi drag. Cancel/Escape chỉ reset và trả focus về trigger trước submit hoặc sau known no-commit; pending/unknown không được xóa key/draft trước khi reconcile.
  - Copy-share action ẩn cho direct hidden task/comment (bearer link sẽ 404); share parent/project vẫn dùng được và loại hidden content.
  - All strings translated; `pnpm i18n:check` passes.
- **UX Contract:**
  - Surface: existing Task Detail Operate UI; `ui-design` Quick route, same layout/component language, no new design system or canvas.
  - States: subtask dưới binding root=Eye; hidden parent=EyeOff+disabled; shared nested parent=disabled + tooltip/accessibility label “Chỉ ẩn dưới card gốc”. Comment dưới parent visible=Eye; parent hidden=EyeOff+disabled. Cả hai có EyeOff, pending, success, known error, unknown/reconciling (draft/key locked until receipt resolves), hidden marker và explicit-send states.
  - Keyboard: Tab vào một roving row-focus target; Arrow/J/K chuyển row; Space chọn; Enter mở; Escape bỏ selection. List handler chỉ nhận sự kiện khi target đó active, không bắt phím của privacy button/popover/drag handle. Space trên Eye/EyeOff toggle đổi trạng thái đúng một lần; comment `Ctrl/Cmd+Enter` giữ nguyên. Cancel/Escape subtask chỉ reset khi chưa gửi hoặc server xác nhận no-commit; pending/unknown giữ draft/key và chỉ cho reconcile/retry cùng key.
  - A11y: toggle dùng button `aria-pressed` + accessible label/tooltip, icon Eye/EyeOff; row-focus target có accessible name và trạng thái selection được announce; marker static `EyeOff` (không button/tab stop) có accessible label; icon rõ trên touch, không cần hover; delivery state announced.
  - Responsive: 320, 375, 414, 620, 1280px; no overlap/page-level horizontal scroll. Marker must not be hidden behind comment action cluster.
  - Copy visible: không render “Ẩn với agent”, “Ẩn theo cha” hay explanatory paragraph; chỉ icon. Các phrase được giữ trong accessible label/tooltip, không tạo badge.
- **Skills:** `ui-design`, `flow`, `mobile-responsive` — Quick route on established surface.
- **Visual Ref:** `D:\pcloud\workspace\obsidian\archive\images\20261202214746.png` (red marks are placement notes only; visual source is `D:\pcloud\workspace\code\kaneo\apps\web\DESIGN.md`).
- **Reproduce:** `pnpm --filter @kaneo/web test`
- **Verify:** component tests cho binding-root enabled, shared-nested disabled explanation và inherited-hidden state; 320/375px screenshots and UI Gate; `pnpm --filter @kaneo/web typecheck`, `pnpm --filter @kaneo/web build`, `pnpm i18n:check`.
- **Files:**
  - `D:\pcloud\workspace\code\kaneo\apps\web\src\components\task\task-subtasks.tsx`, `D:\pcloud\workspace\code\kaneo\apps\web\src\components\task\subtask-row.tsx` — inline form, global keydown guard, row status marker.
  - `D:\pcloud\workspace\code\kaneo\apps\web\src\components\activity\comment-input.tsx`, `D:\pcloud\workspace\code\kaneo\apps\web\src\components\activity\comment-card.tsx`, `D:\pcloud\workspace\code\kaneo\apps\web\src\components\activity\send-comment-to-pi-action.tsx` — composer, hidden marker, existing delivery.
  - `D:\pcloud\workspace\code\kaneo\apps\web\src\components\task\task-properties-sidebar.tsx`, `D:\pcloud\workspace\code\kaneo\apps\web\src\components\task\task-description.tsx` — hide direct task/description share actions only for effectively hidden items.
  - `D:\pcloud\workspace\code\kaneo\apps\web\src\components\ui\checkbox.tsx`, `D:\pcloud\workspace\code\kaneo\apps\web\src\components\ui\tooltip.tsx` — reuse primitives.
  - Tests: `D:\pcloud\workspace\code\kaneo\apps\web\src\components\task\task-subtasks.test.tsx`, `D:\pcloud\workspace\code\kaneo\apps\web\src\components\task\task-properties-sidebar.test.tsx`, `D:\pcloud\workspace\code\kaneo\apps\web\src\components\task\task-description.test.tsx`, `D:\pcloud\workspace\code\kaneo\apps\web\src\components\activity\comment-card.test.tsx`, `D:\pcloud\workspace\code\kaneo\apps\web\src\components\share\share-dialog.test.tsx`.

### T5 — Full regression/security matrix

- **Acceptance:** API unit/integration, web tests/typecheck/build, all-locale i18n and `git diff --check` pass. No hidden ID/body/count/asset leaks in API-key generic or bound reads/writes, execution context, comment-context, any bearer share type/raw/asset, or agent event/delivery path. Human browser workspace UI remains functional.
- **Reproduce:** `pnpm --filter @kaneo/api test:unit && pnpm --filter @kaneo/api test:integration && pnpm --filter @kaneo/web test && pnpm --filter @kaneo/web typecheck && pnpm --filter @kaneo/web build && pnpm i18n:check && git diff --check`
- **Verify:** capture exit code per command; assert browser-session/API-key read contrast; list/get/search/relation/activity/comment/execution/binding/asset routes; every share type normal/raw/assets; delete/cascade and relation-transition safety; formal-run no-steer; idempotent submit replay; direct hidden ID generic 404; preserve human events/realtime.
- **Files:** add regressions beside the suites listed in T1–T4; use existing share, binding, comment, delivery, and subtask fixtures; no new broad test framework.

### Parent review fixes (verdict NEEDS_REVISION 2026-12-03) — implemented + verified

- **T5.1 cross-project ancestry boundary:** `loadAncestorChain` (`apps/api/src/task/agent-hidden-visibility.ts`) now treats a cross-project parent edge as a chain terminus (returns the same-project chain) while keeping fail-closed for missing parent/cycle/multiple-parent/depth overflow. Regression in `tests/api-integration/agent-hidden-context.test.ts` covers visible cross-project child (not hidden, share move 200) vs same-project hidden descendant (hidden, move 404). The lane-lock barrier test in `tests/api-integration/full-share.test.ts` now races `firstLocked` against reorder settlement/rejection plus a 4s timeout with a diagnostic `Reorder failed before first lane lock: …` and releases in `finally`; the whole file passes 55/55 again (the old run stranded on a 404 reorder holding the lane lock).
- **T5.2 receipt fingerprint (F1):** `create-owner-subtask.ts` fingerprint is now `{title, agentHidden, parentTaskId}` only — `expectedParentContentRevision` stays a CAS precondition, not fingerprint input. Regression replays a committed child after the client refetches a newer parent revision: same key → 200 `replayed: true`, exactly one relation.
- **T5.3 route guards (F2/F3):** `POST /api/task/:id/subtasks` now runs `phaseCardTaskGuard` + agent-only `assertProjectTaskCreationGuard` (phase-card child 409, FULL-graph child 409) and strips `agentHidden`/`effectiveAgentHidden` from API-key create responses; regressions in `tests/api-integration/agent-hidden-context.test.ts`.
- **T5.4 cascade tombstones:** `delete-task.ts` collects comment activity IDs in the delete transaction and passes them to `markOwnerMutationReceiptsDeletedWith`; the comment create route pre-checks receipts and returns 410 for deleted/expired ones instead of a misleading 404. Regression: comment → parent task delete → same-key retry → 410, no recreate.
- **T5.5 expiry sweep (F4):** `sweepExpiredOwnerMutationReceipts` compacts committed rows past `expiresAt` in batches of 500 with `FOR UPDATE SKIP LOCKED` (multi-instance safe); wired into the existing Croner scheduler (`apps/api/src/scheduler/index.ts`, every 5 minutes, logged failures). Regression covers expired-compacted vs fresh-intact rows and concurrent sweeps.
- **T5.6 UI uncertainty/focus:** privacy toggle only renders after binding/relations/parent queries resolve (no enabled-state flash); Cancel/Escape returns focus to the `+` trigger; unknown/5xx creates set a neutral localized `role="status"` cue (`tasks.subtasks.uncertainCreate`, 13 locales + schema regenerated) and switch the action to Retry — no failure toast for uncertain outcomes. Rendered evidence: `T56-uncertain-subtask-composer-1280.png`, `T56-uncertain-comment-1280.png` (forced-500 Playwright capture, vi-VN locale; vision-verified visible).
- **T5.7 bearer/asset/delivery coverage:** new `tests/api-integration/agent-hidden-bearer-assets.test.ts` (6 tests) — project full link hides hidden task/comment assets from tickets, direct asset reads and task detail while visible ticket/direct reads stay 200; task_description + activity_comment normal/raw/asset reads serve visible items and fail closed (404) for hidden ones including tokens minted before hiding; agent card asset authorization matrix: queued→404, claimed lease→200, unreferenced sibling→404, expired claim lease→404, enqueued <1h→200 / >1h→404, rebind→old generation 409 `stale_binding` + new binding without delivery→404 + re-delivery→200, unbind→409, comment delete→404. Carry-over closed: `workspace-access-middleware.ts` `timeEntry` anchor now resolves the real `timeEntry.taskId` instead of the entry id, so agent API-key GET/PUT/DELETE `/api/time-entry/:id` on a hidden task's entry get the generic 404 (regression in `agent-hidden-context.test.ts`: hidden entry agent read/write 404, shared entry 200, human hidden read 200).
- **Fix-run verification (2026-12-03):** focused integration `agent-hidden-context, agent-hidden-bearer-assets, agent-session-delivery, agent-session-subtask-activity, comment` = 5 files/35 tests PASS; `full-share.test.ts` = 55 PASS; API unit = 42 files/264 PASS (`--maxWorkers=1 --testTimeout=15000`); web suite = 61 files/247 PASS (`--maxWorkers=1`); API `tsc --noEmit` PASS; web `tsc --noEmit` PASS; web build PASS; `pnpm i18n:check` PASS; `git diff --check` clean; B4 `impeccable detect` = `[]`. After the timeEntry anchor fix: `agent-hidden-context.test.ts` = 14 PASS, API unit re-run 264 PASS, API tsc PASS.

## UI Gate

- **B1 Serve:** from `D:\pcloud\workspace\code\kaneo`, run `pnpm dev` using the existing local configuration; use an authenticated local task with both a bound agent and seeded visible/hidden items. Local Windows host could not resolve Docker alias `postgres`; the UI Gate used the same API/web dev scripts with `POSTGRES_HOST=127.0.0.1`, `POSTGRES_PORT=15432`, and browser-reachable API/client URLs. A local fake binding/presence was inserted for test user `kaneo.agent.hidden.ui.20261203e@example.com` (not a live agent); no delivery was sent. B1 screenshot: `.agent-workbench/ui-gate-hidden/B1-final-bound-visible-hidden-1280.png`.
- **B2 Capture:** save paired screenshots for icon-only subtask/comment composer Eye/EyeOff, the one-row desktop subtask composer `[input][privacy][Add][Cancel]`, nested shared-parent disabled privacy icon, hidden rows/comments with EyeOff only, explicit-send, inherited-hidden, and uncertain-submit states (mocked if needed) at desktop 1280px and mobile 320/375px. Verify comment toolbar order `[privacy][attachment][send]`; include Cancel/Escape, touch-visible marker and hidden direct-share action. At least one capture shows normal and hidden items together. Evidence is in `.agent-workbench/ui-gate-hidden/`: `B2-final-subtask-composer-inline-1280.png`, `B2-final-subtask-inline-hidden-1280.png`, `B2-final-shared-nested-inline-disabled-1280.png`, `B2-final-shared-nested-inline-disabled-320.png`, `B2-final-comment-default-bound-1280.png`, `B2-final-comment-hidden-selected-1280.png`, `B2-final-explicit-send-and-hidden-comment-1280.png` (mocked fixture only), `B2-final-hidden-inherited-320.png`. The uncertain-submit captures were re-shot after the T5.6 cue fix by forcing HTTP 500 on the create calls (Playwright route interception, normal better-auth fixture account, nothing sent to a live Pi): `T56-uncertain-subtask-composer-1280.png` shows the one-row composer `[input][privacy][Thử lại][Huy]` with the neutral `role="status"` line “Chưa xác nhận được đã lưu hay chưa…”, and `T56-uncertain-comment-1280.png` shows the same cue under the comment draft with the right-aligned icon toolbar; both replaced the stale `B2-final-comment-uncertain-pending-1280.png` that had no visible cue. Script: `.agent-workbench/ui-gate-hidden/t56-uncertain-shot.cjs`.
- **B3 Overflow:** from PowerShell, run `$env:NODE_PATH="D:\pcloud\workspace\code\kaneo\node_modules"; node "D:\.claude\skills\mobile-responsive\scripts\check-overflow.js" "<authenticated-local-task-url>" 320,375,414,620,1280` using the task URL from the seeded local fixture. If local auth prevents automation, capture the same route manually at 320/375px and record the fallback; no screenshot means UI verification is incomplete. Final authenticated `agent_browser` scan used the same element-right-edge overflow calculation on direct task `/project/eclios3ivy59pciqzrtybzn2/task/pz7wjx6zl3gomnuyzyomip50` at 320/375/414/620/1280 after the inline layout fix: every width had `documentWidth === viewportWidth` and zero offenders. Screenshots: `B3-final-task-320.png`, `B3-final-task-375.png`.
- **B4 Detector:** run `D:\.claude\skills\impeccable\scripts\impeccable.cmd detect --json D:\pcloud\workspace\code\kaneo\apps\web\src\components\task\task-subtasks.tsx D:\pcloud\workspace\code\kaneo\apps\web\src\components\task\subtask-row.tsx D:\pcloud\workspace\code\kaneo\apps\web\src\components\task\task-properties-sidebar.tsx D:\pcloud\workspace\code\kaneo\apps\web\src\components\task\task-description.tsx D:\pcloud\workspace\code\kaneo\apps\web\src\components\activity\comment-input.tsx D:\pcloud\workspace\code\kaneo\apps\web\src\components\activity\comment-card.tsx`. Label/contrast/overflow finding fails; other warning must be recorded and resolved or explained. Final run after the inline layout patch returned `[]` (exit 0).
- Skip Surf/OpenPencil: this is a bounded addition to a stable Operate surface, and the owner supplied placement reference; no visual-world uncertainty to resolve.

## User Test

| Hành động | Kết quả kỳ vọng | Chuẩn nhìn |
|---|---|---|
| Trên card đang bound, thêm subtask để Eye | Owner và lần agent đọc card kế tiếp đều thấy item; agent có thể thao tác như child shared bình thường. | Có một row shared; không đổi hoặc reorder các row cũ. |
| Trên cùng card, bấm EyeOff rồi thêm subtask | Owner thấy row có marker; Pi hiện tại và agent được bind sau đều không thấy row, count hay nội dung qua card tools. | EyeOff nhỏ, không đỏ/chữ/badge; toggle reset về Eye sau khi thêm. |
| Gửi comment với Eye mặc định | Owner và bound agent thấy qua list comment theo behavior hiện tại; không tự gửi prompt. | Comment row giữ style hiện tại, không có marker ẩn.
| Bấm Eye để chuyển EyeOff rồi gửi comment | Workspace user có quyền vẫn đọc; Pi card comment-list không có item. | Chỉ icon; toolbar canh phải theo thứ tự EyeOff–attachment–send; không có label visible. |
| Bấm `Gửi cho Pi` trên comment ẩn | Chỉ session đang bound nhận đúng comment và attachment; comment vẫn hidden trong list và binding tiếp theo. | Delivery state đúng; không có modal mới. |
| Mở share action trên hidden comment/task | Không có direct link chết; parent/project link vẫn mở phần shared, không trả hidden item. | Không có Copy/Share action ở item hidden. |
| Tạo child dưới hidden parent | Child vẫn owner-only theo ancestry; không có Eye/shared giả cho agent. | EyeOff icon disabled, tooltip/accessibility label nêu inherited-hidden; không render “Ẩn theo cha”. |
| Mở composer dưới shared subtask lồng sâu và thử tạo hidden child | Vẫn tạo được shared child; không thể đánh dấu hidden ở đây để thao tác xóa nhánh shared của agent giữ nguyên. API gửi `agentHidden=true` trả 422, không tạo task/relation/receipt. | Eye toggle disabled với tooltip “Chỉ ẩn dưới card gốc”; không render label visible. |
| Tab vào list, điều hướng rồi bấm icon privacy trong composer | Arrow/J/K chuyển row; Space chỉ chọn row khi row-focus target active; Space trên toggle đổi cờ đúng một lần. Cancel/Escape trước submit reset theo parent; unknown giữ key/draft để reconcile. | Một roving row target; focus trả đúng trigger; composer mới hiện Eye với parent visible, EyeOff+disabled với parent hidden. |
| Submit timeout rồi retry | Client retry cùng action key; chỉ có một subtask/comment. | Không có duplicate row/comment; UI báo trạng thái chưa chắc chắn thay vì báo fail giả. |

**5 câu Y/N sau UAT:**
1. Hai composer và marker có vừa viewport 320–1440px, không cắt/đè nội dung hay nút không?
2. Mày tạo được subtask/comment bằng mouse/touch lẫn keyboard mà Space không chọn nhầm subtask không?
3. Trạng thái hidden có nhìn thấy và hiểu được không, kể cả touch không hover?
4. Cancel/error/timeout có giữ hoặc reset draft đúng trạng thái, không tạo duplicate khi retry không?
5. UI có giữ đúng `D:\pcloud\workspace\code\kaneo\apps\web\DESIGN.md` và placement ref mà không thêm badge/giải thích rác không?

## Completion Gates

1. API migration, permissions, all share resource types/raw/assets, physical-tree delete policy, formal-run no-steer, idempotent owner create, binding delivery and event-recipient tests pass.
2. Web tests, typecheck, build and all-locale i18n check pass.
3. UI Gate B1–B4 has rendered evidence; no claim UI PASS from build/test alone.
4. Owner UAT passes the five questions and the action rows above. Production deploy is a separate explicit release approval; spec approval alone does not authorize deploy.
5. After implementation/UAT, run `/verify`; archive only via `spec-archive` after all gates pass. This working source must remain until then.

## External Review Brief

Reviewers must inspect `D:\pcloud\workspace\code\kaneo\apps\api\src\agent-session\card-tools.ts`, `D:\pcloud\workspace\code\kaneo\apps\api\src\agent-session\comment-context.ts`, `D:\pcloud\workspace\code\kaneo\apps\api\src\agent-session\delivery-service.ts`, `D:\pcloud\workspace\code\kaneo\apps\api\src\task\controllers\delete-task.ts`, `D:\pcloud\workspace\code\kaneo\apps\api\src\share\task-share-access.ts`, `D:\pcloud\workspace\code\kaneo\apps\api\src\share\full-access.ts`, `D:\pcloud\workspace\code\kaneo\apps\api\src\share\index.ts`, `D:\pcloud\workspace\code\kaneo\apps\api\src\activity\controllers\create-comment.ts`, `D:\pcloud\workspace\code\kaneo\apps\web\src\components\task\task-subtasks.tsx`, `D:\pcloud\workspace\code\kaneo\apps\web\src\components\activity\comment-input.tsx`, and archived contracts `D:\pcloud\workspace\code\kaneo\docs\specs\SPEC-2026-11-10-kaneo-card-agent-collaboration\SPEC.md` / `D:\pcloud\workspace\code\kaneo\docs\specs\SPEC-2026-11-30-kaneo-agent-comment-collaboration\SPEC.md`.

- **UI/flow lens:** verify icon-only Eye/EyeOff toggle vs global list keydown, default shared path, cancel/reset/idempotent uncertain result, touch-readable static marker, direct-share action on hidden item, toolbar order and 320/375px action overlap. Owner image is placement only; current `DESIGN.md` is visual authority.
- **Architecture/security lens:** verify ancestor visibility, full physical delete traversal and lock order, owner private-branch delete exception, no cascade loss, all bearer resource types/raw/assets, comment-context source authorization, formal-run no-steer, exact delivery asset capability, and idempotency receipts.
- **Test lens:** challenge owner create/delete vs agent delete races, shared ancestor with hidden branch, share tokens issued before hidden descendants, all resource types, cursor filters, delivery receipt allowlist, asset after rebind/expiry, and human UI refresh preservation.
- Do not review production deployment, account-level ACL redesign or unrelated task/notification policies.

## Open Questions

Không còn policy question đang chặn spec. Owner đã xác nhận các quyết định visibility trong mục “Owner-confirmed decisions”: mọi bearer share đều lọc hidden item; mọi API key dùng agent projection; private subtask chỉ tạo dưới binding root hoặc trong hidden branch. Owner xác nhận 2026-12-03 rằng icon-only Eye/EyeOff và toolbar right-align supersede visible-label copy trong UI Baseline cũ.
