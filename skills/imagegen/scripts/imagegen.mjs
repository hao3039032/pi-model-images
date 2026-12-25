#!/usr/bin/env node
/**
 * imagegen CLI — protocol-independent image generation & editing against the
 * OpenAI Images API, plus a native channel for Google Gemini / Nano Banana
 * image models (POST {geminiBaseUrl}/interactions, Google Interactions API,
 * Api-Revision 2026-05-20). Bundled with the pi-model-images skill and invoked
 * by the agent through the shell, replacing the former registered `imagegen`
 * tool (the tool list stays lean; the skill routes on demand).
 *
 * Configuration is identical to the former tool:
 *   ~/.pi/agent/pi-model-images.json  (agent dir honors PI_CODING_AGENT_DIR)
 *     { "baseUrl", "apiKey", "model", "size", "quality", "background", "complexity",
 *       "geminiBaseUrl", "geminiApiKey", "aspectRatio", "thinkingLevel", "imageDir" }
 * with PI_IMAGEGEN_* env overrides (env > file > default; apiKey falls back
 * to OPENAI_API_KEY, geminiApiKey to apiKey / GEMINI_API_KEY / GOOGLE_API_KEY;
 * "$VAR"/"${VAR}" env references are resolved).
 * `imageDir` (where generated images are saved; PI_IMAGEGEN_IMAGE_DIR > config
 * imageDir > ~/.pi/images) takes `~`, `$VAR` / `${VAR}` and relative paths —
 * there is deliberately no --image-dir flag; `-o / --output` is the per-call
 * "also copy the result over here" on top of the canonical copy in imageDir.
 * `complexity` (GPT Image 2.6 planning effort: low|medium|high) is optional and
 * left out of the request when unset, so older models / gateways never see it.
 * `quality` additionally accepts xhigh|max and `size` a custom WIDTHxHEIGHT on
 * the GPT Image 2.5 / 2.6 Sunburst/Flare models.
 *
 * Routing is automatic: model ids matching gemini-* (optionally prefixed with
 * models/, gemini/ or vertex_ai/) go to the Interactions API, everything else
 * to the OpenAI Images API unchanged. geminiBaseUrl resolves from
 * PI_IMAGEGEN_GEMINI_BASE_URL > config geminiBaseUrl > the configured baseUrl
 * with its version mapped onto Google's (/v1 -> /v1beta) > Google's default.
 * Gemini-only: --aspect-ratio, --thinking-level, --size 512|1K|2K|4K|8K;
 * `response_format.background` is sent only when --background / --transparent
 * is given explicitly (never at the top level, where `background` is the
 * boolean async-job switch).
 *
 * Output contract (stdout): human summary first, then one marker line per
 * image at the very end — trailing placement survives shell-tool output
 * truncation:
 *
 *   PI_IMAGEGEN_FILE <imageDir>/<sha1-16>.png      (imageDir: ~/.pi/images by default)
 *
 * The pi-model-images extension scans tool results for these markers and
 * injects the referenced images back into the conversation as image blocks
 * (inline terminal display + model iteration). Keep the marker literal in
 * sync with extensions/model-images.ts.
 *
 * Zero dependencies: Node builtins only (requires Node >= 18 for fetch).
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MARKER = "PI_IMAGEGEN_FILE";
const CONFIG_FILENAME = "pi-model-images.json";
const DEFAULT_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_MODEL = "gpt-image-2.6-sunburst";
// Codex sends background=auto by default. All three modes are valid for
// gpt-image-1.x and 2.5; gpt-image-2 accepts only auto/opaque (no transparent).
const BACKGROUNDS = new Set(["transparent", "opaque", "auto"]);
const DEFAULT_BACKGROUND = "auto";
// GPT Image 2.6 planning effort. Optional with no default: unset leaves the
// field out of the request so gpt-image-2.5 / 2.0 and older gateways never
// receive a parameter they may reject.
const COMPLEXITIES = new Set(["low", "medium", "high"]);
const COMPLEXITY_ERROR = "complexity must be one of low|medium|high";
// --- Google Gemini / Nano Banana channel (Interactions API) ---
const DEFAULT_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
const GEMINI_API_REVISION = "2026-05-20";
// gemini-nano-banana-3, gemini-3.1-flash-image, gemini-2.5-flash-image, ... with
// or without the models/ (Google AI Studio), gemini/ or vertex_ai/ (LiteLLM
// routing) prefixes.
const GEMINI_MODEL_ID = /^(?:(?:models|gemini|vertex_ai)\/)?gemini-/i;
const ASPECT_RATIOS = new Set(["1:1", "3:2", "2:3", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9", "1:4", "4:1", "1:8", "8:1"]);
const ASPECT_RATIO_ERROR =
	"aspect-ratio must be one of 1:1|3:2|2:3|3:4|4:3|4:5|5:4|9:16|16:9|21:9|1:4|4:1|1:8|8:1";
const THINKING_LEVELS = new Set(["minimal", "medium", "high"]);
const THINKING_LEVEL_ERROR = "thinking-level must be one of minimal|medium|high";
// response_format.image_size resolution tiers (`auto`, the default, omits the field).
const GEMINI_IMAGE_SIZE_TIERS = new Map([
	["512", "512"],
	["1k", "1K"],
	["2k", "2K"],
	["4k", "4K"],
	["8k", "8K"],
]);
const MAX_EDIT_IMAGES = 16; // OpenAI GPT image models accept up to 16 reference images per edit
const MAX_OUTPUT_IMAGES = 10;
const DEFAULT_TIMEOUT_SEC = 300;
let TIMEOUT_SEC = DEFAULT_TIMEOUT_SEC;

const MIME_BY_EXT = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
};
// `![alt](file://…)` targets the extension writes (RFC 8089: percent-encoded, so they carry no whitespace or
// raw `)`), captured whole for fileUriToLocalPath.
const FILE_URI_IMAGE_GLOBAL = /!\[[^\]]*\]\((file:\/\/[^)\s]+)\)/g;
const MAX_REF_IMAGE_BYTES = 50 * 1024 * 1024; // OpenAI's per-image limit for GPT image model reference images

/**
 * Control-flow sentinel: unwinds to the top-level catch, which sets
 * `process.exitCode`. Exiting synchronously instead would risk truncating
 * piped stdout/stderr on some platforms.
 */
class CliExit extends Error {
	constructor(code) {
		super(`exit ${code}`);
		this.exitCode = code;
	}
}

function fail(message) {
	console.error(`imagegen: ${message}`);
	throw new CliExit(1);
}

// =============================================================================
// Configuration (mirrors the former extension-side tool config exactly)
// =============================================================================

function getAgentDir() {
	const value = process.env.PI_CODING_AGENT_DIR;
	if (!value) return path.join(os.homedir(), ".pi", "agent");
	// Expand a leading `~` the way pi's host does.
	if (value === "~") return os.homedir();
	if (value.startsWith("~/") || (process.platform === "win32" && value.startsWith("~\\"))) {
		return path.join(os.homedir(), value.slice(2));
	}
	return value;
}

/** `~/.pi/images` — the default image directory, evaluated per call like os.homedir() itself (never fixed at module load). */
function defaultImageDir() {
	return path.join(os.homedir(), ".pi", "images");
}

function readSettings() {
	try {
		const parsed = JSON.parse(fs.readFileSync(path.join(getAgentDir(), CONFIG_FILENAME), "utf8"));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
	} catch (err) {
		if (err && err.code !== "ENOENT") {
			console.error(`imagegen: failed to read ${CONFIG_FILENAME} — ${err instanceof Error ? err.message : String(err)}`);
		}
		return {};
	}
}

/** Resolves pi's `$VAR` / "${VAR}" apiKey env-reference convention. */
function resolveEnvRef(value) {
	const m = /^\$\{([^}]+)\}$/.exec(value) ?? /^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(value);
	return m ? (process.env[m[1]] ?? "") : value;
}

/**
 * Expands a directory path from the config file / env: a leading `~` or `~/`
 * (`~\\` on Windows) becomes the home directory, every `$VAR` / `${VAR}`
 * occurrence is substituted from `env` (unset → empty), and the result is
 * resolved against `cwd` so relative paths work. Returns an absolute path, or
 * null when nothing is left after the expansion — a bare `$UNSET` must not
 * silently land in the cwd.
 */
function expandPath(value, cwd = process.cwd(), env = process.env) {
	let expanded = value.trim();
	if (expanded === "~") expanded = os.homedir();
	else if (expanded.startsWith("~/") || (process.platform === "win32" && expanded.startsWith("~\\"))) {
		expanded = path.join(os.homedir(), expanded.slice(2));
	}
	expanded = expanded.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_, braced, plain) => env[braced ?? plain] ?? "");
	return expanded.trim() ? path.resolve(cwd, expanded) : null;
}

/**
 * Resolves imageDir: PI_IMAGEGEN_IMAGE_DIR > config imageDir > ~/.pi/images.
 * Non-string config values fail fast — even when the env var would override
 * them, so a broken config file is reported rather than masked. Every string
 * goes through expandPath; empty / whitespace-only values count as unset, and
 * a value that expands to nothing (e.g. `$UNSET`) falls back to the default.
 */
function resolveImageDir(envValue, configValue, cwd = process.cwd(), env = process.env) {
	if (configValue != null && typeof configValue !== "string") {
		fail(`imageDir must be a string (got \`${JSON.stringify(configValue)}\`)`);
	}
	const raw = [envValue, configValue].find((value) => typeof value === "string" && value.trim());
	const expanded = raw === undefined ? null : expandPath(raw, cwd, env);
	return expanded ?? defaultImageDir();
}

/**
 * Validates an enumerated flag value (--complexity / --aspect-ratio /
 * --thinking-level): trimmed, normalized, must be in `spec.allowed` (an empty
 * value is rejected, like `--background`).
 */
function parseChoice(value, spec) {
	const normalized = spec.normalize(value.trim());
	if (!spec.allowed.has(normalized)) fail(`${spec.error} (got \`${normalized}\`)`);
	return normalized;
}

/**
 * Resolves an enumerated value from the env var / config file, where it is
 * optional: null, undefined, empty and whitespace-only all mean "unset"
 * (undefined, so the request omits the field). Non-string values and values
 * outside `spec.allowed` fail fast.
 */
function optionalChoice(value, spec) {
	if (value == null) return undefined;
	if (typeof value !== "string") fail(`${spec.error} (got \`${JSON.stringify(value)}\`)`);
	return value.trim() ? parseChoice(value, spec) : undefined;
}

const COMPLEXITY = { allowed: COMPLEXITIES, error: COMPLEXITY_ERROR, normalize: (value) => value.toLowerCase() };
const ASPECT_RATIO = { allowed: ASPECT_RATIOS, error: ASPECT_RATIO_ERROR, normalize: (value) => value };
const THINKING_LEVEL = { allowed: THINKING_LEVELS, error: THINKING_LEVEL_ERROR, normalize: (value) => value.toLowerCase() };

/** A config-file secret: `$VAR` / `${VAR}` references resolved; non-strings and empty results count as unset. */
function configSecret(value) {
	if (typeof value !== "string") return "";
	return resolveEnvRef(value.trim()).trim();
}

/** Whether a model id is served by the Interactions API rather than the OpenAI Images API. */
function isGeminiModel(modelId) {
	return GEMINI_MODEL_ID.test(modelId);
}

/**
 * Interactions API `model` field: only the `models/` prefix is dropped; an
 * explicit `gemini/...` or `vertex_ai/...` prefix is kept for gateways (e.g.
 * LiteLLM) that route on it.
 */
function geminiModelId(modelId) {
	return modelId.replace(/^models\//i, "");
}

/**
 * Base URL of the Interactions API. `geminiBaseUrl` (PI_IMAGEGEN_GEMINI_BASE_URL
 * / config geminiBaseUrl) wins outright; otherwise an explicitly configured
 * OpenAI `baseUrl` is reused with its version segment mapped onto Google's —
 * /v1beta and /v1beta1 kept, /v1 -> /v1beta, anything else + /v1beta — so one
 * gateway serves both protocols; with neither configured, Google's default.
 * Trailing slashes are stripped.
 */
function resolveGeminiBaseUrl(geminiBaseUrl, configuredBaseUrl) {
	const explicit = geminiBaseUrl.trim().replace(/\/+$/, "");
	if (explicit) return explicit;
	const base = configuredBaseUrl.trim().replace(/\/+$/, "");
	if (!base) return DEFAULT_GEMINI_BASE_URL;
	if (/\/v1beta1?$/.test(base)) return base;
	return /\/v1$/.test(base) ? base.replace(/\/v1$/, "/v1beta") : `${base}/v1beta`;
}

/**
 * `--size` for Gemini image models → response_format.image_size: `auto` (the
 * default) omits the field, 512|1K|2K|4K|8K are normalized resolution tiers,
 * and a custom WIDTHxHEIGHT is normalized to a lowercase `x`.
 */
function parseGeminiSize(size) {
	const value = size.trim();
	if (/^auto$/i.test(value)) return undefined;
	const tier = GEMINI_IMAGE_SIZE_TIERS.get(value.toLowerCase());
	if (tier) return tier;
	const pixels = /^(\d+)[xX](\d+)$/.exec(value);
	if (pixels && Number(pixels[1]) > 0 && Number(pixels[2]) > 0) return `${Number(pixels[1])}x${Number(pixels[2])}`;
	fail(`--size must be auto, a resolution tier (512|1K|2K|4K|8K) or WIDTHxHEIGHT for Gemini image models (got \`${value}\`)`);
}

function loadConfig(overrides) {
	const settings = readSettings();
	const str = (envVar, key, fallback) => {
		const fromSettings = settings[key];
		const value = process.env[envVar] ?? (typeof fromSettings === "string" && fromSettings.trim() ? fromSettings : undefined);
		return (value ?? fallback).trim();
	};
	// `PI_IMAGEGEN_BACKGROUND=` (set but empty) must fall through to the config
	// file / DEFAULT_BACKGROUND instead of being validated as "", so background
	// does not use the shared str() helper (which treats an empty env var as a
	// value for the other fields).
	const fromSettings = settings.background;
	const background = (
		overrides.background ||
		process.env.PI_IMAGEGEN_BACKGROUND?.trim() ||
		(typeof fromSettings === "string" && fromSettings.trim() ? fromSettings.trim() : DEFAULT_BACKGROUND)
	).toLowerCase();
	if (!BACKGROUNDS.has(background)) {
		fail(`background must be one of transparent|opaque|auto (got \`${background}\`)`);
	}
	// Enumerated fields (--complexity / --aspect-ratio / --thinking-level) are
	// optional everywhere: empty / whitespace-only env or config values count as
	// unset (like background, unlike str()). The config value is validated even
	// when a flag or env var overrides it — a broken config file should be
	// reported, not masked by a per-invocation override.
	const choice = (flag, envVar, key, spec) => {
		const fromConfig = optionalChoice(settings[key], spec);
		return overrides[flag] || optionalChoice(process.env[envVar], spec) || fromConfig;
	};
	const baseUrl = (overrides.baseUrl || str("PI_IMAGEGEN_BASE_URL", "baseUrl", DEFAULT_BASE_URL)).replace(/\/+$/, "");
	// The baseUrl the user actually configured (flag / env / config), for
	// deriving geminiBaseUrl; empty when everything fell back to the OpenAI default.
	const configuredBaseUrl =
		overrides.baseUrl ||
		process.env.PI_IMAGEGEN_BASE_URL?.trim() ||
		(typeof settings.baseUrl === "string" && settings.baseUrl.trim() ? settings.baseUrl.trim() : "");
	const configBackground = typeof fromSettings === "string" ? fromSettings.trim().toLowerCase() : "";
	return {
		baseUrl,
		model: overrides.model || str("PI_IMAGEGEN_MODEL", "model", DEFAULT_MODEL),
		imageDir: resolveImageDir(process.env.PI_IMAGEGEN_IMAGE_DIR, settings.imageDir),
		size: overrides.size || str("PI_IMAGEGEN_SIZE", "size", "auto"),
		quality: overrides.quality || str("PI_IMAGEGEN_QUALITY", "quality", "auto"),
		background,
		complexity: choice("complexity", "PI_IMAGEGEN_COMPLEXITY", "complexity", COMPLEXITY),
		aspectRatio: choice("aspectRatio", "PI_IMAGEGEN_ASPECT_RATIO", "aspectRatio", ASPECT_RATIO),
		thinkingLevel: choice("thinkingLevel", "PI_IMAGEGEN_THINKING_LEVEL", "thinkingLevel", THINKING_LEVEL),
		apiKey: (
			process.env.PI_IMAGEGEN_API_KEY ||
			(typeof settings.apiKey === "string" ? resolveEnvRef(settings.apiKey.trim()) : "") ||
			process.env.OPENAI_API_KEY ||
			""
		).trim(),
		geminiBaseUrl: resolveGeminiBaseUrl(
			process.env.PI_IMAGEGEN_GEMINI_BASE_URL?.trim() ||
				(typeof settings.geminiBaseUrl === "string" ? settings.geminiBaseUrl : ""),
			configuredBaseUrl,
		),
		geminiApiKey: (
			process.env.PI_IMAGEGEN_GEMINI_API_KEY?.trim() ||
			configSecret(settings.geminiApiKey) ||
			process.env.PI_IMAGEGEN_API_KEY?.trim() ||
			configSecret(settings.apiKey) ||
			process.env.GEMINI_API_KEY?.trim() ||
			process.env.GOOGLE_API_KEY?.trim() ||
			""
		),
		// Interactions API `response_format.background`: sent only when the
		// background was explicitly requested (flag / env var / a non-auto config
		// value). The GPT-oriented config default "auto" is omitted because
		// several Nano Banana / flash-image models reject the field.
		geminiBackground:
			(overrides.background || process.env.PI_IMAGEGEN_BACKGROUND?.trim() || "").toLowerCase() ||
			(configBackground && configBackground !== "auto" ? configBackground : undefined),
	};
}

// =============================================================================
// Image persistence (content-addressed, same scheme as the extension)
// =============================================================================

function mimeFromOutputFormat(format) {
	switch (String(format || "").toLowerCase()) {
		case "jpeg":
		case "jpg":
			return "image/jpeg";
		case "webp":
			return "image/webp";
		case "gif":
			return "image/gif";
		default:
			return "image/png";
	}
}

function mimeFromFilePath(filePath) {
	return MIME_BY_EXT[path.extname(filePath).toLowerCase()];
}

/** Writes the image to `<imageDir>/<sha1-16>.<ext>` (directory created recursively) and returns the path. */
function saveBase64(b64, mimeType, imageDir) {
	const ext = mimeType === "image/jpeg" ? "jpg" : mimeType === "image/webp" ? "webp" : mimeType === "image/gif" ? "gif" : "png";
	const name = `${createHash("sha1").update(b64).digest("hex").slice(0, 16)}.${ext}`;
	fs.mkdirSync(imageDir, { recursive: true });
	const filePath = path.join(imageDir, name);
	fs.writeFileSync(filePath, Buffer.from(b64, "base64"));
	return filePath;
}

/** Reads a local reference image for the edits endpoint (raw bytes, not a data URL). */
function readImageFile(rawPath, cwd) {
	const filePath = path.resolve(cwd, rawPath.trim());
	const mimeType = mimeFromFilePath(filePath);
	if (!mimeType) {
		throw new Error(`unsupported image type for \`${filePath}\` (expected png/jpg/webp/gif)`);
	}
	let size;
	try {
		size = fs.statSync(filePath).size;
	} catch (err) {
		throw new Error(`unable to read referenced image \`${filePath}\` — ${err instanceof Error ? err.message : String(err)}`);
	}
	// Reject oversized references before reading them into memory.
	if (size > MAX_REF_IMAGE_BYTES) {
		throw new Error(
			`referenced image \`${filePath}\` is ${formatBytes(size)}, over the ${formatBytes(MAX_REF_IMAGE_BYTES)} per-image API limit — use a smaller file`,
		);
	}
	try {
		return { bytes: fs.readFileSync(filePath), mimeType, filename: path.basename(filePath) };
	} catch (err) {
		throw new Error(`unable to read referenced image \`${filePath}\` — ${err instanceof Error ? err.message : String(err)}`);
	}
}

function formatBytes(bytes) {
	const mib = bytes / (1024 * 1024);
	return `${Number.isInteger(mib) ? mib : mib.toFixed(1)}MB`;
}

// =============================================================================
// --last-images: recent conversation images from the current session file
// =============================================================================

/**
 * Reads the session JSONL and reconstructs the ACTIVE branch by walking the
 * parentId chain from the newest entry (matches the in-memory branch the old
 * tool saw via ctx.sessionManager.getBranch(); plain file order could pick up
 * abandoned branch entries after a rewind).
 */
function readSessionBranch(sessionFile) {
	let raw;
	try {
		raw = fs.readFileSync(sessionFile, "utf8");
	} catch (err) {
		throw new Error(`unable to read session file \`${sessionFile}\` — ${err instanceof Error ? err.message : String(err)}`);
	}
	const entries = [];
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			entries.push(JSON.parse(trimmed));
		} catch {
			// tolerate a partially written trailing line
		}
	}
	const byId = new Map();
	for (const entry of entries) {
		if (entry && typeof entry.id === "string") byId.set(entry.id, entry);
	}
	const branch = [];
	const visited = new Set();
	let cursor = entries.length ? entries[entries.length - 1] : null;
	while (cursor && !visited.has(cursor)) {
		visited.add(cursor);
		branch.push(cursor);
		const parentId = typeof cursor.parentId === "string" ? cursor.parentId : null;
		cursor = parentId ? (byId.get(parentId) ?? null) : null;
	}
	return branch; // newest-first
}

/** Whether an absolute path lies inside `dir`; Windows paths compare case-insensitively, like the filesystem itself. */
function isInsideDir(filePath, dir) {
	const root = path.resolve(dir);
	const base = root.endsWith(path.sep) ? root : root + path.sep;
	return process.platform === "win32" ? filePath.toLowerCase().startsWith(base.toLowerCase()) : filePath.startsWith(base);
}

/**
 * Whether this Node's `fileURLToPath` honors `{ windows: true }` (added in
 * Node 22.13 / 23). Node 18 / 20 ignore the option and decode with the host
 * OS's rules, so a Windows URL decoded on a POSIX host needs the manual
 * fallback there.
 */
const FILE_URL_TO_PATH_WINDOWS_OPTION = process.platform === "win32" || (() => {
	try {
		return fileURLToPath("file:///C:/probe.png", { windows: true }) === "C:\\probe.png";
	} catch {
		return false;
	}
})();

/**
 * Windows decode of an RFC 8089 file URL without `fileURLToPath`'s `windows`
 * option: percent-decoded UTF-8 path, encoded separators rejected; a
 * drive-letter root (`file:///C:/x` → `C:\x`) or a UNC host
 * (`file://server/share/x` → `\\server\share\x`), anything else is null.
 */
function windowsFileUrlToPath(uri) {
	let url;
	try {
		url = new URL(uri);
	} catch {
		return null;
	}
	if (url.protocol !== "file:" || /%(?:2f|5c)/i.test(url.pathname)) return null;
	let pathname;
	try {
		pathname = decodeURIComponent(url.pathname).replace(/\//g, "\\");
	} catch {
		return null;
	}
	if (url.host) return `\\\\${url.host}${pathname}`;
	return /^[A-Za-z]:\\/.test(pathname.slice(1)) ? pathname.slice(1) : null;
}

/**
 * Local path of a `![…](file://…)` target, or null when it is not a file URL
 * for `platform` (the host by default; tests pass `"win32"`). Standard URLs
 * — percent-encoded spaces, parentheses and non-ASCII, Windows drive letters
 * and UNC shares — decode through `fileURLToPath`. On Windows the historical
 * `file://C:\…` spelling, written before the links were normalized, is
 * accepted as a fallback: it carries the raw path, so it is returned verbatim
 * (the caller normalizes and whitelists it).
 */
function fileUriToLocalPath(uri, platform = process.platform) {
	if (typeof uri !== "string" || !uri.startsWith("file://")) return null;
	const windows = platform === "win32";
	const foreignWindows = windows && process.platform !== "win32";
	let decoded;
	if (foreignWindows && !FILE_URL_TO_PATH_WINDOWS_OPTION) {
		decoded = windowsFileUrlToPath(uri);
	} else {
		try {
			decoded = foreignWindows ? fileURLToPath(uri, { windows: true }) : fileURLToPath(uri);
		} catch {
			decoded = null;
		}
	}
	if (decoded !== null) return decoded;
	const legacy = windows ? /^file:\/\/([A-Za-z]:\\.+)$/.exec(uri) : null;
	return legacy ? legacy[1] : null;
}

/**
 * Newest-first scan for conversation images — image blocks in
 * user/assistant/toolResult messages plus the `![…](file:///…)` markdown the
 * extension writes for images it saved (decoded, normalized and restricted to
 * the configured imageDir plus the default ~/.pi/images, so sessions recorded
 * before the directory was configured keep working). Mirrors the former
 * tool's collectRecentImages.
 */
function collectRecentImages(count, sessionFile, imageDir = defaultImageDir()) {
	const allowedDirs = [imageDir, defaultImageDir()];
	const collected = [];
	const seen = new Set();
	const push = (data, mimeType) => {
		if (!data || seen.has(data)) return;
		seen.add(data);
		collected.push({ data, mimeType });
	};
	for (const entry of readSessionBranch(sessionFile)) {
		if (collected.length >= count) break;
		if (entry?.type !== "message") continue;
		const message = entry.message;
		if (message?.role !== "user" && message?.role !== "assistant" && message?.role !== "toolResult") continue;
		const blocks = Array.isArray(message?.content) ? message.content : [];
		for (let j = blocks.length - 1; j >= 0 && collected.length < count; j--) {
			const block = blocks[j];
			if (block?.type === "image" && typeof block.data === "string") {
				push(block.data, typeof block.mimeType === "string" ? block.mimeType : "image/png");
			} else if (block?.type === "text" && typeof block.text === "string" && block.text.includes("](file://")) {
				const matches = [...block.text.matchAll(FILE_URI_IMAGE_GLOBAL)];
				for (let k = matches.length - 1; k >= 0 && collected.length < count; k--) {
					const local = fileUriToLocalPath(matches[k][1]);
					if (!local) continue;
					const filePath = path.resolve(local);
					if (!allowedDirs.some((dir) => isInsideDir(filePath, dir))) continue; // only package-saved images
					const mimeType = mimeFromFilePath(filePath);
					if (!mimeType) continue;
					try {
						push(fs.readFileSync(filePath).toString("base64"), mimeType);
					} catch {
						// best effort — skip unreadable files
					}
				}
			}
		}
	}
	if (collected.length !== count) {
		throw new Error(`requested the last ${count} conversation images, but only ${collected.length} were available`);
	}
	collected.reverse(); // oldest-first input order
	return collected;
}

const MIME_TO_FILENAME_EXT = { "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };

/**
 * Builds the multipart/form-data body for /images/edits — the content type the
 * OpenAI Images edits endpoint (and every compatible gateway) requires. JSON
 * edit bodies are non-standard: gateways that accept them at all frequently
 * re-encode them (e.g. as application/x-www-form-urlencoded) on the upstream
 * hop, which the upstream then rejects. `image[]` is the field name the OpenAI
 * SDK uses for repeated file parameters.
 */
function editsForm(fields, images) {
	const form = new FormData();
	for (const [key, value] of Object.entries(fields)) form.append(key, String(value));
	for (const img of images) {
		const filename = img.filename ?? `image.${MIME_TO_FILENAME_EXT[img.mimeType] ?? "png"}`;
		form.append("image[]", new Blob([img.bytes], { type: img.mimeType }), filename);
	}
	return form;
}

// =============================================================================
// Images API
// =============================================================================

/** `HTTP <status> — <the server's error message or raw body>` for a non-2xx JSON response. */
async function httpErrorMessage(response) {
	let message = `HTTP ${response.status}`;
	try {
		const text = await response.text();
		try {
			const parsed = JSON.parse(text);
			message += ` — ${String(parsed?.error?.message ?? text).slice(0, 500)}`;
		} catch {
			if (text) message += ` — ${text.slice(0, 500)}`;
		}
	} catch {
		// status-only error
	}
	return message;
}

async function callImagesApi(cfg, endpoint, body, signal) {
	// `body` is a plain object for JSON endpoints, or a FormData (multipart)
	// for /images/edits — fetch sets the multipart boundary itself, so the
	// content-type header must be left out there.
	const isForm = typeof FormData !== "undefined" && body instanceof FormData;
	let response;
	try {
		response = await fetch(`${cfg.baseUrl}${endpoint}`, {
			method: "POST",
			headers: isForm
				? { authorization: `Bearer ${cfg.apiKey}` }
				: { "content-type": "application/json", authorization: `Bearer ${cfg.apiKey}` },
			body: isForm ? body : JSON.stringify(body),
			signal,
		});
	} catch (err) {
		if (signal?.aborted) fail(`request aborted or timed out after ${cfg.timeoutSec}s`);
		fail(`request failed — ${err instanceof Error ? err.message : String(err)}`);
	}
	if (!response.ok) {
		fail(`image request failed (${await httpErrorMessage(response)})`);
	}
	let json;
	try {
		json = await response.json();
	} catch (err) {
		fail(`failed to decode response — ${err instanceof Error ? err.message : String(err)}`);
	}
	if (!Array.isArray(json?.data) || json.data.length === 0) {
		fail("response contained no image data");
	}
	return json;
}

async function extractImageDatum(item, fallbackMime, signal) {
	if (typeof item?.b64_json === "string" && item.b64_json) {
		return { data: item.b64_json, mimeType: fallbackMime };
	}
	const url = typeof item?.url === "string" ? item.url : "";
	if (url.startsWith("data:")) {
		const m = /^data:([^;]+);base64,(.+)$/s.exec(url);
		if (!m) fail("malformed data: URL in response");
		return { data: m[2], mimeType: m[1] };
	}
	if (/^https?:\/+\//.test(url)) {
		let response;
		try {
			response = await fetch(url, { signal });
		} catch (err) {
			if (signal?.aborted) fail("image download aborted or timed out");
			fail(`failed to download generated image — ${err instanceof Error ? err.message : String(err)}`);
		}
		if (!response.ok) fail(`failed to download generated image (HTTP ${response.status})`);
		const mimeType = (response.headers.get("content-type") || "").split(";")[0] || fallbackMime;
		const data = Buffer.from(await response.arrayBuffer()).toString("base64");
		return { data, mimeType: mimeType.startsWith("image/") ? mimeType : fallbackMime };
	}
	fail("response contained neither b64_json nor url image data");
}

// =============================================================================
// Interactions API (Google Gemini / Nano Banana image models)
// =============================================================================

/**
 * Interactions API request body. Reference images come first as inline base64
 * image blocks and the instructions last as a text block. `response_format`
 * and `generation_config` are present only when they carry a value, so the
 * default request stays minimal. The image background never goes to the top
 * level, where `background` is the boolean async-job switch.
 */
function interactionsBody(cfg, prompt, references, imageSize) {
	const imageFormat = {
		...(cfg.aspectRatio ? { aspect_ratio: cfg.aspectRatio } : {}),
		...(imageSize ? { image_size: imageSize } : {}),
		...(cfg.geminiBackground ? { background: cfg.geminiBackground } : {}),
	};
	return {
		model: geminiModelId(cfg.model),
		input: [
			...references.map((img) => ({ type: "image", mime_type: img.mimeType, data: img.bytes.toString("base64") })),
			{ type: "text", text: prompt },
		],
		...(Object.keys(imageFormat).length > 0 ? { response_format: { type: "image", ...imageFormat } } : {}),
		...(cfg.thinkingLevel ? { generation_config: { thinking_level: cfg.thinkingLevel } } : {}),
	};
}

/**
 * POST {geminiBaseUrl}/interactions, pinned to Api-Revision 2026-05-20.
 * Authentication is the x-goog-api-key header — no bearer token.
 */
async function callInteractionsApi(cfg, body, signal) {
	let response;
	try {
		response = await fetch(`${cfg.geminiBaseUrl}/interactions`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-goog-api-key": cfg.geminiApiKey,
				"Api-Revision": GEMINI_API_REVISION,
			},
			body: JSON.stringify(body),
			signal,
		});
	} catch (err) {
		if (signal?.aborted) fail(`request aborted or timed out after ${cfg.timeoutSec}s`);
		fail(`request failed — ${err instanceof Error ? err.message : String(err)}`);
	}
	if (!response.ok) {
		fail(`image request failed (${await httpErrorMessage(response)})`);
	}
	let json;
	try {
		json = await response.json();
	} catch (err) {
		fail(`failed to decode response — ${err instanceof Error ? err.message : String(err)}`);
	}
	if (json?.status === "failed" || json?.status === "error" || json?.error?.message) {
		const detail =
			json?.error?.message ??
			(typeof json?.error === "string" ? json.error : json?.error != null ? JSON.stringify(json.error) : "no error details");
		fail(`Gemini interaction failed (status ${json?.status ?? "error"}) — ${String(detail).slice(0, 500)}`);
	}
	return json;
}

/**
 * Image blocks of an Interactions API response: only `model_output` steps
 * count (`thought` steps may embed previews); `outputs` is the fallback when
 * no step carried an image. The core shape is a base64 `data` field; a data:
 * URL and the mimeType spelling are tolerated.
 */
function extractInteractionImages(json) {
	const images = [];
	const push = (block) => {
		if (block?.type !== "image" || typeof block.data !== "string" || !block.data) return;
		let data = block.data;
		let mimeType = block.mime_type || block.mimeType || "image/png";
		const dataUrl = /^data:([^;]+);base64,(.+)$/s.exec(data);
		if (dataUrl) {
			mimeType = dataUrl[1];
			data = dataUrl[2];
		}
		images.push({ data, mimeType });
	};
	for (const step of Array.isArray(json?.steps) ? json.steps : []) {
		if (step?.type !== "model_output") continue;
		for (const block of Array.isArray(step.content) ? step.content : []) push(block);
	}
	if (images.length === 0) {
		for (const block of Array.isArray(json?.outputs) ? json.outputs : []) push(block);
	}
	return images;
}

/** Text blocks the model returned in model_output (or fallback outputs) — appended to the no-image error for diagnosis. */
function interactionText(json) {
	const texts = [];
	for (const step of Array.isArray(json?.steps) ? json.steps : []) {
		if (step?.type !== "model_output") continue;
		for (const block of Array.isArray(step?.content) ? step.content : []) {
			if (block?.type === "text" && typeof block.text === "string") texts.push(block.text);
		}
	}
	if (texts.length === 0) {
		for (const block of Array.isArray(json?.outputs) ? json.outputs : []) {
			if (block?.type === "text" && typeof block.text === "string") texts.push(block.text);
		}
	}
	return texts.join(" ");
}

/**
 * Gemini channel: the --n requests run concurrently against the Interactions
 * API and their images are saved in order. Every request settles before the
 * outcome is decided, so a failure is reported once and no request is left
 * keeping the process alive after it.
 */
async function runInteractions(cfg, opts, references, imageSize, signal) {
	const body = interactionsBody(cfg, opts.prompt, references, imageSize);
	const results = await Promise.allSettled(
		Array.from({ length: opts.n ?? 1 }, () => callInteractionsApi(cfg, body, signal)),
	);
	const failed = results.find((result) => result.status === "rejected");
	if (failed) throw failed.reason;
	const saved = [];
	for (const { value: json } of results) {
		const images = extractInteractionImages(json);
		if (images.length === 0) {
			const text = interactionText(json);
			fail(
				`response contained no image data (status ${json?.status ?? "unknown"}${text ? `; model text: ${text.slice(0, 300)}` : ""})`,
			);
		}
		for (const { data, mimeType } of images) {
			saved.push({ filePath: saveBase64(data, mimeType, cfg.imageDir), outputPath: undefined });
		}
	}
	return saved;
}

// =============================================================================
// CLI
// =============================================================================

const USAGE = `imagegen — generate or edit images via the OpenAI Images API, or
via the Google Interactions API for Gemini / Nano Banana image models

One invocation submits exactly ONE generation request (one prompt + one
option set). Arrays of generation specs are intentionally not supported —
run the CLI once per prompt, or orchestrate repeated calls (e.g. codemode).
A single generation may take several reference images and may return
several output images.

Usage:
  imagegen.mjs --prompt "<text>" [options]                 # generate new image(s)
  imagegen.mjs --prompt "<text>" --image <p> [--image <p>] # edit local images (up to 16)
  imagegen.mjs --prompt "<text>" --last-images <N>         # edit the last N conversation images

  --flag=value spelling is accepted for every value flag.

Options:
  --prompt <text>        Text description of the desired image, or the edit
                         instructions to apply. Required.
  --background <mode>    Background mode: transparent|opaque|auto (default
                         auto, matching codex; also settable via config file
                         or PI_IMAGEGEN_BACKGROUND). Gemini models: sent only
                         when given explicitly — the config default auto is
                         omitted, as several Nano Banana models reject it.
  --transparent          Shortcut for --background transparent.
  --image <path>         Local image path to edit; repeat up to 16 times
                         (the API limit for gpt-image models).
  --last-images <N>      Use the last N images from the current pi session
                         (1-16); requires PI_SESSION_FILE (set inside pi's shell).
  --n <count>            Request multiple images from this one generation
                         (1-10, default 1). Every returned image is saved.
                         Gemini models: sent as <count> parallel requests.
  --model <id>           One-off model override (default from config). Gemini /
                         Nano Banana ids (gemini-*, optionally prefixed with
                         models/, gemini/ or vertex_ai/) are routed to the
                         Google Interactions API automatically.
  --size <WxH|auto>      One-off size override. GPT Image 2.5 / 2.6
                         Sunburst/Flare also accept a custom WIDTHxHEIGHT.
                         Gemini models: auto (default, omitted), a resolution
                         tier 512|1K|2K|4K|8K, or a custom WIDTHxHEIGHT
                         (not together with --aspect-ratio).
  --quality <lvl>        One-off quality override (OpenAI models only):
                         low|medium|high|xhigh|max|auto (xhigh/max need GPT
                         Image 2.5 / 2.6 Sunburst/Flare).
  --complexity <level>   Planning effort for GPT Image 2.6 (OpenAI models
                         only): low|medium|high. Unset by default — the field
                         is left out of the request — and also settable via
                         PI_IMAGEGEN_COMPLEXITY or the config file.
  --aspect-ratio <ratio> Gemini models only: 1:1|3:2|2:3|3:4|4:3|4:5|5:4|
                         9:16|16:9|21:9|1:4|4:1|1:8|8:1. Unset by default;
                         also settable via PI_IMAGEGEN_ASPECT_RATIO or the
                         config file.
  --thinking-level <level>
                         Gemini models only: minimal|medium|high. Unset by
                         default — the field is left out of the request — and
                         also settable via PI_IMAGEGEN_THINKING_LEVEL or the
                         config file.
  -o, --output <path>    Additionally copy the result(s) to this path: a file
                         path for a single image, or a directory (created if
                         missing) when multiple images come back. Overwrites
                         an existing file at the target path. The canonical
                         copy always stays in the image dir (imageDir, default
                         ~/.pi/images) so inline display and --last-images keep
                         working. --output is the per-call "also put it here";
                         imageDir is where generated images live (there is no
                         --image-dir flag).
  --timeout <seconds>    Request timeout (default ${DEFAULT_TIMEOUT_SEC}).
  -h, --help             Show this help.

Config: ~/.pi/agent/${CONFIG_FILENAME} (baseUrl / apiKey / model / size /
quality / background / complexity / geminiBaseUrl / geminiApiKey /
aspectRatio / thinkingLevel / imageDir) with PI_IMAGEGEN_* env overrides.
apiKey falls back to OPENAI_API_KEY; geminiApiKey falls back to PI_IMAGEGEN_GEMINI_API_KEY >
geminiApiKey > PI_IMAGEGEN_API_KEY / apiKey > GEMINI_API_KEY > GOOGLE_API_KEY.
geminiBaseUrl: PI_IMAGEGEN_GEMINI_BASE_URL > geminiBaseUrl > the configured
baseUrl with /v1 -> /v1beta > ${DEFAULT_GEMINI_BASE_URL}.
imageDir: PI_IMAGEGEN_IMAGE_DIR > config imageDir > ~/.pi/images — where
 generated images are saved (created if missing). \`~\`, $VAR / \${VAR} and
 relative paths (against the cwd) are expanded; empty values count as unset.
 The extension resolves the same sources on every save, so edits apply at once.
Gemini requests go to POST {geminiBaseUrl}/interactions
(Api-Revision ${GEMINI_API_REVISION}).

Output: a summary line, then one "PI_IMAGEGEN_FILE <path>" marker line per
returned image (the pi-model-images extension injects those images back into
the conversation automatically).`;

function parseArgs(argv) {
	const opts = { images: [], overrides: {} };
	const next = (flag) => {
		const value = argv[++i];
		if (value === undefined) fail(`${flag} requires a value`);
		return value;
	};
	// Normalize `--flag=value` to `--flag value` so both spellings work.
	const normalized = [];
	for (const arg of argv) {
		const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
		if (eq > 2) normalized.push(arg.slice(0, eq), arg.slice(eq + 1));
		else normalized.push(arg);
	}
	argv = normalized;
	let i = 0;
	for (; i < argv.length; i++) {
		const arg = argv[i];
		switch (arg) {
			case "--prompt":
				opts.prompt = next(arg);
				break;
			case "--transparent":
				// Repeating the same spelling is last-wins (like --model/--size);
				// mixing the two spellings is ambiguous and rejected.
				if (opts.backgroundFrom && opts.backgroundFrom !== "--transparent") {
					fail("provide only one of --transparent or --background");
				}
				opts.backgroundFrom = "--transparent";
				opts.overrides.background = "transparent";
				break;
			case "--background": {
				const value = next(arg).trim().toLowerCase();
				if (!BACKGROUNDS.has(value)) {
					fail(`background must be one of transparent|opaque|auto (got \`${value}\`)`);
				}
				if (opts.backgroundFrom && opts.backgroundFrom !== "--background") {
					fail("provide only one of --transparent or --background");
				}
				opts.backgroundFrom = "--background";
				opts.overrides.background = value;
				break;
			}
			case "--image":
				opts.images.push(next(arg));
				break;
			case "--n": {
				const raw = next(arg);
				const n = Number(raw);
				if (!Number.isInteger(n) || n < 1 || n > MAX_OUTPUT_IMAGES) {
					fail(`--n must be an integer between 1 and ${MAX_OUTPUT_IMAGES}`);
				}
				opts.n = n;
				break;
			}
			case "--last-images": {
				const raw = next(arg);
				const n = Number(raw);
				if (!Number.isInteger(n) || n < 1 || n > MAX_EDIT_IMAGES) {
					fail(`--last-images must be an integer between 1 and ${MAX_EDIT_IMAGES}`);
				}
				opts.lastImages = n;
				break;
			}
			case "--model":
				opts.overrides.model = next(arg);
				break;
			case "--size":
				opts.overrides.size = next(arg);
				break;
			case "--output":
			case "-o":
				opts.output = next(arg);
				break;
			case "--quality":
				opts.overrides.quality = next(arg);
				break;
			case "--complexity":
				// Repeating the flag is last-wins (like --model/--size).
				opts.overrides.complexity = parseChoice(next(arg), COMPLEXITY);
				break;
			case "--aspect-ratio":
				opts.overrides.aspectRatio = parseChoice(next(arg), ASPECT_RATIO);
				break;
			case "--thinking-level":
				opts.overrides.thinkingLevel = parseChoice(next(arg), THINKING_LEVEL);
				break;
			case "--timeout": {
				const raw = next(arg);
				const n = Number(raw);
				if (!Number.isFinite(n) || n <= 0) fail("--timeout must be a positive number of seconds");
				opts.timeoutSec = n;
				break;
			}
			case "--help":
			case "-h":
				console.log(USAGE);
				throw new CliExit(0);
			default:
				fail(`unknown argument \`${arg}\` (see --help)`);
		}
	}
	return opts;
}

async function main() {
	const opts = parseArgs(process.argv.slice(2));
	TIMEOUT_SEC = opts.timeoutSec ?? DEFAULT_TIMEOUT_SEC;

	if (typeof opts.prompt !== "string" || !opts.prompt.trim()) fail("prompt is required (see --help)");
	const images = opts.images.filter((p) => typeof p === "string" && p.trim());
	const lastImages = opts.lastImages;
	if (images.length > 0 && lastImages != null) {
		fail("provide only one of --image or --last-images");
	}
	if (images.length > MAX_EDIT_IMAGES) {
		fail(`--image may be given at most ${MAX_EDIT_IMAGES} times`);
	}

	const cfg = loadConfig(opts.overrides);
	cfg.timeoutSec = TIMEOUT_SEC;
	// Model routing: gemini-* ids take the Interactions API, everything else the
	// OpenAI Images API (whose request shape is left exactly as before).
	const gemini = isGeminiModel(cfg.model);
	checkProtocolFlags(gemini, opts.overrides);
	let imageSize;
	if (gemini) {
		imageSize = parseGeminiSize(cfg.size);
		// The Google API takes either an aspect ratio or explicit pixel dimensions.
		if (cfg.aspectRatio && imageSize?.includes("x")) {
			fail(
				"--aspect-ratio cannot be combined with a custom WIDTHxHEIGHT --size on Gemini image models (the Google API treats them as mutually exclusive); pass a resolution tier (512|1K|2K|4K|8K) instead",
			);
		}
	}
	if (gemini ? !cfg.geminiApiKey : !cfg.apiKey) {
		fail(
			gemini
				? `no Gemini API key configured — set geminiApiKey or apiKey in ~/.pi/agent/${CONFIG_FILENAME} (or PI_IMAGEGEN_GEMINI_API_KEY / PI_IMAGEGEN_API_KEY / GEMINI_API_KEY / GOOGLE_API_KEY)`
				: `no API key configured — set apiKey in ~/.pi/agent/${CONFIG_FILENAME} (or PI_IMAGEGEN_API_KEY / OPENAI_API_KEY)`,
		);
	}
	const references = readReferences(images, lastImages, cfg.imageDir);

	const signal = AbortSignal.timeout(TIMEOUT_SEC * 1000);
	let saved;
	if (gemini) {
		saved = await runInteractions(cfg, opts, references, imageSize, signal);
	} else {
		const base = {
			prompt: opts.prompt,
			background: cfg.background,
			model: cfg.model,
			quality: cfg.quality,
			size: cfg.size,
			// Only sent when explicitly requested so the default request shape stays
			// identical to the former tool / codex.
			...(opts.n != null ? { n: opts.n } : {}),
			// A conditional spread (not `complexity: undefined`) so the key is absent
			// from the multipart form as well as the JSON body.
			...(cfg.complexity != null ? { complexity: cfg.complexity } : {}),
		};

		let endpoint = "/images/generations";
		let body = { ...base };
		if (references.length > 0) {
			endpoint = "/images/edits";
			body = editsForm(base, references);
		}

		const json = await callImagesApi(cfg, endpoint, body, signal);
		const fallbackMime = mimeFromOutputFormat(json?.output_format);
		saved = [];
		for (const item of json.data) {
			const { data, mimeType } = await extractImageDatum(item, fallbackMime, signal);
			saved.push({ filePath: saveBase64(data, mimeType, cfg.imageDir), outputPath: undefined });
		}
	}

	if (typeof opts.output === "string" && opts.output.trim()) {
		copyToOutput(saved, opts.output);
	}

	console.log(`imagegen: generated ${saved.length} image${saved.length > 1 ? "s" : ""} (model ${cfg.model})`);
	for (const s of saved) {
		console.log(`Saved to ${s.filePath}`);
		if (s.outputPath) console.log(`Also saved to ${s.outputPath}`);
	}
	// A failed --output copy must not discard the markers of an already-
	// successful generation — report it as a warning instead.
	for (const message of copyWarnings) {
		console.error(`imagegen: warning: ${message}`);
		console.log(`Warning: ${message}`);
	}
	// Markers reference the canonical image-dir copies only — the extension
	// catcher whitelists that directory (plus the default ~/.pi/images), and
	// mixing in --output paths would inject the same image twice.
	for (const s of saved) console.log(`${MARKER} ${s.filePath}`);
}

/** Copy problems collected by copyToOutput; printed as warnings before the marker lines. */
const copyWarnings = [];

/**
 * Flags of the other protocol passed explicitly on the command line are a
 * mistake (e.g. a leftover `--quality` on a Gemini invocation) and fail fast
 * with the counterpart to use. Config file / env values meant for the other
 * protocol are ignored instead, so `--model gemini-...` switches channels
 * without touching a GPT-oriented config file.
 */
function checkProtocolFlags(gemini, overrides) {
	if (gemini) {
		if (overrides.quality != null) {
			fail("--quality applies to OpenAI image models only; for Gemini image models use --size (512|1K|2K|4K|8K) or --thinking-level");
		}
		if (overrides.complexity != null) {
			fail("--complexity applies to OpenAI image models only; for Gemini image models use --thinking-level minimal|medium|high");
		}
		return;
	}
	if (overrides.aspectRatio != null) {
		fail("--aspect-ratio applies to Gemini image models only (e.g. --model gemini-nano-banana-3)");
	}
	if (overrides.thinkingLevel != null) {
		fail("--thinking-level applies to Gemini image models only (e.g. --model gemini-nano-banana-3)");
	}
}

/**
 * Reference images for an edit, as raw bytes: --image paths (resolved against
 * the cwd) or the last N conversation images. Empty for text-to-image.
 */
function readReferences(images, lastImages, imageDir) {
	if (images.length > 0) {
		const cwd = process.cwd();
		return images.map((p) => readImageFile(p, cwd));
	}
	if (lastImages != null) {
		const sessionFile = process.env.PI_SESSION_FILE;
		if (!sessionFile) {
			fail("--last-images requires PI_SESSION_FILE; run inside pi's shell tool, or pass explicit paths with --image");
		}
		return collectRecentImages(lastImages, sessionFile, imageDir).map((img) => ({
			bytes: Buffer.from(img.data, "base64"),
			mimeType: img.mimeType,
		}));
	}
	return [];
}

/**
 * Copies saved images to the user-requested --output path. Single image: the
 * path may be a file (created, parents auto-created) or an existing/trailing-
 * slash directory. Multiple images: the path must be a directory (created if
 * missing); pointing at an existing file only warns. Existing files at the
 * targets are overwritten; a target that is the canonical file itself (an
 * --output resolving to a previous marker's path, e.g. to "save" it in place)
 * is skipped silently instead of copied onto itself. Copy problems never
 * abort the run: the generation already succeeded and the canonical image-dir
 * files exist, so they are collected into copyWarnings (stderr + stdout
 * "Warning:" lines before the markers) instead of discarding the marker lines.
 */
function copyToOutput(saved, rawOutput) {
	const outPath = path.resolve(rawOutput.trim());
	const base = path.basename(saved[0].filePath);
	const copy = (s, target) => {
		if (samePath(s.filePath, target)) return;
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.copyFileSync(s.filePath, target);
		s.outputPath = target;
	};
	if (saved.length === 1) {
		let target = outPath;
		let isDir = false;
		try {
			isDir = fs.statSync(outPath).isDirectory();
		} catch {
			// not there yet — that's fine, we may create it
		}
		const wantsDir = isDir || /[\\/]$/.test(rawOutput.trim());
		if (wantsDir) target = path.join(outPath, base);
		try {
			copy(saved[0], target);
		} catch (err) {
			copyWarnings.push(`--output copy to \`${target}\` failed — ${err instanceof Error ? err.message : String(err)}`);
		}
		return;
	}
	let isFile = false;
	try {
		isFile = fs.statSync(outPath).isFile();
	} catch {
		// not there yet
	}
	if (isFile) {
		copyWarnings.push("--output points to an existing file but the request produced multiple images; pass a directory instead");
		return;
	}
	try {
		fs.mkdirSync(outPath, { recursive: true });
		for (const s of saved) copy(s, path.join(outPath, path.basename(s.filePath)));
	} catch (err) {
		copyWarnings.push(`--output copy to \`${outPath}\` failed — ${err instanceof Error ? err.message : String(err)}`);
	}
}

/** Whether two absolute paths denote the same location; Windows paths compare case-insensitively, like the filesystem itself. */
function samePath(a, b) {
	a = path.resolve(a);
	b = path.resolve(b);
	return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

main().catch((err) => {
	if (err instanceof CliExit) {
		// fail()/--help already printed; just carry the exit code.
		process.exitCode = err.exitCode;
		return;
	}
	console.error(`imagegen: ${err instanceof Error ? err.message : String(err)}`);
	process.exitCode = 1;
});

// Pure helpers exported for the test suite. main() still runs on import (the
// CLI is a script first), so tests import it with `--help` as argv, which
// exits 0 before anything else happens.
export { expandPath, extractInteractionImages, fileUriToLocalPath, geminiModelId, isGeminiModel, parseGeminiSize, resolveGeminiBaseUrl, resolveImageDir };
