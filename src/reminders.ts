// Reminder texts for `reminder:` values, set in the agent file.
// A value that is a known name gets the plugin's text; long text is used
// as written; a short unknown value means off (logged, never an error).
import { log } from "./log"

const REMINDERS: Record<string, string> = {
  concise: [
    "Be concise and straight to the point. Cut the crap and jargon, and talk plain English. Do only what the user asked, and nothing else.",
  ].join("\n"),
  patient: [
    "Be concise and straight to the point. Cut all the crap and jargon, and talk plain English.\nDon't rush. Communicate with user if something is not clear.",
  ].join("\n"),
  planner: [
    "Be concise and straight to the point. Plain English without jargon. Use ZERO jargon. Do NOT rush. Slow down. The user does not expect you to work fast. Make an accurate plan and communicate your plan with the user before acting. Do what the user asked, and nothing else.",
  ].join("\n"),
  off: "",
}

// Reminder names (without "off"), for pickers.
export const reminderNames = Object.keys(REMINDERS).filter((k) => k !== "off")

// Resolves one `reminder:` value to its text ("" = off).
// Returns null when the value is not set, so the caller reads the next source.
export function resolveReminder(value: string | undefined, agent?: string) {
  const text = value?.trim() ?? ""
  if (!text) return null
  if (text in REMINDERS) return REMINDERS[text]
  if (text.split(/\s+/).length > 3) return text
  log(`reminders: unknown value=${text} -> off`, agent)
  return ""
}
