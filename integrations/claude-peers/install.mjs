#!/usr/bin/env node
import process from "node:process";

// The legacy installer could not establish ownership of existing TOML tables
// or files. Parsing, copying or deleting those paths automatically is unsafe;
// cross-session access also needs a separate authorization review. In this
// safety revision neither operation reads or changes any profile. In
// particular, --codex-home and inherited home variables are never resolved.
const args = process.argv.slice(2);
// Only a standalone help request is successful. Mixed/malformed options must
// not be mistaken by an automation wrapper for successful installation/removal.
if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
  console.log("Automatic registration and removal are disabled in this safety revision.");
  console.log("Existing configuration and files are preserved.");
} else {
  const operation = args.includes("--remove") ? "removal" : "registration";
  console.error(`==> claude-peers automatic ${operation} disabled; configuration and files preserved`);
  // Distinguish disabled operations from successful installation/removal.
  process.exitCode = 78;
}
