# DuetCode

An MCP server that lets Claude Duet use the Claude Code installed on your computer as its tools. Duet is the agent. Claude Code is the harness: it runs each tool call with your settings, permission rules, tool hooks, skills, commands, MCP servers and sessions.

Unofficial. Not made or endorsed by Anthropic.

## Security

DuetCode puts a door to your shell on the internet. Anyone who has the pairing code, or control of your Claude account, can run commands as you.

- Duet reads files and web pages, and text in them can try to steer it. By default Duet relays your answers to permission prompts, so a misled Duet could approve something itself. To rule that out, start with `--approvals local` and answer in your terminal, or set `resolve_permission`, `create_session`, `load_session` and `set_permission_mode` to "Needs approval" in the connector's settings on claude.ai.
- Loading a folder runs the hooks and MCP servers its files define. DuetCode warns when you have not trusted the folder in Claude Code.
- Stop DuetCode when you are not using it.

## Setup

You need Node.js 20.18+, Claude Code 2.1.327+ (signed in, or with an Anthropic API key), and one way to give the server a public https address:

| | Address | Start with |
| --- | --- | --- |
| [Tailscale](https://tailscale.com/download) Funnel | Stays the same | `--tailscale` |
| [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) | New on every start | `--tunnel` |
| Your own tunnel or proxy to port 8765 | Yours | `--public-url https://...` |

```bash
npm install
```

```bash
npm start -- --tailscale
```

This prints a connector URL and a pairing code. In Claude, open Settings > Connectors, add a custom connector with the URL, and enter the pairing code when asked. Then tell Duet, for example: "Use DuetCode to work in /home/me/project".

With an address that stays the same you do this once. With `--tunnel` the connector has to be added again after every start.

The first time you use Funnel, Tailscale may print a link to allow it for your tailnet. DuetCode shows the link and waits. Port 443 of Funnel has to be free, because Claude connects to no other port. Funnel is public: anyone can reach the sign-in page, not only your tailnet. It stops when DuetCode stops.

Run `npm start -- --help` for all options.

## Using it

| You want to | Say to Duet |
| --- | --- |
| Continue a session | "List my Claude Code sessions", then pick one |
| Start a session | "Create a session in /full/path called Fix login" |
| Run a command | `/example example_works`, or "run /example with example_works" |
| Learn about a command | "What does /example take?" |
| Change permissions | "Switch to auto mode" |

### Several sessions

Each Duet chat works in its own session, and one DuetCode process serves them all at the same time. For another session, start a new chat.

When a chat loads a session it gets a private value, `duetcode_session`, that Duet passes with every call. MCP does not tell a server which chat is calling, so this is how chats are kept apart. That a chat stays in its first session is an instruction to Duet, backed by the confirmation you give for every load. DuetCode cannot enforce it, so say no if a chat that already has a session asks to load a different one.

Each session is its own Claude Code process. A session unused for an hour (`--idle`) is suspended, and so is the one unused longest when more than 8 (`--max-sessions`) would run. The next call resumes it. Sessions with a running call, an open permission request or a background task are not suspended. "Do not ask again" approvals end with a suspension.

After DuetCode restarts, each chat has to load its session again.

You can continue the session later in the terminal with `claude --resume`. Do not have it open in both places at once.

## What works

| | |
| --- | --- |
| Tools | Bash, Read, Edit, Write and the rest, plus your own MCP tools |
| Hooks | `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `PostToolBatch`, `PermissionRequest`, `PermissionDenied`, `SessionStart`, `SessionEnd` |
| Permissions | Your allow, ask and deny rules, and every permission mode. `bypassPermissions` needs `--allow-bypass` |
| Skills and commands | Custom ones, and built-in ones that do not need Claude Code's own model |

Off on purpose:

- `prompt` and `agent` hooks, because they need a model. **If you use one to block tool calls, it does not block anything here.** DuetCode warns when you load a session in a folder with such hooks, and in the result of a call that one applied to. Use a `command` hook or a deny rule instead.
- Agent-loop hooks (`UserPromptSubmit`, `UserPromptExpansion`, `Stop`, `StopFailure`, `Interrupt`, `PreCompact`, subagent hooks). Hooks from an administrator's managed settings still run.
- Subagents and workflows. If a skill asks for a subagent, Duet gets its instructions instead.
- Cron, `Monitor`, `/context`, `/compact`, `/clear`, `/model` and others that need Claude Code's loop.
- Web search and fetch, and your claude.ai connectors. Duet has its own.

## Cost

Duet's own work is billed as Duet usage. Whether work done through a custom connector counts towards the Duet promotional credit is not stated in [the offer](https://support.claude.com/en/articles/18709048-claude-duet-promotional-credit-december-offer). Check Settings > Usage after a short session.

The only model requests DuetCode makes on your Claude Code login come from the auto mode classifier, when you use auto mode.

## How it works

```
Claude Duet --MCP over https--> DuetCode --Agent SDK--> claude (your install)
                                    ^                        |
                                    +---- local gateway <----+
```

The Agent SDK has no way to run a single tool, and `claude mcp serve` skips permission rules, hooks and MCP servers. So DuetCode points Claude Code at a gateway on 127.0.0.1 that takes the place of the model. Claude Code asks it what to do next, and the gateway leaves that request open. When Duet calls a tool, the gateway answers with that tool call, Claude Code runs it as usual, and its next request brings the result.

The turn therefore never ends, so `Stop` hooks have no occasion to fire. Hooks are switched off only for the moment a prompt or slash command is submitted, and are on again before any tool runs.

- `src/gateway.ts`: the local gateway
- `src/harness.ts`: one session, permissions, commands and hook switching
- `src/sessions.ts`: running, suspending and resuming several sessions
- `src/server.ts`: the MCP tools Duet sees
- `src/tunnel.ts`: Tailscale Funnel and cloudflared
- `src/auth.ts`, `src/http.ts`: OAuth and transport
- `src/guide.ts`: the instructions Duet gets
- `src/policy.ts`: tools and commands that are turned off

## Limits

- Bedrock, Vertex and Foundry logins are not supported, nor a managed setting that fixes `ANTHROPIC_BASE_URL`.
- Auto mode does not run when `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` is set. That is Claude Code's rule.
- Programs started by Bash see the gateway as `ANTHROPIC_BASE_URL`. Scripts that call the Claude API need to set their own.
- A request that waits longer than `--wait` seconds returns early, and Duet fetches the result with `wait_for_call`.

## Tests

The tests run your installed `claude` in throwaway folders against a fake API.

```bash
npm test
```
