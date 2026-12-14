---
name: miaoda-access-role-auditor
description: Read-only four-permission separation audit (+access-scope-get, +member-list, +role-list, +role-member-list) to prevent misconfigured roles and creator-only live apps.
---

# Miaoda Access & Role Auditor

## Four Permission Layers (Read-Only)
1. **Runtime Access Scope**: `lark-cli apps +access-scope-get --app-id <id> --as user`
2. **App Collaborators**: `lark-cli apps +member-list --app-id <id> --as user`
3. **Business Roles**: `lark-cli apps +role-list --app-id <id> --page-size 100 --as user`
4. **Role Members**: `lark-cli apps +role-member-list --app-id <id> --role-id <roleId> --as user`

## Critical Checks
- Flag `oc_*` chat group IDs or `member_type === "chat"` inside `sys_admin` as `critical`.
- Flag `0` members in core roles (e.g., `sys_admin`) as `critical` (non-core empty roles as `warning`).
- Flag `creator`/`creator_only`/`private`/unset scope (or `specific` with `<= 1` target) on live apps as `critical`.
- Never mutate permissions inside the auditor; report findings for HITL-G4 or post-release verification.
