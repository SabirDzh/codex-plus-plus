// Read-only, aggregate-only sandbox diagnostics. Does not output log bodies,
// raw targets, paths or timestamps, and does not read authorization files.
import { runDiagnosticCli } from './live-log-errors.mjs';

if (import.meta.main) process.exitCode = runDiagnosticCli(process.argv.slice(2), 'sandbox');
