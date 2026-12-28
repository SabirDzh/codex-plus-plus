// Source-safety candidate only. Even explicit --offline-snapshot arguments
// cannot establish that an arbitrary path is local, owned, or an offline
// copy. Do not open logs, SQLite databases, sidecars or files, and do not
// echo caller input. No real-data diagnostic feature is enabled here.
export function runDiagnosticCli() {
  console.error(JSON.stringify({ error: 'DIAGNOSTICS_DISABLED_SOURCE_ONLY' }));
  return 1;
}

if (import.meta.main) process.exitCode = runDiagnosticCli();
