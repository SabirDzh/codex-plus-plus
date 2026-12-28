# Source safety QA2: independent regression result

Parent: 080aba643c55b4620f847ed0d24b6249f430a0c6
Branch: safety/windows-data-protection-qa2

**Result: 83/83 selected Node tests and 47/47 PowerShell assertions passed, zero failed/cancelled/skipped/todo; runner exit 0.** This is a source-safety revision, not a desktop release.

| Selected suite | QA1 baseline | QA2 |
| --- | ---: | ---: |
| Profile and filesystem boundary | 23 | 28 |
| Integration refusal | 6 | 9 |
| Destination privacy | 5 | 13 |
| Diagnostics | 10 | 16 |
| Defensive renderer | 9 | 17 |
| Node total | 53 | 83 |
| Windows fixture assertions | 28 | 47 |

Run only the explicit source-safety test entry point on the Windows checkout:

    pwsh -NoProfile -NonInteractive -File tools/run-safety-qa.ps1

The runner uses the selected synthetic suites and checks exact TAP totals and zero failed/cancelled/skipped/todo, the exact assertion count, syntax of 14 JS files and five PowerShell scripts, and tracked/staged whitespace checks. An independent review inspected the safety boundaries; the parent ran the suites sequentially to avoid concurrent fixtures. No fixture directories remained.

## Additional work

- Profile selection now rejects ambiguous Windows paths and inherited profile conflicts, refuses direct profile-mutating CLI, verifies marker/file identities and observable ancestor changes.
- Integration refusal rejects mixed help/action arguments and proves refusal even when test profile access is denied.
- Windows preflight rejects DOS device names, short aliases, nonlocal/unready drives and protected-root overlaps; test cleanup is nonrecursive and ownership-checked.
- Settings-only external destination verification rejects invalid or changed snapshots before accessing the test key; stale results do not overwrite changed/deleted connections. Conversation dispatch remains disabled.
- Diagnostics reject ambiguous paths and hardlinks, and require a stable standalone rollback-mode SQLite snapshot without journal sidecars. Importing the setup probe no longer activates the CLI.
- Renderer guards reject stale completion/follow-up calls after close, handle deletion and error states truthfully, and verify the source injection wrapper parses. No promise to re-enable existing external chats.
- The runner rejects missing/skip-only test results; no legacy harness scripts are invoked.

## Important limitations

This does not certify Windows desktop, live Local Work, Skydive, platform registration, existing profiles, actual providers, or full upstream CI. Legacy direct patchers, usage/registry/other network components and other-platform wrappers remain outside the tested scope and must not be run from this source-only candidate; the legacy CI contract has not been replaced or declared passing. The explicit settings-only verification path is distinct from the disabled external conversation relay. Filesystem identity checks mitigate observed races but are not an atomic defense against concurrent hostile directory replacement. SQLite preflight is not a lock. Existing source checkout, installation and user data were not modified.
