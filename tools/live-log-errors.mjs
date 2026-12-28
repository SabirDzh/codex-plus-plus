// Read-only diagnostics. Return fixed categories and aggregates, never log
// messages, raw schema, timestamps, database paths, or arbitrary LIKE searches.
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { resolveDiagnosticDatabase } from './installed-paths.mjs';

const scopes = new Set(['all', 'errors', 'warnings', 'sandbox']);

class DiagnosticError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const sqliteMagic = Buffer.from('SQLite format 3\0');

function assertNoSQLiteSidecars(databasePath) {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (fs.lstatSync(databasePath + suffix, { throwIfNoEntry: false })) {
      throw new DiagnosticError('DATABASE_NOT_SNAPSHOT');
    }
  }
}

// readOnly alone does not guarantee a non-mutating SQLite open for a database
// in WAL mode; its shared-memory sidecar may be created or used. Only a stable
// standalone rollback-mode snapshot should reach SQLite. Do not inspect or
// delete journal contents. This is a preflight, not a filesystem lock.
function assertStandaloneSnapshot(databasePath) {
  assertNoSQLiteSidecars(databasePath);
  const expected = fs.lstatSync(databasePath, { bigint: true });
  const fd = fs.openSync(databasePath, 'r');
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!expected.isFile() || !opened.isFile() || opened.nlink !== 1n ||
        expected.dev !== opened.dev || expected.ino !== opened.ino) {
      throw new DiagnosticError('DATABASE_NOT_SNAPSHOT');
    }
    if (opened.size === 0n) throw new DiagnosticError('UNSUPPORTED_LOG_SCHEMA');
    const header = Buffer.alloc(100);
    if (fs.readSync(fd, header, 0, header.length, 0) !== header.length ||
        !header.subarray(0, sqliteMagic.length).equals(sqliteMagic)) {
      throw new DiagnosticError('DATABASE_READ_FAILED');
    }
    if (header[18] === 2 || header[19] === 2) {
      throw new DiagnosticError('DATABASE_NOT_SNAPSHOT');
    }
    if (header[18] !== 1 || header[19] !== 1) {
      throw new DiagnosticError('DATABASE_READ_FAILED');
    }
    const after = fs.lstatSync(databasePath, { bigint: true });
    if (!after.isFile() || after.nlink !== 1n || after.dev !== opened.dev ||
        after.ino !== opened.ino || after.size !== opened.size ||
        after.mtimeNs !== opened.mtimeNs) {
      throw new DiagnosticError('DATABASE_NOT_SNAPSHOT');
    }
  } finally {
    fs.closeSync(fd);
  }
  assertNoSQLiteSidecars(databasePath);
}

function summary(databasePath, scope) {
  let database;
  try {
    database = resolveDiagnosticDatabase(databasePath);
  } catch {
    throw new DiagnosticError('INVALID_ARGUMENT');
  }
  assertStandaloneSnapshot(database);
  const db = new DatabaseSync(database, { readOnly: true, allowExtension: false });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY;');
    // Reject a view or virtual table rather than activating arbitrary log
    // schema behavior. Only two fixed columns in a regular table are used.
    const table = db.prepare("SELECT type FROM pragma_table_list('logs') WHERE schema='main' AND name='logs'").get();
    if (table?.type !== 'table') throw new DiagnosticError('UNSUPPORTED_LOG_SCHEMA');
    const columns = new Set(db.prepare('PRAGMA main.table_info(logs)').all().map(c => c.name.toLowerCase()));
    if (!columns.has('level') || (scope === 'sandbox' && !columns.has('target'))) {
      throw new DiagnosticError('UNSUPPORTED_LOG_SCHEMA');
    }

    // All SQL fragments are selected from fixed constants. No query ever
    // selects a log message or returns an arbitrary value from the database.
    const sandboxFilter = scope === 'sandbox' ? "WHERE instr(lower(CAST(target AS TEXT)), 'sandbox') > 0" : '';
    const levelFilter = scope === 'errors' ? "WHERE category = 'error'" :
      scope === 'warnings' ? "WHERE category = 'warning'" : '';
    const rows = db.prepare(
      "SELECT category, count(*) AS count FROM (SELECT CASE upper(trim(CAST(level AS TEXT))) " +
      "WHEN 'ERROR' THEN 'error' WHEN 'FATAL' THEN 'error' WHEN 'WARN' THEN 'warning' " +
      "WHEN 'WARNING' THEN 'warning' WHEN 'INFO' THEN 'info' WHEN 'DEBUG' THEN 'debug' " +
      "WHEN 'TRACE' THEN 'trace' ELSE 'other' END AS category FROM main.logs " +
      sandboxFilter + ') ' + levelFilter + ' GROUP BY category'
    ).all();

    const counts = { error: 0, warning: 0, info: 0, debug: 0, trace: 0, other: 0 };
    let total = 0;
    for (const row of rows) {
      if (!Object.hasOwn(counts, row.category) || !Number.isSafeInteger(row.count) || row.count < 0) {
        throw new DiagnosticError('DATABASE_READ_FAILED');
      }
      counts[row.category] = row.count;
      total += row.count;
      if (!Number.isSafeInteger(total)) throw new DiagnosticError('DATABASE_READ_FAILED');
    }
    return { schema: 1, kind: 'log-levels', scope, counts, total };
  } finally {
    db.close();
  }
}

// CLI accepts an explicit database path and (for live-log-errors only) a
// fixed summary scope. The setup probe shares this implementation and fixes
// the scope to sandbox; it deliberately does not search message bodies.
export function runDiagnosticCli(args, fixedScope) {
  const scope = fixedScope ?? args[1] ?? 'all';
  try {
    if (args.length < 1 || args.length > (fixedScope ? 1 : 2) || !scopes.has(scope)) {
      throw new DiagnosticError('INVALID_ARGUMENT');
    }
    console.log(JSON.stringify(summary(args[0], scope)));
    return 0;
  } catch (error) {
    // OS/SQLite exceptions can contain filenames or database contents.
    const code = error instanceof DiagnosticError ? error.code : 'DATABASE_READ_FAILED';
    console.error(JSON.stringify({ error: code }));
    return 1;
  }
}

if (import.meta.main) process.exitCode = runDiagnosticCli(process.argv.slice(2));
