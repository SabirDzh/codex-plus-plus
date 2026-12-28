import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Inspect only fixed, repository-owned refusal stubs. Never import or execute the legacy implementation.
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const entries = {
  "hub/main.cjs": "'use strict';\n// Source-only safety review; legacy executable implementation remains in Git history.\nthrow new Error('Source-only safety revision: execution disabled.');\n",
  "patch/apply.mjs": "#!/usr/bin/env node\n// Source-only safety review; legacy executable implementation remains in Git history.\nthrow new Error('Source-only safety revision: execution disabled.');\n",
  "tools/add-account.mjs": "#!/usr/bin/env node\n// Source-only safety review; legacy executable implementation remains in Git history.\nthrow new Error('Source-only safety revision: execution disabled.');\n",
  "tools/capture-web-engine-wire.mjs": "#!/usr/bin/env node\n// Source-only safety review; legacy executable implementation remains in Git history.\nthrow new Error('Source-only safety revision: execution disabled.');\n",
  "Install.command": "#!/bin/bash\n# Source-only safety review; legacy executable implementation remains in Git history.\nprintf '%s\\n' 'Source-only safety revision: execution disabled.' >&2\nexit 1\n",
  "install/mac/install.sh": "#!/bin/bash\n# Source-only safety review; legacy executable implementation remains in Git history.\nprintf '%s\\n' 'Source-only safety revision: execution disabled.' >&2\nexit 1\n",
  "install/mac/download-release.sh": "#!/bin/bash\n# Source-only safety review; legacy executable implementation remains in Git history.\nprintf '%s\\n' 'Source-only safety revision: execution disabled.' >&2\nexit 1\n",
  "install/mac/quick.sh": "#!/bin/bash\n# Source-only safety review; legacy executable implementation remains in Git history.\nprintf '%s\\n' 'Source-only safety revision: execution disabled.' >&2\nexit 1\n",
  "tools/release-mac.sh": "#!/bin/bash\n# Source-only safety review; legacy executable implementation remains in Git history.\nprintf '%s\\n' 'Source-only safety revision: execution disabled.' >&2\nexit 1\n",
  "tools/package-mac-friend.sh": "#!/bin/bash\n# Source-only safety review; legacy executable implementation remains in Git history.\nprintf '%s\\n' 'Source-only safety revision: execution disabled.' >&2\nexit 1\n"
};

for (const [file, expected] of Object.entries(entries)) {
  test(`source-only entrypoint is unconditional refusal: ${file}`, () => {
    const actual = fs.readFileSync(path.join(repo, file), 'utf8').replace(/\r\n/g, '\n');
    assert.equal(actual, expected);
  });
}

test('README disclaims deployment and advertises only the source QA runner', () => {
  const readme = fs.readFileSync(path.join(repo, 'README.md'), 'utf8');
  assert.match(readme, /Not an installable release/);
  assert.match(readme, /Do not deploy, patch, launch, or package/);
  assert.match(readme, /tools\/run-safety-qa\.ps1/);
  assert.doesNotMatch(readme, /ExecutionPolicy Bypass|curl |add-account\.mjs|install\.sh install|releases\/latest\/download/);
});
