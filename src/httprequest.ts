// Request settings: adds the agent's sampling settings to the model request.
// Supported keys are listed in frontmatter.ts; a setting with a wrong value is not sent.
// The thinking budget is sent under every request name the server accepted in the probe.
import { BODY, TEMPLATE_KWARGS, requestValue, THINKING_BUDGET_KEY, THINKING_BUDGET_NAMES } from "./frontmatter"
import { budgetNames, ensureBudgetProbe } from "./budget"
import { log } from "./log"

export interface HttpRequestOptions {
  /** Reads the agent's frontmatter keys. */
  settings: (agent: string) => Promise<{ keys: Record<string, string> }>
  /** The session's model id, for the thinking-budget probe result. */
  model?: string
}

export async function httpRequest(event: any, options: HttpRequestOptions) {
  const { keys } = await options.settings(event.agent)
  const extra: Record<string, number | string> = {}
  for (const k of BODY) {
    if (!(k in keys)) continue
    const result = requestValue(k, keys[k])
    if ("value" in result) extra[k] = result.value as number | string
  }
  // thinking_token_budget: send the value under the names the server accepted.
  if (THINKING_BUDGET_KEY in keys) {
    const result = requestValue(THINKING_BUDGET_KEY, keys[THINKING_BUDGET_KEY])
    if ("value" in result) {
      const names = options.model ? budgetNames(options.model) : undefined
      if (names?.length) {
        for (const name of THINKING_BUDGET_NAMES) {
          if (!names.includes(name.key)) continue
          Object.assign(extra, name.build(result.value as number) as any)
        }
      } else log(`httprequest: ${THINKING_BUDGET_KEY} set but no probe result for model=${options.model ?? "?"}; not sent`, event.agent)
    }
  }
  const kwargs: Record<string, boolean> = {}
  for (const k of TEMPLATE_KWARGS) {
    if (!(k in keys)) continue
    const result = requestValue(k, keys[k])
    if ("value" in result) kwargs[k] = result.value as boolean
  }
  if (Object.keys(kwargs).length) extra.chat_template_kwargs = kwargs as any
  // The openai-compatible provider only reads providerOptions[provider.split('.')[0]],
  // where provider is the providerID (the model id's prefix before "/").
  const GENERATION = new Set(["temperature", "maxTokens", "topP", "topK", "frequencyPenalty", "presencePenalty", "seed", "stop"])
  const flat: Record<string, any> = {}
  const provider: Record<string, any> = {}
  for (const [k, v] of Object.entries(extra)) (GENERATION.has(k) ? flat : provider)[k] = v
  const providerName = options.model ? options.model.split("/")[0].split(".")[0].trim() : ""
  const nested = Object.keys(provider).length
    ? { [providerName]: { ...provider }, openaiCompatible: { ...provider }, openai: { ...provider } }
    : {}
  log(`httprequest: agent=${event.agent} extra=${JSON.stringify(extra)}`, event.agent)
  event.options = { ...event.options, ...flat, ...nested }
}

// The AI SDK drops providerOptions whose key we can't match, so the budget is
// injected straight into the outbound JSON body in the http.request hook instead.
export function budgetInject(ctx: any, options: HttpRequestOptions) {
  ctx.session.hook("http.request", async (event: any) => {
    const url = event.request?.url
    if (!url || !url.includes("/chat/completions")) return
    const { keys } = await options.settings(event.agent)
    if (!(THINKING_BUDGET_KEY in keys)) {
      log(`httprequest: inject skip agent=${event.agent} no ${THINKING_BUDGET_KEY} in keys [${Object.keys(keys).join(",")}]`, event.agent)
      return
    }
    const result = requestValue(THINKING_BUDGET_KEY, keys[THINKING_BUDGET_KEY])
    if (!("value" in result)) {
      log(`httprequest: inject skip requestValue no value agent=${event.agent} raw=${JSON.stringify(keys[THINKING_BUDGET_KEY])}`, event.agent)
      return
    }
    const modelID = String(event.model?.modelID ?? event.model?.id ?? "")
    const model = String(event.model?.providerID && modelID ? `${event.model.providerID}/${modelID}` : modelID)
    let names = budgetNames(model)
    if (!names?.length) {
      log(`httprequest: probing budgets for model=${model}`, event.agent)
      names = await ensureBudgetProbe(model, event.agent)
    }
    if (!names?.length) {
      log(`httprequest: inject skip no probe names for model=${model}`, event.agent)
      return
    }
    let j: any
    try {
      j = JSON.parse(await event.request.clone().text())
    } catch (e) {
      log(`httprequest: inject skip body parse failed agent=${event.agent}: ${e}`, event.agent)
      return
    }
    let changed = false
    for (const name of THINKING_BUDGET_NAMES) {
      if (!names.includes(name.key)) continue
      for (const [k, v] of Object.entries(name.build(result.value as number) as Record<string, any>)) {
        if (k === "chat_template_kwargs") j.chat_template_kwargs = { ...(j.chat_template_kwargs ?? {}), ...v }
        else j[k] = v
        changed = true
      }
    }
    if (!changed) {
      log(`httprequest: inject skip no name applied agent=${event.agent} model=${model} names=${JSON.stringify(names)}`, event.agent)
      return
    }
    const out = JSON.stringify(j)
    event.request = new Request(url, { method: event.request.method, headers: event.request.headers, body: out })
    log(`httprequest: injected ${THINKING_BUDGET_KEY}=${result.value} for agent=${event.agent}; full body: ${out}`, event.agent)
  })
}
