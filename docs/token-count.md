# Startup token count

OpenCode's own server reports the prompt broken into pieces with token counts.
This is the accurate source — not an external tokenizer.

## Endpoint

`GET http://127.0.0.1:<port>/api/experimental/session/<sessionID>/context/usage`

- Port: the local server port (check `lsof -nP -iTCP -sTCP:LISTEN | grep opencode`).
- Auth: HTTP Basic, username `opencode`, password from `~/.local/state/opencode/service.json` (XDG state dir; `XDG_STATE_HOME` overrides).
- Session ID: env var `OPENCODE_SESSION_ID`.

## One-line command

```bash
curl -s -u "opencode:$(node -pe 'require((process.env.XDG_STATE_HOME||process.env.HOME+"/.local/state")+"/opencode/service.json").password')" \
  "http://127.0.0.1:<port>/api/experimental/session/<sessionID>/context/usage" \
| node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const p=JSON.parse(d).data.prompt;let s=0,t=0;for(const x of p.system)s+=x.tokens;for(const x of p.tools)t+=x.tokens;console.log("system:",p.system.length,"=",s);console.log("tools:",p.tools.length,"=",t);console.log("TOTAL:",s+t)})'
```

## What it returns

- `prompt.system[]` — each system piece with `label`, `source`, `tokens`.
- `prompt.tools[]` — each tool with `label`, `tokens`.

## Notes

- Tool schemas dominate the count. Biggest single item seen: `automation_create` (~1255 tokens).
- The `agentsview` MCP tools add ~2000 tokens; disabling that server is the biggest cut.
- External tokenizers (tiktoken/cl100k) overcount vs the app's counter. Use this endpoint.
