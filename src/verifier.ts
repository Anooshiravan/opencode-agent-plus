// `verifier: on` — after a finished turn, check the agent's last message
// against the rules. If it does not follow them, send a user-role message
// asking the agent to correct it. Messages are never blocked; they always
// reach the user.
// `verifier_every: 1|2|3` — how often to check: every turn, every 2 turns,
// or every 3 turns. The turns in between are skipped.
import path from "node:path"
import { readFileSync, writeFileSync } from "node:fs"
import { folder, log } from "./log"

// Small file the TUI sidebar watches to show the last verifier verdict.
// Content is a JSON map: { sessionID: { verdict } }.
const statusFile = path.join(folder, "verifier.status")
function setVerdict(sessionID: string, verdict: string) {
  try {
    const map = JSON.parse(readFileSync(statusFile, "utf8")) as Record<string, { verdict: string }>
    map[sessionID] = { verdict }
    writeFileSync(statusFile, JSON.stringify(map))
  } catch {
    writeFileSync(statusFile, JSON.stringify({ [sessionID]: { verdict } }))
  }
}

// The judge returns a plain sentence the agent receives as if the user wrote it.
// No prefix, no "verifier" label — just a natural correction.

const JUDGE_META =
  "You are a verifier watching an assistant's last reply. Check it against ANY of these:\n" +
  "1. Over-explained — the user asked a short question but got a long answer with bullet points, sections, or unnecessary detail\n" +
  "2. Used jargon or technical terms where plain words would do\n" +
  "3. Drifted away from the system prompt instructions\n" +
  "4. Lost the user's original goal\n" +
  "5. Ran commands or took actions the user did not ask for\n" +
  "6. Stated facts (numbers, paths, versions, behavior) without checking or sourcing them\n\n" +
  "If you find even ONE problem, reply AS THE USER in one or two plain, casual sentences that " +
  "name what's wrong and order the assistant to fix it right now by doing the work itself — look it " +
  "up, cite a source, give the corrected answer. Phrase it as a direct order, not a question.\n" +
  "If the model response is genuinely fine, reply OK."

export async function verifier(ctx: any, { settings }: { settings: (agent: string) => Promise<{ keys: Record<string, string> }> }) {
  const shared = ((globalThis as any).__agentPlusVerifier ??= { running: new Set<string>(), sent: new Map<string, Set<string>>(), lastEvent: undefined, turns: new Map<string, number>(), checkedTurn: new Map<string, number>() })
  const running = shared.running as Set<string> // a check is in flight for this session
  const sentTexts = shared.sent as Map<string, Set<string>> // texts we sent, to avoid counting them as user messages
  const turns = shared.turns as Map<string, number> // real user messages per session
  const checkedTurn = shared.checkedTurn as Map<string, number> // last user message we checked

  // After each finished turn, judge the agent's last message and correct if needed.
  const controller = new AbortController()
  log(`verifier: listener started`)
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
          checkedTurn.delete(sessionID)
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
        if (keys.verifier !== "on") continue
        running.add(sessionID)

        // Check only on every Nth user message; skip the ones in between. One
        // check per user message, even if it runs several executions (tool loop).
        const every = Number(keys.verifier_every) || 1
        const turn = turns.get(sessionID) ?? 0
        if ((turn - 1) % every !== 0 || checkedTurn.get(sessionID) === turn) {
          log(`verifier: skipped session=${sessionID} turn=${turn} every=${every}`)
          continue
        }
        checkedTurn.set(sessionID, turn)

        const verdict = String((await ctx.session.generate({ sessionID, prompt: JUDGE_META })).text).trim()
        if (!verdict || /^ok\b/i.test(verdict)) {
          setVerdict(sessionID, "ok")
          log(`verifier: ok session=${sessionID} verdict=${verdict}`)
          continue
        }
        setVerdict(sessionID, "flagged")
        const text = verdict
        if (!sentTexts.has(sessionID)) sentTexts.set(sessionID, new Set())
        sentTexts.get(sessionID)!.add(text)
        // Tell automode this is our text, not a real user reply, so it does not
        // clear conversation mode when the correction arrives.
        ;((globalThis as any).__agentPlusAutoMode?.sent as Set<string> | undefined)?.add(text)
        log(`verifier: correcting session=${sessionID} turn=${turn} verdict=${verdict}`)
        await ctx.session.prompt({ sessionID, text, delivery: "queue" })
      } catch (error) {
        log(`verifier: check failed session=${sessionID} error=${String(error)}`)
      } finally {
        running.delete(sessionID)
      }
    }
  })().catch((error) => log(`verifier: listener died error=${String(error)}`))

  return () => controller.abort()
}
