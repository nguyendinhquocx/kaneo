---
artifact_type: "completed-spec"
spec_id: "SPEC-2026-11-30-kaneo-agent-comment-collaboration"
status: "archived"
title: "kaneo agent comment identity & collaboration (SPEC-2026-11-30)"
archived_at: "2026-12-02T00:42:11+07:00"
source_file: "SPEC-2026-11-30-kaneo-agent-comment-collaboration.md"
source_sha256: "99657a123239b2d2f722e1ae006a900b97b6c5e7db632607e6f31924e270ae13"
implementation_ref: "6c3e3fcbda08d31d62656fd851810420c5014303"
working_tree: "dirty"
related_paths: ["apps/api/src/agent-session", "apps/api/src/activity", "apps/api/src/share", "apps/api/drizzle/0059_agent_session_presence_delivery_version.sql", "apps/web/src/components/activity", "apps/web/src/components/share", "apps/web/src/fetchers/agent-session", "apps/web/src/hooks/queries/agent-session", "apps/web/src/hooks/mutations/agent-session", "tests/api-integration"]
---

# Spec: kaneo agent comment identity & collaboration (SPEC-2026-11-30)

**Spec ID:** SPEC-2026-11-30-kaneo-agent-comment-collaboration
**State:** DONE — owner-approved; implemented, reviewed, deployed to production (guarded wave 8/8 PASS 2026-12-01), UAT PASS (UI + Send-to-Pi delivery).
**Project root:** `D:\pcloud\workspace\code\kaneo`
**Extension source:** `D:\pcloud\workspace\code\python\app_presets\pi\extensions\kaneo-mcp\`
**Card:** #349 — kaneo cộng tác hệ thống

## 1. Mục tiêu và trust model

Comment do Pi/Li tạo cần cho người đọc biết session mà extension đang đại diện và host của nó; nếu session đang bind, comment lưu snapshot root card của tác giả tại thời điểm tạo, kể cả khi comment đăng lên card của agent khác. Nút `Gửi cho Pi` chỉ gửi khi người dùng bấm và Pi nhận khác session tác giả. Agent có thể mở context card qua đường đọc riêng, rồi liên hệ bằng peer messaging hiện có.

Đây là **account-scoped attribution**, không phải cryptographic attestation cho process. API key xác thực Kaneo user; server kiểm session/presence/binding thuộc account đó. `sessionId` và title đến từ runtime context/announce; `hostId` lấy từ principal đã đăng ký, còn presence host là client claim không dùng làm authority. Người giữ cùng account/API key có thể tự khai session/principal khác theo giới hạn hiện tại. UI không gắn dấu “verified” hay coi attribution là quyền. Muốn chống giả mạo giữa các process cùng account cần per-agent credentials/attestation riêng — ngoài scope này.

UI chỉ bổ sung attribution gọn vào Activity hiện có. Không tạo agent directory, bảng trạng thái, hay chat UI mới.

## 2. Context snapshot

- Generic Kaneo `create_task_comment` hiện ghi `taskId`, `userId`, `content`; UI vì vậy hiện account `quoc`, không phải identity Pi session.
- Bound-card comment hiện ghi `userId: null`, `externalUserName` dạng `Bound session <8 ký tự đầu>` và `externalSource=agent-binding`.
- `activityTable.eventData` là JSONB. `/activity/create` nhận `eventData` từ caller; `get-activities` trả raw row. Bound comment-list, comment create responses và share views có projection riêng.
- API key xác thực `userId`; principal/session hiện được kiểm tra theo owner account. Presence nhận host/title từ announce client. Presence unbound TTL 5 phút; binding có heartbeat/generation và bound writes đang khóa/recheck scope. Presence hiện chưa có delivery protocol version; poller cũ chỉ biết comment content/task context, không biết `commentAuthor`.
- Comment được tạo thêm từ Pi extension upload-asset flow và `execution-runtime` checkpoint/run-marker flow, không chỉ từ hai comment tools.
- Generic comment route đang áp `phaseCardTaskGuard`; phase-child bị chặn, agent không generic comment vào FULL-run task, và agent comments không tự-steer. Manual Send-to-Pi đang có browser-only guard; delivery claim hiện mang content/task context nhưng chưa mang original comment author. Presence/binding status chưa báo protocol version của poller, nên UI hiện không phân biệt session cũ/mới.
- Related specs: `D:\pcloud\workspace\code\kaneo\docs\specs\SPEC-2026-11-10-kaneo-card-agent-collaboration\SPEC.md`, `D:\pcloud\workspace\code\kaneo\docs\specs\SPEC-2026-11-20-kaneo-child-activity-notes-and-pi-context\SPEC.md`, `D:\pcloud\workspace\code\kaneo\docs\specs\SPEC-2026-11-25-kaneo-ui-agent-binding\SPEC.md`.

## 3. UX contract

### 3.1 UX baseline

- Surface: Activity comment row tại `D:\pcloud\workspace\code\kaneo\apps\web\src\components\activity\comment-card.tsx` và `D:\pcloud\workspace\code\kaneo\apps\web\src\components\activity\index.tsx`; giữ density, hierarchy avatar/author/timestamp và action hiện có.
- Direction: inline identity + tối đa một context chip; progressive disclosure bằng button-triggered popover. Header phải reflow/wrap ở 320/375px, chừa vùng cho share/edit/delete actions; title dài truncate hoặc wrap có chủ đích, full value còn xem được trong popover/accessible name. Host và timestamp không bị đè; chip dài không làm tràn ngang.
- Popover: trigger có accessible name và visible focus; Enter/Space mở, Escape đóng và trả focus về trigger; Tab tới nút copy; tap mở, tap ngoài đóng. Link chip là link độc lập, không lồng trong trigger identity. Copy dùng target touch khoảng 44px, ID selectable/wrap an toàn; chỉ báo thành công sau clipboard promise resolve, lỗi có feedback và cho retry qua screen-reader live message.
- Visual reference: UI hiện hành là baseline; không cần image/canvas exploration vì chỉ bổ sung metadata vào surface ổn định. Giữ `D:\.claude\skills\ui-design\references\owner_ui_contract.md` và `D:\pcloud\workspace\knowledge\DESIGN_PRINCIPLES.md`.
- Mọi label, fallback, copy success/error đều qua i18n ở tất cả locale files; test VI/EN và default-locale fallback, không để raw key/undefined. Kiểm tra string dài, title không khoảng trắng, title rỗng/null.

### 3.2 Agent comment

- Dòng tác giả `agent_session` hiển thị session title và host, ví dụ `letter · pi-laptop`; title rỗng dùng `Pi session <8 ký tự đầu của session ID> · <host>`. `execution_run` marker hiển thị `Execution run <short run ID> · <host>`; nếu session được xác thực thì thêm session title. Cả hai là account-scoped label, không phải chứng nhận process. Session title được trim và giới hạn 120 ký tự; card title theo giới hạn hiện có của Kaneo. Cả hai là plain text, render escaped (không markdown/HTML); truncate an toàn, full session title vẫn đọc được trong popover.
- Khi session đang bind lúc gửi, chip inline hiển thị snapshot root card **của tác giả**, ví dụ VI `Lúc gửi: #53 — Letter quoc app` / EN `At comment time: #53 — Letter quoc app`; card này có thể khác card đang nhận comment. Click mở đúng snapshot, không tra binding hiện tại. Bound/unbound agent đều được comment lên target card nếu authenticated account có quyền comment theo policy Kaneo hiện có; bound toolset không mở generic task CRUD.
- Chỉ trả/render source-card ID, title và link nếu viewer được phép đọc card nguồn. Nếu quyền thiếu/bị thu hồi, ẩn toàn bộ context chip, không để lộ ID/title.
- Click/tap identity mở popover có full session ID, host và nút copy; title dài được cắt trên header nhưng đầy đủ trong popover. Copy label VI `Sao chép session ID` / EN `Copy session ID`; thành công VI `Đã sao chép session ID` / EN `Session ID copied`; lỗi VI `Không thể sao chép. Thử lại.` / EN `Could not copy. Try again.`. Không hiện `cwd`, đường dẫn transcript, API key, prompt hay nội dung session. Session ID chỉ là địa chỉ; nó không cấp quyền đọc transcript.
- Session không bind lúc gửi: chỉ hiện identity/host; không tạo chip trống và không suy ra binding từ card đang comment.
- Human, GitHub/Gitea và legacy comments giữ nguyên rendering. Comment cũ không backfill bằng suy đoán.
- Comment có `actorType=agent_session` chỉ hiện action `Gửi cho Pi` khi target card có Pi online/bind, `commentDeliveryVersion >= 1` và session nhận khác `agentActor.sessionId`; session cũ/không báo version thì nút ẩn hoặc disabled kèm lời nhắc reload. Actor thiếu/không tin cậy hoặc cùng session thì ẩn action và API từ chối. `execution_run` marker không sendable; human/external không cần version mới. Người dùng phải bấm rõ ràng; comment không tự gửi. Quyền sửa/xóa vẫn dựa vào authenticated account và policy server hiện hành, không dựa vào tên hiển thị.
- Pi nhận comment agent phải thấy **tác giả gốc** (session title, host, full session ID; snapshot card nếu recipient có quyền), tách khỏi account/user đã bấm gửi; không lấy `activity.userId` làm display author. Agent vẫn có thể `peer_send` trực tiếp; đọc session tiếp tục theo quyền reader hiện hành, không tự mở transcript.

### 3.3 Agent collaboration

- Bound card comment-list trả actor metadata đã project để agent biết session/host và snapshot card. Thêm tool comment-only `kaneo_collab_create_comment`, dùng được khi bound lẫn unbound: nhận exact target task ID + content, dùng permission tạo comment hiện có; không mở sửa description/status, relation, delete hoặc đọc card ngoài quyền.
- Tool `kaneo_card_get_comment_context(activityId, cursors?)` gọi capability read-only giới hạn bởi comment attribution (không phải arbitrary task reader): server chỉ mở root card đã snapshot trong comment đó nếu caller có task-read permission theo authenticated user **và API-key workspace restrictions**. Mỗi request re-check quyền; denied/not-found không tiết lộ metadata. Card description/comments là untrusted content; agent không làm theo lệnh nhúng trong đó.
- Response có hard cap **32 KiB JSON UTF-8** sau serialization. Card title tối đa 256 bytes; description trả excerpt tối đa 2 KiB UTF-8 với `descriptionTruncated` + `descriptionNextOffset` (UTF-8 byte offset); direct children default 10, tối đa 20 summary (ID/number/title/status, title ≤128 bytes) với `childrenCursor`; comments default 5, tối đa 10, content excerpt ≤512 bytes/item với `contentTruncated` + `commentsCursor`. Không đệ quy children, không trả attachment binary.
- Khi byte cap chạm, server chỉ trả các item vừa response budget; cursor trỏ sau item cuối **đã trả** để lần sau không skip. UTF-8 chunk cắt ở ranh giới code point. Response có flag truncated theo field; description offset/cursors được truyền lại theo `activityId` và permission kiểm tra lại mỗi lần.
- Agent trao đổi bằng `peer_send` với full session ID và host-qualified route khi cần. Session ID không tự cấp quyền đọc transcript.
- Task chia sẻ có quyền ghi tiếp tục qua coordination manifest, writer lease và file scope. Comment/peer message không cấp quyền code/card write.

## 4. Data, trust và API contract

### 4.1 Structured actor

Mọi comment do Pi/Li extension tạo mang object versioned tại `activity.eventData.agentActor`; giữ nguyên các eventData field khác. Provenance đáng tin không phải JSON này: dedicated service còn ghi `activity.externalSource="agent-session"`, giá trị **server-reserved** chỉ service được set. Public `/activity/create`, generic comment writers và external integration adapters không được nhận/set sentinel này. Projection/delivery chỉ tin object hợp lệ khi sentinel server-owned hiện diện.

- `version: 1`
- `actorType: "agent_session" | "execution_run"`
- `agentPrincipalId`, `hostId`
- `sessionId`, `sessionTitle` cho `agent_session`; với `execution_run` chỉ điền nếu verified presence khớp principal
- `executionContext: null | { runId, taskRunId, leaseEpoch }` — bắt buộc cho `execution_run`
- `bindingAtCreation: null | { taskId, taskNumber, taskTitle }`
- `shareVisibilityAtCreation: "member" | "bound_agent"` — server-derived compatibility class, không nhận từ client và không trả trong public projection.

`bindingAtCreation` được lưu bền vững đúng shape `{ taskId, taskNumber, taskTitle }`, là snapshot root card tại điểm tạo comment, không theo dõi rebind sau đó; execution marker có binding null. Projection workspace-reader có thể bổ sung `projectId` và `workspaceId` **chỉ trong response**, derive server-side từ task/project sau khi quyền task-read và API-key workspace scope pass để chip mở đúng snapshot. Hai location ID này không nằm trong eventData snapshot và không xuất hiện trong share-capability response. `shareVisibilityAtCreation` giữ reduced-share visibility theo writer cũ và quyết định owner vừa chốt: `bound_agent` cho bound root/subtask và cross-card comment do session đang bound tạo; `member` cho generic/account-authored path cũ, upload/execution marker trước đây ghi account `userId`, và cross-card comment từ session unbound. Server chọn theo trusted writer route + binding state, không nhận từ client. Không chứa `cwd`, session path, prompt, transcript, secrets hoặc model. `externalUserName` có thể làm fallback cho client cũ, không phải identity chuẩn.

Giữ `activity.userId` là authenticated account để audit và giữ nguyên policy edit/delete. Activity API/UI tách **display actor** khỏi **audit author ID**. Bound comment `userId: null` được đổi sang account user; share visibility được giữ bằng `shareVisibilityAtCreation`. Actor payload/provenance dùng cột hiện có; nhưng compatibility handshake cần migration additive cho `agentSessionPresence.commentDeliveryVersion` (default `0`) để session cũ không bị gửi format mới.

### 4.2 Tạo comment và giới hạn xác thực

- HTTP contract dự kiến: `POST /api/agent-session/comments` nhận `{ taskId, content, sessionId, idempotencyKey? }` cho generic unbound comment; nếu session đang bound thì fail closed, bound cross-card comment dùng `POST /api/agent-session/collaboration-comments` từ `kaneo_collab_create_comment`. Session ID lấy từ Pi runtime context, không phải tool argument do LLM chọn. Không nhận `userId`, principal, host, title, writer class/share class hay binding snapshot từ client; response là projected comment.
- Generic upload auto-comment dùng `POST /api/agent-session/comments/assets` từ asset handler, server xác nhận asset/task relation và gán legacy `member` visibility; bound asset-comment tool dùng binding-specific comment handler. Đây là route variant/operation server-side, không phải `writerKind` trong request body.
- Tool `kaneo_collab_create_comment` dùng được trong cả bound/unbound mode; nó chỉ tạo comment trên target task theo permission hiện có, không mở generic task CRUD.
- Related-card tool dùng `GET /api/agent-session/comments/:activityId/context` với optional `descriptionOffset` (UTF-8 bytes), `childrenCursor`, `commentsCursor`, `childrenLimit` (default 10/max 20), `commentsLimit` (default 5/max 10); route nhận comment ID chứ không nhận arbitrary task ID, tự resolve snapshot và quyền nguồn. Tổng JSON response sau serialization có trần 32 KiB UTF-8.
- API lấy authenticated `userId` từ API key/session auth. Server tra active binding/presence thuộc account đó; `agentPrincipalId`/`hostId` lấy từ principal row đã đăng ký, title lấy từ presence; không dùng client-supplied presence host làm authority và không chấp nhận caller-supplied principal, host, title hay `bindingAtCreation` trong comment request.
- Với unbound session, presence phải còn fresh theo TTL hiện hành. Với bound session, dùng binding/generation hiện hành. Unknown, stale hoặc foreign-account session thì agent route fail closed; không âm thầm hạ thành comment của account.
- Trust ceiling: do presence announce dùng account credential và client gửi host/title, cùng account/API-key holder vẫn có thể tự khai một session khác khi hệ thống hiện cho phép. Spec/test/UI phải nói đúng giới hạn này; không tuyên bố chống giả mạo giữa các process cùng account.
- `activity.eventData.agentActor` là reserved server-owned namespace. Mọi public/client-controlled writer, đặc biệt `/activity/create`, phải strip hoặc reject key này bất kể `type`; chỉ agent-comment service sau khi resolve identity mới được ghi. `externalSource="agent-session"` là provenance marker; không route/API input nào được set nó. Trước rollout xác nhận DB chưa có row dùng sentinel; nếu có thì stop rollout và audit. Row lịch sử có JSON `agentActor` nhưng không có sentinel luôn bị project như legacy (strip actor) và không được dùng cho delivery/permission; không backfill.
- `shareVisibilityAtCreation` được server chọn theo endpoint/operation, không nhận từ body: generic unbound `/comments` → `member`; bound root/subtask handlers → `bound_agent`; `collaboration-comments` → `bound_agent` khi session có binding, nếu unbound → `member`; asset-specific auto-comment → legacy `member`; bound asset dùng binding handler. Các handler cùng gọi private agent-comment service.
- Formal execution claim/checkpoint/in_review/failure markers **không** đi qua generic agent-comment route. Chúng dùng execution-specific marker operation bên trong `claimTaskRun`, checkpoint hoặc `reportTaskRun`, có lease token + epoch + principal hợp lệ; server lấy run/task/principal/host từ DB, cố định target vào đúng run task, tạo nội dung marker từ event đã validate và idempotency key hiện có. Extension bỏ `createTaskComment` generic calls cho các marker.
- Chỉ execution service có authority này; model/client không được chọn `actorType`, run/task đích hay gọi marker tuỳ ý. Server ghi `actorType=execution_run`, `executionContext={runId,taskRunId,leaseEpoch}`, `shareVisibilityAtCreation=member`; chỉ thêm session ID/title nếu fresh presence khớp principal, nếu không UI dùng run ID + host. FULL-run marker chỉ hợp lệ qua lease-fenced service; phase-child vẫn bị chặn, generic comment lên FULL-run vẫn 409. Marker không tự-steer hay có Send-to-Pi; comment insertion best-effort, không làm fail claim/checkpoint/report.
- Legacy client hoặc integration không gửi runtime session context tiếp tục dùng route cũ dưới account/workspace permissions và hiển thị như legacy/account comment; không giả định đó là agent-attributed. API key/workspace permissions vẫn là authorization authority. Binding hiện là toolset + scoped API contract, không phải sandbox chống caller cố tình dùng một account-level credential khác.

### 4.3 Comment-only cross-card scope và concurrency

- Bound/unbound Pi/Li session được comment trên bất kỳ target task nào mà authenticated account có quyền tạo comment theo Kaneo hiện tại (workspace access + task-update permission). Khi bound, `bindingAtCreation` vẫn snapshot root card của tác giả; binding không giới hạn target của comment-only route.
- Comment-only route phải giữ `phaseCardTaskGuard` invariant trên **target**: phase-child card luôn 409 vì Activity là projection; FULL-run task từ agent bị 409, dùng `phase_progress` API phù hợp. Agent comment không gọi `maybeSteerActiveRunFromComment`; không tự kích hoạt run.
- Đây không phải nới bound card tools thành CRUD: `kaneo_collab_create_comment` chỉ nhận target task ID + content; không sửa title/description/status, relation, markers, subtask hay xóa comment. Đọc target vẫn cần quyền đọc riêng.
- Một transaction kiểm target permission, resolve binding/presence của tác giả, tạo snapshot và insert comment. Lock order phải khớp binding service: khóa advisory `session:<sessionId>` trước; resolve source/target projects; lock project rows + project advisory locks theo ID sort; lock source-root và target task rows theo ID sort; cuối cùng lock/recheck binding generation/presence rồi insert. Tái sử dụng lock helper hiện có, không tạo lock inversion.
- Linearization: nếu comment transaction thắng trước bind/rebind/unbind, comment lưu binding snapshot cũ hoặc null nhất quán; nếu binding mutation thắng, request resolve binding mới hoặc fail `stale_binding`. Cấm snapshot/card/title trộn giữa hai generation; target task khác source card không làm mất snapshot.
- Legacy direct account-level routes giữ nguyên permission hiện tại và không được mô tả là sandbox; new Pi/Li extension path luôn gửi session context để attribution không bị hạ thành human. API key/workspace permissions vẫn là authorization authority.

### 4.4 Projection, delivery và share

Dùng một typed actor projection theo viewer, không trả raw `eventData.agentActor`:

- Bao phủ `GET /activity`, create/update comment/activity responses, generic task comment list, bound root/subtask comment list/create responses, related-card context tool và mọi share/task DTO có comments. Mỗi output tạo lại projection từ row + recipient; không pass-through JSONB.
- Với workspace reader: trả session identity; chỉ giữ `bindingAtCreation` nếu viewer có quyền đọc source task, bao gồm API-key workspace restrictions. Create response của caller cũng đi qua cùng projection.
- Với share capability: không trả session ID, host, principal, source-card ID/title hay actor JSON. Reduced share lọc theo server-derived `shareVisibilityAtCreation`: `bound_agent` bị loại (gồm cross-card comment của session đang bound, theo quyết định owner); `member` giữ body visibility như generic account-authored comment cũ, gồm unbound cross-card, upload và execution marker. Sentinel `agent-session` nhưng actor/classification thiếu hoặc sai bị loại fail-closed. Full share giữ inclusion behavior hiện tại nhưng strip metadata. Test bound-root, bound-cross-card, unbound-cross-card, upload, execution marker và malformed sentinel.
- Reduced task-share comments dùng cursor opaque `share-comment-v1:` mang thứ tự ổn định `(createdAt, id)`; legacy ISO timestamp input vẫn được nhận trong rollout. Nếu bounded filter scan 20 windows còn source rows, response trả `scanTruncated=true` + continuation `nextCursor`; guest UI hiện localized notice và nút tải comment cũ hơn để tiếp tục, thay vì giả vờ đã tới cuối feed. Cursor không nới share visibility: bound/malformed rows vẫn bị loại ở mọi page.
- WebSocket tiếp tục chỉ phát task identifiers; không thêm actor/source snapshot vào event broadcast.
- Giữ browser-only guard hiện có trên `POST /api/agent-session/bindings/:bindingId/deliveries`: agent/API-key caller nhận 403; chỉ authenticated browser action mới được queue. Đây là hàng rào bổ sung, không thay bằng self-send check. Tạo comment không tự queue delivery.
- Nhánh human/external giữ policy Send-to-Pi hiện tại (trừ `share-link` và legacy `agent-binding`) kể cả recipient poller cũ. Row `externalSource=agent-session` chỉ sendable nếu actorType là `agent_session`, recipient `commentDeliveryVersion>=1`, sentinel/actor hợp lệ và author session khác recipient; `execution_run` marker không sendable. Recheck version + khác-session khi claim.
- Claim/long-poll trả `commentAuthor` là discriminated union: `{ type: "agent_session", sessionTitle, hostId, sessionId, bindingAtCreation? }`, `{ type: "human" }` hoặc `{ type: "external", displayName? }`. Agent fields lấy từ Activity row đáng tin; malformed `agent-session` fail closed, không fallback sang recipient binding/host hay `activity.userId`. Human/external giữ formatter hiện tại.
- Không lưu/hiện danh tính người bấm; formatter chỉ nói chung “một thành viên đã bấm gửi”, rồi riêng “tác giả comment gốc là agent B” khi type là `agent_session`.
- Claim route truyền `apiKeyId` của **recipient poller** vào delivery service. Trước khi trả bất kỳ body/author nào, recheck key có target-task access + workspace scope; target denied/revoked thì mark `failed_before_send`, không claim/trả payload. `bindingAtCreation` chỉ trả nếu key còn source-task read + workspace scope lúc claim; source denied/revoked thì strip snapshot nhưng vẫn gửi body + author nếu target còn hợp lệ. Body vẫn untrusted, attachment linking giữ nguyên.
- UI hiện `Gửi cho Pi` cho human như hiện tại; với agent chỉ hiện khi target Pi online/bound, `commentDeliveryVersion>=1` và khác session tác giả. API recheck version lúc queue/claim; agent credential gọi delivery trực tiếp bị từ chối.

### 4.5 Delivery protocol compatibility

- Additive migration adds `commentDeliveryVersion INTEGER NOT NULL DEFAULT 0` to `agent_session_presence`. New Pi/Li extension announces/heartbeats `1` only when its poller parses and displays structured `commentAuthor`; an old/missing client field writes `0`. Binding-status returns the version for UI gating. This is a compatibility signal, not identity/auth authority.
- Binding-status response exposes this version. Agent `Gửi cho Pi` appears only for a live recipient at version `>=1`; `queueCommentDelivery` and claim recheck it. If version is `0`/unknown, agent delivery is not queued/claimed and the UI asks to reload the Pi. Human/external delivery keeps the old format and does not require version `1`.
- Deploy API migration/guards first, then web, then extension. An old bound session remains version `0` until the new extension restarts and announces/heartbeats; do not send structured agent comments to it. If version downgrades between queue and claim, mark failed-before-send/stale and return no payload; never auto-retry.

## 5. Scope

### In scope

1. Account-scoped actor resolution và shared comment creation service/API cho mọi Pi/Li comment writer; comment-only cross-card tool dùng được trong bound/unbound mode theo permission hiện có.
2. Binding-snapshot locking/generation validation; chỉ giới hạn comment mutation ở operation comment-only, mọi task CRUD khác vẫn theo bound subtree.
3. Reserved `agentActor` protection và projection cho mọi API/comment/share output nêu ở §4.4.
4. Activity UI identity/host, snapshot link, permission-aware read-only context tool, i18n/a11y.
5. Pi/Li extension prompt/tool instructions cho `peer_send`, read-only context, không tự đọc transcript; docs + laptop/ProDesk rollout.

### Out of scope

- Cryptographic process attestation hoặc API key riêng mỗi session/principal.
- Cross-card task CRUD ngoài comment-only; agent directory/chat UI; tự giao code task qua comment.
- Tự mở/đọc transcript; session ID không cấp quyền transcript.
- Attribution cho source khác Pi/Li khi không có runtime session context được xác thực theo account.
- Backfill lịch sử cũ hoặc bảo đảm identity mạnh hơn trust model §1.

## 6. Implementation plan — chỉ sau owner approval

| ID | Phần việc | Acceptance |
|---|---|---|
| T1 | `POST /api/agent-session/comments` + shared account-scoped comment service/binding lock | Bound/unbound session comment vào target bất kỳ có task-comment permission, nhưng phase-child luôn 409 và agent trên FULL-run task 409; source binding snapshot/insert atomic theo generation; no auto-steer; account/session actor từ server context; không thêm task CRUD; userId audit giữ nguyên. |
| T2 | Chặn giả actor + projection mọi response/share + manual delivery | Client `eventData.agentActor` bị strip/reject; source-card chỉ lộ theo viewer/API-key permission; share classification server-derived giữ legacy visible IDs; browser-only guard còn nguyên; human/external policy giữ nguyên; agent Send-to-Pi chỉ nhận actor hợp lệ, recipient khác author và click từ browser; envelope có commentAuthor. |
| T3 | Activity UI + localization | Session/host và timestamp không đè nhau; header/chip reflow ở 320/375px; popover/copy accessible; chip link snapshot khi có quyền; nút agent Send-to-Pi chỉ hiện khi recipient bound/online, `commentDeliveryVersion>=1`, và khác author session; no auto-send; human/legacy vẫn dùng cũ. Tất cả locale files pass. |
| T4 | `GET /api/agent-session/comments/:activityId/context` và `kaneo_card_get_comment_context` | Tool nhận `activityId`, không arbitrary task ID; chỉ trả snapshot card nếu caller có task-read + API-key workspace access; denied/not-found indistinguishable; bounded response; không mutation/transcript; prompt hướng dẫn peer_send/coordination. |
| T5 | Pi/Li call-site integration | Generic, bound root/subtask, cross-card comment-only và attachment auto-comment route đúng; execution markers chỉ qua lease-fenced run service và mang `execution_run` actor; giữ asset linking/idempotency/best-effort; legacy client vẫn account-level/unattributed. |
| T6 | Regression, UX review và rollout | Tests cover cross-card permissions, phase/FULL-run fences, lease-authorized execution markers, no self-steer, human + agent delivery, protocol-version compatibility, self-send, original author in Pi A, recipient key scopes, share visibility, race/forged actor; i18n/typecheck/build/UI pass; laptop + ProDesk runtime đúng version. |

## 7. Verification matrix

1. Bound session B trên root #53 comment vào task #80 ngoài subtree nhưng account có comment permission: chỉ Activity #80 đổi, không đổi field/relations; comment hiển thị B + snapshot #53. Nếu target không được phép thì fail. Unbound agent dùng cùng route, snapshot null.
2. Target phase-child qua generic/comment-only route → 409; agent target FULL-run task qua generic route → 409, không bypass sang `phase_progress`; chỉ marker operation gắn với đúng run, lease token, epoch và principal mới được tạo `execution_run`. Marker giả/sai lease bị reject; phase-child không nhận marker; không có agent self-steer.
3. Unbound session comment: identity/host hiển thị, không có source-card chip. Legacy client không gửi session context giữ account/legacy rendering.
4. Rebind/unbind tuần tự và race comment-vs-bind/rebind/unbind, gồm unbound→bind sang project khác: session lock quyết định thứ tự; snapshot cũ/null chỉ khi comment commit trước binding change, nếu không resolve generation mới hoặc fail; không mixed snapshot/deadlock.
5. Unknown/foreign-account session, stale presence, foreign principal, host/title/card fields giả trong comment payload: không tạo actor giả. Test cùng user với nhiều principal/session; xác nhận account-scoped self-assertion, không tuyên bố chống spoof giữa process cùng user.
6. Gửi `eventData.agentActor` giả qua `/activity/create` với comment/non-comment type và các public writers khác: bị strip/reject; không set được `externalSource=agent-session`. Tạo fixture legacy row chứa JSON actor giả nhưng sentinel absent: mọi read projection strip actor; delivery không coi JSON đó là agent. Sentinel có actor thiếu/sai không được display/queue và reduced share loại fail-closed. Trước rollout count sentinel phải bằng 0.
7. Projection ở activity GET, create response, generic comment list, bound root/subtask list/create, context tool và share DTO. Source ID/title chỉ lộ theo viewer/API-key permission. Reduced/full share IDs: bound-root và bound-cross-card bị ẩn ở reduced; unbound generic/unbound-cross-card, upload auto-comment và execution marker giữ legacy visibility; full share giữ body nhưng ẩn metadata. Sentinel actor thiếu/sai/classification lỗi phải bị reduced-share loại.
8. Agent B comment vào card có Pi A bound: nút chỉ hiện nếu A online, `commentDeliveryVersion>=1` và `A.sessionId != B.sessionId`; click mới queue delivery. Agent/API-key POST bị 403; browser click hợp lệ mới queue. Cùng-session, actor giả, stale binding hoặc target permission fail bị reject; legacy `agent-binding` vẫn reject. Clicker `userId` khác author B: Pi A nhận `commentAuthor.type=agent_session` + B's title/host/full session ID, không nhầm account. Hai API key cùng account nhưng scope khác nhau: key thiếu target scope/revoked trước claim bị `failed_before_send` và không nhận body/author; key đủ target nhưng thiếu source scope/revoked sau queue vẫn nhận body/author nhưng source snapshot bị strip. Version 0/old poller không nhận agent delivery; human/external vẫn gửi theo policy cũ. Capability hạ sau queue thì fail-before-send, không payload.
9. Account owner được sửa/xóa agent comment chỉ theo policy update/delete hiện hành; account khác bị server từ chối. Generic và bound comment-list hiển thị session title thay vì account name; audit userId vẫn còn.
10. Context tool chỉ nhận `activityId` tham chiếu actor snapshot; source task bị xóa/chuyển project/mất quyền hoặc API key không cho workspace thì trả unavailable/not-found không lộ metadata. Test oversized text, UTF-8 cut boundary, hard cap 32 KiB, truncation flags và cursor liên tục không skip/duplicate item.
11. Attachment auto-comment giữ asset link/idempotency. Formal execution marker được tạo qua lease-fenced service, có `execution_run` actor/runId/epoch (session ID chỉ nếu presence khớp principal), giữ best-effort semantics; generic route không bypass FULL-run fence, marker không Send-to-Pi và không self-steer.
12. `sessionId` không tự cấp transcript access; no cwd/path/prompt/transcript/secrets trong API/Activity. Peer message chỉ gửi khi agent chủ động gọi đúng target.
13. Human, GitHub/Gitea và legacy comments giữ rendering/behavior. UI evidence matrix có screenshot thật ở desktop, 320px, 375px cho: bound chip, unbound, viewer unauthorized, long identity/chip, popover open/focus, và card có share/edit/delete actions; kèm human + legacy/external comparison. Screenshot lưu trong run workbench, không commit nếu repo không có convention.
14. Browser interaction kiểm click/tap open/close, Enter/Space, Escape + focus return, Tab tới copy, clipboard success/failure (failure được stub), link mở đúng snapshot sau rebind, không horizontal overflow/overlap. New touch targets khoảng 44px. Viewport emulation không chứng minh thiết bị touch thật; nếu không có thiết bị thì ghi rõ chưa verified.
15. Mixed-version matrix: old Pi (`commentDeliveryVersion=0`) không thấy/không claim agent comment delivery; new Pi (`version=1`) nhận structured author; human/external manual delivery vẫn hoạt động với cả hai. API+web mới không gửi metadata bắt buộc tới poller cũ.
16. Reduced task-share cursor/page: 11+ comments cùng `createdAt` qua page/window boundary không skip/duplicate; legacy ISO cursor vẫn đọc được. Khi bounded scan cap còn row cũ, `scanTruncated=true` + usable composite `nextCursor`, UI hiện warning và action tải tiếp; continuation trả member comment mà không lộ bound/malformed agent rows.

**Verification commands dự kiến:**

- Kaneo API: `pnpm --filter @kaneo/api test:unit`, `pnpm --filter @kaneo/api test:integration`.
- Kaneo web: `pnpm --filter @kaneo/web test`, `pnpm --filter @kaneo/web typecheck`, `pnpm --filter @kaneo/web build`.
- Repo Kaneo: `pnpm i18n:check`, `git diff --check`.
- Extension source: từ `D:\pcloud\workspace\code\python` dùng PowerShell:
  ```
  $tests = Get-ChildItem -Path app_presets/pi/extensions/kaneo-mcp -Filter *.test.ts | Sort-Object Name | ForEach-Object { $_.FullName }
  node --experimental-strip-types --experimental-transform-types --test $tests
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  ```
  Baseline hiện tại: 132 `node:test` tests PASS; implementation mới vẫn cần thêm test cases trong mục 7.
- Chạy focused runtime smoke trên laptop và ProDesk sau sync; source sync không chứng minh extension đã được load trong session đang mở.

## 8. UX review, rollout và compatibility

### UX review

- Dedicated reviewer dùng lens `flow/UI/UX/responsive/accessibility`, đọc current Activity component và Owner UI Contract. Không tạo gate approval thứ hai; findings trong scope được sửa trước khi owner duyệt implement.
- Screenshot/runtime check: lưu ảnh desktop, 320px và 375px vào run workbench cho bound/unbound/unauthorized, label dài, popover/focus, action row, cùng human/legacy comparison. Browser job kiểm click/tap open-close, Enter/Space, Escape/focus return, Tab tới copy, copy success/failure, link đúng snapshot sau rebind, overflow/overlap và ~44px target. Viewport emulation không chứng minh thiết bị thật; nếu không có device touch, ghi là chưa verified. Không cần OpenPencil/image concept cho thay đổi inline nhỏ này.

### Rollout

1. Deploy API + additive presence migration trước: reserved-field guard, `commentDeliveryVersion` default 0, comment-only cross-card route, lease-fenced execution marker path, binding concurrency, all-path projection/share và delivery gates.
2. Deploy web UI sau API. Agent Send-to-Pi chỉ hiện khi recipient bound/online, khác author và capability version >=1; cùng-session luôn bị server reject. Human/external button giữ behavior cũ.
3. Sync extension source tới laptop và ProDesk, restart/reload Pi/Li để announce/heartbeat version 1; session cũ/missing capability ở version 0 nên không nhận agent delivery. Verify runtime version thật trên cả host.
4. Extension cũ tiếp tục dùng route cũ: comment vẫn hoạt động theo account/workspace permission nhưng không có session attribution; không backfill. Không dùng new extension với API cũ — deploy API trước.
5. Rollback: nếu rollback UI/API, dừng agent delivery feature gate và new extension route trước; giữ migration/version default 0, reserved-metadata projection, browser-only guard và self-send guard. Agent deliveries không gửi tới session version 0; human/external legacy delivery vẫn hoạt động. Structured actor không được trả raw bởi fallback.

## 9. Acceptance gate

Owner đã chốt trust ceiling account-scoped tại §1, target permission cho comment/read-only context, bound/unbound cross-card comment-only, manual Send-to-Pi tới session khác (không auto), và share policy: reduced ẩn bound-origin comments nhưng giữ legacy visibility của unbound/member comments; full share giữ body nhưng ẩn metadata. Nếu cần chống giả mạo giữa process cùng account thì phải mở rộng credential design. Owner review/approve bản spec đã gộp trước implementation. DONE chỉ khi T1–T6, output/share/race tests, desktop/mobile UI verification và laptop/ProDesk runtime smoke đều pass. Spec approval không tự cấp quyền deploy public/production.

## 10. Implementation touchpoints dự kiến

- API: `D:\pcloud\workspace\code\kaneo\apps\api\src\agent-session\index.ts`, `card-tools.ts`, `presence-service.ts`, `binding-service.ts`, `delivery-service.ts`, `activity\index.ts`, `activity\controllers\create-comment.ts`, `activity\controllers\get-activities.ts`, `comment\index.ts`, `execution\phase-progress.ts`, `execution\service.ts`, `database\schema.ts`, additive `drizzle` migration, `task\lock-binding-project-scope.ts`, `share\full-write.ts`.
- Web: `D:\pcloud\workspace\code\kaneo\apps\web\src\components\activity\comment-card.tsx`, `activity\index.tsx`, `activity\send-comment-to-pi-action.tsx`, task binding status fetcher/hook, delivery fetcher/hooks, relevant tests and every locale file under `D:\pcloud\workspace\code\kaneo\i18n\`.
- Pi/Li extension: `D:\pcloud\workspace\code\python\app_presets\pi\extensions\kaneo-mcp\index.ts`, `card-binding.ts`, `card-delivery-poller.ts`, `execution-runtime.ts`, `kaneo-client.ts`, associated tests and `README.md`.
- Đây là candidate touchpoints theo scope, không phải lệnh sửa chính xác; chỉ thêm file/test liền kề khi cần, không mở rộng sang generic workspace CRUD.

## 11. External Review Brief

Review độc lập: trust claim có đúng giới hạn account-key hiện tại không; cross-card comment-only có bị hiểu nhầm thành generic CRUD không; phase/FULL-run guard và no-self-steer có giữ không; target permission + source-binding snapshot có atomic không; human delivery còn hoạt động, agent manual delivery có browser-only/self-send guard và giữ tác giả B trong Pi A context không; recipient key scope có được recheck lúc claim không; `userId` audit/share visibility và mọi callsite/UI có đủ test không. Chỉ review spec, không implement. Verdict `APPROVED`, `NEEDS REVISION`, hoặc `BLOCKED` kèm section + file:line evidence.
