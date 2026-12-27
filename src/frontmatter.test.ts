import { expect, test } from "bun:test"
import { frontmatter, problems, requestValue } from "./frontmatter"

test("parses keys and | blocks", () => {
  const keys = frontmatter("---\ntemperature: 1\nreminder: |\n  a\n  b\n---\nbody")
  expect(keys.temperature).toBe("1")
  expect(keys.reminder).toBe("a\nb")
})

test("validates request values", () => {
  expect(requestValue("enable_thinking", "true")).toEqual({ value: true })
  expect(requestValue("reasoning_effort", "bad")).toEqual({ error: "reasoning_effort: must be one of low, medium, high, xhigh" })
})

test("no frontmatter, empty, and unknown keys", () => {
  expect(frontmatter("no dashes here")).toEqual({})
  expect(frontmatter("---\n---\n")).toEqual({})
  expect(frontmatter("---\nsomekey: v\n---").somekey).toBe("v")
})

test("reports misspelled keys and wrong values", async () => {
  const found = await problems({ temprature: "1", greenlight: "maybe" })
  expect(found).toContain("temprature → temperature")
  expect(found).toContain("greenlight: must be on or off")
})

test("debug accepts off, info, wire", async () => {
  expect(await problems({ debug: "maybe" })).toContain("debug: must be one of off, info, wire")
  expect(await problems({ debug: "wire", debbug: "wire" })).toContain("debbug → debug")
})
