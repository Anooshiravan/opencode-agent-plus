import { expect, test } from "bun:test"
import { isSafeToolCall } from "./safetoolcall"

const safe = (cmd: string) => isSafeToolCall("shell", [cmd])

test("read-only tools are safe", () => {
  for (const a of ["read", "glob", "grep", "websearch", "skill"]) expect(isSafeToolCall(a, [])).toBe(true)
})

test("safe shell commands", () => {
  for (const c of ["ls", "cat f", "git status", "git log --oneline", "docker compose ps", "npm ls", "node --version", "psql -c 'select 1'"])
    expect(safe(c)).toBe(true)
})

test("safe git -C and read-only subcommands", () => {
  for (const c of [
    "git -C /tmp/repo status",
    "git -C /tmp/repo -C /tmp/other log --oneline",
    "git --no-pager -C /tmp/repo log --oneline",
    "git log --oneline",
    "git rev-list --count HEAD",
    "git branch",
    "git branch --list",
    "git remote",
    "git remote -v",
  ]) expect(safe(c)).toBe(true)
})

test("unsafe commands and flags", () => {
  for (const c of [
    "rm -rf /", "git branch -D x", "find . -exec rm {} ;", "sort -o out f",
    "git log --output=f", "node script.js", "env rm x", "ssh -o ProxyCommand=x host",
    "git -C /tmp/repo push origin main", "git -C /tmp/repo log --output=f",
    "git -C /tmp/repo branch -D x", "git -C /tmp/repo branch --move x y",
    "git -C /tmp/repo remote add origin url", "git -C /tmp/repo remote remove origin",
    "git -C /tmp/repo remote set-url origin url", "git -C /tmp/repo remote prune origin",
    "git -C /tmp/repo", "git -C", "git --git-dir status push",
    'echo "$(touch /tmp/automode-pwn)"', 'echo "`touch /tmp/automode-pwn`"',
    "sort -oout file", "docker --host ps run image", "docker compose config -o out.yml",
    "npm --prefix ls run-script evil", "ssh -oProxyCommand=true host ls", "ssh -E/tmp/automode-pwn host ls",
    "psql -c 'with x as (delete from foo returning *) select * from x'",
    "psql -c 'explain analyze delete from foo'", "psql -c 'select 1' -o /tmp/automode-pwn",
    "sqlite3 -cmd .shell\\ touch\\ /tmp/automode-pwn db '.schema'",
    "git -C /tmp/repo diff --ext-diff", "git -C /tmp/repo diff --textconv", "git -C /tmp/repo log --ext-diff",
  ])
    expect(safe(c)).toBe(false)
})

test("compound commands need every part safe", () => {
  expect(isSafeToolCall("shell", ["ls", "cat f"])).toBe(true)
  expect(isSafeToolCall("shell", ["ls", "rm x"])).toBe(false)
  expect(safe("echo $(whoami)")).toBe(false)
})

test("corner cases", () => {
  expect(isSafeToolCall("shell", [])).toBe(false) // no resources
  expect(safe("")).toBe(false) // empty command
  expect(safe("ls; rm x")).toBe(false) // semicolon hides a write
  expect(safe("cat `whoami`")).toBe(false) // backtick substitution
  expect(safe("git status --output=f")).toBe(false) // git write flag
  expect(safe("docker compose down")).toBe(false) // not a read subcommand
  expect(safe("sqlite3 db '.dump'")).toBe(false) // not a read-only dot
  expect(safe("ssh host")).toBe(false) // bare ssh is a shell
  expect(safe("ssh host ls")).toBe(true) // remote read command
  expect(safe("ssh host ls -l")).toBe(true) // remote flags belong to the remote command
  expect(safe("psql -X -c 'select 1'")).toBe(true) // read-only psql option
})
