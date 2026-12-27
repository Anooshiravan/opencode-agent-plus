// In-process wire capture. Registers the `http.request` hook and, when the
// session's agent has `debug: wire`, records the EXACT outbound request (url,
// headers, body) as a JSON file in `.opencode-agent-plus/wire/`. Keeps the last 32 files.
// Responses are not captured: reading the streamed body stalls the UI.
import { mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { log } from "./log"

export function wireCapture(ctx: any, { settings }: { settings: (agent: string) => Promise<{ keys: Record<string, string> }> }) {
  // True when the event's agent has `debug: wire`.
  const wireOn = async (event: any) => {
    try {
      const { keys } = await settings(String(event.agent ?? ""))
      return keys.debug === "wire"
    } catch {
      return false
    }
  }

  ctx.session.hook("http.request", async (event: any) => {
    const agent = String(event.agent ?? "")
    if (!agent || !(await wireOn(event))) return
    const url = String(event.request?.url ?? "")
    if (!url.includes("/chat/completions")) return
    try {
      let root = process.cwd()
      try {
        const s = await ctx.session.get({ sessionID: event.sessionID })
        root = String(s?.location?.project?.directory ?? s?.location?.directory ?? process.cwd())
      } catch {
        /* fall back to cwd */
      }
      const dir = path.join(root, ".opencode-agent-plus", "wire")
      mkdirSync(dir, { recursive: true })

      const body = await event.request.clone().text()
      const headers: Record<string, string> = {}
      try { event.request.headers.forEach((v: string, k: string) => (headers[k] = v)) } catch {}

      const ts = new Date().toISOString().replace(/[:.]/g, "-")
      const session = String(event.sessionID ?? "unknown").slice(0, 20)
      const file = path.join(dir, `${ts}_${session}.json`)
      writeFileSync(file, JSON.stringify({ url, headers, body: JSON.parse(body) }, null, 2))

      // Rotate: keep last 32.
      const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort()
      while (files.length > 32) unlinkSync(path.join(dir, files.shift()!))

      log(`wire: saved ${file}`, agent)
    } catch (e: any) {
      log(`wire: ERROR ${e?.message ?? e}`, agent)
    }
  })
}