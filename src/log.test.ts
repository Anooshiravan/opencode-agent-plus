import { expect, test } from "bun:test"
import { existsSync, rmSync } from "node:fs"
import { folder, log, setDebug } from "./log"

const file = `${folder}/debug.log`
rmSync(file, { force: true })

test("log writes nothing without debug on", () => {
  setDebug("quiet-agent", false)
  log("should not appear", "quiet-agent")
  log("no agent at all")
  expect(existsSync(file)).toBe(false)
})

test("log writes only for agents with debug on", () => {
  setDebug("loud-agent", true)
  log("hello", "loud-agent")
  log("also for quiet", "quiet-agent")
  const text = existsSync(file) ? require("node:fs").readFileSync(file, "utf8") : ""
  expect(text).toContain("hello")
  expect(text).not.toContain("also for quiet")
  setDebug("loud-agent", false)
  rmSync(file, { force: true })
})