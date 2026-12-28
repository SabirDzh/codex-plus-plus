// Source-safety candidate only. No path, including an explicit override,
// proves that a selected installed binary, archive or database is a safe
// local/offline fixture. Refuse before consulting the filesystem, network,
// environment overrides or caller-supplied path objects.
function disabled(setting) {
  throw new Error(setting + ': path access disabled in the source-safety candidate.');
}

export function resolveInstalledCodexBinary() {
  return disabled('CODEX_BIN');
}

export function resolveInstalledAsar() {
  return disabled('CODEXPP_ASAR');
}

export function resolveDiagnosticDatabase() {
  return disabled('LOG_DATABASE');
}
