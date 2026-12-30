// Reminder texts for `reminder:` values, set in the agent file.
// A value that is a known name gets the plugin's text; long text is used
// as written; a short unknown value means off (logged, never an error).
// Each named reminder has a mode:
// - "system": wrapped in <system-reminder> with the do-not-reply header.
// - "user":   appended as plain user text, no tag or prefix/suffix.
import { log } from "./log"

const BASE =
  "Be concise and straight to the point. Cut the crap and jargon, and talk plain English. Do only what the user asked, and nothing else.\nDo not ramble. Generate no filler tokens. Answer in a few sentences."

const REMINDERS: Record<string, { text: string; mode: "system" | "user" }> = {
  concise: { text: BASE, mode: "system" },
  shortest: {
    text: "(STOP!! Urgent and critical rules before answering: Is this a yes/no question? If yes, reply only \"Yes\" or \"No\", and NOTHING ELSE. There are NO exceptions. Do NOT type fillers. NEVER over-explain! Cut your crap and jargon. I do not appreciate your verbosity. Talk plain English only! Do only what I say and NOTHING else. When it is done, HALT and report briefly. No excuses or apologies are accepted for long talking, over-explanations, jargon, and doing extra activities that are not asked.)",
    mode: "user",
  },
  patient: { text: [BASE, "Don't rush. Communicate with user if something is not clear."].join("\n"), mode: "system" },
  planner: {
    text: [BASE, "Don't rush. Communicate with user if something is not clear.", "Use ZERO jargon. Make an accurate plan and communicate your plan with the user before acting."].join("\n"),
    mode: "system",
  },
  off: { text: "", mode: "system" },
}

// Reminder names (without "off"), for pickers.
export const reminderNames = Object.keys(REMINDERS).filter((k) => k !== "off")

export type Reminder = { text: string; mode: "system" | "user" }

// Resolves one `reminder:` value to its reminder (text "" = off).
// Returns null when the value is not set, so the caller reads the next source.
export function resolveReminder(value: string | undefined, agent?: string): Reminder | null {
  const text = value?.trim() ?? ""
  if (!text) return null
  if (text in REMINDERS) return REMINDERS[text]
  if (text.split(/\s+/).length > 3) return { text, mode: "system" }
  log(`reminders: unknown value=${text} -> off`, agent)
  return { text: "", mode: "system" }
}
