# pi-model-images

Image-generation support for [pi](https://github.com/earendil-works/pi) coding agent.

## What it does

Models that generate images natively (responses `image_generation_call`, OpenRouter-style `delta.images`, data-URI emitters) ship image bytes in protocol fields that pi's stock parsers drop — you never see the picture. This package fixes the whole pipeline **without adding providers, switching models, or registering any tools**:

1. **imagegen CLI + skill (v0.2, replaces the former registered `imagegen` tool)** — a zero-dependency Node CLI (`skills/imagegen/scripts/imagegen.mjs`) that calls the OpenAI Images API directly (`POST {base}/images/generations` for new images, `POST {base}/images/edits` for edits), and Google Gemini / Nano Banana image models natively through the Google Interactions API (`POST {geminiBaseUrl}/interactions`, `Api-Revision: 2026-05-20`) — the channel is picked automatically from the model id. It is distributed as a pi skill: the model sees only a one-line skill description in its system prompt (loaded on demand), and invokes the CLI through the ordinary bash tool — keeping the tool list lean. Works with **any** model and provider — `openai-responses`, `openai-completions`, even `anthropic-messages` — because it never depends on the chat protocol. Supports:
   - text-to-image generation (`--prompt`)
   - background control (`--background transparent|opaque|auto`, default `auto` matching codex; `--transparent` shorthand)
   - GPT Image 2.6 planning effort (`--complexity low|medium|high`; omitted from the request unless set)
   - Google Gemini / Nano Banana models (`gemini-nano-banana-3`, `gemini-nano-banana-2.1`, `gemini-3.1-flash-image`, `gemini-2.5-flash-image`, … — a `models/`, `gemini/` or `vertex_ai/` prefix is accepted): aspect ratio (`--aspect-ratio`, 14 ratios), resolution tiers (`--size 512|1K|2K|4K|8K` or custom `WIDTHxHEIGHT`), thinking budget (`--thinking-level minimal|medium|high`), transparent background on Nano Banana 3, and image-to-image through the same `--image` / `--last-images` flags
   - editing local images (`--image`, repeatable, up to 16 — the OpenAI API limit for gpt-image models)
   - editing recent conversation images with no local path (`--last-images N`, up to 16 — reads the current session via `PI_SESSION_FILE`)
   - requesting several images from one generation (`--n`, 1-10; every returned image is saved and marked)
   - copying the result to a user-requested path (`--output`/`-o`; the canonical content-addressed copy stays in the image dir)
   - a configurable, persistent image directory (`imageDir` in the config file or `PI_IMAGEGEN_IMAGE_DIR`, default `~/.pi/images/`; `~`, `$VAR` / `${VAR}` and relative paths are expanded — there is no `--image-dir` flag, `-o / --output` is the per-call "also copy it over here" on top)
   - one-off `--model/--size/--quality` overrides and `--timeout`

   One invocation submits exactly one generation request — arrays of generation specs are intentionally not supported; run the CLI once per prompt (or orchestrate repeated calls, e.g. via codemode).

   On success the CLI prints one `PI_IMAGEGEN_FILE <path>` marker line per image at the end of its stdout. This package's extension scans every tool result for those markers and **injects the referenced images back into the tool result as image blocks**: pi renders them inline (kitty/iterm2), the model can reason about and iteratively edit them, and they persist in the session — exactly what the former tool result provided.

2. **Same-name provider takeover** — every `models.json` provider speaking `openai-responses` or `openai-completions` is re-registered with an identical model list plus an image-aware stream wrapper:
   - responses: `image_generation_call` output items → message items carrying markdown
   - completions: `choices[].delta.images` (OpenRouter convention) → `delta.content` markdown
   - anthropic-messages providers are left untouched (no protocol image field); they are covered by the CLI
3. **Generic data-URI catcher** — a `message_end` hook watches every assistant message regardless of provider; `data:image/...;base64` embedded in text is saved and rewritten to `file://` markdown.
4. **Inline display** — CLI-generated images are injected into tool results as `ImageContent` blocks that pi renders inline; stream-captured images are delivered as display-only custom messages rendered via pi-tui's `Image` component. The image bytes stay out of the text transcript.
5. **Context sanitizer** — outgoing requests replace `![image](file://…)` with `[image]` so upstream models never receive dead local links.

Images are saved to the configured image directory — `imageDir` in the config file, overridden by `PI_IMAGEGEN_IMAGE_DIR`, default `~/.pi/images/` (content-addressed). The default directory stays whitelisted after a custom `imageDir` is configured, so sessions recorded before the change still display, sanitize and feed `--last-images`. Sessions render in both kitty/iterm2 terminals and [pi-agent-desktop](https://github.com/abcwyc/pi-agent-desktop) (whose web UI proxies `file://` markdown images through `/api/files`).

### Desktop result presentation

The CLI remains protocol-independent: it only saves images and prints `PI_IMAGEGEN_FILE` markers.
When the extension appends images to a top-level tool result, it also merges
`details.modelImages = { version: 1, outputs: [{ blockIndex, kind: "generated-image", filePath }] }`.
`blockIndex` addresses the final result's original `content` array; only newly injected images
are tagged. Existing tool details and `structuredContent` are preserved, and pixels are not
duplicated in this metadata. Desktop clients can show these deliverables outside a collapsed
execution trace without promoting ordinary `read` images or screenshots. Nested CLI calls keep
the explicit `model-image` custom-message route. No CLI flags or TUI renderer changes are needed.

## Install

```bash
pi install git:github.com/hao3039032/pi-model-images
```

## imagegen CLI configuration

The CLI talks to the OpenAI Images API on its own — and to the Google Interactions API for Gemini models — configured in its own dedicated config file `~/.pi/agent/pi-model-images.json` (the same convention as pi-plan-mode's `pi-plan-mode.json` and pi-web-access's `web-search.json`; the agent dir honors `PI_CODING_AGENT_DIR`):

```json
{
	"baseUrl": "https://api.openai.com/v1",
	"apiKey": "sk-...",
	"model": "gpt-image-2.6-sunburst",
	"size": "auto",
	"quality": "auto",
	"background": "auto",
	"imageDir": "~/.pi/images"
}
```

| Field | Default | Description |
|---|---|---|
| `apiKey` | `OPENAI_API_KEY` env | API key (required). Supports pi's `$ENV_VAR` / `${ENV_VAR}` reference convention |
| `baseUrl` | `https://api.openai.com/v1` | Base URL of the Images API (any OpenAI-compatible gateway works). Also the fallback for `geminiBaseUrl` — see below |
| `model` | `gpt-image-2.6-sunburst` | Image model (any Images API model id; use `gpt-image-1` for older deployments). Any `gemini-*` id (optionally prefixed with `models/`, `gemini/` or `vertex_ai/`) is routed to the Google Interactions API instead |
| `size` | `auto` | `1024x1024` / `1536x1024` / `1024x1536` / `auto`, or a custom `WIDTHxHEIGHT` on GPT Image 2.5 / 2.6 Sunburst & Flare (multiples of 16, max 3840, aspect ratio 1:3–3:1). Gemini models: `auto`, a resolution tier `512` / `1K` / `2K` / `4K` / `8K`, or a custom `WIDTHxHEIGHT` (not together with `aspectRatio`) |
| `quality` | `auto` | `low` / `medium` / `high` / `auto`; GPT Image 2.5 / 2.6 Sunburst & Flare also accept `xhigh` / `max` (standard PNG/JPEG/WebP output only — not with a transparent background). OpenAI models only — ignored for Gemini models |
| `background` | `auto` | `transparent` / `opaque` / `auto` (codex sends `auto`; `gpt-image-2` accepts only `auto`/`opaque`, while `gpt-image-1.x` and `gpt-image-2.5` accept all three). Gemini models: sent only when the flag / env var is given explicitly or the value is not `auto` — several Nano Banana models reject the field |
| `complexity` | omitted | `low` / `medium` / `high` — GPT Image 2.6 planning effort, independent of `quality`, no extra cost. Not sent when unset (older models do not accept it). OpenAI models only — ignored for Gemini models |
| `geminiBaseUrl` | derived | Base URL of the Google Interactions API: `PI_IMAGEGEN_GEMINI_BASE_URL` > this field > the configured `baseUrl` with its version mapped onto Google's (`/v1` → `/v1beta`, `/v1beta` / `/v1beta1` kept, anything else gets `/v1beta` appended, so one LiteLLM / gateway base serves both channels) > `https://generativelanguage.googleapis.com/v1beta`. Requests go to `POST {geminiBaseUrl}/interactions` |
| `geminiApiKey` | derived | Google API key: `PI_IMAGEGEN_GEMINI_API_KEY` > this field (`$VAR` references supported) > `PI_IMAGEGEN_API_KEY` / `apiKey` > `GEMINI_API_KEY` > `GOOGLE_API_KEY` |
| `aspectRatio` | omitted | Gemini models only: `1:1` / `3:2` / `2:3` / `3:4` / `4:3` / `4:5` / `5:4` / `9:16` / `16:9` / `21:9` / `1:4` / `4:1` / `1:8` / `8:1`. Not sent when unset; ignored for OpenAI models |
| `thinkingLevel` | omitted | Gemini models only: `minimal` / `medium` / `high` (maps onto `generation_config.thinking_level`). Not sent when unset; ignored for OpenAI models |
| `imageDir` | `~/.pi/images` | Where generated images are saved (created if missing): `PI_IMAGEGEN_IMAGE_DIR` > this field > the default. `~`, `$VAR` / `${VAR}` references and relative paths (resolved against the process cwd) are expanded; empty values count as unset. Read on every save — by the CLI and by the extension alike — so editing it needs no restart. Must be a string: the CLI fails fast on any other type (even when the env var is set), the extension reports it and keeps the default. The default `~/.pi/images` stays whitelisted for display, context sanitizing and `--last-images`, so earlier sessions keep working. `-o / --output` is separate: a per-call extra copy of one result |

Every field can be overridden per-invocation with environment variables: `PI_IMAGEGEN_API_KEY`, `PI_IMAGEGEN_BASE_URL`, `PI_IMAGEGEN_MODEL`, `PI_IMAGEGEN_SIZE`, `PI_IMAGEGEN_QUALITY`, `PI_IMAGEGEN_BACKGROUND`, `PI_IMAGEGEN_COMPLEXITY`, `PI_IMAGEGEN_GEMINI_BASE_URL`, `PI_IMAGEGEN_GEMINI_API_KEY`, `PI_IMAGEGEN_ASPECT_RATIO`, `PI_IMAGEGEN_THINKING_LEVEL`, `PI_IMAGEGEN_IMAGE_DIR` (CLI flag > env > config file > default; `apiKey` additionally falls back to `OPENAI_API_KEY`). The file is re-read on every CLI call, so edits apply immediately.

Request shape follows codex: `{"prompt", "background": "transparent"|"opaque"|"auto", "model", "quality", "size"}` as JSON against `/images/generations`, plus `"complexity"` only when it is set. Edits (`/images/edits`) use the standard OpenAI multipart/form-data contract — scalar fields plus one `image[]` file part per reference image — instead of a JSON body, which gateways commonly re-encode (e.g. as `application/x-www-form-urlencoded`) on the upstream hop, where it gets rejected. Requires Node ≥ 18 (bundled with the skill; pi's runtime already satisfies this).

Gemini models use the Google Interactions API instead: `POST {geminiBaseUrl}/interactions` with the `x-goog-api-key` header and `Api-Revision: 2026-05-20`, body `{"model", "input": [{"type": "image", "mime_type", "data"}…, {"type": "text", "text"}]}` (reference images as inline base64 blocks, edits included — always JSON, never multipart) plus `response_format: {"type": "image", "aspect_ratio", "image_size", "background"}` and `generation_config: {"thinking_level"}` only for the options that are set. Images are read from the `model_output` steps of the response (`outputs` is the fallback), `--n` runs that many parallel requests, and the OpenAI-only `quality` / `complexity` never cross over (explicit `--quality` / `--complexity` flags on a Gemini model fail fast, as do `--aspect-ratio` / `--thinking-level` on an OpenAI model).

## The skill

`skills/imagegen/SKILL.md` routes image create/edit requests to the CLI. The model sees only the skill's name + description at startup; full usage instructions are read on demand. The marker protocol (`PI_IMAGEGEN_FILE <path>`, keep in sync between CLI and extension) restores everything the registered tool provided: inline display, model iteration, and session persistence for follow-up edits.

## Migration from v0.1

The registered `imagegen` tool is **gone** (that is the point — fewer tools in the model's environment). Sessions recorded before v0.2 that replay an `imagegen` tool call will report an unknown-tool error; simply re-issue the request as a natural-language image task. Existing config files keep working (no key was renamed or removed), but two defaults changed: `model` is `gpt-image-2.5-sunburst` and `background` is `auto` (v0.1 sent `opaque`). To keep the old opaque output, set `"background": "opaque"` in the config file or `PI_IMAGEGEN_BACKGROUND=opaque`.

## Stream wrappers

The provider takeover delegates to pi-ai's built-in `openAIResponsesApi()` / `openAICompletionsApi()` with a wrapped `fetch`. The fetch pipes the SSE body through a `TransformStream` that rewrites image events in place:

- `response.output_item.done` with an `image_generation_call` item becomes a `message` item — pi-ai's parser lazily creates a text slot via `getOrCreateSlot`, so one rewritten event materializes the markdown with zero parser changes
- orphan `event:` lines are dropped together with their `data:` lines (an orphan breaks the OpenAI SDK parser)
- `response.completed`'s output array is rewritten too, so multi-MB base64 never flows through the SDK parser

Requires (for the stream-wrapper layer only): a provider entry in `~/.pi/agent/models.json` with `baseUrl` + `apiKey` + `models` and `api` set to `openai-responses` or `openai-completions` (e.g. [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)). The imagegen CLI itself works regardless.

## License

MIT
