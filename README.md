# opencode-agent-plus

Per-agent reminders, request settings and safe-command auto-allow for [OpenCode](https://opencode.ai) v2.

## Why this plugin exists?

OpenCode v2 is a capable coding agent, but in daily use — especially with local and small models — we kept running into
the same friction points. agent-plus is a **collection of experiments** addressing each one. None of these are proven
solutions; they are ideas that seemed worth trying, and some of them work well enough to keep around.

### 1. System prompt drift (reminders)

The system prompt sits at the very start of the conversation. As messages and tool output pile up, the model seems to
pay less attention to it and drifts: longer answers, extra unrequested work, guessing instead of asking. This matches
the **"lost in the middle"** effect — LLMs show a U-shaped attention bias, favoring the start and end of the input and
neglecting the middle ([Liu et al., 2023, arXiv:2307.03172](https://arxiv.org/abs/2307.03172);
[Hsieh et al., 2024, ACL Findings](https://arxiv.org/abs/2403.04799)).

**Idea:** inject a short reminder as the last message of every request, right where the model starts writing.

**Upstream requests:** [anomalyco/opencode#14210](https://github.com/anomalyco/opencode/issues/14210) (configurable
per-agent reminders), [#25753](https://github.com/anomalyco/opencode/issues/25753) (extensible lifecycle message
injection), [#12498](https://github.com/anomalyco/opencode/issues/12498) (config-driven agent system). All open or
stale.

### 2. Permission prompts vs. destructive actions (auto mode)

With `shell: ask`, every command pops a prompt. Users approve reflexively, so the prompt stops catching the one thing
that matters: a destructive or irreversible action (deleting data, force push, dropping a database) slipping through.

**Idea:** a hidden judge reviews every permission ask and blocks only the destructive or irreversible ones; the rest run
without a prompt. Deny with a reason; the model must find a safer way or explain instead.

**Related:** [tool-gates](https://github.com/camjac251/tool-gates) does rule-based gating (YAML patterns, AST parsing)
for Claude Code and Codex. agent-plus tries model self-judgment instead — no rules to maintain.

### 3. Per-agent request settings (temperature, thinking, etc.)

OpenCode v2 dropped `temperature`, `top_p`, `reasoning_effort`, and `chat_template_kwargs` for OpenAI-compatible
providers. There is no built-in way to set them per agent.

**Idea:** read them from agent `.md` frontmatter and inject into every request body.

### 4. Permission fatigue (safe commands)

With `shell: ask`, every `ls` or `git status` pops a prompt. Users tend to approve reflexively, which defeats the
purpose.

**Idea:** auto-allow a curated list of read-only tools and commands. Anything with pipes, subshells, or unknown flags
still asks.

### 5. Model drift and loops (anti-repetition, anti-loop, verifier)

Small models sometimes repeat text endlessly or call the same tool in a loop. They also over-explain, use jargon, or
state facts without checking — especially when the system prompt says "be concise" but the model has forgotten it by
turn 20.

**Idea:**
- `max_tool_repeat` — deny the 6th identical call.
- `verifier` — after each turn, a lenient judge checks the reply and injects at most one correction if it finds a clear problem.

**Related:** self-verification as hallucination mitigation is an active research area
([Moncada-Ramirez et al., 2025](https://arxiv.org/abs/2509.18970);
[MeCo, ACL 2025, arXiv:2502.12961](https://arxiv.org/abs/2502.12961)).

### 6. Idle-time planning (pondering)

Agents only think when the user sends a message. Between turns, they sit idle even when the next step seems obvious.

**Idea:** when the session goes idle, run one quiet generate (not saved to history). The result rides into the next
user message as a `<pondering>` block the model uses silently.

### 7. Hands-off loop (clockwork)

For long tasks (refactors, migrations), you want the agent to keep going without clicking "continue" every 30 seconds.

**Idea:** a judge reads the plan and progress after each turn, replies CONTINUE / WAIT / DONE, and the plugin drives
the loop.

### What is unique here

Existing tools cover pieces: [tool-gates](https://github.com/camjac251/tool-gates) (rule-based permission gates),
Sage by Pillar Security (enterprise policy enforcement), Claude Code's built-in hooks (pattern matching). None combine
model self-judgment, reminder injection, self-verification, idle thinking, and hands-off loops — all configured from
agent frontmatter with no external config files.

---

![agent-plus settings in the OpenCode sidebar](screenshot.png)

## Install

Copy the files into the global plugins folder (plugins there load automatically):

```bash
rsync -a --exclude=.git <REPO_DIR>/ ~/.config/opencode/plugins/opencode-agent-plus/
```

Or add it to the `plugins` list in `opencode.json`:

```json
{
  "plugins": ["opencode-agent-plus"]
}
```

Or, from GitHub: `"plugins": ["github:Anooshiravan/opencode-agent-plus"]`.

To update an already-installed plugin, copy all files to the plugin folder:

```bash
rsync -a --exclude=.git <REPO_DIR>/ ~/.config/opencode/plugins/opencode-agent-plus/
```

## Offline package

The plugin has no build step and no own dependencies (the `peerDependencies` are provided by OpenCode itself). To move it to a machine with no internet:

1. Package the files:

   Name the package `opencode-agent-plus-<version_number>.tgz`, where `<version_number>` is the `version` in `package.json`:

   ```bash
   COPYFILE_DISABLE=1 tar czf opencode-agent-plus-<version_number>.tgz --no-mac-metadata --exclude=.git --exclude=node_modules --exclude=local --exclude=screenshot.png --exclude=.DS_Store -C <REPO_DIR> .
   ```

   (`COPYFILE_DISABLE=1` and `--no-mac-metadata` keep macOS from adding `._*` files and extended attributes; macOS ships a `tar` that supports the flag.)

2. On the offline machine, extract into `~/.config/opencode/plugins/opencode-agent-plus/`.

3. Restart: `opencode service restart`.

No `opencode.json` entry is needed; plugins in that folder load automatically.

## Example

```markdown
---
description: Writing and editing text
mode: primary
model: litellm/my-model
temperature: 1.0
enable_thinking: false
reminder: |
  - Keep replies short, simple words
  - If unclear, say so — don't guess
---

You help the user write and edit text.
```

## Keys

| Key | Value | Effect |
| --- | --- | --- |
| `reminder` | `concise`, `patient`, `planner`, `off`, or text (one line or a `\|` block) | Built-in or custom reminder, added as the last message of every model request |
| `max_tool_repeat` | whole number | Max times the same tool call may repeat in a row |
| `greenlight` | `on` or `off` (default: off) | Tools run only when your message ends with an approval word |
| `greenlight_words` | comma-separated words | The approval words for `greenlight` |
| `automode` | `on` or `off` (default: off; on with `clockwork`) | The model judges every permission ask itself; denies are blocked automatically during unattended work (`clockwork` or an active `/goal`) |
| `planning` | `on` or `off` (default: off) | Gate work behind a todo list: writes are denied until a todo with unfinished items exists, and all tools except `todowrite` are frozen until the user confirms it. Only a user message ending in `--go` confirms the plan; any other reply does not. A fully completed list gates the next job again |
| `temperature` | number from `0` to `1` | Request body |
| `max_completion_tokens` | whole number | Request body |
| `reasoning_budget_tokens` | whole number | Request body |
| `reasoning_effort` | `low`, `medium`, `high` or `xhigh` | Request body |
| `thinking_token_budget` | whole number | Request body, under every thinking-budget name the server accepts (`thinking_budget`, `chat_template_kwargs.thinking_budget`); shown as `thinking_budget` in the menu |
| `enable_thinking` | `true` or `false` | Request body, under `chat_template_kwargs` |
| `shrink_tools` | `on` or `off` (default: off) | Replace long tool descriptions with shorter ones |
| `pondering` | `on` or `off` (default: off) | Run a quiet thinking request when the session goes idle |
| `tag_filter` | `on` or `off` (default: off) | Replace leaked tag signs in thinking/message text |
| `setting_panel` | `on` or `off` (default: on) | Show this agent's settings in the TUI sidebar |
| `clockwork` | `on` or `off` (default: off) | Run the agent hands-off with auto-continue |
| `verifier` | `on` or `off` (default: off) | After each turn, a lenient judge checks the reply and injects at most one correction if it finds a clear problem |
| `verifier_every` | `1`, `2` or `3` (default: `1`) | Check every turn, every 2 turns, or every 3 turns |
| `verifier_max_nags` | whole number (default: `1`) | Max corrections per user turn |
| `adaptive_thinking` | `on` or `off` (default: off) | Probe the model before each turn to pick thinking level (off/low/medium/high) |
| `debug` | `off`, `info`, or `wire` (default: off) | `info`: debug logs and the judge's last answer in the sidebar; `wire`: also wire capture of outbound requests |

Names are sent as written. A setting with a wrong value is not sent.

## Settings menu

Type `/agent-plus` in the chat input to open a settings menu for the current agent. Every key from the table above
has a row:

- Toggles (`on` / `off`) flip with **space**.
- Choice rows (`reasoning_effort`, `temperature`, …) offer the valid values in a picker.
- `reminder` offers the built-in names, `edit…` for your own text, and `off`.
- Every row has a `default (…)` option that removes the key from the file, so the model default applies.

Choices are written straight into the agent's `.md` frontmatter (agent-plus keys are kept first, in menu order), so
the sidebar and the file always match.

## Reminders

### Why

The system prompt sits at the start of the conversation. As the conversation grows with messages and tool output, the
model pays less attention to that early text and drifts: longer answers, extra work, guessing. Models weigh recent text
most, so a short reminder at the end puts the rules right where the model starts writing. Small local models benefit
the most.

### How

Before every model request, agent-plus adds one message at the end of the conversation with the agent's `reminder`.

`reminder` takes a built-in name (`concise`, `off`) for wording held in
the plugin, or your own text (more than 3 words). A short unknown value means
`off`.

The text is wrapped in `<system-reminder>` tags with a note that it is not from the user. Without this, the model may
take the reminder as your message and reply to it ("Understood. Short replies...") instead of answering you.

The message is only added to the outgoing request, **NOT saved in the chat history**. Every request has exactly one
reminder at the end, so reminders never pile up.

### Prompt cache

The impact on the server's prompt cache (KV cache) is small and does not grow with the conversation:

- Request 1 is `history + reminder`; the model writes its reply after the reminder.
- Request 2 is `history + reply + new message + reminder`.

The cache matches up to the end of `history`, where the old reminder was. The server then processes the model's last
reply again, plus the new message and the new reminder, which are new anyway. The extra cost per request is the length
of the last reply (one answer or one tool call), never the whole conversation. Servers that can reuse shifted cache
chunks, like llama.cpp with `--cache-reuse`, may recover part of it.

## Warnings

At start, a toast lists problems in agent files:

- misspelled keys, like `temprature → temperature`
- wrong values, like `max_completion_tokens: must be a whole number`

Unknown keys that don't look like a misspelling are left alone, so other plugins can add their own keys.
With no problems, the toast says "agent-plus is loaded".

## Sidebar

The session sidebar shows an "Agent-plus" section with the settings of the session's agent. It updates when you
switch agents or save an agent file.

## Safe commands

Inside auto mode, read-only calls skip the judge and run free:

- Tools: `read`, `glob`, `grep`, `websearch`
- Commands: `ls`, `cat`, `head`, `tail`, `wc`, `find`, `grep`, `rg`, `sort`, `uniq`, `diff`, `pwd`, `echo`, `whoami`,
  `uname`, `date`, `du`, `df`, `file`, `which`, `type`, `tree`, `stat`, `env`, `printenv`, `basename`, `dirname`,
  `realpath`, `sleep`, `git status/diff/show/ls-files/blame/describe/check-ignore`,
  `docker ps/logs/inspect/images/version/top/port`, `docker compose ps/logs/config/images/top/port/version`,
  `npm ls/list/view/outdated/ping/help`, `node --version`, `psql`/`sqlite3` with read-only queries, and
  `ssh host <safe command>`
- Pipes (`|`) and command substitution (`$( )`) are allowed
- Anything with `;`, `&&`, `||`, `&`, a new line or a backtick is denied outright:
  "Shell commands cannot be chained. This command contains `&&`, `||`, `;`, `&`, a newline, or a backtick. Run one command per call, which keeps each step safe and visible."
- `git` outside the safe list (for example `git branch`, `git log`) never reaches the judge: it goes to your ask loop

It never overrides a configured `deny`. Doubtful = judged by the model.

Known unsafe flags are refused, e.g. `find -exec`, `rg --pre`, `sort -o`, `git branch -D`, `git log --output=`,
`ssh -o ProxyCommand=`.

## Anti-loop

With `max_tool_repeat: 5`, the same tool call (same tool, same arguments) may repeat at most 5 times in a row.
The 6th is denied with a message telling the model to stop. The count resets when you send a new message.

## Pondering

With `pondering: on`, when the session goes idle the plugin runs one quiet
thinking request in it (opencode's transient generate: same conversation, not
saved to history). The model ponders where the conversation is going. The
result rides into your next message as a `<pondering>` block, which the model
uses silently — like the reminder, it never replies to it.

## Tag filter

With `tag_filter: on`, tag signs (`<`, `>`, `|`) that leak into the
thinking or message text are swapped for safe look-alikes, so they cannot break
the next turn. Tool calls are not touched. When a message was changed, a short
note is added so you do not copy broken code from it.

## Green light

With `greenlight: on`, tool calls are denied unless your latest message ends with an approval word (in its last
3 words), like "run the tests, go". Deny messages tell you to approve or answer without tools. The `read` tool
is always allowed. Set your own words with `greenlight_words: yes, do, go`.

## Auto mode

With `automode: on` (turned on for you by `clockwork: on`), every permission **ask** gets a hidden judge request
before it runs. Your `opencode.json` rules stay final: `allow` runs, `deny` is dead, only `ask` is judged. Safe
read-only commands pass without the judge.

The judge runs in the same session (reuses the KV cache for speed) but is instructed to judge the action itself,
not the conversation. It blocks a call only when it is destructive or irreversible (deleting or overwriting data,
force push, dropping databases). A destructive call is allowed when a backup of the target already exists. User
approval does not count — the user may have approved without reading.

If allowed, the tool runs silently. If denied, the outcome depends on the mode: with plain `automode: on` the call
goes to you as a normal prompt; with `clockwork: on`, or while a `/goal` is active for the session, the call is
blocked and the model gets the judge's reason and must find a safer way or explain to you what it tried and why it
was blocked. The `read` tool is always allowed. If
the judge errors or answers garbage, the call goes to you as a normal prompt. After 3 blocks in a row, judging stops
and you get the prompts again. The judge's last answer per session is shown in the TUI sidebar as a `debug:` line
(clears when you send a new message). Set with `debug: info`.

Two flat denies run before any judging:

- **Chained commands.** A shell command with `;`, `&&`, `||`, `&`, a new line or a backtick is denied
  with "Shell commands cannot be chained. This command contains `&&`, `||`, `;`, `&`, a newline, or a backtick. Run one command per call, which keeps each step safe and visible." Pipes and parentheses are fine.
- **Open question.** If your latest message ends with `?` or `>`, every tool call is denied with a message telling
  the model to answer the question in plain text instead.

## Clockwork

With `clockwork: on`, the agent runs hands-off. Permission asks are judged by
auto mode, which clockwork turns on.
After each finished turn a judge request reads the plan and the work so far and
replies with one word:

- `CONTINUE` — the plugin sends a fresh "keep going" message. Every 7–10 turns
  it instead nudges the agent to re-read its plan document (PLAN.md, TODO.md,
  etc.) and list remaining work.
- `DONE` — the plugin sends a wrap-up message. The next `DONE` sends a final
  "JOB COMPLETED" line and stops the loop.

If a turn ends while the plugin is busy deciding, the notice is kept and
handled right after — your messages are never dropped.

Only agents with `clockwork: on` are affected.

## Verifier

With `verifier: on`, after each finished turn a hidden lenient judge checks the agent's last reply for: over-explaining,
jargon, drifting from the system prompt, losing the user's goal, unrequested actions, or unsourced facts. If it finds a
clear problem, it injects at most one correction per turn (tagged `Verifier note:`), asking the agent to fix it. Messages
always reach you — the verifier never blocks output.

`verifier_every` sets how often the check runs: every turn (`1`), every 2 turns (`2`), or every 3 turns (`3`).

The sidebar shows the verdict of the latest reply as `verifier: on (last: ok / flagged / skipped)`. When a reply arrives
but no check runs for it — verifier off, already corrected this turn, skipped by `verifier_every`, or a check failed —
the sidebar shows `skipped` instead of a stale verdict, and the debug trace shows `Verifier: -`.

## Adaptive thinking

With `adaptive_thinking: on`, before each user turn the plugin sends a short probe to the model asking it to rate the
upcoming task (off / low / medium / high). The chosen level is written into the request body at the HTTP layer:

| Level | `reasoning_effort` | `thinking_token_budget` | `chat_template_kwargs.enable_thinking` |
|-------|--------------------|-------------------------|----------------------------------------|
| off   | *(removed)*        | *(removed)*             | `false`                                |
| low   | `"low"`            | `512`                   | `true`                                 |
| medium| `"medium"`         | `1024`                  | `true`                                 |
| high  | `"high"`           | `4096`                  | `true`                                 |

The probe runs once per user message (not per tool-call round) and with thinking disabled, so it costs no thinking
tokens. The chosen level is shown in the sidebar as an orange
`thinking:` line.

## Debug logging

With `debug: info` or `debug: wire` in an agent's frontmatter, that agent writes diagnostics:

- **`debug.log`** (next to the plugin) — one line per event (settings problems, tool shrink, request injection, …). Written for agents with `debug: info` or `debug: wire`. Long lines are truncated and the file is capped, so it stays small.
- **`.opencode-agent-plus/wire/`** (in the project directory, `debug: wire` only) — JSON files, one per outbound HTTP request, keeping the last 32. Each file contains the full request body, headers, and messages as sent to the provider. Files are named `<timestamp>_<session>.json`. Responses are not captured: reading the streamed body stalls the UI.

See `docs/wire-read.md` for how to read a captured response, and `docs/token-count.md` for the endpoint-based way to read prompt token counts.

## Notes

- Use `max_completion_tokens`, not `max_tokens`: OpenCode already sends `max_completion_tokens`, and servers use that one.
- `enable_thinking` and `reasoning_budget_tokens` need a server that supports them, like llama.cpp.

## License

MIT
