// `reasoning_effort` format probe. The TUI writes `probe.request` next to this plugin's
// files ({ agent, model }); this module answers with `probe.status` listing the
// reasoning_effort values the model's server really supports: { model, levels } or { model, note }.
// llama.cpp answers exactly via GET /props (chat_template_caps.reasoning_effort_levels);
// other servers are probed with one tiny request per candidate value — an error naming
// reasoning_effort means the value is rejected. Servers that ignore unknown values cannot be
// detected; they report every candidate as supported.
// The plugin also loads in TUI processes, so several processes watch probe.request; the first
// one atomically renames the file (claim) and only it answers.
import path from "node:path"
import { watchFile, unwatchFile, readFileSync, writeFileSync, renameSync, existsSync, rmSync, readdirSync, statSync } from "node:fs"
import { THINKING_BUDGET_NAMES } from "./frontmatter"
import { folder, log } from "./log"

const requestFile = path.join(folder, "probe.request")
const statusFile = path.join(folder, "probe.status")
// Endpoints seen in model requests, persisted so probes work right after a server restart.
// Contains auth headers, like opencode's own config file.
const endpointsFile = path.join(folder, "probe.endpoints")
const CANDIDATES = ["low", "medium", "high", "xhigh"]

type Endpoint = { url: string; headers: Record<string, string> }
// Last seen endpoint per model id form, from the http.request hook (final URL and headers, auth included).
const endpoints = new Map<string, Endpoint>()
// Successful probes, so repeated opens are instant.
const probed = new Map<string, string[]>()
// Accepted thinking-budget request names per model, from the last probe.
const budgets = new Map<string, string[]>()

// The thinking-budget request names the server accepted, or undefined when unknown.
// In-memory only: the plugin keeps no state across restarts, so the probe runs fresh.
const bareModel = (m: string) => m.slice(m.lastIndexOf("/") + 1)

export function budgetNames(model: string): string[] | undefined {
  return budgets.get(model) ?? budgets.get(bareModel(model))
}

// The reasoning_effort levels the server accepted, or undefined when unknown.
export function supportedLevels(model: string): string[] | undefined {
  return probed.get(model) ?? probed.get(bareModel(model))
}

// Probe a model's accepted reasoning_effort levels using its captured endpoint.
// Called when adaptive_thinking or reasoning_effort needs the set but no probe result exists yet.
const probingLevels = new Map<string, Promise<string[]>>()
export function ensureLevelsProbe(model: string): Promise<string[]> {
  const key = bareModel(model)
  const cached = probed.get(model) ?? probed.get(key)
  if (cached) return Promise.resolve(cached)
  const running = probingLevels.get(key)
  if (running) return running
  const endpoint = endpoints.get(model) ?? endpoints.get(key)
  if (!endpoint) return Promise.resolve([])
  const p = probeEndpoint(endpoint, model)
    .then((levels) => {
      if (levels?.length) probed.set(model, levels)
      return levels ?? []
    })
    .catch(() => [] as string[])
    .finally(() => probingLevels.delete(key))
  probingLevels.set(key, p)
  return p
}

// Auto-probe a model's accepted budget names using the endpoint captured from its requests.
// Called when a budgeted request arrives with no probe result yet (e.g. right after a restart).
const probing = new Map<string, Promise<string[]>>()
export function ensureBudgetProbe(model: string): Promise<string[]> {
  const key = bareModel(model)
  const running = probing.get(key)
  if (running) return running
  const endpoint = endpoints.get(model) ?? endpoints.get(key)
  if (!endpoint) return Promise.resolve([])
  // Keep the in-flight entry until after it settles (the delete runs in a
  // later microtask), so callers that arrive during the probe share this one.
  const p = probeBudgets(endpoint, model)
    .then((names) => {
      if (names.length) budgets.set(model, names)
      return names
    })
    .catch(() => [] as string[])
    .finally(() => probing.delete(key))
  probing.set(key, p)
  return p
}

function modelKeys(ref: any): string[] {
  const modelID = String(ref?.modelID ?? ref?.id ?? (typeof ref === "string" ? ref : "") ?? "")
  return [modelID, ref?.providerID && modelID ? `${ref.providerID}/${modelID}` : ""].filter(Boolean)
}

async function probeEndpoint(endpoint: Endpoint, model: string): Promise<string[] | null> {
  const root = (() => {
    try {
      return new URL(endpoint.url).origin
    } catch {
      return undefined
    }
  })()
  if (root) {
    // llama.cpp: exact answer in one request.
    try {
      const res = await fetch(`${root}/props`, { signal: AbortSignal.timeout(3000) })
      log(`probe: /props -> HTTP ${res.status}`)
      if (res.ok) {
        const levels = (await res.json())?.chat_template_caps?.reasoning_effort_levels
        if (Array.isArray(levels) && levels.length) return CANDIDATES.filter((c) => levels.includes(c))
      }
    } catch (e) {
      log(`probe: /props error ${String(e)}`)
    }
  }
  // Fallback: one tiny request per candidate, in parallel; only an error naming reasoning_effort counts as a rejection.
  const modelID = model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : model
  const results = await Promise.all(
    CANDIDATES.map(async (level): Promise<string | null> => {
      try {
        const res = await fetch(endpoint.url, {
          method: "POST",
          headers: { "content-type": "application/json", ...endpoint.headers },
          body: JSON.stringify({ model: modelID, messages: [{ role: "user", content: "x" }], reasoning_effort: level, max_tokens: 1 }),
          signal: AbortSignal.timeout(8000),
        })
        if (res.ok) return level
        const text = await res.text().catch(() => "")
        log(`probe: ${level} -> HTTP ${res.status} ${text.slice(0, 200).replace(/\s+/g, " ")}`)
        return /reasoning/i.test(text) ? null : level // an error about something else proves nothing
      } catch (e) {
        log(`probe: ${level} fetch error ${String(e)}`)
        return level // connection trouble proves nothing
      }
    }),
  )
  const supported = CANDIDATES.filter((_, i) => results[i] !== null)
  return supported.length ? supported : null
}

// One real request per thinking-budget request name, plus a no-budget baseline.
// A name is accepted if the server clearly cuts thinking with it (under half
// the baseline), even if it overshoots the exact number.
const BUDGET_PROBE_TOKENS = 20
async function probeBudgets(endpoint: Endpoint, model: string): Promise<string[]> {
  const modelID = model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : model
  const ask = async (extra: Record<string, any>): Promise<number | null> => {
    try {
      const res = await fetch(endpoint.url, {
        method: "POST",
        headers: { "content-type": "application/json", ...endpoint.headers },
        body: JSON.stringify({
          model: modelID,
          messages: [{ role: "user", content: "What is 17*23? Think carefully." }],
          max_tokens: 400,
          ...extra,
        }),
        signal: AbortSignal.timeout(30000),
      })
      if (!res.ok) return null
      const j: any = await res.json().catch(() => null)
      const r = j?.usage?.completion_tokens_details?.reasoning_tokens
      return typeof r === "number" ? r : null
    } catch {
      return null
    }
  }
  // Baseline and all names run at once, so the probe takes one request's time.
  const [baseline, ...reasonings] = await Promise.all([
    ask({}),
    ...THINKING_BUDGET_NAMES.map((name) => ask(name.build(BUDGET_PROBE_TOKENS))),
  ])
  const base = baseline ?? 0
  return THINKING_BUDGET_NAMES.filter((name, i) => {
    const reasoning = reasonings[i]
    if (reasoning === null) {
      log(`probe: budget ${name.key} failed`)
      return false
    }
    if (reasoning <= BUDGET_PROBE_TOKENS * 2) return true
    log(`probe: budget ${name.key} ignored: reasoning_tokens=${reasoning}, budget=${BUDGET_PROBE_TOKENS}`)
    return false
  }).map((name) => name.key)
}

export async function probe(ctx: any) {
  // The final outbound request: URL and headers as opencode actually sends them (auth included).
  await ctx.session.hook("http.request", async (event: any) => {
    const url = event.request?.url
    if (!url || !url.includes("/chat/completions")) return
    const headers: Record<string, string> = {}
    try {
      event.request.headers.forEach((v: string, k: string) => (headers[k] = v))
    } catch {}
    const endpoint = { url: String(url), headers }
    for (const id of modelKeys(event.model)) endpoints.set(id, endpoint)
    try {
      writeFileSync(endpointsFile, JSON.stringify(Object.fromEntries(endpoints)))
    } catch {}
    // Log which budget options actually reach the server.
    try {
      const body = await event.request.clone().text()
      let summary = ""
      try {
        const j = JSON.parse(body)
        const parts: string[] = []
        if ("thinking_budget" in j) parts.push(`thinking_budget=${j.thinking_budget}`)
        if ("reasoning_effort" in j) parts.push(`reasoning_effort=${j.reasoning_effort}`)
        if (j.chat_template_kwargs) parts.push(`chat_template_kwargs=${JSON.stringify(j.chat_template_kwargs)}`)
        if (j.openaiCompatible) parts.push(`openaiCompatible=${JSON.stringify(j.openaiCompatible)}`)
        if (j.openai) parts.push(`openai=${JSON.stringify(j.openai)}`)
        summary = parts.join(" ") + ` | top-level keys=[${Object.keys(j).join(",")}]`
      } catch {
        summary = `unparseable body, len=${body.length}`
      }
      log(`probe: outbound body: ${summary}`)
    } catch (e) {
      log(`probe: outbound body unreadable ${String(e)}`)
    }
  })
  // Restore persisted endpoints (this process may not have seen a request for this model yet).
  try {
    for (const [id, e] of Object.entries(JSON.parse(readFileSync(endpointsFile, "utf8")))) {
      if (e && typeof (e as Endpoint).url === "string") endpoints.set(id, e as Endpoint)
    }
  } catch {}
  // Remove claim files left behind by a process that died mid-probe (older than 30 s).
  try {
    for (const f of readdirSync(folder)) {
      if (!f.startsWith("probe.request.claimed.")) continue
      const p = path.join(folder, f)
      try {
        if (Date.now() - statSync(p).mtimeMs > 30_000) rmSync(p)
      } catch {}
    }
  } catch {}
  const onRequest = async () => {
    // Claim the request: only the process that renames the file answers.
    const claim = `${requestFile}.claimed.${process.pid}`
    try {
      renameSync(requestFile, claim)
    } catch {
      return
    }
    let body: { agent?: string; model?: string }
    try {
      body = JSON.parse(readFileSync(claim, "utf8"))
    } catch {
      return
    } finally {
      try {
        if (existsSync(claim)) rmSync(claim)
      } catch {}
    }
    if (!body?.model) return
    const model = String(body.model)
    const write = (result: { model: string; levels?: string[]; budgets?: string[]; note?: string }) => {
      try {
        writeFileSync(statusFile, JSON.stringify({ ...result, at: Date.now() }))
      } catch {}
    }
    if (probed.has(model) && budgets.has(model)) {
      write({ model, levels: probed.get(model)!, budgets: budgets.get(model)! })
      return
    }
    const endpoint = endpoints.get(model) ?? endpoints.get(model.slice(model.lastIndexOf("/") + 1))
    if (!endpoint) {
      log(`probe: no endpoint for ${model}; have [${[...endpoints.keys()].join(", ")}]`)
      write({ model, note: "no request to this model yet — send one message first" })
      return
    }
    log(`probe: start model=${model} url=${endpoint.url}`)
    const [levels, acceptedBudgets] = await Promise.all([
      probeEndpoint(endpoint, model).catch((e) => {
        log(`probe: probe threw ${String(e?.stack ?? e)}`)
        return null
      }),
      probeBudgets(endpoint, model).catch((e) => {
        log(`probe: budget probe threw ${String(e?.stack ?? e)}`)
        return [] as string[]
      }),
    ])
    if (levels) probed.set(model, levels) // cache successes only, so a failure retries next time
    if (acceptedBudgets.length) budgets.set(model, acceptedBudgets)
    log(`probe: done model=${model} levels=${levels ? levels.join(",") : "null"} budgets=${acceptedBudgets.join(",")}`)
    if (levels || acceptedBudgets.length) write({ model, ...(levels ? { levels } : {}), budgets: acceptedBudgets })
    else write({ model, note: "probe failed" })
  }
  watchFile(requestFile, { interval: 200 }, () => void onRequest())
  return () => unwatchFile(requestFile, onRequest)
}
