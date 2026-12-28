# Codex++ — source-only safety revision

**Not an installable release. Do not deploy, patch, launch, or package a desktop client from this branch.**

This branch reviews defensive source changes with synthetic fixtures only. It does not certify the official desktop client, Local Work, MSIX integration, real account or provider behavior, or any protection from account enforcement.

- Desktop hub, direct patcher, account CLI, capture and macOS installer/package entrypoints are disabled. Windows legacy installer/uninstaller mutations are refused; read-only safety checks use synthetic data.
- Real accounts, credentials, conversation history, profile data and network access are not required for the selected tests.
- Legacy implementation and historical instructions remain in the upstream parent history; they are outside the verified scope. Do not run legacy scripts or legacy CI from this source-only revision.
- For everyday desktop use, use the unmodified official client and its supported integrations.

## Source-only checks

On Windows with PowerShell 7.2+ and Node.js 22.22.0+, from the reviewed checkout:

```powershell
pwsh -NoProfile -NonInteractive -File tools/run-safety-qa.ps1
```

The runner requires a clean checkout by default, uses selected synthetic tests, and rejects failed, skipped or incomplete results. Do not substitute legacy tests for this runner. See [the scope and limitations](docs/windows-safety-candidate.md) and [the QA4 verification report](docs/safety-verification-qa4.md) for results.

No installer, binary release or live E2E certification is produced by these checks.
