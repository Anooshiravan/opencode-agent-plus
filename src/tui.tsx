/** @jsxImportSource @opentui/solid */
import path from "node:path"
import { readFileSync, unwatchFile, watchFile, writeFileSync } from "node:fs"
import { createEffect, createMemo, createResource, createSignal, For, Show } from "solid-js"
import { agentFile, allAgentFiles, BODY, frontmatter, problems, read, removeAgentSetting, requestValue, writeAgentSetting } from "./frontmatter"
import { folder, log, setDebug } from "./log"
import { resolveReminder, reminderNames } from "./reminders"
import { verifierNames, resolveVerifier } from "./verifier"

// At start, shows a warning toast for every agent .md file with problems, or a "loaded" toast when there are none.
// Adds an "Agent-plus" section to the sidebar with the agent-plus settings of the session's agent.
// The sidebar reads the agent file again when the session's agent changes or opencode reports an agent file change.
const onOff = (v: string | undefined, on = "on") => (v === on ? "on" : "off")

function sidebarLines(keys: Record<string, string>, agent?: string) {
  const lines: string[] = []
  if ("reminder" in keys) {
    const reminder = resolveReminder(keys.reminder ?? "", agent)
    const reminderLabel = !reminder ? "off" : (keys.reminder?.trim().split(/\s+/).length ?? 0) <= 3 ? keys.reminder!.trim() : "user-defined"
    lines.push(`reminder: ${reminderLabel}`)
  }
  if ("automode" in keys) lines.push(`automode: ${onOff(keys.automode)}`)
  if ("clockwork" in keys) lines.push(`clockwork: ${onOff(keys.clockwork)}`)
  if ("verifier" in keys) {
    const v = keys.verifier?.trim() ?? ""
    const on = resolveVerifier(v, agent) ? "on" : "off"
    lines.push(`verifier: ${on}${verifierNames.includes(v) ? ` (${v})` : ""}`)
  }
  if ("verifier_every" in keys) lines.push(`verifier_every: ${keys.verifier_every || "1"}`)
  if ("pondering" in keys) lines.push(`pondering: ${onOff(keys.pondering)}`)
  if ("shrink_tools" in keys) lines.push(`shrink_tools: ${onOff(keys.shrink_tools)}`)
  if ("greenlight" in keys) lines.push(`greenlight: ${onOff(keys.greenlight)}`)
  if ("max_tool_repeat" in keys) lines.push(`max_tool_repeat: ${keys.max_tool_repeat}`)
  if ("tag_filter" in keys) lines.push(`tag_filter: ${onOff(keys.tag_filter)}`)
  if ("adaptive_thinking" in keys) lines.push(`adaptive_thinking: ${onOff(keys.adaptive_thinking)}`)
  if ("debug" in keys) lines.push(`debug: ${onOff(keys.debug)}`)
  if ("reasoning_effort" in keys && "value" in requestValue("reasoning_effort", keys.reasoning_effort))
    lines.push(`reasoning_effort: ${keys.reasoning_effort}`)
  for (const k of BODY) {
    if (k === "reasoning_effort" || !(k in keys)) continue
    const label = k === "thinking_token_budget" ? "thinking_budget" : k
    const result = requestValue(k, keys[k])
    if ("value" in result) lines.push(`${label}: ${keys[k]}`)
    else lines.push(`${label}: ${keys[k]} (ERR: out of range!)`)
  }
  if (keys.enable_thinking === "true" || keys.enable_thinking === "false")
    lines.push(`thinking: ${keys.enable_thinking === "true" ? "on" : "off"}`)
  return lines
}

// Adds the last verdict to the verifier line, keeping the preset label.
// Mutates `ls` in place. No-op when there is no verifier line.
export function applyVerifierVerdict(ls: string[], verdict: string) {
  const idx = ls.findIndex((l) => l.startsWith("verifier: on"))
  if (idx < 0) return
  const preset = ls[idx].match(/^verifier: on(?: \(([^)]*)\))?/)?.[1]?.trim()
  ls[idx] = preset ? `verifier: on (${preset}, last: ${verdict})` : `verifier: on (last: ${verdict})`
}

export { sidebarLines }

// The /agent-plus menu rows: toggles flip with space or enter; text rows open a prompt;
// reminder opens a name / edit / off picker.
const ROWS: { key: string; kind: "toggle" | "text" | "reminder" | "choice" | "preset"; title?: string; on?: string; off?: string; values?: string[]; labels?: Record<string, string>; offLabel?: string; defaultLabel?: string; presets?: string[] }[] = [
  { key: "reminder", kind: "reminder", defaultLabel: "off" },
  { key: "automode", kind: "toggle", defaultLabel: "off" },
  { key: "clockwork", kind: "toggle", defaultLabel: "off" },
  { key: "verifier", kind: "preset", defaultLabel: "off", presets: verifierNames },
  { key: "verifier_every", kind: "text", defaultLabel: "1" },
  { key: "pondering", kind: "toggle", defaultLabel: "off" },
  { key: "shrink_tools", kind: "toggle", defaultLabel: "off" },
  { key: "greenlight", kind: "toggle", defaultLabel: "off" },
  { key: "greenlight_words", kind: "text", defaultLabel: "built-in list" },
  { key: "tag_filter", kind: "toggle", defaultLabel: "off" },
  { key: "adaptive_thinking", kind: "toggle", defaultLabel: "off" },
  { key: "reasoning_effort", kind: "choice", values: ["low", "medium", "high", "xhigh"], offLabel: "default (model)" },
  { key: "thinking_token_budget", kind: "text", title: "thinking_budget", defaultLabel: "off" },
  { key: "temperature", kind: "choice", values: ["0", "0.2", "0.4", "0.6", "0.7", "0.8", "0.9", "1"], offLabel: "default (model)" },
  { key: "setting_panel", kind: "toggle", defaultLabel: "on" },
  { key: "debug", kind: "toggle", defaultLabel: "on" },
]

export default {
  id: "agent-plus",
  async setup(ctx: any) {
    const directory = ctx.location?.directory ?? process.cwd()
    let warned = false
    for (const file of await allAgentFiles(directory)) {
      const keys = frontmatter(await read(file))
      const agent = path.basename(file, ".md")
      setDebug(agent, keys.debug !== "off")
      const found = await problems(keys)
      if (!found.length) continue
      warned = true
      log(`tui: toast warning file=${file} problems=${found.join("; ")}`, agent)
      ctx.ui.toast.show({
        title: "agent-plus",
        message: `Problems in ${path.basename(file)}:\n${found.join("\n")}`,
        variant: "warning",
        duration: 7000,
      })
    }
    if (!warned) {
      ctx.ui.toast.show({ message: "agent-plus is loaded", variant: "info" })
    }

    const [agentsVersion, setAgentsVersion] = createSignal(0)
    const stop = ctx.data.on("agent.updated", () => setAgentsVersion((v) => v + 1))

    // Live pondering state written by the server plugin: { sessionID: "busy" | "idle" }
    const statusFile = path.join(folder, "pondering.status")
    const [statuses, setStatuses] = createSignal<Record<string, string>>({})
    const readStatus = () => {
      try {
        setStatuses(JSON.parse(readFileSync(statusFile, "utf8")))
      } catch {}
    }
    watchFile(statusFile, { interval: 300 }, readStatus)
    // Live verifier verdict written by the server plugin: { sessionID: { verdict } }
    const verifierFile = path.join(folder, "verifier.status")
    const [verifierStatus, setVerifierStatus] = createSignal<Record<string, { verdict: string; trace?: string }>>({})
    const readVerifier = () => {
      try {
        setVerifierStatus(JSON.parse(readFileSync(verifierFile, "utf8")))
      } catch {}
    }
    watchFile(verifierFile, { interval: 300 }, readVerifier)
    // Live judge answer written by the server plugin: { sessionID: text }
    const judgeFile = path.join(folder, "automode.status")
    const [judgeText, setJudgeText] = createSignal<Record<string, { text: string; at: string }>>({})
    const readJudge = () => {
      try {
        setJudgeText(JSON.parse(readFileSync(judgeFile, "utf8")))
      } catch {}
    }
    watchFile(judgeFile, { interval: 300 }, readJudge)
    // Live adaptive_thinking level written by the server plugin: { sessionID: { level } }
    const adaptiveFile = path.join(folder, "adaptivethinking.status")
    const [adaptiveStatus, setAdaptiveStatus] = createSignal<Record<string, { level: string }>>({})
    const readAdaptive = () => {
      try {
        setAdaptiveStatus(JSON.parse(readFileSync(adaptiveFile, "utf8")))
      } catch {}
    }
    watchFile(adaptiveFile, { interval: 300 }, readAdaptive)
    // reasoning_effort format probe: the TUI writes probe.request, the server plugin answers in probe.status.
    const probeRequestFile = path.join(folder, "probe.request")
    const probeStatusFile = path.join(folder, "probe.status")
    const [probeStatus, setProbeStatus] = createSignal<{ model?: string; levels?: string[]; note?: string; at?: number }>({})
    const readProbe = () => {
      try {
        setProbeStatus(JSON.parse(readFileSync(probeStatusFile, "utf8")))
      } catch {}
    }
    watchFile(probeStatusFile, { interval: 150 }, readProbe)
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
    async function probeReasoningEffort(agent: string): Promise<string[] | undefined> {
      const current = ctx.ui.model.current?.()
      const model = current ? `${current.providerID}/${current.modelID}` : undefined
      if (!model) return undefined
      const before = probeStatus().at
      try {
        writeFileSync(probeRequestFile, JSON.stringify({ agent, model }))
      } catch {
        return undefined
      }
      ctx.ui.toast.show({ title: "agent-plus", message: "Detecting supported values...", variant: "info", duration: 4000 })
      const deadline = Date.now() + 10000
      while (Date.now() < deadline) {
        await sleep(150)
        const s = probeStatus()
        if (s.model === model && s.at !== before) return s.levels
      }
      return undefined
    }
    const [frame, setFrame] = createSignal(0) // spinner frame counter
    const timer = setInterval(() => setFrame((f) => f + 1), 80)

    ctx.ui.slot({
      append: "sidebar.content",
      render: (props: { sessionID: string }) => {
        const theme = ctx.theme
        const agent = createMemo(() => ctx.data.session.get(props.sessionID)?.agent)
        const [lines] = createResource(
          () => agent() && { agent: agent()!, version: agentsVersion() },
          async ({ agent }) => {
            const keys = frontmatter((await agentFile(directory, agent)).text)
            setDebug(agent, keys.debug !== "off")
            return keys.setting_panel === "off" ? null : { lines: sidebarLines(keys, agent), keys }
          },
        )
        // Cache hit percent from the last assistant message.
        // const cacheLine = createMemo(() => {
        //   const msgs = ctx.data.session.message.list(props.sessionID) ?? []
        //   const last = [...msgs].reverse().find((m: any) => m.type === "assistant" && m.tokens)
        //   if (!last) return "cache: -"
        //   const t = last.tokens
        //   const total = t.input + t.cache.read
        //   const pct = total > 0 ? ((t.cache.read / total) * 100).toFixed(1) : "0.0"
        //   return `cache: ${pct}%`
        // })
        const shown = createMemo(() => {
          const data = lines()
          if (!data) return []
          const base = data.lines
          const keys = data.keys
          const je = judgeText()[props.sessionID]
          const at = adaptiveStatus()[props.sessionID]
          const echoOn = keys.debug !== "off"
          const ls: string[] = [...base] // cacheLine()
          if (echoOn) {
            const ts = je?.at ?? new Date().toTimeString().slice(0, 8)
            const THINKING_BUDGETS: Record<string, number> = { low: 512, medium: 1024, high: 4096 }
            const tb = at?.level ? THINKING_BUDGETS[at.level] : undefined
            const thinking = at?.level ? `\n[thinking: ${at.level}${tb ? `, ${tb} tk` : ""}]` : ""
            const body = je ? `\nAutomode: ${je.text.trim()}` : ""
            const vt = verifierStatus()[props.sessionID]?.trace
            const vbody = vt ? `\nVerifier: ${vt.trim()}` : ""
            ls.push(`trace: \n[${ts}]${thinking}${body}${vbody}`)
          }
          const sv = verifierStatus()[props.sessionID]
          if (sv) applyVerifierVerdict(ls, sv.verdict)
          log(`sidebar: ${JSON.stringify(ls)}`, agent())
          if (!ls.includes("pondering: on")) return ls
          const st = statuses()[props.sessionID]
          const busy = st?.state === "busy"
          const text = busy ? `pondering: ${"⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"[frame() % 10]}` : "pondering: on (idle)"
          const out = ls.map((l) => (l === "pondering: on" ? text : l))
          if (!busy && st?.note) out.push("", "Pondering:", ...String(st.note).split("\n"))
          if (st?.revealed && Array.isArray(st.predictions) && st.predictions.length)
            out.push("", "Predictions:", ...st.predictions.map((p: string, i: number) => `${i + 1}- ${p}`))
          return out
        })
        const [open, setOpen] = createSignal(true)
        return (
          <Show when={shown().length}>
            <box>
              <box flexDirection="row" gap={1} onMouseDown={() => setOpen((o) => !o)}>
                <text fg={theme.text.base}>{open() ? "▼" : "▶"}</text>
                <text fg={theme.text.base}>
                  <b>Agent-plus</b>
                </text>
              </box>
              <Show when={open()}>
              <box selectable={false} onMouseUp={() => void openSettings()}>
              <For each={shown()}>
                {(line) => {
                  if (line === "Pondering:" || line === "Predictions:")
                    return (
                      <text fg={theme.text.base}>
                        <b>{line}</b>
                      </text>
                    )
                  if (!line.includes(": ")) return <text fg={theme.text.muted}>{line}</text>
                  const at = line.indexOf(": ")
                  const key = line.slice(0, at)
                  const value = line.slice(at + 2)
                  const on = key !== "cache" && key !== "message" && key !== "thinking" && value !== "off" && !value.startsWith("off")
                  const err = value.includes("ERR")
                  const orange = key === "thinking"
                  if (key === "trace") {
                    const [first, ...rest] = value.split("\n")
                    return (
                      <box flexDirection="column" minWidth={0}>
                        <box flexDirection="row" gap={1}>
                          <text flexShrink={0} style={{ fg: theme.text.muted }}>
                            ○
                          </text>
                          <text fg={theme.text.base} wrapMode="none" truncate flexShrink={0} selectable={false}>
                            <b>{key}:</b>
                          </text>
                        </box>
                        <box paddingLeft={2} flexDirection="column">
                          <Show when={first}>
                            <text fg={theme.text.muted} wrapMode="none" truncate>
                              [{first}]
                            </text>
                          </Show>
                          <text fg={theme.text.muted} wrapMode="word" flexGrow={1} minWidth={0}>
                            {rest.join("\n")}
                          </text>
                        </box>
                      </box>
                    )
                  }
                  return (
                    <box flexDirection="row" gap={1} minWidth={0}>
                      <text
                        flexShrink={0}
                        style={{ fg: orange ? "#FFA500" : on ? theme.text.feedback.success.base : err ? theme.text.feedback.error.base : theme.text.muted }}
                      >
                        {key === "cache" ? "○" : "•"}
                      </text>
                      <text fg={theme.text.base} wrapMode="none" truncate flexShrink={0} selectable={false}>
                        <b>{key}</b>
                      </text>
                      <text
                        fg={orange ? "#FFA500" : err ? theme.text.feedback.error.base : theme.text.muted}
                        wrapMode="none"
                        flexGrow={1}
                        flexShrink={1}
                        minWidth={0}
                      >
                        {value}
                      </text>
                    </box>
                  )
                }}
              </For>
              </box>
              </Show>
            </box>
          </Show>
        )
      },
    })
    // /agent-plus: settings menu for the current session's agent; writes its .md frontmatter directly.
    let reopening = false
    let focusKey: string | undefined
    const openSettings = async () => {
      focusKey = undefined
      const route = ctx.ui.router.current()
      if (route.type !== "session") {
        ctx.ui.toast.show({ title: "agent-plus", message: "Open a session first.", variant: "warning" })
        return
      }
      const agent = ctx.data.session.get(route.sessionID)?.agent
      if (!agent) return
      log(`tui: settings open agent=${agent}`, agent)
      const flip = async (row: (typeof ROWS)[number]) => {
        const { file, text } = await agentFile(directory, agent)
        if (!file) return
        const cur = frontmatter(text)[row.key]
        const value = !cur || cur === (row.off ?? "off") ? (row.on ?? "on") : (row.off ?? "off")
        await writeAgentSetting(directory, agent, row.key, value)
        log(`tui: settings set agent=${agent} ${row.key}=${value}`, agent)
      }
      while (true) {
        reopening = false
        const { file, text } = await agentFile(directory, agent)
        if (!file) {
          ctx.ui.toast.show({ title: "agent-plus", message: `No file found for agent "${agent}".`, variant: "warning" })
          return
        }
        const keys = frontmatter(text)
        setDebug(agent, keys.debug !== "off")
        const pick = await ctx.ui.dialog.select({
          title: `agent-plus · ${agent}`,
          current: focusKey,
          options: ROWS.map((row) => ({
            title: row.title ?? row.key,
            value: row.key,
            footer: keys[row.key] ? keys[row.key].split("\n")[0].slice(0, 40) : "default",
          })),
          actions: [
            {
              bind: "space",
              title: "toggle",
              onTrigger: (key: string) => {
                const row = ROWS.find((r) => r.key === key)
                if (!row || row.kind !== "toggle") return
                void flip(row).then(() => {
                  focusKey = key
                  reopening = true
                  ctx.ui.dialog.clear() // closes this select; the loop below reopens it with fresh values
                })
              },
            },
          ],
        })
        if (reopening) continue
        if (!pick) return
        focusKey = pick
        const row = ROWS.find((r) => r.key === pick)
        if (!row) continue
        if (row.kind === "toggle") {
          const on = row.on ?? "on"
          const off = row.off ?? "off"
          const cur = keys[row.key]
          const choice = await ctx.ui.dialog.select({
            title: row.key,
            current: cur,
            options: [
              { title: `default (${row.defaultLabel})`, value: "\u0000default", footer: !cur ? "current" : "" },
              { title: on, value: on, footer: cur === on ? "current" : "" },
              { title: off, value: off, footer: cur === off ? "current" : "" },
            ],
          })
          if (choice === "\u0000default") await removeAgentSetting(directory, agent, row.key)
          else if (choice) await writeAgentSetting(directory, agent, row.key, choice)
          continue
        }
        if (row.kind === "choice") {
          let values = row.values ?? []
          let title = row.key
          if (row.key === "reasoning_effort") {
            const levels = await probeReasoningEffort(agent)
            if (levels) values = values.filter((v) => levels.includes(v))
            else title = `${row.key} · supported values unknown`
          }
          const choice = await ctx.ui.dialog.select({
            title,
            current: keys[row.key],
            options: [
              { title: row.offLabel ?? "off", value: "off", footer: !keys[row.key] ? "current" : "" },
              ...values.map((v) => ({ title: row.labels?.[v] ?? v, value: v, footer: keys[row.key] === v ? "current" : "" })),
            ],
          })
          if (choice === "off") await removeAgentSetting(directory, agent, row.key)
          else if (choice) await writeAgentSetting(directory, agent, row.key, choice)
          continue
        }
        if (row.kind === "preset") {
          const names = row.presets ?? []
          let pendingEdit = false
          const choice = await ctx.ui.dialog.select({
            title: row.key,
            options: [
              ...names.map((p) => ({ title: p, value: p, footer: keys[row.key] === p ? "current" : "" })),
              { title: "edit…", value: "\u0000edit", footer: keys[row.key] && !names.includes(keys[row.key]) && keys[row.key] !== "off" ? "current" : "" },
              { title: "off", value: "off", footer: keys[row.key] === "off" ? "current" : "" },
            ],
            actions: [
              {
                bind: "space",
                title: "edit",
                onTrigger: (v: string) => {
                  if (v !== "\u0000edit") return
                  pendingEdit = true
                  ctx.ui.dialog.clear()
                },
              },
            ],
          })
          const editValue = () => {
            const cur = keys[row.key] ?? ""
            return cur && !names.includes(cur) && cur !== "off" ? cur : ""
          }
          if (pendingEdit || choice === "\u0000edit") {
            const typed = await ctx.ui.dialog.prompt({ title: row.key, value: editValue() })
            if (typed !== undefined && typed.trim()) await writeAgentSetting(directory, agent, row.key, typed.trim())
            continue
          }
          if (!choice) continue
          if (choice === "off") await removeAgentSetting(directory, agent, row.key)
          else await writeAgentSetting(directory, agent, row.key, choice)
          continue
        }
        if (row.kind === "reminder") {
          let pendingEdit = false
          const choice = await ctx.ui.dialog.select({
            title: "reminder",
            options: [
              { title: `default (${row.defaultLabel})`, value: "\u0000default", footer: !keys[row.key] ? "current" : "" },
              ...reminderNames.map((p) => ({ title: p, value: p, footer: keys[row.key] === p ? "current" : "" })),
              { title: "edit…", value: "\u0000edit", footer: keys[row.key] && !reminderNames.includes(keys[row.key]) && keys[row.key] !== "off" ? "current" : "" },
              { title: "off", value: "off", footer: keys[row.key] === "off" ? "current" : "" },
            ],
            actions: [
              {
                bind: "space",
                title: "edit",
                onTrigger: (v: string) => {
                  if (v !== "\u0000edit") return // space is inert on names and off
                  pendingEdit = true
                  ctx.ui.dialog.clear() // closes this select; the edit prompt opens below
                },
              },
            ],
          })
          const editValue = () => {
            const cur = keys[row.key] ?? ""
            return cur && !reminderNames.includes(cur) && cur !== "off" ? cur : ""
          }
          if (pendingEdit || choice === "\u0000edit") {
            const typed = await ctx.ui.dialog.prompt({ title: "reminder", value: editValue() })
            if (typed !== undefined && typed.trim()) await writeAgentSetting(directory, agent, row.key, typed.trim())
            continue
          }
          if (!choice) continue
          if (choice === "\u0000default") await removeAgentSetting(directory, agent, row.key)
          else await writeAgentSetting(directory, agent, row.key, choice)
          continue
        }
        // thinking_budget: probe the server first, so it records which request names it accepts.
        if (row.key === "thinking_token_budget") await probeReasoningEffort(agent)
        const textChoice = await ctx.ui.dialog.select({
          title: row.title ?? row.key,
          options: [
            { title: `default (${row.defaultLabel})`, value: "\u0000default", footer: !keys[row.key] ? "current" : "" },
            { title: "edit…", value: "\u0000edit", footer: keys[row.key] ? "current" : "" },
          ],
        })
        if (textChoice === "\u0000default") await removeAgentSetting(directory, agent, row.key)
        else if (textChoice === "\u0000edit") {
          const typed = await ctx.ui.dialog.prompt({ title: row.title ?? row.key, value: keys[row.key] ?? "" })
          if (typed === undefined) continue
          if (typed.trim()) await writeAgentSetting(directory, agent, row.key, typed.trim())
          else await removeAgentSetting(directory, agent, row.key)
        }
      }
    }
    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "agent-plus.settings",
          title: "Agent-plus settings",
          group: "agent-plus",
          slash: { name: "agent-plus" },
          palette: true,
          run: () => void openSettings(),
        },
      ],
    }))

    return () => {
      clearInterval(timer)
      unwatchFile(statusFile, readStatus)
      unwatchFile(verifierFile, readVerifier)
      unwatchFile(adaptiveFile, readAdaptive)
      unwatchFile(probeStatusFile, readProbe)
      stop()
    }
  },
}
