import { expect, test } from "bun:test"
import { probeBudgets } from "./budget"

const fields = ["reasoning_budget_tokens", "thinking_budget_tokens", "thinking_token_budget", "thinking_budget"]

function fetchMock(baseline: number, supported: Record<string, number>) {
  return async (_input: any, init?: any) => {
    const body = JSON.parse(String(init?.body))
    const field = fields.find((name) => name in body)
    if (!field) {
      return new Response(JSON.stringify({ usage: { completion_tokens_details: { reasoning_tokens: baseline } } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }
    const value = body[field]
    if (typeof value !== "number") {
      // The server only knows this field when it is "supported"; unknown fields
      // are ignored (200), known fields reject invalid values (400).
      const status = supported[field] === undefined ? 200 : 400
      return new Response(JSON.stringify({ error: "bad value" }), {
        status,
        headers: { "content-type": "application/json" },
      })
    }
    // Reasoning scales with the budget, capped at the baseline.
    const reasoning = supported[field] === undefined ? baseline : Math.min(baseline, value)
    return new Response(JSON.stringify({ usage: { completion_tokens_details: { reasoning_tokens: reasoning } } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }
}

async function withFetch(fetchImpl: any, run: () => Promise<string[]>) {
  const original = (globalThis as any).fetch
  ;(globalThis as any).fetch = fetchImpl
  try {
    return await run()
  } finally {
    ;(globalThis as any).fetch = original
  }
}

const endpoint = { url: "http://test/v1/chat/completions", headers: {} }

test("probe accepts only a field that enforces the 10-token budget", async () => {
  const result = await withFetch(fetchMock(100, { thinking_token_budget: 10 }), () =>
    probeBudgets(endpoint, "model", "test"),
  )
  expect(result).toEqual(["thinking_token_budget"])
})

test("probe rejects fields that do not reduce reasoning", async () => {
  const result = await withFetch(fetchMock(100, {}), () => probeBudgets(endpoint, "model", "test"))
  expect(result).toEqual([])
})

test("probe cannot validate when the baseline is already within budget", async () => {
  const result = await withFetch(fetchMock(5, {}), () => probeBudgets(endpoint, "model", "test"))
  expect(result).toEqual([])
})
