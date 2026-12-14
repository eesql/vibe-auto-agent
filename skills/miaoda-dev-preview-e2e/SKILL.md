---
name: miaoda-dev-preview-e2e
description: Fail-closed local dev environment preparation, Playwright headless E2E assertions, and visual evidence bundle generation.
---

# Miaoda Dev Preview & E2E Evidence

## Fail-Closed Two-Stage Startup
Do **not** modify Miaoda-managed `scripts/dev-local.js`. Split startup into:
1. **`prepare-dev-env`**:
   - Run `LARKSUITE_CLI_NO_UPDATE_NOTIFIER=1 LARKSUITE_CLI_NO_SKILLS_NOTIFIER=1 lark-cli apps +env-pull --app-id <id> --as user`.
   - Abort immediately on failure (fail-closed).
   - Parse `.env.local` and verify DB host/env fingerprint targets `dev` (never `online`).
2. **`start-dev`**:
   - Bypass `@latest` skills sync and start `dev:server` + `dev:client` using the verified `.env.local`.
   - Wait for health ports before running Playwright.

## Playwright Headless E2E
- Parse `## E2E Acceptance Assertions` from the locked task spec (`docs/superpowers/specs/...-design.md`).
- Drive headless Playwright: navigate routes, execute interactions, verify Chinese labels and API responses.
- Assert **`consoleErrors === 0`** and **`uncaughtExceptions === 0`**.

## Evidence Bundle
- Capture before/after screenshots and write `manifest.json` binding `taskId`, `specHash`, `commitSha`, `appId`, `envFingerprint`, and timestamp.
- Attach read-only `lark-cli apps +db-env-diff --app-id <id> --as user` output for HITL-G3.
