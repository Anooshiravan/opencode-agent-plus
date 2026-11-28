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
    const write = (result: { model: string; levels?: string[]; note?: string }) => {
      try {
        writeFileSync(statusFile, JSON.stringify({ ...result, at: Date.now() }))
      } catch {}
    }
    if (probed.has(model)) {
      write({ model, levels: probed.get(model)! })
      return
    }
    const endpoint = endpoints.get(model) ?? endpoints.get(model.slice(model.lastIndexOf("/") + 1))
    if (!endpoint) {
      log(`probe: no endpoint for ${model}; have [${[...endpoints.keys()].join(", ")}]`)
      write({ model, note: "no request to this model yet — send one message first" })
      return
    }
    log(`probe: start model=${model} url=${endpoint.url}`)
    const levels = await probeEndpoint(endpoint, model).catch((e) => {
      log(`probe: probe threw ${String(e?.stack ?? e)}`)
      return null
    })
    if (levels) probed.set(model, levels) // cache successes only, so a failure retries next time
    log(`probe: done model=${model} levels=${levels ? levels.join(",") : "null"}`)
    if (levels) write({ model, levels })
    else write({ model, note: "probe failed" })
  }
  watchFile(requestFile, { interval: 200 }, () => void onRequest())
  return () => unwatchFile(requestFile, onRequest)
}
