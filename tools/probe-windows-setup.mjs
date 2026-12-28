// Source-safety candidate only. Diagnostic CLI always refuses: an arbitrary offline snapshot cannot prove local ownership or isolation.
// No paths, profile data, files or database are opened.
import { runDiagnosticCli } from './live-log-errors.mjs';

if (import.meta.main) process.exitCode = runDiagnosticCli(process.argv.slice(2), 'sandbox');
