// The plugin's single log function. Lines are appended to `debug.log`
// next to the plugin's folder, but only for agents with `debug: info` or
// `debug: wire`. The set of debug agents is updated whenever agent
// settings are read (server and TUI halves).
import path from "node:path"
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

export const folder = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const file = path.join(folder, "debug.log")
const MAX_BYTES = 500_000 // cheap size check per line; on pass, rewrite with the last KEEP_LINES
const KEEP_LINES = 2000
const MAX_LINE = 2_000 // truncate long lines (e.g. full request bodies) so the log stays small

// Agents with `debug: info` or `debug: wire`; updated by setDebug whenever their settings are read.
const debugAgents = new Set<string>()

export function setDebug(agent: string, level: string) {
  if (level === "info" || level === "wire" || level === "on") debugAgents.add(agent)
  else debugAgents.delete(agent)
}

export function log(line: string, agent?: string) {
  if (!agent || !debugAgents.has(agent)) return
  try {
    if (existsSync(file) && statSync(file).size > MAX_BYTES) {
      const lines = readFileSync(file, "utf8").split("\n")
      writeFileSync(file, lines.slice(-KEEP_LINES).join("\n"))
    }
    const text = line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)}… [truncated]` : line
    appendFileSync(file, `${new Date().toISOString()} ${text}\n`)
  } catch {}
}