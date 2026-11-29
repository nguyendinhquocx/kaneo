# Kaneo scope-lock-r1 production wave receipt

Status: APPLIED 2026-11-29 — guarded production wave PASS (completed via the
canonical lane plus a bounded steps-7/8 completion after a verifier pin fix).

- Wave: scope-lock-r1 (scope-lock hardening R17-R25; Terra R25 final review APPROVED, zero findings)
- Source commit: `3eb19f9edf86a3ae835a394e4c2ba9215280f364` (`kaneo/prodesk-production`, pushed to github-main)
- Previous image: `ghcr.io/nguyendinhquocx/kaneo-vi-mcp:2.14.0-candidate-ce629fe1-ui-agent-polish-r3@sha256:c4e4e4b6c9cfcaa79ae2c27c00c280d4dd881563ccd67f2594006cf2235afb2e`
- Candidate image: `ghcr.io/nguyendinhquocx/kaneo-vi-mcp:2.14.0-candidate-3eb19f9e-scope-lock-r1@sha256:7c0539b63ef690ac74e30632ed0a2dff0b22775cd16c230d42f6f64aa15c0877`
- Candidate Compose SHA256: `128f0e58d28b6f8fc1bf8fa2ceca198903a5b3afa47f08e661c9b106802aaaad`
- Source archive SHA256: `392ad350fc8070afa5ca081841f82ceb7d4b4f808d506f20c2e40f9b659e64df` (git archive of committed source only, built on ProDesk buildx, no-cache)
- Migration delta: `0058_share_upload_cleanup_fence` applied on container boot — drizzle head id 60→61, count 60→61, head hash `99e75cd5d606dbd18b8755f767be2bedce80dcb5fcdd606fb34ed4b8fa25e2a7`; new table `share_upload_cleanup(object_key PK, created_at)`. Verified read-only against the live DB after restart.
- Recovery adapters: backup wrapper `ee2e0b1d…` (previous=polish-r3 pair, candidate=scope-lock-r1 pair), sync-metadata `e56ec8a9…`, migration verifier `2d8d8859…` — all installed inside the wave.
- Wave flow: plan checks PASS → wrapper install → compose flip → recovery metadata sync → pre-apply snapshot `kaneo-20261129T065407Z` PASS (ciphertext `89588dea…`, receipt `0273152d…`) → digest-pinned pull + recreate → container healthy on candidate → migration verify PASS (head 61/61 + required columns 72/72) → post snapshot `kaneo-20261129T065632Z` (receipt `a7ad20bf…`) → wrapper plan PASS → live checks PASS.
- Live: HTTPS `/api/health` `{"status":"ok"}`, home HTTP 200; container `Up (healthy)` on `3eb19f9e@sha256:7c0539b6…`; compose hash confirmed `128f0e58…` on disk.
- Pre-deploy verification on the tree: full API integration suite 32 files / 372 tests PASS (`maxWorkers=2`); focused suites after final edits: subtask-activity+task 20/20, document+project 10/10, full-share 55/55; `tsc --noEmit` PASS; biome format on changed files PASS.
- Rollback pin: `ce629fe1…@sha256:c4e4e4b6…` with compose `18432de3…`; pre-apply snapshot above restores DB.
- R2 mirror: DONE 2026-11-29 — both snapshots mirrored to the private bucket
  `kaneo-backups-prod` via the reviewed mirror gate (pre + post, ciphertext and receipt).
- Ceremonies used: guarded visible-sudo runs on the host (plan/apply/finish/receipt bookkeeping); all intermediate BLOCKED states left production on a verified consistent state before retry.
