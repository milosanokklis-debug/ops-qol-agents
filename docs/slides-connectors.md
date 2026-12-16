# Slides maker: the claude.ai connector tools

Recorded 2026-12-16 on agent@zeepo with Claude Code 2.1.328, from a headless `claude -p` signed in with the full
claude.ai login (no `CLAUDE_CODE_OAUTH_TOKEN`, no `--strict-mcp-config`). The input schemas of the tools the slides
maker may use are in `test/fixtures/slides-connector-tools.json`; `src/slides/guard.ts` relies on these argument names.

## What the slides maker uses

| Tool | Argument names the guard checks |
|---|---|
| `mcp__claude_ai_Google_Drive__copy_file` | `fileId` (source), `title` |
| `mcp__claude_ai_Google_Drive__get_file_metadata` | `fileId` |
| `mcp__claude_ai_Google_Drive__create_file` | `base64Content`, `contentMimeType`, `textContent` |
| `mcp__claude_ai_Google_Drive__share_file` | `fileId`, `role`, `permissionId` (`"anyoneWithLink"`), `emailAddress`, `chatSpaceId` |
| `mcp__claude_ai_Google_Drive__trash_file` | `fileId` |
| `mcp__claude_ai_Google_Slides__read_presentation` | `presentationId` |
| `mcp__claude_ai_Google_Slides__read_slide_page` | `presentationId`, `pageId` |
| `mcp__claude_ai_Google_Slides__read_slide_page_thumbnail` | `presentationId`, `pageId` |
| `mcp__claude_ai_Google_Slides__update_presentation` | `presentationId`, `requests` |

## Findings

- `update_presentation` takes raw Slides `batchUpdate` requests (`requests: object[]`), so Node can generate every
  request and the guard can compare a SHA-256 of their canonical JSON.
- `copy_file` returns the new File object (its `id`). Without a `title` the copy is named "Copy of <original title>";
  it lands next to the original, or in My Drive when the user cannot write to that folder.
- `create_file` accepts binary content as `base64Content` with `contentMimeType`. Its description also offers a
  file reference, `sha256:<64 lowercase hex>:<absolute path>`, that "the app fills in" when the call runs. The slides
  maker uses that reference so the image bytes never pass through the model. Whether Claude Code (not the claude.ai
  app) fills it in is not verified: if it does not, the upload or the insert fails and the image becomes an open
  issue while the deck still builds.
- `read_slide_page_thumbnail` returns a thumbnail URL with width and height, not the image. The run reads the URL from
  the guard's record of the tool's response and downloads the PNG (https, `*.googleusercontent.com` only, no
  credentials), then a tool-less review call sees the images.
- Hooks: a PreToolUse hook gets `tool_name`, `tool_input` and `mcp_server` for a connector call; a failed call fires
  PostToolUseFailure with `error`. The stream-json `system/init` event lists each server's `status` under
  `mcp_servers` (`"claude.ai Google Drive"`, `"claude.ai Google Slides"`).
- With a `claude setup-token` token (`CLAUDE_CODE_OAUTH_TOKEN`) the connectors do not load.
