// Read-only checks used by auto mode (automode.ts) to let safe calls through
// without an LLM judge. The permission hook (automode.ts) asks: is this action
// + resource list read-only enough to skip the judge? Anything doubtful goes to
// the judge.

// Read-only tool actions that need no further checks.
const SAFE_ACTIONS = new Set(["read", "glob", "grep", "websearch", "webfetch", "skill"])

// Single commands that only read. Two-word commands (git, docker, ssh) are checked separately below.
const SAFE_COMMANDS = new Set([
  "ls", "cat", "head", "tail", "wc", "find", "grep", "rg", "sort", "uniq", "diff",
  "pwd", "echo", "whoami", "uname", "date", "du", "df", "file", "which", "type",
  "tree", "stat", "env", "printenv", "basename", "dirname", "realpath", "sleep",
])

const GIT_SUBS = new Set([
  "status", "diff", "show", "ls-files", "blame", "describe", "check-ignore",
  "log", "rev-list", "remote", "branch",
])
const GIT_BRANCH_READ_FLAGS = new Set([
  "-v", "--verbose", "-a", "--all", "-r", "--remotes", "--list", "--show-current",
  "--contains", "--no-contains", "--merged", "--no-merged", "--sort", "--format",
  "--color", "--no-color", "--column", "--no-column",
])
const GIT_GLOBAL_FLAGS = new Set([
  "-p", "-P", "--paginate", "--no-pager", "--no-replace-objects",
  "--no-optional-locks", "--no-advice", "--no-lazy-fetch",
])
const DOCKER_SUBS = new Set(["ps", "logs", "inspect", "images", "version", "top", "port"])
const COMPOSE_SUBS = new Set(["ps", "logs", "config", "images", "top", "port", "version"])
const NPM_SUBS = new Set(["ls", "list", "view", "outdated", "ping", "help"])
// First words of a database query that only read. Writes and SQL side effects
// are rejected separately, including writes hidden inside WITH or EXPLAIN.
const SQL_STARTS = /^(select|with|explain|show)\b/i
const SQL_WRITE = /\b(insert|update|delete|drop|alter|create|truncate|replace|merge|upsert|attach|detach|vacuum|reindex|analyze|pragma|grant|revoke|nextval|setval|load_extension)\b/i
const SQLITE_DOTS = new Set([".tables", ".schema", ".headers"])

// SSH options are parsed strictly. These can run code, tunnel traffic, or
// change the connection; attached values such as -oProxyCommand are included.
const SSH_UNSAFE_FLAGS = new Set(["o", "J", "L", "R", "D", "W", "F", "E"])
const SSH_SAFE_VALUE_FLAGS = new Set(["B", "b", "c", "i", "p"])
const SSH_SAFE_BOOLEAN_FLAGS = new Set(["4", "6", "A", "a", "C", "N", "n", "q", "T", "t", "v", "x", "X", "Y"])

// Characters that mean the string is more than one simple command, or hides a substitution.
const UNSAFE_CHARS = /[$`;&|<>\n\r]/

// Splits one command into words, keeping quoted parts together.
function words(command: string): string[] | undefined {
  const out: string[] = []
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g
  let match: RegExpExecArray | null
  while ((match = re.exec(command))) out.push(match[1] ?? match[2] ?? match[3])
  return out.length ? out : undefined
}

// Single-quoted text is literal. Double-quoted text is left in place because
// $ and backticks still execute there. Backslashes make the simple tokenizer
// ambiguous, so reject them rather than guessing what the shell will do.
function unquoted(command: string): string {
  return command.replace(/'[^']*'/g, " ")
}

// Redirects to /dev/null only discard output; other targets write files.
const DEVNULL = /(?:\d*>&?\s*|&>\s*)\/dev\/null\b/g

function unsafeShell(command: string): boolean {
  return command.includes("\\") || UNSAFE_CHARS.test(unquoted(command).replace(DEVNULL, ""))
}

// Match both separate and attached option values (for example -o out and
// -oout). Long options also accept the conventional --flag=value form.
function hasFlag(args: readonly string[], flags: readonly string[]): boolean {
  return args.some((arg) =>
    flags.some((flag) =>
      arg === flag || arg.startsWith(flag + "=") || (!flag.startsWith("--") && arg.startsWith(flag)),
    ),
  )
}

// Skip leading `git -C <path>` pairs only while checking the command.
// The original command is executed unchanged.
function gitArgs(args: string[]): string[] | undefined {
  const out: string[] = []
  let i = 0
  while (i < args.length) {
    const arg = args[i]
    if (arg === "-C") {
      if (i + 1 >= args.length || args[i + 1].startsWith("-")) return undefined
      i += 2 // skip the path only for this safety check
      continue
    }
    if (arg.startsWith("-")) {
      // Other options may take a separate value; reject them rather than
      // mistaking that value for the Git subcommand.
      if (!GIT_GLOBAL_FLAGS.has(arg)) return undefined
      out.push(arg)
      i++
      continue
    }
    out.push(...args.slice(i))
    break
  }
  return out
}

function safeGit(args: string[]): boolean {
  const parsed = gitArgs(args)
  if (!parsed) return false
  const index = parsed.findIndex((arg) => !arg.startsWith("-"))
  if (index < 0) return false
  const sub = parsed[index]
  if (!GIT_SUBS.has(sub)) return false
  const tail = parsed.slice(index + 1)
  if (hasFlag(parsed, ["--output", "--ext-diff", "--textconv"])) return false
  if (sub === "branch") return tail.every((arg) => GIT_BRANCH_READ_FLAGS.has(arg))
  if (sub === "remote") return tail.every((arg) => arg === "-v" || arg === "--verbose")
  return true
}

// Checks one simple command (already split by the scanner from compounds).
function safeCommand(command: string): boolean {
  if (unsafeShell(command)) return false
  const parts = words(command)
  if (!parts) return false
  const [name, ...rest] = parts

  // env runs whatever follows: check that command instead.
  if (name === "env") {
    const rest2 = rest.filter((r) => !r.includes("="))
    return rest2.length > 0 && safeCommand(rest2.join(" "))
  }

  // These read-only tools can also run code or write files with certain flags.
  const DANGEROUS_FLAGS: Record<string, string[]> = {
    find: ["-exec", "-execdir", "-ok", "-delete", "-fprint", "-fprintf", "-fls"],
    rg: ["--pre", "--hostname-bin"],
    sort: ["-o", "--output"],
    grep: ["--exclude-from"], // reads any file: keep it simple and refuse
  }
  if (DANGEROUS_FLAGS[name]) {
    if (hasFlag(rest, DANGEROUS_FLAGS[name])) return false
    if (name === "grep") return true
    return true
  }

  if (SAFE_COMMANDS.has(name)) return true

  if (name === "git") return safeGit(rest)

  if (name === "docker") {
    // Global options often take a value. Reject them instead of mistaking that
    // value for the real subcommand (docker --host ps run ...).
    if (rest[0]?.startsWith("-")) return false
    const [sub, ...tail] = rest
    if (sub === "compose") {
      const [composeSub, ...composeTail] = tail
      if (!composeSub || composeSub.startsWith("-") || !COMPOSE_SUBS.has(composeSub)) return false
      if (composeSub === "config" && hasFlag(composeTail, ["-o", "--output"])) return false
      return true
    }
    return sub !== undefined && DOCKER_SUBS.has(sub)
  }

  if (name === "npm") {
    // Do not skip global options and their values while looking for a subcommand.
    const sub = rest[0]
    return sub !== undefined && !sub.startsWith("-") && NPM_SUBS.has(sub)
  }

  // node only with plain info flags; node <script> or -e runs code.
  if (name === "node") return rest.length > 0 && rest.every((r) => ["-v", "--version", "--help"].includes(r))

  // Database options can write output or execute shell commands, so parse them
  // explicitly instead of looking only at quoted SQL text.
  if (name === "psql" || name === "sqlite3") return safeQueries(name, rest)

  // ssh [flags] host <cmd>: the remote command must itself be safe; a bare ssh is a shell.
  if (name === "ssh") return safeSsh(rest)

  return false
}

function safeQuery(text: string): boolean {
  const body = text.trim().replace(/;+$/, "").trim()
  if (!body || body.includes(";")) return false // only one statement
  if (SQLITE_DOTS.has(body.toLowerCase())) return true
  if (!SQL_STARTS.test(body) || SQL_WRITE.test(body)) return false
  if (/^explain\b/i.test(body) && /\banalyze\b/i.test(body)) return false
  return true
}

function safeQueries(name: "psql" | "sqlite3", args: string[]): boolean {
  if (name === "psql") {
    const queries: string[] = []
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]
      if (arg === "-c" || arg === "--command") {
        if (i + 1 >= args.length) return false
        queries.push(args[++i])
      } else if (!["-X", "--no-psqlrc", "-q", "--quiet"].includes(arg)) {
        return false // includes -o, --output, -f, and every unknown option
      }
    }
    return queries.length > 0 && queries.every(safeQuery)
  }

  // Keep SQLite options out of the allowlist. The first non-option is the
  // database; any remaining arguments must be read-only SQL or dot commands.
  if (args.some((arg) => arg.startsWith("-"))) return false
  const queries = args.length > 1 ? args.slice(1) : args
  return queries.length > 0 && queries.every(safeQuery)
}

function safeSsh(args: string[]): boolean {
  const rest: string[] = []
  let options = true
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (options && arg === "--") {
      options = false
      continue
    }
    if (options && arg.startsWith("-") && arg !== "-") {
      const body = arg.slice(1)
      const flag = body[0]
      if (!flag || SSH_UNSAFE_FLAGS.has(flag)) return false
      if (SSH_SAFE_VALUE_FLAGS.has(flag)) {
        if (body.length === 1) {
          if (i + 1 >= args.length) return false
          i++ // the value belongs to this option
        }
        continue // attached values such as -i/key and -p22 are also accepted
      }
      // Only clusters of known boolean flags are accepted (for example -vvv).
      if (![...body].every((char) => SSH_SAFE_BOOLEAN_FLAGS.has(char))) return false
      continue
    }
    rest.push(arg)
    if (rest.length === 1) options = false // the host ends local option parsing
  }
  // rest[0] is the host; the rest is the remote command, checked like a local one.
  if (rest.length < 2) return false
  return safeCommand(rest.slice(1).join(" "))
}

// Commands that change running state but do not delete or overwrite files.
// They are not auto-allowed and not judged: they go to the user's ask loop.
const STATEFUL_COMMANDS = new Set([
  "kill", "pkill", "killall",
  "chmod", "chown", "chgrp",
  "curl", "wget",
  "launchctl", "systemctl",
  "npm", "pip", "brew",
])
const STATEFUL_DOCKER_SUBS = new Set(["start", "stop", "restart", "run", "exec"])

// One simple command is stateful if it changes state without touching files.
function statefulCommand(command: string): boolean {
  if (unsafeShell(command)) return false
  const parts = words(command)
  if (!parts) return false
  const [name, ...rest] = parts
  if (STATEFUL_COMMANDS.has(name)) return true
  if (name === "git") {
    const args = gitArgs(rest)
    if (!args) return true
    const sub = args.find((arg) => !arg.startsWith("-"))
    if (sub === undefined) return false
    return !safeGit(args)
  }
  if (name === "docker") {
    const sub = rest.find((r) => !r.startsWith("-"))
    return sub !== undefined && STATEFUL_DOCKER_SUBS.has(sub)
  }
  return false
}

// Is this permission event safe to allow? `action` and `resources` come from the hook event.
export function isSafeToolCall(action: string, resources: readonly string[]): boolean {
  if (SAFE_ACTIONS.has(action)) return true
  if (action !== "shell") return false
  // The scanner splits compound commands into several resources: every part must be safe.
  return resources.length > 0 && resources.every(safeCommand)
}

// Is this permission event a stateful command? It must go to the ask loop, not the judge.
export function isStatefulToolCall(action: string, resources: readonly string[]): boolean {
  if (action !== "shell") return false
  return resources.length > 0 && resources.every(statefulCommand)
}
