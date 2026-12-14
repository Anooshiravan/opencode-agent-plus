# Reading wire captures

When `wire_capture` is on, every model call is saved as a pair of JSON files in
`<project>/.opencode-agent-plus/wire/`:

- `<ts>_<session>.json` — the outbound request (`url`, `headers`, `body`).
- `<ts>_<session>.resp.json` — the raw response. `body` is an SSE stream
  (`data: {...}` lines), not plain JSON.

The response `body` is a stream of chunks. Each chunk's `choices[0].delta`
carries either `content` (the answer) or `reasoning_content` (the thinking).
Don't grep it with a regex — escaped quotes break naive matching. Decode it:

## One-line command

```bash
python3 - "$FILE" <<'PY'
import json, sys
body = json.load(open(sys.argv[1]))["body"]
content = reasoning = ""
for line in body.splitlines():
    if not line.startswith("data: "):
        continue
    try:
        obj = json.loads(line[6:])
    except Exception:
        continue
    ch = obj.get("choices") or []
    if not ch:
        continue
    d = ch[0].get("delta") or {}
    content += d.get("content") or ""
    reasoning += d.get("reasoning_content") or ""
print("REASONING:", reasoning)
print("CONTENT:", content)
PY
```

## Find the latest response

```bash
ls -t .opencode-agent-plus/wire/*.resp.json | head -1
```

## Notes

- Wire files go to each session's own project directory, not the plugin dir.
  A session started elsewhere writes its own `.opencode-agent-plus/wire/`.
- Keep the last 32 files; older ones are rotated out.
- Pair a request and response by the shared `<ts>_<session>` base name.
