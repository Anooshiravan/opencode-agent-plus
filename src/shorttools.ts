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
  agentsview_search_content: "Search recorded session text (thinking, tool input/output). Use mode hybrid for meaning, regex/terms for exact text. Set session_id to list one session's messages.",
  agentsview_search_sessions: "Search all sessions by keyword. Returns snippets + match_ordinal for get_messages.",
  subagent: "Spawn a child agent session to run a task in the background. Returns a sessionID immediately; results arrive as a background-result message. Include full context in prompt (child starts fresh). Pass sessionID to continue. Available subagents: explore (fast codebase search).",
}

// Short parameter descriptions, keyed by tool name then parameter name.
const SHORT_PARAMS: Record<string, Record<string, string>> = {
  shell: {
    command: "Command to run",
    workdir: "Working directory for the command",
    timeout: "Timeout in ms (default 120000)",
    background: "Run in background; you'll be notified on completion",
  },
  edit: {
    path: "File to edit",
    oldString: "Exact text to find",
    newString: "Replacement text",
    replaceAll: "Replace all occurrences (default false)",
  },
  write: { path: "File path", content: "File content" },
  read: {
    path: "File or directory",
    offset: "Start line (1-based)",
    limit: "Max lines (capped 2000)",
  },
  glob: {
    pattern: "Glob pattern",
    path: "Directory to search",
    hidden: "Include hidden (default false)",
    limit: "Max results (default 100)",
  },
  grep: {
    pattern: "Regex or literal to match",
    path: "File or directory to search",
    include: "Glob to filter files",
    literal: "Exact text match (default false)",
    caseSensitive: "Case sensitive (default true)",
    limit: "Max lines (default 100)",
  },
  webfetch: {
    url: "URL to fetch",
    format: "Return format (default markdown)",
    timeout: "Timeout in seconds (max 120)",
  },
  websearch: { query: "Query" },
  agentsview_search_content: {
    pattern: "Query or regex. Required unless concepts or session_id set.",
    mode: "substring, regex, terms, semantic, or hybrid.",
    concepts: "2-5 semantic ideas, all must match.",
    session_id: "List one session's messages.",
    scope: "top, all, or subordinate.",
    limit: "Max matches (default 10).",
    cursor: "Pagination cursor.",
    context: "Surrounding messages per match (max 10).",
    date_from: "Only sessions on/after this date (YYYY-MM-DD).",
    date_to: "Only sessions on/before this date (YYYY-MM-DD).",
    project: "Restrict to one project.",
    agent: "Restrict to one agent.",
    git_branch: "Restrict to one branch.",
    include_one_shot: "Include one-shot sessions (default false).",
    include_automated: "Include automated sessions (default false).",
    include_active: "Include sessions active in the last 10 minutes.",
    exclude_system: "Drop system messages (default true).",
    current_session_id: "Exclude this session by ID.",
    activity_cutoff: "RFC3339 cutoff for the recent-activity heuristic.",
  },
  agentsview_search_sessions: {
    query: "Keywords (AND). Quote for exact phrase.",
    session_id: "Look up one session by ID.",
    project: "Restrict to one project.",
    date_from: "Only sessions on/after this date.",
    date_to: "Only sessions on/before this date.",
    sort: "relevance (default) or recency.",
    limit: "Max results (default 10, max 30).",
    cursor: "Pagination cursor.",
    include_active: "Include sessions active in the last 10 minutes.",
  },
  subagent: {
    agent: "Specialized agent type, e.g. explore.",
    description: "Short 3-5 word task label.",
    prompt: "The task for the subagent.",
    model: "Only if the user names a model. Format providerID/modelID[#variant]; look it up with the models tool.",
    sessionID: "Existing subagent ID to continue; omit for a new one.",
  },
}

// Swap in the short descriptions for the tools listed above.
export async function shortToolsDescription(event: any, opts: { settings: (agent: string) => Promise<{ keys: Record<string, string> }> }) {
  const { keys } = await opts.settings(event.agent)
  log(`shrink_tools: enter agent=${event.agent} on=${keys.shrink_tools} tools=${Object.keys(event.tools ?? {}).length}`, event.agent)
  if (keys.shrink_tools !== "on") return
  for (const [name, description] of Object.entries(SHORT)) {
    const tool = event.tools[name]
    if (!tool) {
      log(`shrink_tools: tool not sent to model, key does nothing: ${name}`, event.agent)
      continue
    }
    tool.description = description
    if (name === "shell") log(`shrink_tools: shell desc len=${tool.description.length} props=${JSON.stringify(Object.keys(tool.input?.properties ?? {}))} firstParamDesc=${JSON.stringify(tool.input?.properties?.command?.description ?? null)}`, event.agent)
    const shortParams = SHORT_PARAMS[name]
    const props = tool.input?.properties
    if (shortParams && props) {
      for (const [param, desc] of Object.entries(shortParams)) {
        if (props[param]) props[param].description = desc
      }
    }
  }
}
