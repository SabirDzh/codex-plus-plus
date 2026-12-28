import fs from 'node:fs';
import path from 'node:path';

// A diagnostic must target a file selected explicitly by its caller, not a
// guessed installation, a PATH entry, or a sibling inferred from another file.
function explicitFile(candidate, setting, names, extensions = []) {
  const description = names.length ? names.join(' or ') : extensions.join(', ');
  const invalid = () => new Error(setting + ': select an explicit absolute path to a regular file (' + description + ').');
  if (typeof candidate !== 'string' || !candidate || !path.isAbsolute(candidate)) {
    throw invalid();
  }
  // Windows considers root-relative and UNC paths absolute. Neither identifies
  // an unambiguous local drive path; UNC paths may access a remote server.
  if (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(candidate)) {
    throw invalid();
  }
  const normalize = value => process.platform === 'win32' ? value.toLowerCase() : value;
  const resolved = path.resolve(candidate);
  const basename = normalize(path.basename(resolved));
  const extension = normalize(path.extname(resolved));
  if ((names.length && !names.map(normalize).includes(basename)) ||
      (extensions.length && !extensions.map(normalize).includes(extension))) {
    throw invalid();
  }
  try {
    if (!fs.lstatSync(resolved).isFile()) throw invalid();
    const canonical = fs.realpathSync(resolved);
    // Avoid silently following a symlink/junction to a different installation.
    if (normalize(canonical) !== normalize(resolved)) throw invalid();
    return canonical;
  } catch {
    // Never echo private paths or underlying OS error messages.
    throw invalid();
  }
}

export function resolveInstalledCodexBinary(override = process.env.CODEX_BIN) {
  const name = process.platform === 'win32' ? 'codex.exe' : 'codex';
  return explicitFile(override, 'CODEX_BIN', [name]);
}

export function resolveInstalledAsar(override = process.env.CODEXPP_ASAR) {
  return explicitFile(override, 'CODEXPP_ASAR', ['app.asar']);
}

export function resolveDiagnosticDatabase(candidate) {
  return explicitFile(candidate, 'LOG_DATABASE', [], ['.sqlite', '.sqlite3', '.db']);
}
