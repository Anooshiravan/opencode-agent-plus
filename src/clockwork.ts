// `clockwork: on` — hands-off loop. After the agent finishes a turn it asks
// the LLM endpoint to write a fresh proactive message, then sends it so the
// agent keeps going. Permission asks are judged by auto mode, which clockwork
// turns on. Only agents with `clockwork: on` are affected.
import { realUserTexts } from "./context"
import { log } from "./log"

const FALLBACK =
  "Work autonomously. Decide for yourself, pick the option that best fits " +
  "the task and the surrounding code, and keep going. If the situation is " +
  "ambiguous, trust your feeling. Use all available tools to solve the task."

const META =
  "You are nudging an autonomous coding agent that just stopped.\n" +
  "Write ONE short imperative sentence telling it what to do next to keep making progress.\n" +
  "If it is waiting for something, tell it to run a sleep in the foreground shell and then check again.\n" +
  "It may only keep waiting if what it waits for exists, is running, and is doing work — tell it to check that first.\n" +
  "If not, tell it to stop waiting and move on and do something else.\n" +
  "NEVER allow the agent to get stuck in a never-ending doom loop, for any reason.\n" +
  "Find a creative way to get out of it. You have agentsview history (MCP tool) to look for examples.\n" +
  "Do not greet, do not ask questions, do not repeat prior work.\n" +
  "Reply with that one sentence only."

const PLAN_META =
  "You are nudging an autonomous coding agent that just stopped. Write ONE " +
  "short imperative sentence telling it to read the project's plan document " +
  "(PLAN.md, TODO.md, DESIGN.md or similar) and list the work that is still " +
  "left. Do not greet, do not ask questions. Reply with that one sentence only."

const JUDGE_META =
  "Review the plan and the work done so far. Reply with ONE word: DONE or " +
  "CONTINUE. Say DONE if every plan item is complete and the acting agent is " +
  "asking to conclude. Waiting for the user to reply, run a command, or " +
  "report a result is NOT a reason to stop; say CONTINUE and tell the agent " +
  "to proceed on its own. Otherwise say CONTINUE."

const WRAPUP = "Wrap up now: summarize what was done and stop."

const COMPLETED = "==================== CLOCKWORK: JOB COMPLETED ===================="

const nextTarget = () => 7 + Math.floor(Math.random() * 4) // 7, 8, 9 or 10

export async function clockwork(ctx: any, { settings }: { settings: (agent: string) => Promise<{ keys: Record<string, string> }> }) {
  // Shared state lives on globalThis so it survives plugin reloads. A reload
  // can leave an older shape behind, so each field is filled in if missing.
  const shared = ((globalThis as any).__agentPlusClockwork ??= {})
  shared.stopped ??= new Set<string>()
  shared.wrapped ??= new Set<string>()
  shared.turns ??= new Map<string, number>()
  shared.targets ??= new Map<string, number>()
  const stopped = shared.stopped as Set<string> // the judge said the work is done
  const wrapped = shared.wrapped as Set<string> // already sent the wrap-up message
  const turns = shared.turns as Map<string, number> // turns since last plan check
  const targets = shared.targets as Map<string, number> // when the next plan check fires
  shared.sent ??= new Set<string>() // texts we injected, so they don't count as user messages
  const sent = shared.sent as Set<string>

  // A new real user message restarts the loop, even after "JOB COMPLETED".
  // Our own injected nudges arrive as user messages too and must not count.
  await ctx.session.hook("context", async (event: any) => {
    const last = realUserTexts(event.messages).pop() ?? ""
    if (sent.has(last)) return
    const sessionID = String(event.sessionID)
    if (stopped.delete(sessionID)) log(`clockwork: restarted by user message session=${sessionID}`, event.agent)
    wrapped.delete(sessionID)
    turns.delete(sessionID)
  })

  // After each finished turn, ask the endpoint for a fresh nudge and send it.
  const controller = new AbortController()
  void (async () => {
    for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
      if (event.id === shared.lastEvent) continue
      shared.lastEvent = event.id
      if (event.type !== "session.execution.succeeded") continue
      const sessionID: string | undefined = event.data?.sessionID
      if (!sessionID) continue
      // Events are handled one at a time: a notice that arrives while we are
      // busy simply waits in line and is handled next. Nothing is dropped.
      try {
        const session = await ctx.session.get({ sessionID })
        const { keys } = await settings(session.agent)
        if (keys.clockwork !== "on") continue
        if (stopped.has(sessionID)) continue

        // Judge: is the work finished? Read-only, nothing saved.
        // Empty reply means no verdict, so retry once.
        let verdict: unknown = (await ctx.session.generate({ sessionID, prompt: JUDGE_META })).text
        if (!String(verdict).trim()) {
          log(`clockwork: judge empty, retrying session=${sessionID}`, session.agent)
          verdict = (await ctx.session.generate({ sessionID, prompt: JUDGE_META })).text
        }
        log(`clockwork: judge session=${sessionID} reply=${String(verdict).trim()}`, session.agent)
        if (/\bDONE\b/i.test(String(verdict))) {
          if (!wrapped.has(sessionID)) {
            wrapped.add(sessionID)
            log(`clockwork: wrap-up session=${sessionID}`, session.agent)
            sent.add(WRAPUP)
            await ctx.session.prompt({ sessionID, text: WRAPUP, delivery: "steer" })
            continue
          }
          stopped.add(sessionID)
          log(`clockwork: finished session=${sessionID} verdict=${String(verdict).trim()}`, session.agent)
          sent.add(COMPLETED)
          await ctx.session.prompt({ sessionID, text: COMPLETED, delivery: "steer" })
          continue
        }

        const count = (turns.get(sessionID) ?? 0) + 1
        const target = targets.get(sessionID) ?? nextTarget()
        const checkPlan = count >= target
        turns.set(sessionID, checkPlan ? 0 : count)
        if (checkPlan) targets.set(sessionID, nextTarget())

        const { text: next } = await ctx.session.generate({ sessionID, prompt: checkPlan ? PLAN_META : META })
        const text = String(next).trim() || FALLBACK

        log(`clockwork: continuing session=${sessionID} text=${text}`, session.agent)
        sent.add(text)
        await ctx.session.prompt({ sessionID, text, delivery: "steer" })
      } catch (error) {
        log(`clockwork: prompt failed session=${sessionID} error=${String(error)}`, session.agent)
      }
    }
  })().catch(() => {})

  return () => controller.abort()
}
