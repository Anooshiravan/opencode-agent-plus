// `verifier: on|off|<preset>|<custom text>` — after a finished turn, check the
// agent's last message with a judge prompt. Presets: gentle (default, soft),
// strict (old direct-order style), facts (unverified claims only). A long custom
// value is used as the judge prompt itself. If it finds a problem it queues a
// correction. Messages are never blocked; they always reach the user.
// `verifier_every: 1|2|3` — how often to check: every turn, every 2 turns,
// or every 3 turns. The turns in between are skipped.
import path from "node:path"
import { readFileSync, writeFileSync } from "node:fs"
import { folder, log } from "./log"

// Small file the TUI sidebar watches to show the last verifier verdict.
// Content is a JSON map: { sessionID: { verdict, trace? } }. trace is the raw
// judge JSON answer, shown in the sidebar trace block.
const statusFile = path.join(folder, "verifier.status")
function setVerdict(sessionID: string, verdict: string, trace?: string) {
  try {
    const map = JSON.parse(readFileSync(statusFile, "utf8")) as Record<string, { verdict: string; trace?: string }>
    map[sessionID] = { verdict, ...(trace ? { trace } : {}) }
    writeFileSync(statusFile, JSON.stringify(map))
  } catch {
    writeFileSync(statusFile, JSON.stringify({ [sessionID]: { verdict, ...(trace ? { trace } : {}) } }))
  }
}

// The judge returns a plain sentence the agent receives. Presets pick how
// strict the check is and how the correction is phrased. `verifier: on` uses
// the default preset; a long custom value is used as the judge prompt itself.

const SIX_CHECKS =
  "Check the assistant's last reply against ANY of these:\n" +
  "1. Over-explained — the user asked a short question but got a long answer with bullet points, sections, or unnecessary detail\n" +
  "2. Used jargon or technical terms where plain words would do\n" +
  "3. Drifted away from the system prompt instructions\n" +
  "4. Lost the user's original goal\n" +
  "5. Ran commands or took actions the user did not ask for\n" +
  "6. Stated facts (numbers, paths, versions, behavior) without checking or sourcing them\n"

// Each preset supplies the checks. One shared escalating path then wraps them.
const VERIFIERS: Record<string, string> = {
  // Soft: lenient, only clear problems.
  gentle: "Be lenient; only flag a clear problem.\n" + SIX_CHECKS,
  // Strict: any single problem counts.
  strict: "Be strict; even one problem must be flagged.\n" + SIX_CHECKS,
  // Facts: only unverified claims, ignore style.
  facts:
    "Check ONLY for unverified facts: numbers, paths, versions, file contents, or behavior stated " +
    "without checking or sourcing them. Ignore style, length, and tone.\n",
  off: "",
}

export const MAX_NAGS = 3

// One prompt path. The checks come from the preset; the round (1..MAX_NAGS)
// escalates, pushing the model to verify with tools rather than apologise.
function buildJudgePrompt(checks: string, round: number) {
  const rounds = [
    "If something is wrong, name it and ask the assistant to verify it against a source or by running a tool.",
    "It is still not verified. Name the exact claim and ask for proof from an actual tool result or file.",
    "Last warning. Tell the assistant to look it up now with a tool and give a corrected, verified answer — not an apology.",
  ]
  return (
    "You are a verifier checking the assistant's last reply.\n" +
    checks +
    "\nThis is check " + round + " of " + MAX_NAGS + " on the same reply. " +
    rounds[Math.min(round, MAX_NAGS) - 1] +
    "\nWhen you flag a problem, write ONE short plain sentence in simple everyday words. " +
    "State only the single biggest issue. No file paths, line numbers, or long quotes. No lists. Stay on the user's question." +
    "\nAnswer JSON only: {\"ok\": true} or {\"ok\": false, \"reason\": \"one short plain sentence\"}."
  )
}

// Preset names (without "off"), for pickers.
export const verifierNames = Object.keys(VERIFIERS).filter((k) => k !== "off")
const DEFAULT_PRESET = "gentle"

// Resolves one `verifier:` value to the preset's checks ("" = off). Returns "" when
// off or unset. A long custom value is used as the checks; "on" picks the default.
export function resolveVerifier(value: string | undefined, agent?: string) {
  const text = value?.trim() ?? ""
  if (!text || text === "off") return ""
  if (text === "on") return VERIFIERS[DEFAULT_PRESET]
  if (text in VERIFIERS) return VERIFIERS[text]
  if (text.split(/\s+/).length > 3) return text
  log(`verifier: unknown value=${text} -> off`, agent)
  return ""
}

export async function verifier(ctx: any, { settings }: { settings: (agent: string) => Promise<{ keys: Record<string, string> }> }) {
  const shared = ((globalThis as any).__agentPlusVerifier ??= { running: new Set<string>(), sent: new Map<string, Set<string>>(), lastEvent: undefined, turns: new Map<string, number>(), nudges: new Map<string, number>() })
  const running = shared.running as Set<string> // a check is in flight for this session
  const sentTexts = shared.sent as Map<string, Set<string>> // texts we sent, to avoid counting them as user messages
  const turns = shared.turns as Map<string, number> // real user messages per session
  const nudges = shared.nudges as Map<string, number> // corrections sent for the current reply

  // After each finished turn, judge the agent's last message and correct if needed.
  const controller = new AbortController()
  void (async () => {
    for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
      if (event.id === shared.lastEvent) continue
      shared.lastEvent = event.id
      const sessionID: string | undefined = event.data?.sessionID
      // A real user message is one turn. Our own correction (which arrives as a
      // user message too) must NOT count as a turn.
      if (event.type === "session.inbox.enqueued") {
        const text = event.data?.item?.payload?.text
        if (typeof text === "string" && sentTexts.get(sessionID)?.has(text)) continue
        if (sessionID) {
          turns.set(sessionID, (turns.get(sessionID) ?? 0) + 1)
          nudges.delete(sessionID) // new user reply: allow up to MAX_NAGS checks again
          sentTexts.delete(sessionID)
        }
        continue
      }
      if (event.type !== "session.execution.succeeded") continue
      // Skip if a check is already in flight for this session.
      if (!sessionID || running.has(sessionID)) continue
      try {
        const session = await ctx.session.get({ sessionID })
        const { keys } = await settings(session.agent)
        const judgePrompt = resolveVerifier(keys.verifier, session.agent)
        if (!judgePrompt) continue
        running.add(sessionID)

        // Check the latest reply. Keep checking the model's reply to our
        // correction, up to MAX_NAGS times per user message, escalating each time.
        const turn = turns.get(sessionID) ?? 0
        const every = Number(keys.verifier_every) || 1
        if ((turn - 1) % every !== 0) {
          log(`verifier: skipped session=${sessionID} turn=${turn} every=${every}`, session.agent)
          continue
        }
        const sent = nudges.get(sessionID) ?? 0
        if (sent >= MAX_NAGS) {
          log(`verifier: max nudges reached session=${sessionID} nudges=${sent}`, session.agent)
          continue
        }
        const round = sent + 1

        const answer = String((await ctx.session.generate({ sessionID, prompt: buildJudgePrompt(judgePrompt, round) })).text).trim()
        // The judge answers JSON: { "ok": true } or { "ok": false, "reason": "..." }.
        // Only flag on ok:false with a real reason; junk or echoed prompt counts as ok.
        let verdict: { ok?: boolean; reason?: string } | undefined
        try {
          const raw = answer.replace(/^```json?\s*|\s*```$/g, "").trim()
          const match = raw.match(/\{[\s\S]*?\}/)
          if (match) verdict = JSON.parse(match[0])
        } catch {
          log(`verifier: bad verdict session=${sessionID} answer=${answer.slice(0, 200)}`, session.agent)
        }
        const reason = typeof verdict?.reason === "string" ? verdict.reason.trim() : ""
        if (!verdict || verdict.ok !== false || reason.split(/\s+/).filter(Boolean).length < 3 || /^you are a verifier\b/i.test(reason)) {
          setVerdict(sessionID, "ok", answer)
          log(`verifier: ok session=${sessionID} round=${round} answer=${answer}`, session.agent)
          continue
        }
        setVerdict(sessionID, "flagged", answer)
        // Always tag the correction so it reads as a verifier note, not the user.
        const text = "Verifier note: " + reason.replace(/^(?:note|verifier note)\s*:\s*/i, "").trim()
        if (!sentTexts.has(sessionID)) sentTexts.set(sessionID, new Set())
        sentTexts.get(sessionID)!.add(text)
        // Tell automode this is our text, not a real user reply, so it does not
        // clear conversation mode when the correction arrives.
        ;((globalThis as any).__agentPlusAutoMode?.sent as Set<string> | undefined)?.add(text)
        nudges.set(sessionID, round)
        log(`verifier: correcting session=${sessionID} round=${round}/${MAX_NAGS} reason=${reason}`, session.agent)
        await ctx.session.prompt({ sessionID, text, delivery: "queue" })
      } catch (error) {
        log(`verifier: check failed session=${sessionID} error=${String(error)}`, session.agent)
      } finally {
        running.delete(sessionID)
      }
    }
  })().catch(() => {})

  return () => controller.abort()
}
