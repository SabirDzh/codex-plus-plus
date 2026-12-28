# Windows source safety candidate (2026-12-28)

This branch is a source-level defensive remediation candidate based on 4ebb3bb58926aea384e16cc9cd7db70dfc5b1c20. It is **not an installable Codex++ release** and does not establish compatibility with the proprietary official desktop, Local Work, native MSIX capabilities, or external model services.

## Design and non-goals

- Preserve the user's original application, private profile, and repositories. Never overwrite or delete existing chat history or configuration during an ambiguous migration.
- Do not copy authorization material, device-registration state, active tasks, or permissions between profiles. A source-only candidate uses synthetic fixtures and may intentionally refuse legacy unsafe operations.
- Do not automatically modify integrations or send old context to a changed external destination. Deny uncertain or unsupported actions; report failures, do not silently retry or reinterpret them.
- Diagnostic output is limited to non-sensitive metadata. No real accounts, chats, tokens, logs or keys are required for tests.
- No package identity impersonation, changes to Windows security settings, development of usage-limit bypass, modified desktop executable build, installation, or public binary distribution.
- The existing local checkout and pull request remain unchanged. Changes stay in the new branch until reviewed.

## Workstreams

1. Profile isolation and privacy-safe first-run behavior.
2. Configuration and integration ownership; prevent unsafe registration or deletion.
3. Read-only installer/deinstaller safety boundary and explicit capability status.
4. External-destination privacy guard; prevent unintended historical context transfer.
5. Diagnostic data minimization and unambiguous path selection.
6. Defensive UI state and interactions.
7. Independent source review and fresh synthetic regression testing.

## Acceptance and limitations

Red/green fixtures use newly created synthetic data. Path checks and PowerShell parser checks do not invoke installers; mock tests do not send external requests. Verify the actual diff and each changed test; report failures rather than reinterpret them as passes. Do not execute upstream harness scripts that copy credentials or start live clients. A source-level test pass establishes only the tested invariants, not complete Windows desktop functionality.

The documented Codex CLI/app-server/SDK is the supported integration route for an independently developed tool. Use the official Windows client for MSIX-integrated and live Work functions until a supported implementation exists. Review upstream terms and licensing before publishing changes; this branch is for review only.
