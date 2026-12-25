/**
 * Where generated images live, resolved on demand from the environment and
 * the pi-model-images config file. Shared by the extension's persistence
 * (model-images.ts), its CLI-marker catcher and the outgoing-context
 * sanitizer (image-markdown.mjs). The imagegen CLI mirrors this logic in
 * skills/imagegen/scripts/imagegen.mjs because it has to stay self-contained —
 * keep the two in sync.
 *
 *   PI_IMAGEGEN_IMAGE_DIR > pi-model-images.json "imageDir" > ~/.pi/images
 *
 * Both sources take `~`, `$VAR` / `${VAR}` and relative paths (resolved
 * against the process cwd); empty and whitespace-only values count as unset.
 * The config file is read on every call, so editing it needs no restart.
 *
 * Nothing here throws: a malformed config file or a non-string `imageDir` is
 * reported through `onError` (console.error by default) and ignored, because a
 * config problem must never break the conversation.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CONFIG_FILENAME = "pi-model-images.json";
const ENV_REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;

/** `~/.pi/images` — the default image directory, derived from `homeDir` at call time (never fixed at module load). */
export function defaultImageDir(homeDir = os.homedir()) {
	return path.join(homeDir, ".pi", "images");
}

/**
 * pi's agent directory: `$PI_CODING_AGENT_DIR` with a leading `~` / `~/`
 * (`~\` on Windows) expanded the way pi's host does, else `~/.pi/agent`.
 */
export function getAgentDir({ env = process.env, homeDir = os.homedir(), platform = process.platform } = {}) {
	const value = env.PI_CODING_AGENT_DIR;
	if (!value) return path.join(homeDir, ".pi", "agent");
	if (value === "~") return homeDir;
	if (value.startsWith("~/") || (platform === "win32" && value.startsWith("~\\"))) {
		return path.join(homeDir, value.slice(2));
	}
	return value;
}

/**
 * Expands a directory path from the config file or the environment: trimmed,
 * a leading `~` / `~/` (`~\` on Windows) becomes `homeDir`, every `$VAR` /
 * `${VAR}` occurrence is substituted from `env` (unset → empty), and the
 * result is resolved against `cwd` so relative paths work. Returns an
 * absolute path, or null when nothing is left after the expansion — a bare
 * `$UNSET` must not silently land in the cwd.
 */
export function expandPath(value, { cwd = process.cwd(), env = process.env, homeDir = os.homedir(), platform = process.platform } = {}) {
	let expanded = String(value).trim();
	if (expanded === "~") expanded = homeDir;
	else if (expanded.startsWith("~/") || (platform === "win32" && expanded.startsWith("~\\"))) {
		expanded = path.join(homeDir, expanded.slice(2));
	}
	expanded = expanded.replace(ENV_REFERENCE, (_, braced, plain) => env[braced ?? plain] ?? "");
	return expanded.trim() ? path.resolve(cwd, expanded) : null;
}

/**
 * `imageDir` from pi-model-images.json in the agent dir, or undefined when
 * the file is missing, carries no such key, or the value is unusable. A file
 * that cannot be read or parsed (other than a missing one) and a non-string
 * value (other than null / undefined) are reported through `onError` and
 * treated as absent.
 */
function readConfigImageDir({ env, homeDir, platform, onError }) {
	const file = path.join(getAgentDir({ env, homeDir, platform }), CONFIG_FILENAME);
	let parsed;
	try {
		parsed = JSON.parse(fs.readFileSync(file, "utf8"));
	} catch (err) {
		if (!err || err.code !== "ENOENT") {
			onError(`model-images: failed to read ${path.basename(file)} — ${err instanceof Error ? err.message : String(err)}`);
		}
		return undefined;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
	const value = parsed.imageDir;
	if (value == null) return undefined;
	if (typeof value !== "string") {
		onError(`model-images: imageDir must be a string (got \`${JSON.stringify(value)}\`) — ignored`);
		return undefined;
	}
	return value;
}

/**
 * The directory generated images are saved to: PI_IMAGEGEN_IMAGE_DIR >
 * config `imageDir` > ~/.pi/images. Empty / whitespace-only values count as
 * unset, and so does a value that expands to nothing (e.g. `$UNSET`). Never
 * throws — a broken config value is reported through `onError` and skipped.
 */
export function resolveImageDir({
	env = process.env,
	homeDir = os.homedir(),
	platform = process.platform,
	cwd = process.cwd(),
	onError = console.error,
} = {}) {
	const fromEnv = typeof env.PI_IMAGEGEN_IMAGE_DIR === "string" && env.PI_IMAGEGEN_IMAGE_DIR.trim() ? env.PI_IMAGEGEN_IMAGE_DIR : undefined;
	const raw = fromEnv ?? readConfigImageDir({ env, homeDir, platform, onError });
	const expanded = raw === undefined ? null : expandPath(raw, { cwd, env, homeDir, platform });
	return expanded ?? defaultImageDir(homeDir);
}

/**
 * The directories whose images the extension treats as its own: the resolved
 * imageDir plus the default ~/.pi/images, which stays whitelisted so sessions
 * recorded before imageDir was configured still display, sanitize and feed
 * `--last-images`. Deduplicated (case-insensitively on Windows).
 */
export function allowedImageDirs(options = {}) {
	const platform = options.platform ?? process.platform;
	const dirs = [resolveImageDir(options), defaultImageDir(options.homeDir ?? os.homedir())];
	const seen = new Set();
	const unique = [];
	for (const dir of dirs) {
		const key = platform === "win32" ? dir.toLowerCase() : dir;
		if (seen.has(key)) continue;
		seen.add(key);
		unique.push(dir);
	}
	return unique;
}

/** The path module with the rules of `platform`, so Windows paths can be checked from any host (tests). */
function pathRules(platform) {
	return platform === "win32" ? path.win32 : path.posix;
}

/**
 * Whether `filePath` lies inside one of `allowedDirs`. Both sides are
 * resolved first, so a root spelled with or without a trailing separator
 * works and only whole path components match — `/tmp/imgs` does not admit
 * `/tmp/imgs-extra/a.png`. Windows paths compare case-insensitively, like the
 * filesystem itself.
 */
export function isInsideAllowedImageDir(filePath, allowedDirs, platform = process.platform) {
	const p = pathRules(platform);
	const normalize = (value) => {
		const resolved = p.resolve(value);
		return platform === "win32" ? resolved.toLowerCase() : resolved;
	};
	const target = normalize(filePath);
	return allowedDirs.some((dir) => {
		const root = normalize(dir);
		return target.startsWith(root.endsWith(p.sep) ? root : root + p.sep);
	});
}
