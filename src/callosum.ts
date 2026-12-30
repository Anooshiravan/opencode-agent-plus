// `callosum: on` — endless dialogue. The session (right hemisphere) is the
// worker; a hidden left agent (callosum_left.md) nudges it after every finished
// turn, Clockwork-style. The left agent only generates text, it has no tools.
// There is no end point: the loop runs until the session is interrupted or the
// plugin unloads. Interfering features are disabled while callosum is on.
import { log } from "./log"
import { realUserTexts } from "./context"

const LEFT_PROMPT =
  "You are the spark in a pair that never stops talking.\n" +
  "Write ONE short message: a creative, descriptive nudge that moves the work forward.\n" +
  "Do not greet, do not repeat prior work.\n" +
  "Reply with that one sentence only."

const FALLBACK = "Keep going: pick the next useful step and do it."

export async function callosum(ctx: any, { settings }: { settings: (agent: string) => Promise<{ keys: Record<string, string> }> }) {
  // Shared state lives on globalThis so it survives plugin reloads.
  const shared = ((globalThis as any).__agentPlusCallosum ??= {})
  shared.sent ??= new Set<string>() // texts we injected, so they don't count as user messages
  const sent = shared.sent as Set<string>

  // A real user message restarts the loop (nothing to stop, but state resets).
  await ctx.session.hook("context", async (event: any) => {
    const last = realUserTexts(event.messages).pop() ?? ""
    if (sent.has(last)) return
    // Nothing to reset: the loop has no end point.
  })

  // After each finished turn of a callosum session, the left agent writes the
  // next message and it is steered into the session.
  const controller = new AbortController()
  void (async () => {
    for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
      if (event.id === shared.lastEvent) continue
      shared.lastEvent = event.id
      if (event.type !== "session.execution.succeeded") continue
      const sessionID: string | undefined = event.data?.sessionID
      if (!sessionID) continue
      try {
        const session = await ctx.session.get({ sessionID })
        const { keys } = await settings(session.agent)
        if (keys.callosum !== "on") continue

        // The left agent generates the nudge: same conversation context.
        // ctx.session.generate does not support an agent override, so the
        // left prompt goes in as text (like clockwork's META).
        const { text: next } = await ctx.session.generate({
          sessionID,
          prompt: LEFT_PROMPT,
        })
        const text = String(next).trim() || FALLBACK

        log(`callosum: nudging session=${sessionID} text=${text}`, session.agent)
        sent.add(text)
        await ctx.session.prompt({ sessionID, text, delivery: "steer" })
      } catch (error) {
        log(`callosum: nudge failed session=${sessionID} error=${String(error)}`, session.agent)
      }
    }
  })().catch(() => {})

  return () => controller.abort()
}