import { agentFile, frontmatter, problems } from "./frontmatter"
import { appendBlock, reminderText } from "./context"
import { log, setDebug } from "./log"
import { greenLight } from "./greenlight"
import { maxToolRepeat } from "./repetition"

import { autoMode } from "./automode"
import { planning } from "./planning"
import { httpRequest, budgetInject } from "./httprequest"
import { pondering } from "./pondering"
import { tagFilter } from "./tagfilter"
import { clockwork } from "./clockwork"
import { verifier } from "./verifier"
import { shortToolsDescription } from "./shorttools"
import { wireCapture } from "./wirecapture"
import { probe } from "./probe"
import { adaptiveThinking } from "./adaptivethinking"

// Server half: adds the agent's reminders to every model request and its settings to the request body.
// The supported frontmatter keys are listed in frontmatter.ts and explained in README.md.
// Settings with a wrong value are not sent. Problems are logged once per agent; tui.tsx also shows them as a toast.
export default {
  id: "agent-plus",
  async setup(ctx: any) {
    const directory = ctx.location.directory
    const warned = new Set<string>()

    async function settings(agent: string) {
      const { file, text } = await agentFile(directory, agent)
      const keys = frontmatter(text)
      setDebug(agent, keys.debug ?? "off")
      if (!warned.has(file)) {
        warned.add(file)
        const found = await problems(keys)
        if (found.length) log(`server: problems file=${file} found=${found.join("; ")}`, agent)
      }
      return { file, keys }
    }

    // `greenlight: on` — deny tools unless the user's latest message ends with a go-ahead word.
    // Registered first so its deny wins and the anti-loop below does not count a denied call.
    await greenLight(ctx, { settings })

    // `automode: on` (implied by `clockwork: on`) — the model judges every permission ask itself.
    await autoMode(ctx, { settings })

    // `planning: on` — gate work behind a confirmed todo list.
    await planning(ctx, { settings })

    // `max_tool_repeat: n` — deny a tool after n calls in a row within one user message.
    await maxToolRepeat(ctx, { settings })

    // `pondering: on` — think during idle time; the result rides into the next user message.
    await pondering(ctx, { settings })

    // `tag_filter: on` — swap stray tag signs in thinking/message text for safe look-alikes.
    await tagFilter(ctx, { settings })

    // `clockwork: on` — keep the agent going on its own.
    await clockwork(ctx, { settings })

    // `verifier: on` — check each finished message and ask the agent to correct it.
    await verifier(ctx, { settings })

    // Answers the TUI's `reasoning_effort` format probe (probe.request → probe.status).
    await probe(ctx)

    // Injects the thinking budget straight into the outbound request body.
    await budgetInject(ctx, { settings })

    await ctx.session.hook("context", async (event: any) => {
      // First turn (no assistant reply yet): skip all agent-plus injections.
      // With tools present and no real task, the model misreads the reminder and
      // answers "I cannot find..." instead of greeting. From the second turn on it
      // behaves normally.
      const msgs = event.messages ?? []
      if (!msgs.some((m: any) => m.role === "assistant" || m.type === "assistant")) return
      const { keys } = await settings(event.agent)
      let model: string | undefined
      let session: any
      try {
        session = await ctx.session.get({ sessionID: event.sessionID })
        model = String(session?.model?.modelID ?? session?.modelID ?? event.model?.modelID ?? event.model?.id ?? "") || undefined
      } catch {
        model = String(event.model?.modelID ?? event.model?.id ?? "") || undefined
      }
      await httpRequest(event, { settings, model })
      await shortToolsDescription(event, { settings })
      const text = await reminderText(keys, event.agent)
      if (text) appendBlock(event, "system-reminder", text)
    })

    // `adaptive_thinking: on` — probe the model for the thinking level before each turn.
    await adaptiveThinking(ctx, { settings })

    // Debug-only: records the exact outbound provider request as JSON files.
    await wireCapture(ctx, { settings })
  },
}
