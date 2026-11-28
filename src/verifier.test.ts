import { expect, test } from "bun:test"
import { fibWindow } from "./verifier"

test("turn 1 is window 0 [1,2)", () => {
  expect(fibWindow(1)).toBe(0)
})

test("turn 2 is window 1 [2,3)", () => {
  expect(fibWindow(2)).toBe(1)
})

test("turn 3 is window 2 [3,5)", () => {
  expect(fibWindow(3)).toBe(2)
})

test("turn 4 is window 2 [3,5)", () => {
  expect(fibWindow(4)).toBe(2)
})

test("turn 5 is window 3 [5,8)", () => {
  expect(fibWindow(5)).toBe(3)
})

test("turn 7 is window 3 [5,8)", () => {
  expect(fibWindow(7)).toBe(3)
})

test("turn 8 is window 4 [8,13)", () => {
  expect(fibWindow(8)).toBe(4)
})

test("turn 12 is window 4 [8,13)", () => {
  expect(fibWindow(12)).toBe(4)
})

test("turn 13 is window 5 [13,21)", () => {
  expect(fibWindow(13)).toBe(5)
})

test("turn 21 is window 6 [21,34)", () => {
  expect(fibWindow(21)).toBe(6)
})

test("turn 34 is window 7 [34,55)", () => {
  expect(fibWindow(34)).toBe(7)
})

test("turn 55 is window 8 [55,89)", () => {
  expect(fibWindow(55)).toBe(8)
})

test("turns in same window share an index", () => {
  // [5,8): turns 5,6,7
  expect(fibWindow(5)).toBe(fibWindow(6))
  expect(fibWindow(6)).toBe(fibWindow(7))
})

test("consecutive windows differ", () => {
  expect(fibWindow(4)).not.toBe(fibWindow(5))
  expect(fibWindow(7)).not.toBe(fibWindow(8))
  expect(fibWindow(12)).not.toBe(fibWindow(13))
})

test("beyond precomputed range clamps to last window", () => {
  expect(fibWindow(99999)).toBe(fibWindow(1597))
})
