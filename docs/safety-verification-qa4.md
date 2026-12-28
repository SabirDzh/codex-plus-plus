# QA4 source safety and accidental policy-violation prevention

Date: 2026-12-28. Parent source commit: 21ed52062c994de0ef38bf70cf71585932bcff27. This is a source-only branch and deliberately not an installable client, not a bypass, and not a guarantee against account enforcement. The earlier merged compatibility PR is separate.

## Verification

The integrated reviewed-working-tree run on Windows (Node v26.13.0, PowerShell 7.7.0) exited **0** after checking exact TAP and Windows assertion output, inputs, Git status/index, syntax and whitespace. No failure, cancellation, skip or todo was counted as a pass.

| Selected synthetic suite | Passed |
| --- | ---: |
| Profile/filesystem isolation | 44 |
| Provider privacy | 32 |
| Diagnostics refusal | 21 |
| UI safety | 27 |
| Integration refusal | 11 |
| Source-only entrypoint refusal | 11 |
| Node total | 146 |
| Windows preflight assertions | 77 |
| Runner assertions | 34 |
| Total | **257** |

Syntax: 21 JS and 6 PowerShell files. Selected pre-commit working-tree manifest SHA256: 5BD678830611453711E7AAF594D69180178A9006DF23490F7343341EBEF2F349. This digest identifies that run, not the subsequent README/report update or a complete system sandbox.

## Corrections and review

Seven independent reviews plus the integrating reviewer examined the previous round's changes. Changes address profile metadata access before isolation, failed/ambiguous path status, cross-connection stale observations, stale UI actions, misleading timestamps/quota, unintended provider/catalog requests, arbitrary diagnostic file access, and unsafe executable entrypoints. Runtime profile and provider guards remain disabled, stale UI actions and real network checks are disabled, and ten named legacy execution entrypoints now unconditionally refuse. Legacy source is retained in Git history, not executed. The diagnostics suite now tests refusal, not successful access to user logs or SQLite databases; reduced individual suite count reflects deliberately removed capability, not a skipped test. Windows root attributes are checked before child lookup.

The first combined run exposed multiline success output in the Windows fixture and Git's isolated CRLF handling. Both were fixed. Exact record counts, zero unexpected Node stderr, a selected input digest and final Git identity/working-tree/index checks were added. CRLF tolerance does not allow trailing spaces. All selected fixtures ran without launching Codex, changing real accounts, or exercising live providers.

## Remaining limits

The safety candidate is not a production feature-compatible release. Do not execute legacy scripts even if present outside the selected manifest. Native OS isolation is not certified, metadata/identity checks do not provide atomic protection against a hostile concurrent process, and synthetic test isolation is not an OS or network sandbox. No live integrations, actual Local Work/Skydive, native desktop or account enforcement behavior were tested. For real accounts, use the unmodified official client and supported integrations. No deployment, push, or new pull request was performed.
