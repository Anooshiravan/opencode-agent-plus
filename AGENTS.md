# AGENTS.md

OpenCode plugin (TypeScript, ESM). No build step, no runtime dependencies — peerDependencies (`@opentui/*`, `solid-js`) are provided by OpenCode itself. Installed by copying the repo into `~/.config/opencode/plugins/opencode-agent-plus/`.

The OpenCode source (for checking how the TUI/sidebar/etc. works) is checked out at `~/Work/AI/forks/opencode`.

## Commands

- Deploy: `rsync -a --exclude=.git ./ ~/.config/opencode/plugins/opencode-agent-plus/` — run this exact command, do not improvise with `cp` of individual files.
- `bun test ./src` — unit tests (this is what `npm test` runs).
- `bun test ./test` — hook/endpoint tests; NOT covered by `npm test`. Uses `test/mock-ctx.ts` (mock OpenCode ctx) and `test/fake-llm.ts` (local SSE server on port 4599).
- No lint, typecheck, or formatter config exists. Don't invent commands.
- Commit with `git add -A` and leave the repo clean after each commit.

## Workflow

- Feature or code change requests: the todo must include test and deploy as the final items.

## Structure

- `src/index.ts` — server-side plugin entry; registers each feature hook in order (order matters).
- `src/tui.tsx` — TUI half (Solid/OpenTUI); root `tui.tsx` and `index.ts` are re-export shims only.
- One file per feature in `src/` (automode, clockwork, verifier, ...), each gated by a frontmatter key.
- `src/frontmatter.ts` — the list of supported keys and validation. New keys must be added here AND to the README key table.
- `templates/tools-override.json` — not referenced by code; manual template only.

## Gotchas

- Tests run under Bun, not Node (`bun:test`, `Bun.serve`).
- Reminder messages are injected into outgoing requests only, never saved to chat history — keep that invariant.
- `TODO.md` and `verifier.status` are gitignored local artifacts; don't commit or treat them as source.
- Settings with a wrong value are silently not sent; problems are logged once per agent (see `src/index.ts` comments).
