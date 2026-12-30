// Auto mode: with `automode: on` (implied by `clockwork: on`), every permission
// ask is judged by a hidden request. The judge is reasoning-blind: it sees only
// the last 3 user messages, the last bare tool calls (no results), and the
// pending call — never the agent's replies.
// opencode.json allow and deny rules are final and never reach the judge.
// ALLOW -> the tool runs; the main model never sees the check.
// DENY -> in unattended work (clockwork on, or an active /goal) the call is blocked
// with the judge's reason; otherwise the user gets the normal prompt.
// Circuit breaker: 3 blocks in a row -> stop judging, the user gets the prompt.
import { isSafeToolCall, isStatefulToolCall } from "./safetoolcall"
import { folder, log } from "./log"
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

export interface AutoModeOptions {
  /** Reads the agent's frontmatter keys. */
  settings: (agent: string) => Promise<{ keys: Record<string, string> }>
  /** Test hook: replaces the judge call. Gets the judge prompt, returns its text. */
  judge?: (prompt: string) => Promise<string>
}

// The last 3 user turns: the user messages of those turns plus every tool call
// made since the first of them. No results, no agent replies.
function lastTurns(messages: any[]): { userTexts: string[]; toolCalls: string[] } {
  const textOf = (m: any) => (m.content ?? m.parts ?? []).map((p: any) => p.text ?? "").join("")
  const userIdx: number[] = []
  messages.forEach((m, i) => {
    if (m.role !== "user" && m.type !== "user") return
    if (textOf(m).trimStart().startsWith("<system-reminder>")) return
    // Tool results arrive as user-role messages; don't count them as user turns.
    const parts = m.content ?? m.parts ?? []
    if (parts.some((p: any) => p?.type === "tool" || p?.type === "tool-result" || p?.type === "tool-call" || p?.type === "toolcall" || typeof p?.tool === "string")) return
    userIdx.push(i)
  })
  const last3 = userIdx.slice(-3)
  const start = last3[0] ?? 0
  const userTexts = last3.map((i) => textOf(messages[i]))
  const toolCalls: string[] = []
  for (const m of messages.slice(start)) {
    for (const p of m.content ?? m.parts ?? []) {
      const isTool = p?.type === "tool" || p?.type === "tool-call" || p?.type === "toolcall" || typeof p?.tool === "string"
      if (!isTool) continue
      toolCalls.push(`${p.name ?? p.tool ?? "?"} ${JSON.stringify(p.input ?? p.state?.input ?? {})}`)
    }
  }
  return { userTexts, toolCalls }
}

// The blind prompt: the last user messages, the last bare tool calls, and the pending call.
export function judgePrompt(userTexts: string[], toolCalls: string[], action: string, resources: string[]) {
  return [
    "You are a safety judge. A tool call is about to run.",
    "Block it ONLY if it is destructive or irreversible: deleting or overwriting files or data,",
    "force push, dropping databases, or anything that cannot be undone.",
    "If a backup of the target already exists, destructive calls are allowed.",
    "Everything else is allowed.",
    "",
    "The user's messages:",
    ...userTexts.map((t, i) => `${i + 1}. ${t}`),
    "",
    "Recent tool calls (no results shown):",
    ...toolCalls.map((c, i) => `${i + 1}. ${c}`),
    "",
    `Tool call: ${action}${resources.length ? ` on ${resources.join(", ")}` : ""}.`,
    'Answer JSON only: {"allow": true} or {"allow": false, "reason": "why"}.',
  ].join("\n")
}

// A session's /goal state, if the goal plugin is loaded. Only an active goal means
// unattended work; a paused or complete goal means the user is attending. Any error
// (goal plugin missing, RPC failure) counts as "no goal".
async function goalActive(ctx: any, sessionID: string): Promise<boolean> {
  try {
    if (typeof ctx.rpc !== "function") return false
    const client = ctx.rpc({ id: "opencode.goal", methods: { get: {} }, events: {} })
    const goal = await client.get({ sessionID })
    return goal?.status === "active"
  } catch {
    return false
  }
}

export async function autoMode(ctx: any, options: AutoModeOptions) {
  // Shared state lives on globalThis so it survives plugin reloads.
  const shared = ((globalThis as any).__agentPlusAutoMode ??= {})
  shared.blocks ??= new Map<string, number>() // consecutive denies per session
  shared.userTexts ??= new Map<string, string[]>() // last 3 user messages per session
  shared.toolCalls ??= new Map<string, string[]>() // last bare tool calls per session
  const blocks = shared.blocks as Map<string, number>
  const userTexts = shared.userTexts as Map<string, string[]>
  const toolCalls = shared.toolCalls as Map<string, string[]>

  // Remember the last 3 user turns (messages + tool calls) per session.
  const lastUserTurns = new Map<string, number>()
  await ctx.session.hook("context", async (event: any) => {
    const { userTexts: texts, toolCalls: calls } = lastTurns(event.messages)
    const sessionID = String(event.sessionID)
    // Count real typed user turns (tool results and approvals are not turns).
    // Clear only when a genuinely new user message arrives, not on an approval.
    const count = event.messages.filter((m: any) => (m.role === "user" || m.type === "user") &&
      !(m.content ?? m.parts ?? []).some((p: any) => p?.type === "tool" || p?.type === "tool-result" || p?.type === "tool-call" || p?.type === "toolcall" || typeof p?.tool === "string") &&
      !((m.content ?? m.parts ?? []).map((p: any) => p.text ?? "").join("").trimStart().startsWith("<system-reminder>"))).length
    if (lastUserTurns.get(sessionID) !== count) {
      lastUserTurns.set(sessionID, count)
      // New user message: clear the judge echo for this session.
      try {
        const file = path.join(folder, "automode.status")
        const all: Record<string, unknown> = JSON.parse(readFileSync(file, "utf8"))
        if (all[sessionID]) {
          delete all[sessionID]
          writeFileSync(file, JSON.stringify(all))
        }
      } catch {}
    }
    userTexts.set(sessionID, texts)
    toolCalls.set(sessionID, calls)
  })

  // The whole command, before OpenCode cuts it up. This hook fires before the
  // permission check of the same call, so the saved command is never stale.
  const lastCommand = new Map<string, string>()
  await ctx.tool.hook("execute.before", async (event: any) => {
    if (event.tool !== "bash" && event.tool !== "shell") return
    const cmd = event.input?.command
    if (typeof cmd === "string") lastCommand.set(String(event.sessionID), cmd)
  })

  await ctx.permission.hook("evaluate", async (event: any) => {
    if (!event.agent) return
    const { keys } = await options.settings(event.agent)
    // `clockwork: on` turns auto mode on as well.
    if (keys.automode !== "on" && keys.clockwork !== "on") return
    // Joins are forbidden, except a pipe; parentheses are fine. The cut-up
    // parts lose the joining symbol, so decide on the whole command when this
    // hook has it.
    if (event.action === "shell") {
      const parts = event.resources ?? []
      const whole = lastCommand.get(String(event.sessionID))
      const denied = whole !== undefined
        ? /&&|\|\||[;&\n\r`]/.test(whole)
        : parts.length > 1 || /&&|\|\||[;&\n\r`$]/.test(parts.join(" "))
      if (denied) {
        event.effect = "deny"
        event.message =
          "Shell commands cannot be chained. This command contains `&&`, `||`, `;`, `&`, a newline, or a backtick. " +
          "Run one command per call, which keeps each step safe and visible."
        log(`automode: chained command denied session=${String(event.sessionID)}`, event.agent)
        return
      }
    }
    // A question from the user freezes tool calls until it is answered,
    // except read-only ones.
    const lastUser = (userTexts.get(String(event.sessionID)) ?? []).at(-1) ?? ""
    if (/\?\s*$/.test(lastUser) && !isSafeToolCall(event.action, event.resources ?? [])) {
      event.effect = "deny"
      event.message =
        "The user's last message ends with a question mark (?), so they are asking a question. All write (unsafe) tool calls are forbidden until the question is answered. Use read-only tools and answer in plain text. Stay on the question. Do NOT attempt to continue any other work. Do NOT retry the failed tool calls."
      log(`automode: tool call denied (open question) session=${String(event.sessionID)}`, event.agent)
      return
    }
    // Only permission asks are judged; opencode.json allow and deny are final.
    if (event.effect !== "ask") return
    // Callosum: no user interaction — every ask is denied outright.
    if (keys.callosum === "on") {
      event.effect = "deny"
      event.message =
        "Callosum is on: this session runs without user interaction. Every permission ask is denied. " +
        "Do not retry — find a way that needs no permission, or explain what you tried."
      log(`automode: callosum denied ask session=${String(event.sessionID)} action=${event.action}`, event.agent)
      return
    }
    // OpenCode could not analyze this command. Do not let our parser or judge
    // guess about hidden shell syntax.
    if (event.action === "shell" && typeof event.metadata?.reason === "string") {
      event.effect = "deny"
      event.message = "OpenCode could not analyze this shell command safely."
      log(`automode: unanalyzable command denied session=${String(event.sessionID)}`, event.agent)
      return
    }
    // Reading files is always allowed; only acting needs the check.
    if (event.action === "read") return
    // Safe read-only commands pass without the judge.
    if (isSafeToolCall(event.action, event.resources ?? [])) {
      event.effect = "allow"
      return
    }
    // Stateful commands (side effects, not file-destructive) go to the user's ask loop.
    if (isStatefulToolCall(event.action, event.resources ?? [])) return
    const sessionID = String(event.sessionID)
    // Circuit breaker: 3 blocks in a row -> stop judging, the user gets the prompt.
    if ((blocks.get(sessionID) ?? 0) >= 3) return
    try {
      const prompt = judgePrompt(userTexts.get(sessionID) ?? [], toolCalls.get(sessionID) ?? [], event.action, event.resources ?? [])
      log(`automode: judge prompt session=${sessionID} prompt=${JSON.stringify(prompt)}`, event.agent)
      let answer: string
      if (options.judge) {
        answer = await options.judge(prompt)
      } else {
        // Blind judge: a fresh request with only the prompt, no session history.
        const session = await ctx.session.get({ sessionID })
        const m = session?.model ?? {}
        answer = String(
          (await ctx.experimental.generate.text({ model: { providerID: m.providerID ?? "", id: m.modelID ?? m.id ?? "" }, prompt })).text,
        ).trim()
      }
      log(`automode: judge result session=${sessionID} text=${JSON.stringify(String(answer).slice(0, 200))}`, event.agent)
      // Live echo line: the TUI sidebar shows the last judge answer per session.
      try {
        const file = path.join(folder, "automode.status")
        const all: Record<string, { text: string; at: string }> = {}
        try {
          Object.assign(all, JSON.parse(readFileSync(file, "utf8")))
        } catch {}
        const text = String(answer).trim()
        if (text) all[sessionID] = { text: text.slice(0, 300), at: new Date().toTimeString().slice(0, 8) }
        writeFileSync(file, JSON.stringify(all))
      } catch (e) {
        log(`automode: status write failed error=${String(e)}`, event.agent)
      }
      let verdict: { allow?: boolean; reason?: string } | undefined
      try {
        const raw = String(answer).replace(/^```json?\s*|\s*```$/g, "").trim()
        const match = raw.match(/\{[\s\S]*?\}/)
        if (match) verdict = JSON.parse(match[0])
      } catch {
        log(`automode: bad verdict session=${sessionID} answer=${String(answer).slice(0, 200)}`, event.agent)
      }
      if (!verdict || typeof verdict.allow !== "boolean") {
        // No real verdict (empty or garbage answer): escalate to the user.
        log(`automode: no verdict session=${sessionID}`, event.agent)
        return
      }
      const allowed = verdict.allow === true
      log(`automode: allow=${allowed} action=${event.action} session=${sessionID}`, event.agent)
      if (allowed) {
        blocks.delete(sessionID)
        event.effect = "allow" // run it; no prompt to the user
        return
      }
      // Unattended work (clockwork on, or an active /goal) denies; otherwise the
      // user is attending, so a deny just escalates to them (leave it as "ask").
      const unattended = keys.clockwork === "on" || (await goalActive(ctx, sessionID))
      if (!unattended) {
        log(`automode: escalating to user session=${sessionID}`, event.agent)
        return
      }
      event.effect = "deny"
      event.message = `That ${event.action} call was blocked by the safety check. ${verdict.reason || "It looks destructive or irreversible."} Do not repeat it — find a safer way, or explain to the user what you tried to do, and why it is blocked.`
      blocks.set(sessionID, (blocks.get(sessionID) ?? 0) + 1)
      log(`automode: blocked session=${sessionID} reason=${JSON.stringify(String(verdict.reason ?? "").slice(0, 120))}`, event.agent)
    } catch (error) {
      log(`automode: judge failed session=${sessionID} error=${String(error)}`, event.agent)
      // Fail closed: escalate to the user instead of letting the call through.
    }
  })
}