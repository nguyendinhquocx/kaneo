# UAT NOTES — SPEC-2026-12-06 (Backlog/Vault + Scoped Delegation)

> Working notes trong lúc UAT production (bắt đầu 2026-12-11). ĐÃ CHƯNG CẤT
> 2026-12-12 vào skill `kaneo-agent-control` (mục "Laptop session collaboration")
> + README extension kaneo-mcp + 2 pointer trong `D:\AGENTS.md` (§1.4).
> File này giữ làm nguồn gốc/evidence; skill là nơi tra cứu vận hành từ nay.

## Kết quả UAT đã xác nhận

- Backlog: owner chốt PASS (display toggle, visibility).
- Vault tạo document qua MCP: PASS — document `av6rilcerdkt139v2zbye7ut`
  (project maiii) tạo bởi Pi agent session qua `kaneo_create_document` native,
  response có `createdByAgentActor` (sessionTitle/host/principal).
- Share link document qua MCP: PASS — tạo/list active/ẩn danh mở được
  (`/api/share/document/:token` 200 đúng nội dung), expire theo TTL.
- `list_documents` qua MCP: **FAIL 404** — server MCP gọi `/api/document/?…`
  (có slash cuối) nhưng Hono route chỉ match `/api/document`. Đã sửa + regression
  test ở commit local `1231c0d7`, chờ deploy gộp cuối đợt UAT.

## Pitfalls vận hành (đây là phần phải vào docs/skill)

1. **Session đang bind card thì không thấy document tools.** Đây là thiết kế:
   bound session bị ẩn account-wide Vault tools ở cả client lẫn server
   (fail-closed). Muốn bound agent đụng Vault: dùng delegation grant với
   `vaultCreateProjectId` / `vaultDocIds` / `vaultWriteDocIds`, hoặc unbind,
   hoặc mở session unbound riêng. Bật `kaneo_toggle` không mở được khi bound.
2. **Codemode làm mất Pi session context.** Mọi tool cần agent-session
   identity (claim delegation, create/update document có attribution,
   delegated mutators) gọi qua codemode sandbox sẽ fail 403
   (`unknown agent session` / `not a known live agent session`).
   Phải gọi **native direct tool**. Codemode chỉ hợp cho tool không cần
   session identity.
3. **Generic subagent-tab child không tự có tool `kaneo_*`.** Spawn child
   cần Kaneo tools phải truyền `tools` allowlist tường minh
   (`kaneo_toggle,kaneo_list_documents,…`). Thiếu allowlist → child 0 tool
   kaneo dù extension đã nạp (đã dính 2026-12-11). Lưu ý thêm: allowlist
   có delegation tools nhưng thiếu `kaneo_toggle` thì native delegation
   tools cũng vắng mặt trong function list (child #2 fail) — lần thành
   công (tạo document) có `kaneo_toggle` trong allowlist. Luôn gồm
   `kaneo_toggle` + `kaneo_whoami` trong allowlist của child cần Kaneo.
4. **Claim ghi marker restricted TRƯỚC khi gửi request.** Claim fail để lại
   session restricted (chỉ còn delegation toolset). Retry phải dùng native
   claim/resume tool trong restricted set; namespace trong codemode có thể
   biến mất gây hiểu nhầm là mất tool.
5. **Claim cần presence row.** Server tra `agent_session_presence` theo
   sessionId thật. Session mới announce tick 0 ngay ở `session_start`
   nhưng là async — claim bằng sessionId sai (codemode) hoặc quá sớm đều
   ăn 403 "not a known live agent session". Native call + đúng session là
   đường chuẩn. Cập nhật UAT: child subagent-tab claim native ngay phút
   đầu vẫn 403 vì roster chưa có row (announce nhịp đầu chưa lên/kịp);
   retry sau khi chờ ≥100s qua mốc tick 90s. Kiểm chứng presence bằng
   roster `GET /api/agent-session/sessions/roster` trước khi kết luận.
6. **Invite delegation sống 10 phút; overlap bị fence 409.** Prepare grant
   mới khi còn grant active/prepared trùng scope sẽ 409 — revoke grant cũ
   trước khi prepare lại. Parent revoke được cả grant prepared chưa claim.
7. **`get_document` không trả attribution.** `createdByAgentActor` chỉ có
   ở create response (và actor chip trên UI qua đường riêng). Muốn chứng
   minh nguồn agent khi đọc lại: giữ thông tin từ create response.
8. **Session mention chỉ đi qua structured recipients.** Chọn session trong
   picker + submit mới gửi; comment thường không bao giờ phát prompt.
   `enqueued` là process-local: Pi restart trước prompt là mất, không
   auto-replay — resend bằng action key mới, attempt cũ giữ nguyên.
9. **Child delegation không tự đóng việc:** child không tự tick final,
   không sửa parent/sibling (server fence theo subtree grant). Parent là
   người duy nhất tick final + accept grant.
10. **`kaneo_whoami` trả cả session token vào tool result** (model-visible
    transcript). Không gọi whoami khi không cần; nếu đã lỡ lộ trong
    transcript thì coi như credential cần rotate ở phía owner. Cân nhắc
    che token trong response whoami ở đợt vá sau.
11. **Discovery của model không thấy hết extension tools.** `tool_search`
    có thể trả rỗng với tool kaneo_* dù tool tồn tại native; kiểm tra bằng
    function declarations của session hoặc codemode `searchTools` /
    `ALL_TOOLS`. Đừng kết luận "tool không tồn tại" từ một đường discovery.

## Việc còn lại trong đợt UAT này

- Delegation full-flow: **FULL PASS (2026-12-11, EP child post-fix)** —
  claim native trực tiếp OK lần đầu (17:37:52Z), update mô tả #551, tạo
  subtask #552, comment, negative tests bị chối đúng (409 sửa parent /
  403 set final), đọc vault doc được cấp, checkpoint→parent
  request-changes→rework checkpoint rev4→parent accept (gen2) → parent
  tick subtask final + release session. Các vehicle trước fail đều do
  harness/startup (codemode mất session context; allowlist thiếu toggle;
  2 deadlock always-on ở trên; ProDesk worker chết giữa sleep; EP idle
  không được poller mention đánh thức — rework phải bắn peer_send wake,
  mention-delivery-to-idle vẫn là gap mở).
- **ROOT CAUSE (đã chốt bằng code, 2 Terra đối chiếu — 2026-12-11):**
  `kaneo_toggle`/`kaneo_read_share_link` vắng mặt ở mọi session mới không
  phải do spawn seed: `delegationRuntime.restore()` đặt restricted=true
  lúc startup → `applyRestrictedToolSet()` lọc sạch `kaneo_*` → preflight
  `none` khôi phục ordinary qua `setKaneoActive(false)` chỉ lọc group chứ
  không ADD lại always-on tools. Session bound sống sót nhờ card
  toolset thêm toggle riêng nên parent luôn dùng được, child thì không
  (deadlock: không toggle để bật nhóm). Spawn generic/EP/ProDesk KHÔNG
  seed từ parent activeTools (trừ lane user-managed `/subagent-tab`).
  `--tools` là allowlist cứng: lane truyền allowlist tường minh vẫn phải
  liệt kê đủ kaneo tools cần dùng (claim/delegated...).
- **Deadlock #2 cùng họ (EP post-fix bắt được):** bộ ba handshake
  `kaneo_delegation_claim/resume/session_state` không nằm trong
  `KANEO_TOOL_NAMES`, chỉ được thêm bởi restricted toolset (sau marker)
  hoặc spawn `--tools` seed — toggle ON (68 tools) cũng không có claim.
  Vá tiếp: trio vào ALWAYS_ACTIVE, union SAU bước lọc group (python
  `2896b8b7`+`2aa8768f`, targeted 30/30). EP#2 bằng chứng nguyên văn:
  toggle ON thành công, claim/delegated vắng mặt cả native lẫn codemode.
- **Fix:** `computeKaneoActiveTools` (file mới `kaneo-toolset.ts`) luôn
  union ALWAYS_ACTIVE=[kaneo_toggle, kaneo_read_share_link]; dùng trong
  `setKaneoActive`. Restricted set giữ nguyên (toggle bị chặn khi có
  grant — đúng thiết kế). Test `kaneo-toolset.test.ts` + parity stub sửa
  path `/api/document`. Python commit `5bff8602`, đã sync runtime laptop
  + ProDesk (backup `.pre-alwayson-20261211`). Session đang chạy giữ code
  cũ tới khi restart/reload. RPC lane nghi không enforce explicit
  allowlist (Terra-spawn) — vấn đề riêng, chưa vá.
- **Mention-wake FULL PASS LIVE (2026-12-12, wave final-batch-r2):**
  attempt `enqueued` trong 0,5s, child ProDesk idle tự thức rework +
  checkpoint trong 15s, không wake phụ; parent accept + tick final.
- **Mention-wake có BA lớp tắc (đã vá hết):**
  (1) server: route bound-card comment không nhận `mentionSessionIds`
  → attempt không bao giờ được tạo từ comment của Pi parent (tag trong
  content không có tác dụng server-side) — vá route+service enqueue
  trong tx (`088a358f`) + Pi tools forward param (`ef564e43`);
  (2) poller trigger: `nextTurn` bị Pi giữ cho user prompt kế + bỏ qua
  trigger; `followUp+trigger:false` khi busy chỉ append transcript —
  đúng tổ hợp là `followUp+triggerTurn:true` mọi trạng thái (`db1d2c7f`);
  (3) `enqueued` ack là handed-to-void-sendMessage, admission async
  không quan sát được (giới hạn ghi trong code). Terra review NEEDS
  REVISION → M1 đã vá, M2 ghi nhận, M3 owner giữ hiện tại (không gate).
- **Vault/delegation UI vòng 2 (owner chê qua ảnh, đã sửa `336e4259`):**
  header comment agent xuống hàng xấu do flex-wrap + host basis-full +
  truncate trên flex-button không ăn — nay 1 hàng duy nhất, tên truncate
  ellipsis, host shrink-0 cùng hàng, chip snapshot truncate block;
  nút "Trạng thái giao" (xem receipt giao mention + gửi lại) chỉ hiện ở
  comment có thẻ kaneo-session-mention; khối Uỷ quyền gộp
  revoked/expired thành 1 dòng "+N Đã thu hồi", grant sống mỗi cái 1
  dòng truncate kèm checkpoint.
- **kaneo-test làm parent bình thường trên card #562: PASS với 1 lần recovery.** Child generic của nó kết thúc lượt Phần A rồi process không còn running → mention không wake được (đúng bản chất: wake cần process sống); peer_send vào child_target cũng bị `wake:blocked`. Đường cứu chạy được: parent `kaneo_renew_delegation` + `subagent_tab_resume` child theo session file cũ + child `kaneo_delegation_resume` → Phần B xong, checkpoint, parent accept/tick/release. Bài học: briefing trao đổi dài qua mention phải yêu cầu child interactive + giữ process, và parent phải kiểm tra child còn sống trước khi dựa vào mention; fallback chuẩn là resume+renew.
- **Capability delegated chỉ ~15 phút** dù grant hạn 24h: việc Phần B chậm >15 phút sẽ hết capability giữa chừng — parent renew (`kaneo_renew_delegation`) + child resume là đường chuẩn, không phải lỗi.
- **Môi trường `kaneo-test`:** nhóm bound-card tools trong session đó chỉ gọi được qua codemode `tools.*`; gọi native trực tiếp bị map sang `kaneo_card_get_comment_context` → 404. Delegation parent tools (prepare/accept/release/status) native bình thường. Session của parent chính (#485) gọi native bình thường — là khác biệt môi trường/tool-registry của từng session, cần ghi khi brief các session khác.
- **BUG wake mọi chiều khác-credential (code server, đã chứng minh bằng claim tay):** `claimOnce` so fingerprint lúc enqueue (của NGƯỜI GỬI) với fingerprint lúc claim (của NGƯỜI NHẬN) và bắt khớp tuyệt đối. Mọi chiều đều gãy trừ đường null-fingerprint: delegated child→parent ordinary 403 (attempt `lr7ozx1nu528l9c4323c8v00` queued vĩnh viễn; claim tay REST tái hiện 403), owner comment web (fingerprint apikey của web context ≠ owner-key) → ordinary session cũng 403 (claim tay với header của `kaneo-test` vẫn 403). Poller KHÔNG chết: nó claim lặp lại mỗi ~2s và bị 403 này chặn (restart Li/Pi đều vậy — đã kiểm chứng `kaneo-test` restart vẫn queued). Bound-card route không truyền fingerprint (null) nên parent→child là đường duy nhất chạy. Vá đúng semantics: fingerprint trói theo NGƯỜI NHẬN tại enqueue (live grant của recipient → `delegated:<grantId>:<hash16>` như delegation-auth; ordinary recipient → null dựa vào recipientSessionId+senderUserId+permission re-check). Terra fp bác thiết kế recipient-bound (resume xoay capabilityHash → stale; legacy rows) → chốt **bỏ phép so fingerprint khỏi claim, enqueue lưu null** (commit kaneo `fix(agent-session)` + python poller supervisor/preflight-retry cùng đợt vá wake). Cả 2 Terra cùng bắt thêm và đã vá cùng batch: poller tự khởi động lại sau stale-exit, preflight startup lỗi tự retry, row bị thu quyền terminalize→stale hết nghẽn hàng, receipt hết hạn hiển thị effective-state, web resend xóa key sau success. Còn mở cần owner chốt semantics: revoke binding của task có fence cả mention gửi tới session KHÁC cùng sourceBinding không (hiện có fence — nếu muốn mention độc lập binding thì đổi tiếp).
- **Gate Terra vòng 12-13 (true-up cuối):** vòng 12 chặn bởi (a) resend hai-tab bỏ qua cảnh báo duplicate — vá bằng OCC `expectedLatestAttemptId` (server 409 superseded) + history newest-50; (b) claim POST sau shutdown trong announce-wait — vá fence trước POST + transport hook; (c) DOCUMENT_DELETED tự điều hướng làm mất draft — hook bỏ navigate, workspace giữ draft + banner copy. Vòng 13 chặn tiếp: removeQueries không notify observer (đổi setQueryData undefined), web typecheck TS2353/TS2345 (đã vá type + nới fetcher createTask status/priority optional), replay resend của non-sender bị 409 sai (vá authorize task:update cho duplicate path). Owner chốt vòng 13 là vòng Terra cuối (không spawn thêm) — toàn bộ blocker đã vá + suite rerun xanh tại chỗ (server 18/18 recipient-scope, web typecheck chuẩn PASS, Pi 62/62) trước khi báo deploy.
- **Bug/gap ghi nhận trong full-flow test (chưa vá, gom sau):**
  1. `write` tool của generic child lỗi `EPERM: operation not permitted, mkdir 'D:\'` khi cwd = `D:/` (child tự vòng qua bash/python ghi file thay thế được) — nghi phạm mkdir-parent ở root cwd trong write/subagent launch.
  2. Ordinary session có `kaneo_create_document_comment` nhưng **không có tool list document comments** để đọc lại/kiểm chứng (sub1 chỉ có bằng chứng từ response create).
  3. `POST /api/task/:projectId` bắt buộc `priority`+`status` trong body — thiếu là 400 không kèm gợi ý field (ergonomics).
  5. **Vault không tự cập nhật khi session khác sửa (owner phát hiện):** `useGetDocument` authenticated đặt `refetchInterval:false` (poll 10s chỉ có ở share-capability mode), `useGetDocumentComments` không poll/ws, và server `document-controllers` không `publishEvent` document nào — trong khi task/activity đi qua project websocket nên tự cập nhật. Vá đúng pattern: server publish `document.updated` + `document.comment.*` lên project websocket, web invalidate `["document", id]`/`["document-comments", id]`; editor đang dirty sẽ rơi vào conflict-banner sẵn có thay vì stale im lặng.
  4. **Vault reader cuộn vào khoảng trắng vô hạn cuối bài (owner phát hiện, mọi document):** cuộn quá cuối vẫn trôi tiếp; ảnh `C:\Users\quocn\Downloads\2859e65b-c6cb-4e99-a543-681bde0ed2b5.png`, `0175f79d-b26f-406c-b75b-01603d1c9af8.png`, `cce0b0a1-677f-4f61-8a20-09b01f0e7979.png`. Manh mối cấu trúc: `docs.tsx` khi mở document đặt `DocumentWorkspace` trực tiếp trong `flex h-full min-h-0 flex-col overflow-hidden` không có wrapper `flex-1 min-h-0`; workspace tự có `overflow-y-auto` + section comments `mt-auto pb-16` trong flex-col; editor fill `min-height:45vh`. Cần đo live `scrollHeight/clientHeight` từng container ở dev local khi vá (kiểm tra chuỗi `h-full` qua `ProjectLayout`, khử nested-scroller + `mt-auto`).
  (403 Cloudflare với urllib mặc định đã biết từ trước — script REST phải đặt UA trình duyệt.)
- **Terra full-sweep tiền-deploy (2 reviewer, 2026-12-12):** code-sweep
  DO NOT SHIP với 2 Major — (1) claim self-heal bị restricted guard chặn
  ở bước tra principal: vá hook chạy trước khi bật restricted + announce
  cycle dùng `skipDataGuard` hẹp đúng 2 call (tra principal + POST
  announce); (2) nút Trạng thái giao gate theo tag làm ẩn attempt thật
  của API mention: vá thành tag HOẶC comment do agent viết. Lane-matrix
  thêm 1 lỗi recovery: preflight fail lúc startup → resume về ordinary
  không khởi động lại mention poller — đã vá + test. Whoami denylist mở
  rộng (password/secret/apiKey/authorization/cookie). Minor copy-link +
  terminal grants ẩn: đúng quyết định owner vòng trước, giữ nguyên.
  Re-verify live generic claim sau fix: PASS.
- **Presence announce theo lane — ĐÃ VÁ + LIVE PASS (2026-12-12):**
  nguyên nhân chốt bằng probe: env/secret/sessionId/REST của generic
  child đều bình thường, server chấp nhận announce tay; lỗi nằm ở
  restore(): `setActiveToolsDeferred` chạy trước `startUnboundAnnounce`
  và ném lỗi ở lane allowlist (generic/interactive) → announce không
  bao giờ khởi động. Vá: announce trước + nuốt lỗi toolset-filter ở
  restore, announce-on-demand ngay trước claim, kick khi toggle ON
  (python `0f1e252c`). Generic subagent claim thử khoẻ ngay sau toggle
  (không announce tay/không sleep): PASS, checkpoint + accept xong.
- **Terra Major 3 disposition (owner chốt 2026-12-12): GIỮ NGUYÊN** —
  không làm sender gate. Mọi session cùng account có quyền đọc task đều
  wake được session khác (parent↔sub, sub↔session khác, human→session),
  miễn task thuộc scope của recipient nếu recipient là delegated;
  recipient phải hỗ trợ delivery v2; không tự mention chính mình.
  Đánh đổi chấp nhận: bề mặt prompt-injection qua comment wake bị mở
  rộng có chủ đích theo quyết định owner.
- Delegation qua ProDesk (vehicle thay thế): worker #1 chết giữa
  `sleep 100` trước claim (control disappeared, seq 7) — đừng bắt child
  chờ bằng sleep dài trong turn đầu. Bridge instance rối: `resume`/
  `attach` báo "targets another worker instance", send kèm sessionId cũ
  báo "not attached". Đường chạy được: `open` handle mới cho attached →
  `send` KHÔNG kèm sessionId (session tươi trong worker đó). Mỗi lần
  prepare grant chỉ sống 10 phút — revoke grant cũ trước khi prepare
  mới, và dispatch phải xong trong cửa sổ đó.
- Vault UI polish (owner UAT vòng 1): agent attribution ở list + header
  document làm gọn (chip compact 11px, label nghiêng, chip nằm NGOÀI nút
  mở document để popover bấm được — trước đây lồng trong nút nên click
  mở document thay vì popover); share view bỏ dòng viewHint + block meta
  dưới tiêu đề; composer bình luận document chuyển sang vỏ activity
  (toolbar border-t tách bạch). Đã sửa + test pass + typecheck, commit
  local `ef1c1e6d`, chờ deploy gộp.
- Owner nghiệm thu mắt: Vault web (document UAT + attribution chip),
  mobile 375/320, share link ẩn danh.
- Sau pass: vá nốt mọi lỗi gom được → commit/push/deploy một đợt duy nhất
  (wave mới) → distill notes này vào skill/README/AGENTS.md → đóng card.
