# Safety candidate: independent verification

Date: 2026-12-28
Base: `4ebb3bb58926aea384e16cc9cd7db70dfc5b1c20`
Branch: `safety/windows-data-protection`

**Result: source safety checks passed; not a runnable Windows client or a
production release.** No desktop binary was built, patched, launched or
installed. The original checkout remained clean at the base revision.

## Fresh independent checks

On Windows, Node.js v26.13.0 and PowerShell 7.7.0:

| Workstream | Safe synthetic entry point | Result |
|---|---|---:|
| Profile creation/refusal | `node --test tools/test-home.cjs` | 23/23 |
| Integration configuration preservation | `node --test --test-name-pattern='^(installer safety\|installer CLI)' tools/test-claude-peers.mjs` | 6/6 |
| External conversation dispatch refusal | `node --test tools/test-provider-privacy-safety.cjs` | 5/5 |
| Minimal diagnostics and explicit paths | `node --test tools/safety-diagnostics.test.mjs` | 10/10 |
| Defensive renderer state and input handling | `node --test tools/test-ui-safety.mjs` | 9/9 |
| Windows preflight and non-mutating install/uninstall refusals | `pwsh -NoProfile -NonInteractive -File tools/test-windows-safety.ps1` | 28/28 assertions |

The final consolidated Node run selected the four non-integration files with
`--test-concurrency=1` (47/47), followed by the six selected integration tests
(6/6). Both commands exited 0; no failures, cancellations or skips in the
selected 53 tests. The PowerShell suite exited 0 with 28 assertions. Its inputs
were synthetic files and directories created inside the checkout. Default
`git diff --check` exited 0, all 14 changed/new JavaScript/Node files passed
`node --check`, and all four relevant PowerShell scripts had zero parser
errors with both PowerShell 7.7.0 and Windows PowerShell 5.1.26100.10248.
The fixture-directory inventory returned zero leftovers.

Individual workstream authors previously reproduced failures before their
changes, including a destructive TOML fixture, external-dispatch privacy
tests, diagnostic and path regressions, profile creation and Windows preflight
failures, and renderer-state defects. The numbers in the table above are
fresh green results, not independent re-runs of the unsafe base code.

## Interpretation and limits

- Automatic import of real profile data and direct history import are disabled.
  Clean initialization only is tested; existing legacy imported profiles are
  preserved and refused, not migrated. No real history, credentials, device
  records or cloud tasks were read, copied or modified.
- The Windows installer and uninstaller intentionally refuse mutation. The
  safety report checks proposed paths but does not authorize modifications or
  establish ownership. Standalone original-client activation/metadata modes
  were not invoked. PowerShell 5.1 runtime testing was not performed; its
  execution policy was not changed or bypassed.
- The Claude Peers integration launcher refuses automatic registration/removal
  (exit 78). The historical transport cases remain in their source file but
  were not selected or executed. The README now labels the old instructions
  historical for this candidate.
- External conversation sending is deliberately disabled. Settings-only model
  discovery remains in the source; no live network request, provider,
  account, secret access or model operation was tested. Do not interpret the
  privacy tests as a claim that every external communication path is disabled.
- UI tests use a mocked DOM and mocked RPC only; no actual Electron
  window, account operation, DPI rendering or live external service was
  tested. The UI distinguishes disabled conversation sending from saved
  connection settings.
- Diagnostics used only fabricated SQLite fixtures and fake binary/archive
  paths. Nothing was opened from a real installation or log database.
- Legacy direct patchers, other-platform wrappers and historical release
  entry points remain unmodified, unsupported by this safety verification,
  and untested. The original desktop bootstrap and full runtime are not
  proven fail-closed by the source module tests. Do not distribute, install or
  run this candidate as a modified desktop.
- Full upstream CI was not run. The existing CI includes historical integration
  and provider tests whose successful dispatch/registration expectations no
  longer correspond to the deliberately disabled features of this candidate.
  Those suites, original live harnesses, all legacy provider functionality
  suites, and all live Windows/Work/MSIX/Skydive/native-sandbox tests remain
  unverified. A source-level test pass is not evidence of client readiness.

See [design and acceptance scope](windows-safety-candidate.md).
