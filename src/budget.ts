import path from "node:path"
import { THINKING_BUDGET_NAMES } from "./frontmatter"
import { folder, log } from "./log"

export const endpointsFile = path.join(folder, "probe.endpoints")

export type Endpoint = { url: string; headers: Record<string, string> }

// Endpoints seen in model requests, persisted so probes work after a restart.
// This file can contain auth headers; never print it.
export const endpoints = new Map<string, Endpoint>()
export const budgets = new Map<string, string[]>()

export const bareModel = (model: string) => model.slice(model.lastIndexOf("/") + 1)

export function modelKeys(ref: any): string[] {
  const modelID = String(ref?.modelID ?? ref?.id ?? (typeof ref === "string" ? ref : "") ?? "")
  return [modelID, ref?.providerID && modelID ? `${ref.providerID}/${modelID}` : ""].filter(Boolean)
}

export function budgetNames(model: string): string[] | undefined {
  return budgets.get(model) ?? budgets.get(bareModel(model))
}

const probing = new Map<string, Promise<string[]>>()

export async function ensureBudgetProbe(model: string, agent?: string): Promise<string[]> {
  const key = bareModel(model)
  const running = probing.get(key)
  if (running) return running
  const endpoint = endpoints.get(model) ?? endpoints.get(key)
  if (!endpoint) return Promise.resolve([])
  const pending = probeBudgets(endpoint, model, agent)
    .then((names) => {
      // Cache both positive and negative results. A failed probe must not turn
      // every request into another expensive endpoint probe.
      budgets.set(model, names)
      return names
    })
    .catch(() => [] as string[])
    .finally(() => probing.delete(key))
  probing.set(key, pending)
  return pending
}

const LOW_BUDGET = 10
const HIGH_BUDGET = 50

type ProbeResult = { status: number; reasoning: number | null }

// Probe with two budgets and an invalid value. A field is accepted only when
// the server rejects the invalid value and the numeric budget changes reasoning
// in the expected direction. This tolerates servers with a minimum reasoning
// budget or a fixed overhead (Strata reports budget + about 15 tokens).
export async function probeBudgets(endpoint: Endpoint, model: string, agent?: string): Promise<string[]> {
  const modelID = bareModel(model)
  const ask = async (extra: Record<string, any>): Promise<ProbeResult> => {
    try {
      const response = await fetch(endpoint.url, {
        method: "POST",
        headers: { "content-type": "application/json", ...endpoint.headers },
        body: JSON.stringify({
          model: modelID,
          messages: [{ role: "user", content: "What is 17*23? Think carefully." }],
          max_tokens: 400,
          temperature: 0,
          random_seed: 42,
          ...extra,
        }),
        signal: AbortSignal.timeout(30000),
      })
      if (!response.ok) return { status: response.status, reasoning: null }
      const body: any = await response.json().catch(() => null)
      const reasoning = body?.usage?.completion_tokens_details?.reasoning_tokens
      return { status: response.status, reasoning: typeof reasoning === "number" ? reasoning : null }
    } catch {
      return { status: 0, reasoning: null }
    }
  }

  const [baseline, ...invalid] = await Promise.all([
    ask({}),
    ...THINKING_BUDGET_NAMES.map((name) => ask(name.build("invalid"))),
  ])
  if (baseline.reasoning === null || baseline.reasoning <= HIGH_BUDGET) {
    log(`budget: baseline unusable reasoning_tokens=${baseline.reasoning}`, agent)
    return []
  }

  const candidates = THINKING_BUDGET_NAMES.filter((_, index) => invalid[index].status === 400 || invalid[index].status === 422)
  if (!candidates.length) {
    log(`budget: no field rejected an invalid value`, agent)
    return []
  }

  const numeric = await Promise.all(
    candidates.flatMap((name) => [LOW_BUDGET, HIGH_BUDGET].map((budget) => ask(name.build(budget)))),
  )
  const accepted: string[] = []
  for (let index = 0; index < candidates.length; index++) {
    const low = numeric[index * 2]
    const high = numeric[index * 2 + 1]
    const name = candidates[index]
    // The exact values vary by server. Require a clear budget-dependent drop
    // from baseline, rather than assuming a zero-overhead implementation.
    if (
      low.reasoning !== null &&
      high.reasoning !== null &&
      low.reasoning < high.reasoning &&
      high.reasoning < baseline.reasoning &&
      high.reasoning <= HIGH_BUDGET * 2
    ) {
      accepted.push(name.key)
    } else {
      log(
        `budget: ${name.key} ignored: low=${low.reasoning}, high=${high.reasoning}, baseline=${baseline.reasoning}`,
        agent,
      )
    }
  }
  return accepted
}
