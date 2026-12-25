import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { allowedImageDirs, defaultImageDir, expandPath, getAgentDir, isInsideAllowedImageDir, resolveImageDir } from "./image-dir.mjs";

/** Tests spelling POSIX absolute paths / `~` expansions that `path.resolve` reads differently on Windows. */
const POSIX_ONLY = { skip: process.platform === "win32" ? "POSIX path spellings" : false };

/**
 * A throwaway HOME with an agent dir; `config` (object, or a raw string for a
 * malformed file) is written to <home>/.pi/agent/pi-model-images.json.
 */
function makeHome(config) {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "image-dir-home-"));
	if (config !== undefined) {
		fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
		fs.writeFileSync(path.join(home, ".pi", "agent", "pi-model-images.json"), typeof config === "string" ? config : JSON.stringify(config));
	}
	return { home, cleanup: () => fs.rmSync(home, { recursive: true, force: true }) };
}

/** Options for resolveImageDir against a fake HOME; nothing leaks in from the real environment. */
function options(home, env = {}, extra = {}) {
	return { env, homeDir: home, platform: "linux", cwd: path.join(home, "cwd"), onError: () => {}, ...extra };
}

test("defaultImageDir is ~/.pi/images under the given home, and os.homedir() by default", () => {
	assert.equal(defaultImageDir("/home/alice"), path.join("/home/alice", ".pi", "images"));
	assert.equal(defaultImageDir(), path.join(os.homedir(), ".pi", "images"));
	// Evaluated per call, never fixed at module load.
	assert.equal(defaultImageDir("/elsewhere"), path.join("/elsewhere", ".pi", "images"));
});

test("resolveImageDir falls back to ~/.pi/images without env or config, and with empty / nullish values", () => {
	const { home, cleanup } = makeHome();
	try {
		const expected = path.join(home, ".pi", "images");
		assert.equal(resolveImageDir(options(home)), expected);
		assert.equal(resolveImageDir(options(home, { PI_IMAGEGEN_IMAGE_DIR: "" })), expected);
		assert.equal(resolveImageDir(options(home, { PI_IMAGEGEN_IMAGE_DIR: "   " })), expected);
	} finally {
		cleanup();
	}
	for (const imageDir of ["", "   ", null, undefined]) {
		const { home, cleanup } = makeHome({ imageDir });
		try {
			assert.equal(resolveImageDir(options(home)), path.join(home, ".pi", "images"), `config imageDir ${JSON.stringify(imageDir)}`);
		} finally {
			cleanup();
		}
	}
});

test("resolveImageDir reads imageDir from pi-model-images.json: ~, $VAR / ${VAR} and relative paths are expanded", POSIX_ONLY, () => {
	const { home, cleanup } = makeHome({ imageDir: "~/Pictures/Gen${SUFFIX}" });
	try {
		assert.equal(resolveImageDir(options(home, { SUFFIX: " 2026" })), path.join(home, "Pictures", "Gen 2026"));
		assert.equal(resolveImageDir(options(home, {}, { cwd: "/elsewhere/cwd" })), path.join(home, "Pictures", "Gen"));
	} finally {
		cleanup();
	}
	const relative = makeHome({ imageDir: "relative-images" });
	try {
		assert.equal(resolveImageDir(options(relative.home)), path.join(relative.home, "cwd", "relative-images"));
	} finally {
		relative.cleanup();
	}
	const fromEnvRef = makeHome({ imageDir: "$IMG_ROOT/nested" });
	try {
		assert.equal(resolveImageDir(options(fromEnvRef.home, { IMG_ROOT: "/srv/images" })), path.join("/srv/images", "nested"));
	} finally {
		fromEnvRef.cleanup();
	}
});

test("PI_IMAGEGEN_IMAGE_DIR wins over the config file; an empty env var falls through to it, then the default", POSIX_ONLY, () => {
	const { home, cleanup } = makeHome({ imageDir: "~/from-config" });
	try {
		assert.equal(resolveImageDir(options(home, { PI_IMAGEGEN_IMAGE_DIR: "~/from-env" })), path.join(home, "from-env"));
		assert.equal(resolveImageDir(options(home, { PI_IMAGEGEN_IMAGE_DIR: "  /abs/from-env  " })), path.resolve("/abs/from-env"));
		assert.equal(resolveImageDir(options(home, { PI_IMAGEGEN_IMAGE_DIR: "" })), path.join(home, "from-config"));
		assert.equal(resolveImageDir(options(home, { PI_IMAGEGEN_IMAGE_DIR: " \t " })), path.join(home, "from-config"));
	} finally {
		cleanup();
	}
});

test("a value that expands to nothing ($UNSET) falls back to the default instead of landing in the cwd", () => {
	const { home, cleanup } = makeHome({ imageDir: "$UNSET_IMAGE_VAR" });
	try {
		const expected = path.join(home, ".pi", "images");
		assert.equal(resolveImageDir(options(home)), expected);
		assert.equal(resolveImageDir(options(home, { PI_IMAGEGEN_IMAGE_DIR: "$UNSET_IMAGE_VAR" })), expected);
	} finally {
		cleanup();
	}
});

test("the config file is read on every call, so editing imageDir applies without a restart", () => {
	const { home, cleanup } = makeHome({ imageDir: "~/first" });
	try {
		assert.equal(resolveImageDir(options(home)), path.join(home, "first"));
		fs.writeFileSync(path.join(home, ".pi", "agent", "pi-model-images.json"), JSON.stringify({ imageDir: "~/second" }));
		assert.equal(resolveImageDir(options(home)), path.join(home, "second"));
	} finally {
		cleanup();
	}
});

test("getAgentDir honors PI_CODING_AGENT_DIR with a leading ~ and defaults to ~/.pi/agent", () => {
	const home = "/home/alice";
	assert.equal(getAgentDir({ env: {}, homeDir: home }), path.join(home, ".pi", "agent"));
	assert.equal(getAgentDir({ env: { PI_CODING_AGENT_DIR: "" }, homeDir: home }), path.join(home, ".pi", "agent"));
	assert.equal(getAgentDir({ env: { PI_CODING_AGENT_DIR: "~" }, homeDir: home }), home);
	assert.equal(getAgentDir({ env: { PI_CODING_AGENT_DIR: "~/custom-agent" }, homeDir: home }), path.join(home, "custom-agent"));
	assert.equal(getAgentDir({ env: { PI_CODING_AGENT_DIR: "~\\custom-agent" }, homeDir: home, platform: "win32" }), path.join(home, "custom-agent"));
	// `~\` is only a home reference on Windows; elsewhere it is an ordinary relative name.
	assert.equal(getAgentDir({ env: { PI_CODING_AGENT_DIR: "~\\custom-agent" }, homeDir: home, platform: "linux" }), "~\\custom-agent");
	assert.equal(getAgentDir({ env: { PI_CODING_AGENT_DIR: "/abs/agent" }, homeDir: home }), "/abs/agent");
});

test("resolveImageDir reads the config from PI_CODING_AGENT_DIR (with ~ expanded), not from ~/.pi/agent", () => {
	const { home, cleanup } = makeHome({ imageDir: "~/from-default-agent-dir" });
	try {
		fs.mkdirSync(path.join(home, "custom-agent"), { recursive: true });
		fs.writeFileSync(path.join(home, "custom-agent", "pi-model-images.json"), JSON.stringify({ imageDir: "~/from-custom-agent-dir" }));
		assert.equal(resolveImageDir(options(home)), path.join(home, "from-default-agent-dir"));
		assert.equal(resolveImageDir(options(home, { PI_CODING_AGENT_DIR: "~/custom-agent" })), path.join(home, "from-custom-agent-dir"));
		assert.equal(resolveImageDir(options(home, { PI_CODING_AGENT_DIR: "~" })), path.join(home, ".pi", "images")); // no config file at ~/
	} finally {
		cleanup();
	}
});

test("expandPath trims, expands ~ / ~/ (~\\ on Windows) and every $VAR / ${VAR}, and resolves against cwd", POSIX_ONLY, () => {
	const home = "/home/alice";
	const cwd = "/home/alice/project";
	const env = { ROOT: "/srv/img", NAME: "gen" };
	assert.equal(expandPath("~", { cwd, env, homeDir: home }), home);
	assert.equal(expandPath("  ~/Pictures/Gen  ", { cwd, env, homeDir: home }), path.join(home, "Pictures", "Gen"));
	// Both sides go through the host's path.join, so the expectation holds on every host.
	assert.equal(expandPath("~\\Pictures\\Gen", { cwd, env, homeDir: home, platform: "win32" }), path.join(home, "Pictures\\Gen"));
	assert.equal(expandPath("relative/dir", { cwd, env, homeDir: home }), path.join(cwd, "relative", "dir"));
	assert.equal(expandPath("./relative/../x", { cwd, env, homeDir: home }), path.join(cwd, "x"));
	assert.equal(expandPath("/abs/dir", { cwd, env, homeDir: home }), "/abs/dir");
	assert.equal(expandPath("$ROOT/$NAME", { cwd, env, homeDir: home }), path.join("/srv/img", "gen"));
	assert.equal(expandPath("${ROOT}/nested/${NAME}", { cwd, env, homeDir: home }), path.join("/srv/img", "nested", "gen"));
	assert.equal(expandPath("pre-${NAME}-post", { cwd, env, homeDir: home }), path.join(cwd, "pre-gen-post"));
	// Unset variables expand to empty; what is left is resolved like any other value.
	assert.equal(expandPath("$ROOT/$UNSET_VAR", { cwd, env, homeDir: home }), "/srv/img");
});

test("expandPath returns null for empty, whitespace-only and purely-undefined-variable values", POSIX_ONLY, () => {
	const opts = { cwd: "/cwd", env: {}, homeDir: "/home/alice" };
	assert.equal(expandPath("", opts), null);
	assert.equal(expandPath("   ", opts), null);
	assert.equal(expandPath("$UNSET", opts), null);
	assert.equal(expandPath("${UNSET}", opts), null);
	assert.equal(expandPath(" $UNSET ", opts), null);
});

test("a non-string config imageDir never throws: onError is called and the default directory is used", () => {
	for (const imageDir of [3, true, [], { dir: "/x" }]) {
		const { home, cleanup } = makeHome({ imageDir });
		try {
			const errors = [];
			const dir = resolveImageDir(options(home, {}, { onError: (message) => errors.push(message) }));
			assert.equal(dir, path.join(home, ".pi", "images"), `config imageDir ${JSON.stringify(imageDir)}`);
			assert.equal(errors.length, 1, `config imageDir ${JSON.stringify(imageDir)}`);
			assert.equal(errors[0], `model-images: imageDir must be a string (got \`${JSON.stringify(imageDir)}\`) — ignored`);
		} finally {
			cleanup();
		}
	}
	// null / undefined are simply "not configured" — no error.
	for (const imageDir of [null, undefined]) {
		const { home, cleanup } = makeHome({ imageDir });
		try {
			const errors = [];
			assert.equal(resolveImageDir(options(home, {}, { onError: (message) => errors.push(message) })), path.join(home, ".pi", "images"));
			assert.deepEqual(errors, []);
		} finally {
			cleanup();
		}
	}
});

test("a malformed config file never throws: onError is called with the parse error and the default directory is used", () => {
	const { home, cleanup } = makeHome("{ not json");
	try {
		const errors = [];
		assert.equal(resolveImageDir(options(home, {}, { onError: (message) => errors.push(message) })), path.join(home, ".pi", "images"));
		assert.equal(errors.length, 1);
		assert.match(errors[0], /^model-images: failed to read pi-model-images\.json — /);
	} finally {
		cleanup();
	}
	// A missing file is the normal case and is not reported.
	const missing = makeHome();
	try {
		const errors = [];
		assert.equal(resolveImageDir(options(missing.home, {}, { onError: (message) => errors.push(message) })), path.join(missing.home, ".pi", "images"));
		assert.deepEqual(errors, []);
	} finally {
		missing.cleanup();
	}
});

test("resolveImageDir reports through console.error by default", () => {
	const { home, cleanup } = makeHome({ imageDir: 42 });
	const original = console.error;
	const lines = [];
	console.error = (message) => lines.push(message);
	try {
		assert.equal(resolveImageDir({ env: {}, homeDir: home, platform: "linux" }), path.join(home, ".pi", "images"));
	} finally {
		console.error = original;
		cleanup();
	}
	assert.deepEqual(lines, ["model-images: imageDir must be a string (got `42`) — ignored"]);
});

test("allowedImageDirs is [default] by default and [imageDir, default] once configured, deduplicated", POSIX_ONLY, () => {
	const plain = makeHome();
	try {
		assert.deepEqual(allowedImageDirs(options(plain.home)), [path.join(plain.home, ".pi", "images")]);
	} finally {
		plain.cleanup();
	}
	const custom = makeHome({ imageDir: "~/Pictures/Gen" });
	try {
		assert.deepEqual(allowedImageDirs(options(custom.home)), [path.join(custom.home, "Pictures", "Gen"), path.join(custom.home, ".pi", "images")]);
		// The env var wins, the default is still kept.
		assert.deepEqual(allowedImageDirs(options(custom.home, { PI_IMAGEGEN_IMAGE_DIR: "/abs/env" })), ["/abs/env", path.join(custom.home, ".pi", "images")]);
	} finally {
		custom.cleanup();
	}
	// imageDir pointing at ~/.pi/images through another spelling ($HOME) yields one entry.
	const same = makeHome({ imageDir: "$HOME/.pi/images" });
	try {
		assert.deepEqual(allowedImageDirs(options(same.home, { HOME: same.home })), [path.join(same.home, ".pi", "images")]);
		// Without HOME set the reference expands to nothing: a different directory, so both are kept.
		assert.deepEqual(allowedImageDirs(options(same.home)), [path.resolve("/.pi/images"), path.join(same.home, ".pi", "images")]);
	} finally {
		same.cleanup();
	}
});

test("allowedImageDirs deduplicates case-insensitively on Windows", { skip: process.platform !== "win32" ? "Windows path rules" : false }, () => {
	// expandPath resolves through the host's path module, so the Windows spelling only holds on Windows.
	const { home, cleanup } = makeHome();
	try {
		const imageDir = path.join(home, ".pi", "IMAGES");
		fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
		fs.writeFileSync(path.join(home, ".pi", "agent", "pi-model-images.json"), JSON.stringify({ imageDir }));
		assert.deepEqual(allowedImageDirs(options(home, {}, { platform: "win32" })), [imageDir]);
	} finally {
		cleanup();
	}
});

test("isInsideAllowedImageDir matches whole path components only, accepts a root with a trailing separator, and resolves relative paths", () => {
	const allowed = ["/tmp/imgs"];
	assert.equal(isInsideAllowedImageDir("/tmp/imgs/a.png", allowed), true);
	assert.equal(isInsideAllowedImageDir("/tmp/imgs/sub dir/图片 1.png", allowed), true);
	assert.equal(isInsideAllowedImageDir("/tmp/imgs", allowed), false); // the directory itself is not a file inside it
	assert.equal(isInsideAllowedImageDir("/tmp/imgs-extra/a.png", allowed), false);
	assert.equal(isInsideAllowedImageDir("/tmp/imgsx/a.png", allowed), false);
	assert.equal(isInsideAllowedImageDir("/tmp/other/a.png", allowed), false);
	assert.equal(isInsideAllowedImageDir("/tmp/imgs/../other/a.png", allowed), false); // normalized first
	// Several roots, any match counts.
	assert.equal(isInsideAllowedImageDir("/srv/gen/a.png", ["/tmp/imgs", "/srv/gen"]), true);
	// A root given with its trailing separator.
	assert.equal(isInsideAllowedImageDir("/tmp/imgs/a.png", ["/tmp/imgs/"]), true);
	// A filesystem root: everything is inside.
	assert.equal(isInsideAllowedImageDir("/tmp/imgs/a.png", ["/"]), true);
	assert.equal(isInsideAllowedImageDir("/tmp/imgs/a.png", ["/tmp/imgs", "/"]), true);
	// Relative paths resolve against the cwd, like the decoded link targets do.
	assert.equal(isInsideAllowedImageDir("a.png", [process.cwd()]), true);
	assert.equal(isInsideAllowedImageDir("a.png", [path.join(process.cwd(), "sub")]), false);
	assert.equal(isInsideAllowedImageDir("/tmp/imgs/a.png", []), false);
});

test("isInsideAllowedImageDir applies Windows rules (drive letters, backslashes, case-insensitive) on any host", () => {
	assert.equal(isInsideAllowedImageDir("C:\\Users\\Alice\\IMG\\a.png", ["C:\\Users\\Alice\\IMG"], "win32"), true);
	assert.equal(isInsideAllowedImageDir("c:\\users\\alice\\img\\A.PNG", ["C:\\Users\\Alice\\IMG"], "win32"), true);
	assert.equal(isInsideAllowedImageDir("C:\\Users\\Alice\\img\\sub\\图片.png", ["c:\\users\\alice\\IMG"], "win32"), true);
	assert.equal(isInsideAllowedImageDir("C:\\Users\\Alice\\IMG2\\a.png", ["C:\\Users\\Alice\\IMG"], "win32"), false);
	assert.equal(isInsideAllowedImageDir("D:\\Users\\Alice\\IMG\\a.png", ["C:\\Users\\Alice\\IMG"], "win32"), false);
	assert.equal(isInsideAllowedImageDir("\\\\server\\share\\gen\\a.png", ["\\\\server\\share\\gen"], "win32"), true);
	assert.equal(isInsideAllowedImageDir("C:\\", ["C:\\Users"], "win32"), false); // the drive root is above, not inside
	// Forward slashes in a Windows path are normalized too.
	assert.equal(isInsideAllowedImageDir("C:/Users/Alice/IMG/a.png", ["C:\\Users\\Alice\\IMG"], "win32"), true);
	// POSIX rules on the same input do not decode a drive letter.
	assert.equal(isInsideAllowedImageDir("C:\\Users\\Alice\\IMG\\a.png", ["C:\\Users\\Alice\\IMG"], "linux"), false);
});
