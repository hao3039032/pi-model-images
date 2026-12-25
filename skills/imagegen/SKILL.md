---
name: imagegen
description: Generate images from text descriptions, or edit existing images based on specific instructions. Use it when the user requests an image based on a scene description (diagram, portrait, comic, meme, or any other visual), or wants to modify an attached or previously generated image (adding/removing elements, altering colors, improving quality/resolution, transforming style such as cartoon or oil painting).
---

# imagegen — image generation & editing CLI

This skill bundles a zero-dependency Node CLI (`scripts/imagegen.mjs`) that calls the OpenAI Images API directly, or the Google Interactions API (`POST {geminiBaseUrl}/interactions`, `Api-Revision: 2026-05-20`) for Google Gemini / Nano Banana image models — the channel is picked automatically from the model id. It works with any model/provider because it never depends on the chat protocol.

## When to use

Use this CLI whenever the user asks to create or edit an image (drawing, diagram, portrait, comic, meme, photo, style change, transparent background/cutout). Do not use other tools for image editing unless the user explicitly requests it.

## Invocation

One invocation submits exactly one generation request (one prompt + one option set). Never batch multiple prompts into one call — run the CLI once per prompt, or orchestrate repeated calls (e.g. codemode). A single generation may take several reference images and may return several output images.

Resolve the script path against this skill's directory (the parent of this `SKILL.md`). Before running the examples below, change into that directory and initialize `SKILL_DIR` in the same shell:

```bash
export SKILL_DIR="$(pwd -P)"
node "$SKILL_DIR/scripts/imagegen.mjs" --help
```

For agent invocations in separate shells, set `SKILL_DIR` to the resolved absolute skill directory in each invocation, or substitute the quoted absolute script path directly. Do not run the setup from an unrelated working directory.

```bash
node "${SKILL_DIR:?Set SKILL_DIR to the skill directory first}/scripts/imagegen.mjs" --prompt "A watercolor painting of a mountain lake at dawn"
```

Generate a brand-new image (omit `--image`/`--last-images` entirely). This example explicitly requests transparency; omit `--background transparent` to use the configured background (default `auto`), or replace `transparent` with `opaque` or `auto`:

```bash
node "${SKILL_DIR:?Set SKILL_DIR to the skill directory first}/scripts/imagegen.mjs" --prompt "A red apple sticker with a transparent background" --background transparent
```

Google Nano Banana works the same way — pass a `gemini-*` model id and the CLI switches to the Interactions API by itself (a `models/` prefix is accepted and dropped). Gemini-only extras: `--aspect-ratio`, `--thinking-level`, and `--size` resolution tiers (`512`/`1K`/`2K`/`4K`/`8K`):

```bash
node "${SKILL_DIR:?Set SKILL_DIR to the skill directory first}/scripts/imagegen.mjs" --prompt "A product photo of a glass perfume bottle on wet slate" --model gemini-nano-banana-3 --aspect-ratio 16:9 --size 2K --thinking-level high
```

Transparent cutout on Nano Banana 3 (the `--background`/`--transparent` flags map onto `response_format.background` for Gemini models; leave them out otherwise):

```bash
node "${SKILL_DIR:?Set SKILL_DIR to the skill directory first}/scripts/imagegen.mjs" --prompt "A flat sticker sheet of retro robots, glossy vinyl" --model gemini-nano-banana-3 --transparent
```

Image-to-image with Nano Banana 2.1 — reference images are sent as inline base64 image blocks ahead of the text instruction:

```bash
node "${SKILL_DIR:?Set SKILL_DIR to the skill directory first}/scripts/imagegen.mjs" --prompt "replace the slogan on the signboard with OPEN 24/7, keep everything else" --model gemini-nano-banana-2.1 --image "/abs/path/shop.jpg"
```

Edit local images — pass up to 16 paths (the OpenAI API limit for gpt-image models) when every target image has a local path. Replace the two example file paths below with existing image paths:

```bash
node "${SKILL_DIR:?Set SKILL_DIR to the skill directory first}/scripts/imagegen.mjs" --prompt "make the sky sunset-colored" --image "/abs/path/a.png" --image "/abs/path/b.png"
```

Edit recent conversation images — only when a target image has no local file path. `N` is the smallest number of recent images (1-16) covering every target; relative paths resolve against the current working directory:

```bash
node "${SKILL_DIR:?Set SKILL_DIR to the skill directory first}/scripts/imagegen.mjs" --prompt "remove the background clutter" --last-images 1
```

## Flags

| Flag | Description |
|---|---|
| `--prompt <text>` | Required. Description of the desired image, or the edit instructions. |
| `--background <mode>` | `transparent` / `opaque` / `auto` (default `auto`, matching codex). Use `transparent` only for transparency/cutout/background-removal requests; for edits preserve existing transparency unless asked. Gemini / Nano Banana models: the field is sent only when the flag is given explicitly — the config default `auto` is omitted because several Nano Banana models reject it — and Nano Banana 3 supports `--transparent` cutouts. |
| `--transparent` | Shortcut for `--background transparent`. |
| `--image <path>` | Repeatable, up to 16 (OpenAI gpt-image API limit; each png/webp/jpg must be under 50MB — the CLI rejects larger files). |
| `--last-images <N>` | 1-16. Use the last N images from the current pi session (works inside pi's shell via `PI_SESSION_FILE`). |
| `--n <count>` | Request multiple images from this one generation (1-10, default 1). Every returned image is saved and marked. Gemini models: sent as that many parallel requests. |
| `--model/--size/--quality` | One-off overrides; defaults come from config. `--quality` takes `low` / `medium` / `high` / `auto`, plus `xhigh` / `max` on GPT Image 2.5 / 2.6 Sunburst & Flare (standard PNG/JPEG/WebP output only — cannot be combined with a transparent background). `--size` takes `auto`, the fixed sizes, or a custom `WIDTHxHEIGHT` on Sunburst & Flare (multiples of 16, max 3840, aspect ratio 1:3–3:1). Gemini models: `--size` takes `auto`, a resolution tier `512` / `1K` / `2K` / `4K` / `8K`, or a custom `WIDTHxHEIGHT` (not together with `--aspect-ratio`). `--quality` and `--complexity` are OpenAI-only and rejected for Gemini models. |
| `--aspect-ratio <ratio>` | Gemini models only: `1:1` / `3:2` / `2:3` / `3:4` / `4:3` / `4:5` / `5:4` / `9:16` / `16:9` / `21:9` / `1:4` / `4:1` / `1:8` / `8:1`. Not sent unless specified; also settable via `PI_IMAGEGEN_ASPECT_RATIO` or the config file. |
| `--thinking-level <level>` | Gemini models only: `minimal` / `medium` / `high`. Not sent unless specified (the model then uses its default); also settable via `PI_IMAGEGEN_THINKING_LEVEL` or the config file. |
| `--complexity <level>` | `low` / `medium` / `high` — GPT Image 2.6 planning effort, independent of `--quality` and at no extra cost. Not sent unless specified (the 2.6 model then defaults to `high`); older models do not accept it. Use `low` for local edits such as changing a background or a signboard, `high` for dense text and complex compositions. |
| `-o, --output <path>` | Additionally copy the result to this path (file for a single image; directory for multiple, created if missing). Overwrites an existing file at the target path. The canonical copy stays in the image dir (`imageDir`, default `~/.pi/images`) so display and `--last-images` keep working. Use it when the user wants the image at a specific path; it does not change where images are saved (there is no `--image-dir` flag — set `imageDir` / `PI_IMAGEGEN_IMAGE_DIR` instead). |
| `--timeout <sec>` | Request timeout (default 300). |

Never provide both `--image` and `--last-images`. If neither mechanism can include every target image, ask the user to attach the missing images again, then generate directly without reconfirmation.

`--aspect-ratio` / `--thinking-level` are rejected for OpenAI models and `--quality` / `--complexity` for Gemini models, so a flag left over from the other channel never reaches the API silently.

## Configuration

Read from `~/.pi/agent/pi-model-images.json` (`baseUrl` / `apiKey` / `model` / `size` / `quality` / `background` / `complexity` / `geminiBaseUrl` / `geminiApiKey` / `aspectRatio` / `thinkingLevel` / `imageDir`), overridable via `PI_IMAGEGEN_*` env vars (`apiKey` falls back to `OPENAI_API_KEY`). `imageDir` is where generated images are saved (created if missing): `PI_IMAGEGEN_IMAGE_DIR` > config `imageDir` > `~/.pi/images`, with `~`, `$VAR` / `${VAR}` references and relative paths (against the current working directory) expanded; empty values count as unset, and both the CLI and the extension re-read it on every save, so no restart is needed. `complexity` (`low` / `medium` / `high`, GPT Image 2.6) is optional: when unset it is not sent. The Gemini side mirrors that: `aspectRatio` and `thinkingLevel` are optional and omitted when unset, and the OpenAI-only `quality` / `complexity` (and a config `background: "auto"`) are ignored for Gemini models — just as `aspectRatio` / `thinkingLevel` are ignored for OpenAI models — so switching `--model gemini-nano-banana-3` needs no config edits.

Google channel keys and endpoints: `geminiApiKey` falls back to `PI_IMAGEGEN_GEMINI_API_KEY` > `geminiApiKey` > `PI_IMAGEGEN_API_KEY` / `apiKey` > `GEMINI_API_KEY` > `GOOGLE_API_KEY` (config values support the `$VAR` / `${VAR}` reference convention). `geminiBaseUrl` falls back to `PI_IMAGEGEN_GEMINI_BASE_URL` > `geminiBaseUrl` > the configured `baseUrl` with its version mapped onto Google's (`/v1` → `/v1beta`, `/v1beta` / `/v1beta1` kept, anything else gets `/v1beta` appended — so one LiteLLM / gateway base serves both channels) > `https://generativelanguage.googleapis.com/v1beta`. Requests go to `POST {geminiBaseUrl}/interactions` with the `x-goog-api-key` header and `Api-Revision: 2026-05-20`. If the CLI reports a missing API key, tell the user to set `apiKey` (or `geminiApiKey` for Google) in that file.

## Output & behavior

- Generation can take a few minutes — run it once with an adequate shell-tool timeout (e.g. 360 seconds) and wait; avoid duplicate parallel calls for the same image.
- On success stdout ends with one `PI_IMAGEGEN_FILE <path>` marker line per image. The pi-model-images extension automatically injects those images into the conversation (inline display) — **do not re-render the image in your response as Markdown or a file link**; mentioning the plain path is fine. If that extension is not active, embed `![image](file://<path>)` instead.
- If you need a generated image at another path, use `--output <path>` (or copy it) and leave the canonical copy in the image dir (default `~/.pi/images`) in place unless the user explicitly asks you to delete it.
- On failure the CLI exits non-zero with an `imagegen: ...` message on stderr; report it to the user.
- A failed `--output` copy is not a generation failure: the CLI still exits 0 and prints the markers, preceded by `Warning: ...` lines. Tell the user the copy failed (the image is still in the image dir).
