/**
 * Markdown for images saved in the image dir (~/.pi/images by default, or the
 * configured `imageDir` — see image-dir.mjs), shared by the layers that emit
 * it (stream rewriters, data-URI catcher) and by the outgoing-context sanitizer
 * that reduces it back to `[image]`.
 *
 * The link target is a standard RFC 8089 `file:///` URL as produced by WHATWG
 * `pathToFileURL`: whitespace and non-ASCII are percent-encoded, and Windows
 * paths come out as `file:///C:/…` or `file://server/share/…` instead of the
 * bare `C:\…` / `file://C:\…` earlier versions wrote. Parentheses are encoded
 * on top (`%28` / `%29`): WHATWG leaves them alone, but a CommonMark
 * `![alt](…)` target ends at the first unbalanced `)`, which cut the link for
 * paths such as `/home/John Doe (1)/.pi/images/a.png`.
 */

import { fileURLToPath, pathToFileURL } from "node:url";
import { isInsideAllowedImageDir } from "./image-dir.mjs";

/**
 * Whether this Node's `pathToFileURL` honors `{ windows: true }` (added in
 * Node 22.13 / 23). Node 18 / 20 ignore the option and resolve the path with
 * the host OS's rules, so a Windows path spelled on a POSIX host needs the
 * manual fallback there.
 */
const PATH_TO_FILE_URL_WINDOWS_OPTION = process.platform === "win32" || (() => {
	try {
		return pathToFileURL("C:\\probe.png", { windows: true }).href === "file:///C:/probe.png";
	} catch {
		return false;
	}
})();

/** `file://<authority><pathname>` with the pathname percent-encoded the way `pathToFileURL` does it. */
function encodeFileUrl(authority, pathname) {
	const url = new URL(`file://${authority}/`);
	// A literal `%` is data, not an escape: encode it first so the setter keeps it verbatim.
	url.pathname = pathname.replace(/%/g, "%25");
	return url.href;
}

/** Windows path → `file:///C:/…` (drive letter) or `file://server/share/…` (UNC) without the `windows` option. */
function windowsPathToFileUrl(filePath) {
	const slashes = filePath.replace(/\\/g, "/");
	const unc = /^\/\/([^/]+)(\/.*)$/.exec(slashes);
	if (unc) return encodeFileUrl(unc[1], unc[2]);
	return encodeFileUrl("", slashes.startsWith("/") ? slashes : `/${slashes}`);
}

/**
 * Standard `file:///` URL for a local image path, with `(` and `)` encoded so
 * the URL survives as a CommonMark link target.
 *
 * `windows` selects the path syntax: it defaults to the host OS (native
 * conversion); an explicit `true` treats the path as a Windows path on any
 * host, which is what the tests use to spell `C:\…` / `\\server\…` on POSIX.
 */
export function toImageFileUrl(filePath, { windows = process.platform === "win32" } = {}) {
	let href;
	if (windows && process.platform !== "win32") {
		href = PATH_TO_FILE_URL_WINDOWS_OPTION ? pathToFileURL(filePath, { windows: true }).href : windowsPathToFileUrl(filePath);
	} else {
		href = pathToFileURL(filePath).href;
	}
	return href.replace(/\(/g, "%28").replace(/\)/g, "%29");
}

/** `![alt](file:///…)` for a saved image; the alt text falls back to `image`. */
export function formatImageMarkdown(filePath, alt = "image") {
	return `![${alt || "image"}](${toImageFileUrl(filePath)})`;
}

// --- file:// → local path (for the sanitizer's allow-list check) ---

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
 * Local path of a `file://…` target, or null when it is not a file URL for
 * `platform` (the host by default; tests pass `"win32"`). Standard URLs —
 * percent-encoded spaces, parentheses and non-ASCII, Windows drive letters
 * and UNC shares — decode through `fileURLToPath`. On Windows the historical
 * `file://C:\…` spelling, written before the links were normalized, is
 * accepted as a fallback: it carries the raw path, so it is returned verbatim
 * (the caller normalizes and whitelists it). Mirrors the CLI's helper.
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

// --- Sanitizer ---

/**
 * `![…](file://…)` in every spelling the extension has written: the
 * percent-encoded RFC 8089 form (POSIX and `file:///C:/…`), the raw paths of
 * older POSIX sessions, and the historical Windows `file://C:\…`, whatever the
 * alt text. The target is captured up to the link's closing parenthesis (the
 * encoded form never carries a raw `)`) so it can be decoded and checked.
 */
const IMAGE_FILE_LINK = /!\[[^\]]*\]\((file:\/\/[^)]+)\)/g;

/** The default / historical location `…/.pi/images/<file>` in any spelling — always stripped, whatever the allow-list says. */
const DEFAULT_DIR_LINK = /\.pi[\/\\]images[\/\\][^)]+$/;

/**
 * Every image link under ~/.pi/images — and, when `allowedDirs` is given,
 * under any of those directories (the configured `imageDir`; see
 * image-dir.mjs) — becomes `[image]`. Every other link, other text and
 * non-strings are returned untouched. `platform` selects the path rules used
 * to decode and compare: the host by default, `"win32"` in the tests.
 */
export function stripImageMarkdown(text, allowedDirs = [], platform = process.platform) {
	if (typeof text !== "string" || !text.includes("](file://")) return text;
	const dirs = Array.isArray(allowedDirs) ? allowedDirs : [];
	return text.replace(IMAGE_FILE_LINK, (link, target) => {
		if (DEFAULT_DIR_LINK.test(target)) return "[image]";
		if (dirs.length === 0) return link;
		const local = fileUriToLocalPath(target, platform);
		return local && isInsideAllowedImageDir(local, dirs, platform) ? "[image]" : link;
	});
}
