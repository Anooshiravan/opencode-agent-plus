// Planning gate: with `planning: on`, conditions must be satisfied before
// work runs. Conditions = a todo list exists and the user confirmed it with
// `--go`, and nothing newer is waiting.
// - Conditions not satisfied: safe commands pass, unsafe commands are denied.
// - Conditions satisfied: all commands pass.
// - `todowrite` always passes so the plan can be built.
// - Status update (pending -> completed) -> todo valid. Reopening a completed
//   item or changing text -> todo invalid.
import { log } from "./log"
import { isSafeToolCall } from "./safetoolcall"

// This comment is benign.

export interface PlanningOptions {
  settings: (agent: string) => Promise<{ keys: Record<string, string> }>
}

const NO_TODO_MESSAGE =
  "STOP. Planning mode is on. But there is no todo list. Create one with todowrite."
const NO_GO_MESSAGE =
  "STOP. The todo is not confirmed yet. Wait for the user to send --go."
const MODIFIED_MESSAGE =
  "STOP. The todo is invalidated because it was changed after confirmation. Wait for a new --go."

function denyReason(t: SessionState | undefined): string {
  if (!t?.hasTodo) return NO_TODO_MESSAGE
  if (t.lastGo === -1) return NO_GO_MESSAGE
  return MODIFIED_MESSAGE
}

interface SessionState {
  hasTodo: boolean
  awaiting: boolean
  lastTodo: number
  lastGo: number
  confirmedContent: string
  confirmedCompleted: string[]
}

function readTodoState(messages: any[]): { hasTodo: boolean; lastTodo: number; lastGo: number; content: string; completed: string[] } {
  let hasTodo = false
  let lastTodo = -1
  let lastGo = -1
  let content = ""
  let completed: string[] = []

  messages.forEach((m: any, i: number) => {
    const parts = m.content ?? m.parts ?? []
    const isToolPart = (p: any) => p?.type === "tool" || p?.type === "tool-call" || p?.type === "toolcall" || typeof p?.tool === "string"

    if ((m.role === "user" || m.type === "user") && !parts.some(isToolPart)) {
      const text = parts.map((p: any) => p.text ?? "").join("")
      if (text.trimEnd().endsWith("--go")) lastGo = i
    }

    if (m.role !== "assistant" && m.type !== "assistant") return
    for (const p of parts) {
      if (!isToolPart(p) || (p?.name ?? p?.tool) !== "todowrite") continue
      const todos = p?.state?.input?.todos ?? p?.input?.todos
      if (!Array.isArray(todos)) continue
      lastTodo = i
      hasTodo = todos.some((t: any) => t?.status !== "completed")
      content = todos.filter((t: any) => t?.status !== "cancelled").map((t: any) => String(t?.content ?? "")).join("\n")
      completed = todos.filter((t: any) => t?.status === "completed").map((t: any) => String(t?.content ?? ""))
    }
  })

  return { hasTodo, lastTodo, lastGo, content, completed }
}

export async function planning(ctx: any, options: PlanningOptions) {
  const shared = ((globalThis as any).__agentPlusPlanning ??= {})
  shared.state ??= new Map<string, SessionState>()
  const state = shared.state as Map<string, SessionState>

  await ctx.session.hook("context", async (event: any) => {
    const sessionID = String(event.sessionID)
    const s = readTodoState(event.messages)
    const prev = state.get(sessionID)
    // A completed item that is pending again invalidates the confirmation.
    const reopened = (prev?.confirmedCompleted ?? []).some((c) => !s.completed.includes(c))

    let awaiting: boolean
    if (!prev || s.lastTodo > prev.lastTodo || s.lastGo > prev.lastGo) {
      awaiting = s.hasTodo && s.lastTodo > s.lastGo && (s.content !== (prev?.confirmedContent ?? "") || reopened)
    } else if (!prev!.awaiting && (s.content !== prev!.confirmedContent || reopened)) {
      awaiting = true
    } else {
      awaiting = prev!.awaiting
    }

    state.set(sessionID, {
      hasTodo: s.hasTodo,
      awaiting,
      lastTodo: s.lastTodo,
      lastGo: s.lastGo,
      confirmedContent: awaiting ? prev?.confirmedContent ?? "" : s.content,
      confirmedCompleted: awaiting ? prev?.confirmedCompleted ?? [] : s.completed,
    })
  })

  await ctx.permission.hook("evaluate", async (event: any) => {
    if (!event.agent) return
    const { keys } = await options.settings(event.agent)
    if (keys.planning !== "on") return

    const t = state.get(String(event.sessionID))

    // Conditions satisfied: a confirmed plan exists and nothing newer is
    // waiting. All commands are allowed.
    const satisfied = t?.hasTodo && !t.awaiting
    if (satisfied) return

    // todowrite always passes so the plan can be built.
    if (event.action === "todowrite") return

    // Conditions not satisfied: safe commands pass, unsafe commands are denied.
    if (isSafeToolCall(event.action, event.resources ?? [])) return
    event.effect = "deny"
    event.message = denyReason(t)
    log(`planning: denied (unsafe, conditions not satisfied) action=${event.action} session=${String(event.sessionID)}`, event.agent)
  })
}