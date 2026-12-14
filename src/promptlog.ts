// Debug-only prompt logger. When the `debug` marker file exists next to the
// plugin, every piece of the outbound prompt is written to a SQLite database.
// The token math is copied EXACTLY from OpenCode's context-usage code so our
// count equals OpenCode's count:
//   - system pieces:  estimateTokens(chars, 4.0)  -> round(chars / 4)
//     (context-usage.ts:192, promptCharsPerToken returns 4.0 for core/* sources)
//   - each tool:      text = JSON.stringify({name, description, inputSchema})
//                     estimateTokens(chars, 3.5)  -> round(chars / 3.5)
//     (context-usage.ts:253-255)
//   - tools bucket:   round((Σ tool_chars + tool_count + 1) / 3.5)
//     (context-usage.ts:110 toolsLen, :627 estimateTokens(..., 3.5))
// The TOTAL row reproduces OpenCode's bucket totals, so token = token.
import path from "node:path"
import { existsSync, mkdirSync } from "node:fs"
import { Database } from "bun:sqlite"
import { folder, log } from "./log"

const marker = path.join(folder, "debug")

let db: Database | undefined
let dbPath = ""

// OpenCode's estimateTokens (context-usage-classify.ts:18).
function estimateTokens(chars: number, cpt = 4.0) {
  return chars > 0 ? Math.round(chars / cpt) : 0
}

function open(root: string) {
  const dir = path.join(root, ".opencode-agent-plus")
  const file = path.join(dir, "prompt_log.db")
  if (db && dbPath === file) return db
  mkdirSync(dir, { recursive: true })
  try {
    db?.close()
  } catch {
    /* already closed */
  }
  db = new Database(file)
  dbPath = file
  db.run(
    `CREATE TABLE IF NOT EXISTS parts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session TEXT,
      ts TEXT,
      tool TEXT,
      part TEXT,
      text TEXT,
      chars INTEGER,
      tokens INTEGER
    )`,
  )
  return db
}

// event is the `context` hook event: { agent, sessionID, tools, system, ... }.
export function logPromptParts(event: any, root: string) {
  if (!existsSync(marker)) return
  try {
    const d = open(root)
    const session = String(event.sessionID ?? "")
    const ts = new Date().toISOString()
    const insert = d.query(
      `INSERT INTO parts (session, ts, tool, part, text, chars, tokens) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    const tools = event.tools ?? {}
    const sys = event.system ?? []

    // System pieces: round(chars / 4.0), matching OpenCode's system bucket.
    let systemTotal = 0
    sys.forEach((s: any, i: number) => {
      const text = String(typeof s === "string" ? s : s?.text ?? "")
      const tok = estimateTokens(text.length, 4.0)
      systemTotal += tok
      insert.run(session, ts, "system", String(i), text, text.length, tok)
    })

    // Tool pieces: serialize {name, description, inputSchema} exactly as
    // OpenCode does, then round(chars / 3.5).
    let toolChars = 0
    let toolCount = 0
    for (const [name, tool] of Object.entries<any>(tools)) {
      const text = JSON.stringify({
        name,
        description: tool?.description,
        inputSchema: tool?.inputSchema ?? tool?.input,
      })
      const tok = estimateTokens(text.length, 3.5)
      toolChars += text.length
      toolCount += 1
      insert.run(session, ts, name, "json", text, text.length, tok)
    }

    // Tools bucket total, exactly as OpenCode computes it:
    // toolsLen = Σ chars + count + 1, then estimateTokens(..., 3.5).
    const toolsLen = toolCount === 0 ? 0 : toolChars + toolCount + 1
    const toolsTotal = estimateTokens(toolsLen, 3.5)
    const grand = systemTotal + toolsTotal

    insert.run(session, ts, "SYSTEM_TOTAL", "sum", "", 0, systemTotal)
    insert.run(session, ts, "TOOLS_TOTAL", "sum", "", toolsLen, toolsTotal)
    insert.run(session, ts, "TOTAL", "sum", "", 0, grand)

    log(
      `promptlog: ts=${ts} system=${systemTotal} tools=${toolsTotal} (${toolCount} tools, toolsLen=${toolsLen}) grand=${grand}`,
    )
  } catch (e: any) {
    log(`promptlog: ERROR ${e?.message ?? e}`)
  }
}

// In-process wire capture. Registers the `http.request` hook and, when the
// debug marker exists, records the EXACT outbound body OpenCode sends to the
// provider (same rows as the proxy, same token math). No external proxy needed.
// The DB folder is created automatically by open().
export function wireCapture(ctx: any) {
  ctx.session.hook("http.request", async (event: any) => {
    if (!existsSync(marker)) return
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
      const d = open(root)
      const insert = d.query(
        `INSERT INTO parts (session, ts, tool, part, text, chars, tokens) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      const body = await event.request.clone().text()
      const j = JSON.parse(body)
      const session = `wire:${event.sessionID ?? "?"}`
      const ts = new Date().toISOString()

      // System pieces: round(chars / 4.0).
      let systemTotal = 0
      ;(j.messages ?? []).forEach((m: any, i: number) => {
        if (m?.role !== "system") return
        const t = typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")
        const tok = estimateTokens(t.length, 4.0)
        systemTotal += tok
        insert.run(session, ts, "system", String(i), t, t.length, tok)
      })

      // Tool pieces: serialize each wire tool, round(chars / 3.5).
      const tools = j.tools ?? []
      let toolChars = 0
      for (const tool of tools) {
        const s = JSON.stringify(tool)
        const name = tool?.name ?? tool?.function?.name ?? "?"
        const tok = estimateTokens(s.length, 3.5)
        toolChars += s.length
        insert.run(session, ts, name, "json", s, s.length, tok)
      }
      const toolsLen = tools.length === 0 ? 0 : toolChars + tools.length + 1
      const toolsTotal = estimateTokens(toolsLen, 3.5)
      const grand = systemTotal + toolsTotal

      insert.run(session, ts, "SYSTEM_TOTAL", "sum", "", 0, systemTotal)
      insert.run(session, ts, "TOOLS_TOTAL", "sum", "", toolsLen, toolsTotal)
      insert.run(session, ts, "TOTAL", "sum", "", 0, grand)

      // Full body, headers, and messages for troubleshooting.
      insert.run(session, ts, "BODY", "json", body, body.length, 0)
      const headers: Record<string, string> = {}
      try { event.request.headers.forEach((v: string, k: string) => (headers[k] = v)) } catch {}
      insert.run(session, ts, "HEADERS", "json", JSON.stringify(headers), 0, 0)
      insert.run(session, ts, "MESSAGES", "json", JSON.stringify(j.messages ?? []), 0, 0)

      log(`wire: session=${session} system=${systemTotal} tools=${toolsTotal} (${tools.length}) grand=${grand}`)
    } catch (e: any) {
      log(`wire: ERROR ${e?.message ?? e}`)
    }
  })
}
