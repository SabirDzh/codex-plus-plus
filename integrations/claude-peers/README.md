# claude-peers

> **Source safety candidate status:** Automatic registration and removal are
> disabled: `install.mjs` returns exit **78** without resolving profile paths,
> reading configuration, copying files or deleting existing integrations.
> Exactly one standalone `--help` or `-h` flag is read-only and exits 0; any
> additional, ambiguous or malformed arguments result in refusal. Do not interpret
> refusal as a successful installation or removal. The legacy transport
> description below is historical only; no live peer capability is claimed.
>
> Verification for this revision uses only the synthetic preservation tests:
>
> ```sh
> node --test --test-name-pattern='^(installer safety|installer CLI)' tools/test-claude-peers.mjs
> ```
>
> The historical transport tests are outside this safety verification.
> See [Windows source safety candidate](../../docs/windows-safety-candidate.md).

A dependency-free Node.js MCP stdio server that exposes local Claude Code
sessions as Codex tools. It communicates directly with Claude's peer sockets.

## Historical tools (not verified in this candidate)

| Tool | Behavior |
|---|---|
| `list_claude_sessions` | Lists live sessions, names, process IDs, working directories and socket availability. |
| `send_message_to_claude` | Sends a user prompt to a selected session. |
| `read_claude_messages` | Reads replies, optionally waiting or filtering by sender name. Unmatched messages remain in order. |
| `claude_peer_address` | Returns this server's peer name and address. |

Codex exposes these tools with the `mcp__claude_peers__` prefix.

## Installation and removal (disabled)

This candidate does not configure or remove the integration. It does not
resolve a profile path, read or edit TOML, copy server files, or delete an
existing integration. No configuration ownership may be inferred from a
directory or table name. Existing files and settings remain untouched.
Do not start the legacy transport when verifying this source-only candidate.

## Historical peer transport (not verified in this candidate)

The server registers itself under `~/.claude/sessions` with a JSON record and a
private key file. Supported Claude versions can discover it through `ListAgents`
and reply with `SendMessage`. Records are removed on normal shutdown. The socket
is `/tmp/cc-socks/<pid>.sock` on POSIX (or under `XDG_RUNTIME_DIR`) and
`\\.\pipe\cc-socks-<pid>` on Windows.

The two directions have different authentication behavior:

- Codex to Claude: an auth frame containing the destination's peer token precedes
  the user frame. The user frame carries `msgV`, `msg_id`, `priority: "next"` and
  a `cross-session-message` envelope with a reply address.
- Claude to Codex: the original live peer measurements observed no auth frame.
  Authentication is optional by default; `CLAUDE_PEERS_REQUIRE_AUTH=1` requires
  a matching auth frame and may prevent those Claude clients from replying.
- The receiver writes no acknowledgement. Empty connections are liveness probes
  and do not enter the inbox. Incoming UTF-8 can span multiple socket chunks.

Set `CLAUDE_PEERS_NAME` to change the default name `codex`, or
`CLAUDE_SESSIONS_DIR` to use another registry. The advertised peer version follows
the highest version recorded for Claude, with a `2.1.0` floor.

## Validation and limits

Use only the filtered synthetic preservation test shown above for this safety
revision. It tests exact exit status, help/argument ambiguity, read/write denial,
and byte-identical preservation of fixture files. No transport, peer, network or
real account data is used. The unfiltered historical suite is outside the
current verification and should not be run for this candidate.

The original PR reported live Claude transport measurements. The merge review
verified Windows transport with mocks, not a live Windows Claude round trip.
Claude's peer protocol is internal and can change between releases. Remote/cloud
sessions are not supported. `delivered` means the socket write completed; it is
not confirmation that Claude accepted or acted on the prompt. Peer messages do
not grant user authorization for actions.
