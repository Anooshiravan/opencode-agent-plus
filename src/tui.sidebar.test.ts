import { expect, test } from "bun:test"
import { sidebarLines, applyVerifierVerdict } from "./tui"

test("sidebar shows the verifier preset", () => {
  const ls = sidebarLines({ verifier: "facts" })
  expect(ls).toContain("verifier: on (facts)")
})

test("sidebar shows off when verifier is off", () => {
  const ls = sidebarLines({ verifier: "off" })
  expect(ls).toContain("verifier: off")
})

test("verdict is appended to the preset line", () => {
  const ls = sidebarLines({ verifier: "facts" })
  applyVerifierVerdict(ls, "flagged")
  expect(ls).toContain("verifier: on (facts, last: flagged)")
})

test("verdict is appended when there is no preset label", () => {
  const ls = ["verifier: on"]
  applyVerifierVerdict(ls, "ok")
  expect(ls).toContain("verifier: on (last: ok)")
})

test("verdict is not shown when verifier is off", () => {
  const ls = sidebarLines({ verifier: "off" })
  applyVerifierVerdict(ls, "flagged")
  expect(ls.some((l) => l.includes("last:"))).toBe(false)
})
