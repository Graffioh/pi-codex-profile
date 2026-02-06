# pi-codex-profile

Simple Codex profile extension for [pi coding agent](https://github.com/badlogic/pi-mono/).

It gives you two things:

1. A `/codex-mode` command to quickly switch to the best available Codex model and set thinking level. (it is applied anyway after `/reload`)
2. An `apply_patch` tool compatible with Codex-style patch format (`*** Begin Patch`, `*** Update File`, etc).

## Install

```bash
pi install npm:pi-codex-profile
```

## What it does

### 1) `/codex-mode` command

Usage:

```bash
/codex-mode
/codex-mode medium
/codex-mode high
/codex-mode xhigh
```

Behavior:
- Tries these models in order: `gpt-5.3-codex`, `gpt-5.2-codex`, `gpt-5.1-codex-max`
- Sets thinking level (`high` by default)
- Shows status in the UI: `Codex profile: ON`

### 2) Codex quality profile

Based on this: https://developers.openai.com/cookbook/examples/gpt-5/codex_prompting_guide

When a Codex model is active, the extension appends a short quality profile to the system prompt (focused edits, safe parallelism, verification before finishing, etc).

### 3) `apply_patch` tool

Adds a tool named `apply_patch` so Codex-style patches can be applied directly.

Supported operations:
- `*** Add File:`
- `*** Update File:` (including `*** Move to:`)
- `*** Delete File:`

## Example patch

```text
*** Begin Patch
*** Update File: src/example.ts
@@
-old line
+new line
*** End Patch
```

## License

MIT
