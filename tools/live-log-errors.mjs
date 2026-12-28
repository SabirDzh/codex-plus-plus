// Read-only diagnostics. Return fixed categories and aggregates, never log
// messages, raw schema, timestamps, database paths, or arbitrary LIKE searches.
import { DatabaseSync } from 'node:sqlite';
import { resolveDiagnosticDatabase } from './installed-paths.mjs';

const scopes = new Set(['all', 'errors', 'warnings', 'sandbox']);

class DiagnosticError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function summary(databasePath, scope) {
  let database;
  try {
    database = resolveDiagnosticDatabase(databasePath);
  } catch {
    throw new DiagnosticError('INVALID_ARGUMENT');
  }
  const db = new DatabaseSync(database, { readOnly: true, allowExtension: false });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF;');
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
