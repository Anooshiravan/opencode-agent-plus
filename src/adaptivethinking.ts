// `adaptive_thinking: on` — before each model request, run a quick probe
// (ctx.session.generate, transient, not saved to history) asking the model
// to rate the thinking level needed. Overrides the outbound body at the
// http.request level to set reasoning_effort, thinking_token_budget, and
// chat_template_kwargs.enable_thinking.
import path from "node:path"
import { writeFileSync } from "node:fs"
import { folder, log } from "./log"
import { realUserTexts } from "./context"
import { ensureLevelsProbe } from "./probe"

// Status file the TUI sidebar watches: { sessionID: { level } }
const statusFile = path.join(folder, "adaptivethinking.status")
function setStatus(sessionID: string, level: string) {
  try {
    const map = JSON.parse(require("node:fs").readFileSync(statusFile, "utf8")) as Record<string, any>
    map[sessionID] = { level }
    writeFileSync(statusFile, JSON.stringify(map))
  } catch {
    writeFileSync(statusFile, JSON.stringify({ [sessionID]: { level } }))
  }
}

// Marker added to the start of the probe prompt; the http.request hook
// strips it and disables thinking for that request only.
const PROBE_PREFIX = "PROBE_:"

const PROBE_PROMPT = [
  "You MUST reply with exactly one word and nothing else. No explanation, no punctuation, no sentences.",
  "What thinking level do you need to answer user's last message or task?",
  "off = trivial (greeting, yes/no, single fact)",
  "low = simple (short answer, minor edit)",
  "medium = normal (multi-step, code, explanation)",
  "high = complex (architecture, debugging, planning)",
  "Your one-word answer:",
].join("\n")

const VALID = new Set(["off", "low", "medium", "high"])
const BUDGETS: Record<string, number> = { low: 512, medium: 1024, high: 4096 }

// Current level per session, shared between the context hook and the http.request hook.
const levels = new Map<string, string>()

export async function adaptiveThinking(ctx: any, { settings }: { settings: (agent: string) => Promise<{ keys: Record<string, string> }> }) {
  // Track last probed user text per session to skip re-probing on tool continuations.
  const lastProbe = new Map<string, string>()

  await ctx.session.hook("context", async (event: any) => {
    const { keys } = await settings(event.agent)
    if (keys.adaptive_thinking !== "on") return

    const sessionID: string = event.sessionID
    const texts = realUserTexts(event.messages ?? [])
    const lastUser = texts[texts.length - 1] ?? ""

    // Only probe once per user turn (tool continuations have the same last user text).
    if (lastProbe.get(sessionID) === lastUser) return
    lastProbe.set(sessionID, lastUser)

    try {
      const { text } = await ctx.session.generate({ sessionID, prompt: PROBE_PREFIX + "\n" + PROBE_PROMPT })
      const raw = String(text).trim()
      log(`adaptive_thinking: probe raw session=${sessionID} text="${raw}"`, event.agent)
      const level = raw.toLowerCase().replace(/[^a-z]/g, "")
      if (!VALID.has(level)) {
        log(`adaptive_thinking: invalid result session=${sessionID} raw="${raw}" parsed="${level}"`, event.agent)
        return
      }
      log(`adaptive_thinking: session=${sessionID} level=${level}`, event.agent)
      setStatus(sessionID, level)
      levels.set(sessionID, level)
    } catch (error) {
      log(`adaptive_thinking: probe failed session=${sessionID} error=${String(error)}`, event.agent)
    }
  })

  // Rewrite the outbound body with the chosen level.
  ctx.session.hook("http.request", async (event: any) => {
    const url = event.request?.url
    if (!url || !url.includes("/chat/completions")) return
    let j: any
    try {
      j = JSON.parse(await event.request.clone().text())
    } catch {
      return
    }
    // Probe request: strip the marker, disable thinking, skip level injection.
    const msgs = Array.isArray(j.messages) ? j.messages : []
    const last = msgs[msgs.length - 1]
    const lastText = typeof last?.content === "string" ? last.content : ""
    if (last?.role === "user" && lastText.startsWith(PROBE_PREFIX)) {
      last.content = lastText.slice(PROBE_PREFIX.length).replace(/^\n/, "")
      delete j.reasoning_effort
      delete j.thinking_token_budget
      j.chat_template_kwargs = { ...(j.chat_template_kwargs ?? {}), enable_thinking: false }
      const out = JSON.stringify(j)
      event.request = new Request(url, { method: event.request.method, headers: event.request.headers, body: out })
      log(`adaptive_thinking: probe request thinking disabled session=${event.sessionID}`, event.agent)
      return
    }
    const level = levels.get(event.sessionID)
    if (!level) return
    if (level === "off") {
      delete j.reasoning_effort
      delete j.thinking_token_budget
      j.chat_template_kwargs = { ...(j.chat_template_kwargs ?? {}), enable_thinking: false }
    } else {
      // Clamp to a level the server accepts, so an unsupported value never 400s the request.
      const supported = await ensureLevelsProbe(event.model?.modelID ?? event.model?.id ?? event.model ?? "", event.agent)
      let use = level
      if (supported.length && !supported.includes(use)) {
        const RANK = ["low", "medium", "high", "xhigh"]
        const MAP: Record<string, string> = { high: "xhigh", xhigh: "high" }
        if (MAP[use] && supported.includes(MAP[use])) use = MAP[use]
        else use = RANK.filter((r) => supported.includes(r)).sort((a, b) => RANK.indexOf(a) - RANK.indexOf(b))[0] ?? "low"
        log(`adaptive_thinking: clamped level=${level}->${use} session=${event.sessionID} supported=${supported.join(",")}`, event.agent)
      }
      j.reasoning_effort = use
      j.thinking_token_budget = BUDGETS[use] ?? BUDGETS[level]
      j.chat_template_kwargs = { ...(j.chat_template_kwargs ?? {}), enable_thinking: true }
    }
    const out = JSON.stringify(j)
    event.request = new Request(url, { method: event.request.method, headers: event.request.headers, body: out })
    log(`adaptive_thinking: injected level=${level} session=${event.sessionID}`, event.agent)
  })
}
