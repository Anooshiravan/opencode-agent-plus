import { expect, test } from "bun:test"
import { sidebarLines, applyVerifierVerdict } from "./tui"

test("sidebar shows verifier on", () => {
  const ls = sidebarLines({ verifier: "on" })
  expect(ls).toContain("verifier: on")
})

test("sidebar shows off when verifier is off", () => {
  const ls = sidebarLines({ verifier: "off" })
  expect(ls).toContain("verifier: off")
})

test("verdict is appended to the on line", () => {
  const ls = sidebarLines({ verifier: "on" })
  applyVerifierVerdict(ls, "flagged")
  expect(ls).toContain("verifier: on (last: flagged)")
})

test("verdict is appended when the line is bare on", () => {
  const ls = ["verifier: on"]
  applyVerifierVerdict(ls, "ok")
  expect(ls).toContain("verifier: on (last: ok)")
})

test("verdict is not shown when verifier is off", () => {
  const ls = sidebarLines({ verifier: "off" })
  applyVerifierVerdict(ls, "flagged")
  expect(ls.some((l) => l.includes("last:"))).toBe(false)
})

test("skipped verdict shows in the sidebar", () => {
  const ls = sidebarLines({ verifier: "on" })
  applyVerifierVerdict(ls, "skipped")
  expect(ls).toContain("verifier: on (last: skipped)")
})