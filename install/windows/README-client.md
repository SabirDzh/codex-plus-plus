# Windows 10 / 11: the unmodified ChatGPT desktop app

From the checkout, in Windows PowerShell, check the installed client without opening it:

```powershell
.\install\windows\install.ps1 -CheckClient
```

Open the official client explicitly:

```powershell
.\install\windows\install.ps1 -OpenClient
```

These **additional switches** are independent of the legacy no-argument installer. They do not install Codex++, copy or patch the app, import accounts, change shortcuts, start an updater, or require administrator access. The **check** reads registered app metadata only. **Open** requests normal activation; the official app may then access its own data. These commands do not install Codex++ menus or change the official app's account handling. Nothing needs to be uninstalled to roll back the companion.

Prerequisites: the project's Node.js (recommended 22.22+), Windows PowerShell 5.1 with the Appx and StartLayout modules, and the current user's working Microsoft Store registration for the new desktop app. Local scripts must be permitted by your organization's execution policy. The command does not change policy.

The companion recognizes the verified `OpenAI.Codex_2p2nqsd0c76g0` family. An update of the Codex app becomes the new ChatGPT desktop app; ChatGPT Classic may coexist, but is not a substitute. The companion reads the minimum Windows version from this installation's manifest and locates the launch entry by its registered Application User Model ID (AUMID), not by an EXE filename, localized title, or installation path. Unknown package families, ambiguous registrations and unsupported Windows builds are refused rather than guessed. When more than one visible app is registered, choose one of the returned IDs:

```powershell
.\install\windows\client.ps1 -Action Open -AppId '<id from choices>'
```

JSON output is also available directly via `node install/windows/client.cjs check`. Exit 0 means the check passed or an activation was requested; 1 is unavailable/failed, 2 is a usage error. `activation-requested` does **not** prove that an app window appeared. `package-missing` means the expected package was not found for the current Windows user; `inventory-unavailable` means the query itself failed. Do not repair or reset a package based on the latter alone.

Tests: `node --test tools/test-stock-windows-client.cjs` uses synthetic Windows registrations; it does not sign in, launch an app, install anything, or read tokens. When PowerShell is available the suite also parses the entry points and runs the actual inventory script with synthetic registry, Appx and Start cmdlets; this is not a GUI test. To verify a real Windows installation, run `-CheckClient`, compare the version printed with Settings > Apps, then request `-OpenClient` and confirm which window appeared.

References: [OpenAI's migration guide](https://help.openai.com/en/articles/20001276-moving-to-the-new-chatgpt-desktop-app), [Microsoft: installed AUMIDs](https://learn.microsoft.com/en-us/windows/configuration/find-the-application-user-model-id-of-an-installed-app), [Microsoft: desktop manifest minimums](https://learn.microsoft.com/en-us/uwp/schemas/appxpackage/uapmanifestschema/element-targetdevicefamily), [Microsoft: launching a Store app](https://learn.microsoft.com/en-us/windows/apps/distribute-through-store/how-to-transition-users-from-your-web-unpackaged-app-to-store-packaged-app).
