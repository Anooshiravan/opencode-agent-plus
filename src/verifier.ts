// `verifier: on|off` — after a finished turn, one lenient judge check runs on the
// agent's last message. If it finds a clear problem, at most one correction is
// queued (tagged "Verifier note"). Messages are never blocked; they always reach
// the user. `verifier_every: 1|2|3` — how often to check: every turn, every 2
// turns, or every 3 turns. The turns in between are skipped.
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

// The lenient judge prompt. One check per finished turn; flags only clear problems.
const JUDGE_PROMPT =
  "You are a verifier checking the assistant's last reply.\n" +
  "Be lenient; only flag a clear problem.\n" +
  "Check the assistant's last reply against ANY of these:\n" +
  "1. Over-explained — the user asked a short question but got a long answer with bullet points, sections, or unnecessary detail\n" +
  "2. Used jargon or technical terms where plain words would do\n" +
  "3. Drifted away from the system prompt instructions\n" +
  "4. Lost the user's original goal\n" +
  "5. Ran commands or took actions the user did not ask for\n" +
  "6. Stated facts (numbers, paths, versions, behavior) without checking or sourcing them\n" +
  "\nIf something is wrong, name it and ask the assistant to verify it against a source or by running a tool." +
  "\nWhen you flag a problem, write ONE short plain sentence in simple everyday words. " +
  "State only the single biggest issue. No file paths, line numbers, or long quotes. No lists. Stay on the user's question." +
  "\nAnswer JSON only: {\"ok\": true} or {\"ok\": false, \"reason\": \"one short plain sentence\"}."

// True when `verifier:` is on. Any non-empty value other than "off" counts as on.
export function isVerifierOn(value: string | undefined) {
  const text = value?.trim() ?? ""
  return text !== "" && text !== "off"
}

export async function verifier(ctx: any, { settings }: { settings: (agent: string) => Promise<{ keys: Record<string, string> }> }) {
  const shared = ((globalThis as any).__agentPlusVerifier ??= { running: new Set<string>(), sent: new Set<string>(), lastEvent: undefined, turns: new Map<string, number>(), corrected: new Map<string, number>() })
  const running = shared.running as Set<string> // a check is in flight for this session
  const sentTexts = shared.sent as Set<string> // correction texts we sent, so they don't count as user turns
  const turns = shared.turns as Map<string, number> // real user messages per session
  const corrected = shared.corrected as Map<string, number> // corrections per session this turn

  // After each finished turn, judge the agent's last message and correct once if needed.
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
        if (typeof text === "string" && sentTexts.has(text)) continue
        if (sessionID) {
          turns.set(sessionID, (turns.get(sessionID) ?? 0) + 1)
          corrected.delete(sessionID) // new user turn: reset the nag count
          if (typeof text === "string") sentTexts.delete(text)
        }
        continue
      }
      if (event.type !== "session.execution.succeeded") continue
      // A reply just arrived. If no check will run for it (verifier off, already
      // corrected this turn, skipped by verifier_every, or a check is already in
      // flight), the stored verdict is stale — mark the session "skipped" so the
      // sidebar never shows a verdict that doesn't describe the latest reply.
      if (sessionID && running.has(sessionID)) continue
      try {
        const session = await ctx.session.get({ sessionID })
        const { keys } = await settings(session.agent)
        if (!isVerifierOn(keys.verifier)) {
          setVerdict(sessionID, "skipped", "-")
          continue
        }
        running.add(sessionID)

        // Cap corrections per turn with `verifier_max_nags` (default 1).
        const maxNags = Math.max(1, Math.floor(Number(keys.verifier_max_nags)) || 1)
        if ((corrected.get(sessionID) ?? 0) >= maxNags) {
          setVerdict(sessionID, "skipped", "-")
          log(`verifier: max_nags reached session=${sessionID} nags=${corrected.get(sessionID)} max=${maxNags}`, session.agent)
          continue
        }

        // Check the latest reply, honoring verifier_every.
        const turn = turns.get(sessionID) ?? 0
        const every = Number(keys.verifier_every) || 1
        if ((turn - 1) % every !== 0) {
          setVerdict(sessionID, "skipped", "-")
          log(`verifier: skipped session=${sessionID} turn=${turn} every=${every}`, session.agent)
          continue
        }

        const answer = String((await ctx.session.generate({ sessionID, prompt: JUDGE_PROMPT })).text).trim()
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
          log(`verifier: ok session=${sessionID} answer=${answer}`, session.agent)
          continue
        }
        setVerdict(sessionID, "flagged", answer)
        // Always tag the correction so it reads as a verifier note, not the user.
        const text = "Verifier note: " + reason.replace(/^(?:note|verifier note)\s*:\s*/i, "").trim()
        sentTexts.add(text)
        corrected.set(sessionID, (corrected.get(sessionID) ?? 0) + 1)
        log(`verifier: correcting session=${sessionID} reason=${reason}`, session.agent)
        await ctx.session.prompt({ sessionID, text, delivery: "queue" })
      } catch (error) {
        if (sessionID) setVerdict(sessionID, "skipped", "-")
        log(`verifier: check failed session=${sessionID} error=${String(error)}`, session.agent)
      } finally {
        running.delete(sessionID)
      }
    }
  })().catch(() => {})

  return () => controller.abort()
}