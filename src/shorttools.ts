// Owns the `shrink_tools` setting: when on, replaces the descriptions
// of the listed tools with shorter hardcoded ones. Off unless the key is "on".
// Replacements are byte-stable (same output every request), so the provider
// prompt cache is rebuilt once and then keeps hitting.
import { log } from "./log"

// Short descriptions, keyed by tool name. Tools not listed keep their original.
const SHORT: Record<string, string> = {
  shell: "Execute a shell command and return its output. Run one command per call; do not chain with ; or &&. Use background for long-running commands.",
  edit: "Replace exact text in a file. oldString must match uniquely unless replaceAll is true. Preserve indentation; omit line-number prefixes. Read the file first and copy the exact text; never guess oldString.",
  write: "Write a file, overwriting if it exists. Creates missing parent directories. Use edit for partial changes.",
  read: "Read a file or directory. Lines are prefixed with line numbers. Use offset and limit for large files.",
  glob: 'Find files by glob pattern, e.g. "**/*.ts".',
  grep: "Search file contents by regex or literal text. Returns file paths, line numbers, and previews.",
  webfetch: "Fetch content from a URL as text, markdown, or HTML. Read-only.",
  websearch: "Search the web for current information beyond the knowledge cutoff.",
}

// Swap in the short descriptions for the tools listed above.
export async function shortToolsDescription(event: any, opts: { settings: (agent: string) => Promise<{ keys: Record<string, string> }> }) {
  const { keys } = await opts.settings(event.agent)
  if (keys.shrink_tools !== "on") return
  for (const [name, description] of Object.entries(SHORT)) {
    const tool = event.tools[name]
    if (!tool) {
      log(`shrink_tools: tool not sent to model, key does nothing: ${name}`)
      continue
    }
    tool.description = description
  }
}
