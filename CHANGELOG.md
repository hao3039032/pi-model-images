# Changelog

## [0.4.0] - 2026-12-24

### Added

- **Google Gemini / Nano Banana native channel (`POST {geminiBaseUrl}/interactions`, `Api-Revision: 2026-05-20`).** Any `gemini-*` model id (optionally prefixed with `models/`, `gemini/`, or `vertex_ai/`, e.g. `gemini-nano-banana-3`, `gemini-nano-banana-2.1`, `gemini-3.1-flash-image`) routes automatically to the Google Interactions API while OpenAI models stay on `/images/generations` and `/images/edits` unchanged.
  - `geminiBaseUrl` resolves from `PI_IMAGEGEN_GEMINI_BASE_URL` > config `geminiBaseUrl` > configured `baseUrl` with `/v1` mapped to `/v1beta` (`/v1beta`/`/v1beta1` preserved) > Google's default, so a single LiteLLM or compatible gateway serves both channels without extra config.
  - `geminiApiKey` resolves from `PI_IMAGEGEN_GEMINI_API_KEY` > config `geminiApiKey` > `PI_IMAGEGEN_API_KEY` / config `apiKey` > `GEMINI_API_KEY` > `GOOGLE_API_KEY`, sent via `x-goog-api-key`.
  - New Gemini flags & config/env fields: `--aspect-ratio` (14 ratios, `PI_IMAGEGEN_ASPECT_RATIO`), `--thinking-level minimal|medium|high` (`PI_IMAGEGEN_THINKING_LEVEL`), `--size` resolution tiers (`512`/`1K`/`2K`/`4K`/`8K`) or custom `WIDTHxHEIGHT`, `--transparent`/`--background` mapped to `response_format.background` only when explicitly requested (omitting GPT's default `auto`), JSON inline-base64 edits via `--image`/`--last-images`, `--n` parallel fan-out, and `steps` parsing that skips `thought` previews with `outputs` fallback.
  - Cross-protocol CLI flags fail fast (`--quality`/`--complexity` on Gemini; `--aspect-ratio`/`--thinking-level` on OpenAI; `--aspect-ratio` with custom `WIDTHxHEIGHT` on Gemini), while config values from the other protocol are ignored for seamless `--model` switching.
- **GPT-Image-2.6 `complexity` control.** Added `--complexity low|medium|high` (`PI_IMAGEGEN_COMPLEXITY` / config `complexity`), omitted from the request when unset so older models and gateways never receive it, plus documentation for `quality` `xhigh`/`max` and custom `WIDTHxHEIGHT` sizes on GPT Image 2.5 / 2.6 Sunburst & Flare.

## [0.3.0] - 2026-11-16

### Fixed

- **Provider-level compat survives the same-name takeover.** Layer 4 re-registers a `models.json` provider through `pi.registerProvider` so it can wrap image handling; pi builds an extension provider's models from the definitions the extension passed in and never re-applies the provider's own `compat`, so provider-level keys were silently dropped for every `openai-completions` / `openai-responses` provider. The victim was session affinity: `sendSessionAffinityHeaders` and `sessionAffinityFormat` stopped reaching the model, pi stopped sending `x-session-id`, and a router could no longer keep a session on the upstream that holds its prompt cache. Compat is now carried in `readWrapCandidates` and merged into each taken-over model (model-level wins, matching pi's own provider-then-model merge); the merge lives in `extensions/provider-compat.mjs` under regression coverage. `anthropic-messages` providers were never affected.
- Image edits are sent as `multipart/form-data` (`POST {base}/images/edits`), as the OpenAI Images API requires.

### Added

- `--output`/`-o` copies a generated image to a user-requested path; the canonical content-addressed copy stays in `~/.pi/images/`.
- `--n` requests several images from one generation (1-10); every returned image is saved and marked. Batch arrays of generation specs remain intentionally unsupported — run the CLI once per prompt.
- `--background transparent|opaque|auto` (shorthand `--transparent`) controls the image background, defaulting to `auto` to match codex; also configurable via `PI_IMAGEGEN_BACKGROUND` and the config file. The default model is now `gpt-image-2.5-sunburst`.
- Reference-image limit raised to the API's 16 (`--image` / `--last-images`).
- Generated images are tagged with `details.modelImages` for the desktop gallery.
- Codemode nested-call display, and review-loop fixes for the CLI + skill migration.
