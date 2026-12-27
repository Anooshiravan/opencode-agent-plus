import { readdir, readFile, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"

// Shared by the server half (index.ts) and the TUI half (tui.tsx).
// Same rule as opencode: OPENCODE_CONFIG_DIR, else $XDG_CONFIG_HOME/opencode, else ~/.config/opencode (also on Windows).
const GLOBAL_DIR =
  process.env.OPENCODE_CONFIG_DIR ||
  path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), ".config"), "opencode")
export const BODY = [
  "reasoning_effort",
  "thinking_token_budget",
  "temperature",
  "max_completion_tokens",
  "reasoning_budget_tokens",
]
export const TEMPLATE_KWARGS = ["enable_thinking"]
// The frontmatter key for the thinking token budget, and the request-body names
// servers use for it. The probe finds which ones the server accepts; the set value
// is then sent under every accepted name.
export const THINKING_BUDGET_KEY = "thinking_token_budget"
export const THINKING_BUDGET_NAMES = [
  { key: "reasoning_budget_tokens", build: (n: number) => ({ reasoning_budget_tokens: n }) },
  { key: "thinking_budget_tokens", build: (n: number) => ({ thinking_budget_tokens: n }) },
  { key: "thinking_token_budget", build: (n: number) => ({ thinking_token_budget: n }) },
  { key: "thinking_budget", build: (n: number) => ({ thinking_budget: n }) },
]
// Body pieces that mean "thinking off", per engine dialect (verified):
// - chat_template_kwargs.enable_thinking: vLLM/SGLang/llama.cpp, Qwen3 family
//   (https://docs.sglang.io, llama.cpp PR #13196)
// - chat_template_kwargs.thinking: DeepSeek-V3.1 hybrid (SGLang docs)
// - enable_thinking top-level: Alibaba Cloud Model Studio (extra_body)
export const THINKING_OFF_NAMES = [
  { key: "chat_template_kwargs.enable_thinking", build: () => ({ chat_template_kwargs: { enable_thinking: false } }) },
  { key: "chat_template_kwargs.thinking", build: () => ({ chat_template_kwargs: { thinking: false } }) },
  { key: "enable_thinking", build: () => ({ enable_thinking: false }) },
]

const WHOLE_NUMBERS = ["max_completion_tokens", "reasoning_budget_tokens", "thinking_token_budget"]
// Safe value ranges for the sampling settings.
const RANGES: Record<string, [number, number]> = {
  temperature: [0, 1],
  max_completion_tokens: [1024, 32768],
  reasoning_budget_tokens: [1024, 8192],
  thinking_token_budget: [1, 32768],
}
// Settings sent as text, with the values they accept.
const CHOICES: Record<string, string[]> = {
  reasoning_effort: ["low", "medium", "high", "xhigh"],
  debug: ["off", "info", "wire"],
}
const OPENCODE_KEYS = [
  "description",
  "mode",
  "model",
  "system",
  "permissions",
  "steps",
  "hidden",
  "color",
  "disabled",
  "request",
]
const KNOWN = new Set([...OPENCODE_KEYS, "reminder", "greenlight", "greenlight_words", "automode", "planning", "pondering", "tag_filter", "clockwork", "verifier", "verifier_every", "verifier_max_nags", "shrink_tools", "setting_panel", "max_tool_repeat", "adaptive_thinking", "debug", ...BODY, ...TEMPLATE_KWARGS])

export const read = (file: string) => readFile(file, "utf8").catch(() => "")

// Agent folders in lookup order: the project's .opencode first, then the global folder; `agent` or `agents`.
function agentFolders(directory: string) {
  return [path.join(directory, ".opencode"), GLOBAL_DIR].flatMap((base) =>
    ["agent", "agents"].map((folder) => path.join(base, folder)),
  )
}

// Finds the agent's .md file.
export async function agentFile(directory: string, agent: string) {
  for (const folder of agentFolders(directory)) {
    const file = path.join(folder, `${agent}.md`)
    const text = await read(file)
    if (text) return { file, text }
  }
  return { file: "", text: "" }
}

// Lists every agent .md file, including subfolders (`team/reviewer.md` is agent `team/reviewer`).
export async function allAgentFiles(directory: string) {
  const files: string[] = []
  for (const folder of agentFolders(directory)) {
    const names = await readdir(folder, { recursive: true }).catch(() => [] as string[])
    files.push(...names.filter((n) => n.endsWith(".md")).map((n) => path.join(folder, n)))
  }
  return files
}

// Reads top-level `key: value` pairs as strings; `|` blocks are supported.
export function frontmatter(text: string): Record<string, string> {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (!match) return {}
  const lines = match[1].split(/\r?\n/)
  const result: Record<string, string> = {}
  for (let i = 0; i < lines.length; i++) {
    const key = lines[i].match(/^([\w-]+):\s*(.*)$/)
    if (!key) continue
    const value = key[2].trim()
    if (!value.startsWith("|")) {
      result[key[1]] = value.replace(/^(["'])(.*)\1$/, "$2")
      continue
    }
    const block: string[] = []
    while (i + 1 < lines.length && (!lines[i + 1].trim() || /^\s/.test(lines[i + 1]))) block.push(lines[++i])
    const indent = Math.min(...block.filter((l) => l.trim()).map((l) => l.match(/^\s*/)![0].length))
    result[key[1]] = block.map((l) => l.slice(indent)).join("\n").trim()
  }
  return result
}

// Rewrites one top-level `key: value` in the frontmatter, adding it when missing.
// A previous `|` block value is replaced by the new single line.
// The menu order of agent-plus settings; setFrontmatter keeps these keys
// first in the frontmatter, in this order. Other keys keep their order below.
const SETTING_ORDER = [
  "reminder",
  "automode",
  "clockwork",
  "verifier",
  "verifier_every",
  "verifier_max_nags",
  "pondering",
  "tag_filter",
  "shrink_tools",
  "greenlight",
  "greenlight_words",
  "adaptive_thinking",
  "reasoning_effort",
  "thinking_token_budget",
  "temperature",
  "setting_panel",
  "debug",
]

// Groups top-level key lines (with their block continuations) and returns
// them with the SETTING_ORDER keys first, in order, then the rest as-is.
function reorder(lines: string[]) {
  const entries: { key: string; lines: string[] }[] = []
  for (const l of lines) {
    const m = l.match(/^(\w[\w-]*):/)
    if (m) entries.push({ key: m[1], lines: [l] })
    else if (entries.length) entries[entries.length - 1].lines.push(l)
  }
  const known = SETTING_ORDER.filter((k) => entries.some((e) => e.key === k)).flatMap((k) => entries.filter((e) => e.key === k).flatMap((e) => e.lines))
  const rest = entries.filter((e) => !SETTING_ORDER.includes(e.key)).flatMap((e) => e.lines)
  return [...known, ...rest]
}

export function setFrontmatter(text: string, key: string, value: string) {
  const safe = /^[\w ./:,[\]{}-]*$/
  const quote = safe.test(value) ? value : !value.includes("'") ? `'${value}'` : JSON.stringify(value)
  const line = `${key}: ${quote}`
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (!match) return `---\n${line}\n---\n${text}`
  const lines = match[1].split(/\r?\n/)
  const i = lines.findIndex((l) => new RegExp(`^${key}:`).test(l))
  if (i < 0) lines.push(line)
  else {
    const block = /\|\s*$/.test(lines[i])
    lines[i] = line
    if (block) while (i + 1 < lines.length && (!lines[i + 1].trim() || /^\s/.test(lines[i + 1]))) lines.splice(i + 1, 1)
  }
  return `---\n${reorder(lines).join("\n")}\n---${text.slice(match[0].length)}`
}

// Removes one top-level key from the frontmatter (including a `|` block value).
export function removeFrontmatter(text: string, key: string) {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (!match) return text
  const lines = match[1].split(/\r?\n/)
  const i = lines.findIndex((l) => new RegExp(`^${key}:`).test(l))
  if (i < 0) return text
  const block = /\|\s*$/.test(lines[i])
  lines.splice(i, 1)
  if (block) while (i < lines.length && (!lines[i].trim() || /^\s/.test(lines[i]))) lines.splice(i, 1)
  return `---\n${lines.join("\n")}\n---${text.slice(match[0].length)}`
}

// Sets one agent-plus setting in the agent's .md file; false when the file is not found.
export async function writeAgentSetting(directory: string, agent: string, key: string, value: string) {
  const { file, text } = await agentFile(directory, agent)
  if (!file) return false
  await writeFile(file, setFrontmatter(text, key, value), "utf8")
  return true
}

// Removes one agent-plus setting from the agent's .md file.
export async function removeAgentSetting(directory: string, agent: string, key: string) {
  const { file, text } = await agentFile(directory, agent)
  if (!file) return false
  await writeFile(file, removeFrontmatter(text, key), "utf8")
  return true
}

// Number of single-letter edits to turn `a` into `b`.
function distance(a: string, b: string) {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const next = [i]
    for (let j = 1; j <= b.length; j++)
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    row = next
  }
  return row[b.length]
}

// Unknown keys that look like a misspelled known key, as "wrong → right".
// Other unknown keys are left alone: they may belong to another plugin.
function misspelledKeys(keys: Record<string, string>) {
  return Object.keys(keys).flatMap((key) => {
    if (KNOWN.has(key)) return []
    const match = [...KNOWN].find((known) => {
      const d = distance(key, known)
      return d <= 2 && d < known.length / 3
    })
    return match ? [`${key} → ${match}`] : []
  })
}

// Converts a request setting to its JSON value, or gives an error text when the value is wrong.
export function requestValue(key: string, value: string): { value: number | boolean | string } | { error: string } {
  if (TEMPLATE_KWARGS.includes(key)) {
    if (value === "true" || value === "false") return { value: value === "true" }
    return { error: `${key}: must be true or false` }
  }
  if (key in CHOICES) {
    if (CHOICES[key].includes(value)) return { value }
    return { error: `${key}: must be one of ${CHOICES[key].join(", ")}` }
  }
  const number = Number(value)
  if (value === "" || Number.isNaN(number)) return { error: `${key}: must be a number` }
  if (WHOLE_NUMBERS.includes(key) && !Number.isInteger(number)) return { error: `${key}: must be a whole number` }
  const range = RANGES[key]
  if (range && (number < range[0] || number > range[1])) return { error: `${key}: must be between ${range[0]} and ${range[1]}` }
  return { value: number }
}

// Everything wrong in an agent file: misspelled keys and wrong values.
export async function problems(keys: Record<string, string>) {
  const ON_OFF = ["greenlight", "automode", "planning", "pondering", "tag_filter", "clockwork", "shrink_tools", "setting_panel", "adaptive_thinking"]
  const flags = ON_OFF.flatMap((k) => (keys[k] && !["on", "off"].includes(keys[k]) ? [`${k}: must be on or off`] : []))
  const choices = Object.keys(CHOICES).flatMap((k) =>
    keys[k] && !CHOICES[k].includes(keys[k]) ? [`${k}: must be one of ${CHOICES[k].join(", ")}`] : [],
  )
  const toolRepeat =
    keys.max_tool_repeat && !/^\d+$/.test(keys.max_tool_repeat) ? ["max_tool_repeat: must be a whole number"] : []
  const maxNags =
    keys.verifier_max_nags && !/^\d+$/.test(keys.verifier_max_nags) ? ["verifier_max_nags: must be a whole number"] : []
  const wrong = [...BODY, ...TEMPLATE_KWARGS]
    .filter((k) => k in keys)
    .flatMap((k) => {
      const result = requestValue(k, keys[k])
      return "error" in result ? [result.error] : []
    })
  return [...misspelledKeys(keys), ...wrong, ...flags, ...choices, ...toolRepeat, ...maxNags]
}
