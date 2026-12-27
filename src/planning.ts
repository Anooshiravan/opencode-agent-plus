// - A user message ending in `--go` is the only way to confirm a plan: it
//   skips the gate for that turn and keeps it off until a new todo appears.
// Planning gate: with `planning: on`, work is gated behind a todo list.
// - No incomplete todo yet: write calls (edit, write, patch) are denied until
//   one exists. A fully completed list counts as no todo, so the next job is
//   gated again.
// - Todo created after the last `--go` message: every tool except todowrite is
//   frozen until the user ends a message with `--go`. Any other message does
//   not confirm the plan.
// - Once confirmed, the freeze stays off for the rest of the session, even when
//   the model updates the todo. If the model swaps the item texts, the freeze
//   re-arms until the user sends another `--go`.
import { log } from "./log"
import { isSafeToolCall } from "./safetoolcall"

export interface PlanningOptions {
  /** Reads the agent's frontmatter keys. */
  settings: (agent: string) => Promise<{ keys: Record<string, string> }>
}

// File-modification actions denied while the session has no todo list.
// Shell is left to the existing judge path: it is not always a write.
const WRITE_ACTIONS = new Set(["edit", "write", "patch"])

// Reads the session's todo state from the message list. Tool parts arrive as
// `type: "tool"` with `state.input.todos` (see opencode's TUI todo util). The
// latest todowrite call decides: an empty or fully completed list counts as no
// todo, so a finished job gates the next one again. Returns the message index
// of the last todowrite, of the last real user message, and of the last user
// message ending in `--go` (the only confirmation).
function todoState(messages: any[]): { hasTodo: boolean; lastTodo: number; lastUser: number; lastUserText: string; lastGo: number; items: string } {
  let lastTodo = -1
  let hasTodo = false
  let lastUser = -1
  let lastUserText = ""
  let lastGo = -1
  let items = ""
  messages.forEach((m: any, i: number) => {
    const parts = m.content ?? m.parts ?? []
    const isToolPart = (p: any) => p?.type === "tool" || p?.type === "tool-call" || p?.type === "toolcall" || typeof p?.tool === "string"
    if ((m.role === "user" || m.type === "user") && !parts.some(isToolPart) &&
        !parts.map((p: any) => p.text ?? "").join("").trimStart().startsWith("<system-reminder>")) {
      lastUser = i
      lastUserText = parts.map((p: any) => p.text ?? "").join("")
      if (lastUserText.trimEnd().endsWith("--go")) lastGo = i
    }
    if (m.role !== "assistant" && m.type !== "assistant") return
    for (const p of parts) {
      if (!isToolPart(p) || (p?.name ?? p?.tool) !== "todowrite") continue
      const todos = p?.state?.input?.todos ?? p?.input?.todos
      if (!Array.isArray(todos)) continue
      lastTodo = i
      hasTodo = todos.some((t: any) => t?.status !== "completed")
      items = todos.map((t: any) => String(t?.content ?? "")).join("\n")
    }
  })
  return { hasTodo, lastTodo, lastUser, lastUserText, lastGo, items }
}

export async function planning(ctx: any, options: PlanningOptions) {
  // Shared state lives on globalThis so it survives plugin reloads.
  const shared = ((globalThis as any).__agentPlusPlanning ??= {})
  shared.todo ??= new Map<string, { hasTodo: boolean; awaiting: boolean; lastTodo: number; lastUser: number; lastUserText: string; lastGo: number; confirmedItems: string }>()
  const todo = shared.todo as Map<string, { hasTodo: boolean; awaiting: boolean; lastTodo: number; lastUser: number; lastUserText: string; lastGo: number; confirmedItems: string }>

  await ctx.session.hook("context", async (event: any) => {
    // `awaiting` is tracked across calls. The hard gate freezes work from the
    // moment a todo list is created until the user ends a message with `--go`.
    // Any other message does not confirm. Once confirmed, status updates pass,
    // but if the model swaps the item texts the freeze re-arms until another
    // `--go` arrives.
    const sessionID = String(event.sessionID)
    const s = todoState(event.messages)
    const prev = todo.get(sessionID)
    let awaiting: boolean
    if (!prev || s.lastTodo > prev.lastTodo || s.lastGo > prev.lastGo) {
      // Fresh tracking, a new todo, or a new `--go`: gate only if the latest
      // todo is newer than the latest `--go` message and not fully completed.
      awaiting = s.hasTodo && s.lastTodo > s.lastGo && s.items !== (prev?.confirmedItems ?? "")
    } else if (!prev!.awaiting && s.items !== prev!.confirmedItems) {
      // Confirmed plan, but the items were swapped: re-freeze for confirmation.
      awaiting = true
    } else {
      // No new todo and no new `--go`: keep the previous verdict.
      awaiting = prev!.awaiting
    }
    todo.set(sessionID, { hasTodo: s.hasTodo, awaiting, lastTodo: s.lastTodo, lastUser: s.lastUser, lastUserText: s.lastUserText, lastGo: s.lastGo, confirmedItems: awaiting ? prev?.confirmedItems ?? "" : s.items })
  })

  await ctx.permission.hook("evaluate", async (event: any) => {
    if (!event.agent) return
    const { keys } = await options.settings(event.agent)
    if (keys.planning !== "on") return
    // A user message ending in `--go` skips the gate for that turn — but only
    // while no newer todo is waiting for confirmation. Once a plan is confirmed,
    // `--go` keeps working until the list is finished; a finished list gates the
    // next job again.
    const t = todo.get(String(event.sessionID))
    if (t?.lastUserText?.trimEnd().endsWith("--go") && !t.awaiting && (t.confirmedItems === "" || t.hasTodo)) return
    // Hard gate: a todo list newer than the last `--go` means the user has not
    // confirmed the plan. Only todowrite may run until they do.
    if (t?.awaiting && event.action !== "todowrite") {
      // Safe read-only commands still pass so the model can explore and build a plan.
      if (isSafeToolCall(event.action, event.resources ?? [])) return
      event.effect = "deny"
      event.message =
        "A todo list was created but the user has not confirmed it. Do not do any work yet. " +
        "Show the todo list to the user and ask them to end their message with --go to confirm it. " +
        "Any other reply does not confirm the plan."
      log(`planning: tool call denied (todo unconfirmed) session=${String(event.sessionID)}`, event.agent)
      return
    }
    // Write/modification calls are denied until the session has a todo list.
    if (WRITE_ACTIONS.has(event.action) && !t?.hasTodo) {
      event.effect = "deny"
      event.message =
        "There is no todo list for this session, so nothing has been planned or agreed with the user. Do not do any work yet. " +
        "Follow these steps in order:\n" +
        "1. Create a todo list with todowrite.\n" +
        "2. Show the todo list to the user.\n" +
        "3. Ask the user to end their message with --go to confirm your todo.\n" +
        "4. Start working on items.\n" +
        "5. After completing each item, update the todo status."
      log(`planning: write denied (no todo) session=${String(event.sessionID)}`, event.agent)
    }
  })
}