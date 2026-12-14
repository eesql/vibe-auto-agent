---
name: miaoda-fullstack-guardrails
description: Enforces the 10 Miaoda full-stack golden conventions and static security redlines during implementation and adversarial review.
---

# Miaoda Full-Stack Guardrails

## 10 Golden Conventions
1. **No `db.transaction`**: Never use `db.transaction(...)`; use single-statement atomic SQL or explicit compensating logic compatible with Miaoda's DB driver.
2. **Explicit `@Inject`**: NestJS services and controllers must declare explicit `@Inject(...)` decorators on constructor parameters.
3. **`ViewModule` Ordering**: Register `ViewModule` in the exact order required by Miaoda SSR/routing so API routes are not shadowed.
4. **No Bare `console.*`**: Use structured logger utilities; zero bare `console.log`/`console.error` in production code.
5. **`Asia/Shanghai` Date Handling**: Always normalize business dates/timestamps to `Asia/Shanghai` (`UTC+8`).
6. **No `exec("lark-cli")` in App Code**: Application runtime code must never shell out to `lark-cli`.
7. **No Hardcoded User Allowlists**: Never hardcode `open_id` or user allowlists in business logic; use Miaoda roles (`+role-list`).
8. **Zero Debug Flags in Prod**: `DEV_SINGLE_ACTOR_APPROVAL` and any dev-bypass flags must be `false`/unset before G4 release.
9. **No Large Media in Git**: Keep binary media assets out of Git; use object storage or app file APIs.
10. **Read `.agents/skills/` First**: Always read Miaoda-synced `.agents/skills/` (`plugin-guide`, `trigger-guide`, `authz-guide`) before editing.

## Non-Negotiable Security Redlines
- Never pass `--yes` or `-y` from a coding harness.
- Never run `+release-create`, `+db-env-migrate`, `+access-scope-set`, or `+html-publish` from a coding harness.
- Never run `git push --force`.
