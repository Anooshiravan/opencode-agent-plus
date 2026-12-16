// `max_tool_repeat` — deny a tool after it is called the same way N times in a row.
import { log } from "./log"
import { realUserTexts } from "./context"

export interface RepetitionOptions {
  /** Reads the agent's frontmatter keys. */
  settings: (agent: string) => Promise<{ keys: Record<string, string> }>
}

function countUserTurns(messages: any[]): number {
  return realUserTexts(messages).length
}

export async function maxToolRepeat(ctx: any, options: RepetitionOptions) {
  const streaks = new Map<string, { call: string; count: number }>()
  const turns = new Map<string, number>()

  await ctx.session.hook("context", async (event: any) => {
    const key = String(event.sessionID)
    const turn = countUserTurns(event.messages)
    if (turns.get(key) !== turn) {
      turns.set(key, turn)
      streaks.delete(key)
    }
  })

  await ctx.permission.hook("evaluate", async (event: any) => {
    if (!event.agent) return
    if (event.effect === "deny") return
    const { keys } = await options.settings(event.agent)
    const max = Number(keys.max_tool_repeat)
    if (!Number.isInteger(max) || max < 1 || event.action === "task") return
    const key = String(event.sessionID)
    // Same tool AND same arguments: only then it is a repeat.
    const call = `${event.action}\u0000${(event.resources ?? []).join("\u0000")}`
    const prev = streaks.get(key)
    const count = prev && prev.call === call ? prev.count + 1 : 1
    streaks.set(key, { call, count })
    if (count <= max) return
    streaks.set(key, { call, count: 0 })
    event.effect = "deny"
    event.message = `You already used '${event.action}' the same way ${max} times in a row in this message. You are probably stuck in a doom loop. Try something else or report the issue to the user.`
    log(`repetition: tool denied action=${event.action} session=${key} count=${count} max=${max}`, event.agent)
  })
}
