---
name: miaoda-release-4way-sync
description: G4-gated Spark release execution, write-intent reconciliation, PENDING pause handling, and 4-ref Git synchronization.
---

# Miaoda Release & 4-Way Git Sync

## 4-Ref Authority Model
1. `origin/main` — code review & archive
2. `miaoda/sprint/default` — Miaoda `dev` input branch
3. `miaoda/main` — Miaoda `online` published snapshot
4. Local task worktree — isolated build only

## Release Sequence
1. **Verify G4**: Single-use `approvalToken` (`consumedAtMs === null`, `approverOpenId === ericOpenId`, not expired, `intentHash` matches diff/SHA/debugFlags/permissions).
2. **Persist Write Intent**: Record `INTENT_PERSISTED -> DISPATCHING -> RECONCILING` before every external write. On crash/timeout, transition to `RECONCILE_REQUIRED` — **never blindly retry**.
3. **Git Push**:
   - `git push origin main`
   - `git -c http.postBuffer=524288000 push miaoda main:sprint/default`
4. **Create & Poll**:
   - `lark-cli apps +release-create --app-id <id> --branch sprint/default --apply-reason "<reason>" --as user` (omit `--apply-reason` for `html`).
   - Poll `+release-get` using ONLY the saved `release_id`.
   - On `current_node_info.current_status === "PENDING"`, stop polling and send `approval_url` to the approver.
5. **Post-Finished 4-Way Sync**:
   - Verify `commit_id` matches target SHA.
   - In a clean `main` worktree: `git fetch miaoda && git merge --ff-only miaoda/main && git push origin main`.
   - Never use `git push --force` or `+html-publish`.
