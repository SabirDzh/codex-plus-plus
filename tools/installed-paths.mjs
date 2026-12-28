import fs from 'node:fs';
import path from 'node:path';

function literalAbsolutePath(candidate) {
  if (typeof candidate !== 'string' || !candidate || !path.isAbsolute(candidate) ||
      /[\x00-\x1f\x7f]/.test(candidate)) return false;
  const windows = process.platform === 'win32';
  // Windows considers root-relative, UNC, and device-namespace paths absolute.
  // Only unambiguous drive-rooted literals are accepted here.
  if (windows && !/^[A-Za-z]:[\\/]/.test(candidate)) return false;
  const parts = candidate.slice(path.parse(candidate).root.length).split(windows ? /[\\/]/ : '/');
  return parts.every(part => {
    if (!part || part === '.' || part === '..') return false;
    if (!windows) return true;
    if (/[<>:"|?*]/.test(part) || /[ .]$/.test(part)) return false;
    // Win32 device aliases remain devices even when an extension is appended.
    const stem = part.split('.')[0].replace(/[ .]+$/, '');
    return !/^(?:CON|PRN|AUX|NUL|CLOCK\$|CONIN\$|CONOUT\$|COM[0-9\u00b9\u00b2\u00b3]|LPT[0-9\u00b9\u00b2\u00b3])$/i.test(stem);
  });
}

function verifyDirectoryAncestors(file) {
  const parent = path.dirname(file);
  const root = path.parse(parent).root;
  let current = root;
  const rootStat = fs.lstatSync(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return false;
  const relative = path.relative(root, parent);
  for (const part of relative ? relative.split(path.sep) : []) {
    current = path.join(current, part);
    const info = fs.lstatSync(current);
    if (!info.isDirectory() || info.isSymbolicLink()) return false;
  }
  return true;
}

// A diagnostic must target a file selected explicitly by its caller, not a
// guessed installation, a PATH entry, or a sibling inferred from another file.
function explicitFile(candidate, setting, names, extensions = []) {
  const description = names.length ? names.join(' or ') : extensions.join(', ');
  const invalid = () => new Error(setting + ': select an explicit absolute path to a regular file (' + description + ').');
  // Validate before normalization, which otherwise erases ambiguous components.
  if (!literalAbsolutePath(candidate)) throw invalid();
  const normalize = value => process.platform === 'win32' ? value.toLowerCase() : value;
  const resolved = path.resolve(candidate);
  const basename = normalize(path.basename(resolved));
  const extension = normalize(path.extname(resolved));
  if ((names.length && !names.map(normalize).includes(basename)) ||
      (extensions.length && !extensions.map(normalize).includes(extension))) {
    throw invalid();
  }
  try {
    if (!verifyDirectoryAncestors(resolved)) throw invalid();
    const before = fs.lstatSync(resolved, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n) throw invalid();
    const canonical = fs.realpathSync(resolved);
    // Avoid silently following a symlink/junction to a different installation.
    if (normalize(canonical) !== normalize(resolved)) throw invalid();
    const after = fs.lstatSync(canonical, { bigint: true });
    if (!after.isFile() || after.nlink !== 1n || before.dev !== after.dev || before.ino !== after.ino) {
      throw invalid();
    }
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
