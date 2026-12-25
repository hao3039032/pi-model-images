import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// The CLI runs main() on import, so it can only be exercised as a subprocess
// (its exported pure helpers are imported with `--help` as argv, see probe()).
// fileURLToPath instead of import.meta.dirname keeps the suite on Node >= 18
// (import.meta.dirname needs 20.11).
const CLI_PATH = fileURLToPath(new URL("./scripts/imagegen.mjs", import.meta.url));
const CLI_URL = new URL("./scripts/imagegen.mjs", import.meta.url).href;
const TINY_PNG_B64 = "iVBORw0KGgo="; // 1x1-ish PNG signature bytes — enough for the save path
const TINY_WEBP_B64 = "UklGRg=="; // RIFF header bytes
// Fail-fast paths never reach fetch; this URL guarantees no real API traffic if one ever does.
const UNREACHABLE_BASE_URL = "http://127.0.0.1:1/v1";
const CLI_WATCHDOG_MS = 30_000;
const GEMINI_MODEL = "gemini-nano-banana-3";

/**
 * Env for a CLI run: every inherited PI_IMAGEGEN_* var, API key, and session
 * var is stripped so the developer's shell cannot leak into the assertions, and HOME is
 * redirected into the temp workspace so the CLI's image cache never touches the
 * real ~/.pi. os.homedir() reads USERPROFILE on Windows and ignores HOME, so both
 * are redirected.
 */
function cleanEnv(dir, extra = {}) {
	const env = { ...process.env };
	for (const key of Object.keys(env)) {
		if (
			key.startsWith("PI_IMAGEGEN_") ||
			key === "OPENAI_API_KEY" ||
			key === "GEMINI_API_KEY" ||
			key === "GOOGLE_API_KEY" ||
			key === "PI_SESSION_FILE" ||
			key === "PI_CODING_AGENT_DIR"
		) {
			delete env[key];
		}
	}
	return {
		...env,
		HOME: dir,
		USERPROFILE: dir,
		PI_CODING_AGENT_DIR: dir,
		PI_IMAGEGEN_API_KEY: "test-key",
		PI_IMAGEGEN_BASE_URL: UNREACHABLE_BASE_URL,
		...extra,
	};
}

/** Isolated agent dir (config file lives at its root); caller removes it. */
function makeWorkspace(config) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "imagegen-test-"));
	if (config) fs.writeFileSync(path.join(dir, "pi-model-images.json"), JSON.stringify(config));
	return dir;
}

function runCli(args, env) {
	return runNode([CLI_PATH, ...args], env);
}

function runNode(args, env) {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, args, { cwd: env.PI_CODING_AGENT_DIR, env });
		let stdout = "";
		let stderr = "";
		// A hung CLI must not hang the suite forever. unref() keeps the timer
		// from holding the process open on its own.
		const watchdog = setTimeout(() => child.kill("SIGKILL"), CLI_WATCHDOG_MS);
		watchdog.unref();
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk) => (stdout += chunk));
		child.stderr.on("data", (chunk) => (stderr += chunk));
		child.on("error", (err) => {
			clearTimeout(watchdog);
			reject(err);
		});
		child.on("close", (code) => {
			clearTimeout(watchdog);
			resolve({ code, stdout, stderr });
		});
	});
}

/**
 * Records each request (method, path, headers, parsed JSON body or null, raw
 * text). Paths ending in /interactions are answered with the Interactions API
 * shape (see interactionsJson; override with `interactions` — a body, or a
 * function of the request returning { status, body }); everything else gets
 * the OpenAI Images shape with one tiny PNG. Edit requests are multipart, so
 * an unparsable body must fail only the request that sent it, not abort the
 * whole test file.
 */
async function startStubServer({ interactions } = {}) {
	const requests = [];
	const server = http.createServer((req, res) => {
		let raw = "";
		req.setEncoding("utf8");
		req.on("data", (chunk) => (raw += chunk));
		req.on("end", () => {
			let body = null;
			try {
				body = JSON.parse(raw);
			} catch {
				body = null;
			}
			const request = { method: req.method, path: req.url, headers: req.headers, body, raw };
			requests.push(request);
			let reply = { status: 200, body: { data: [{ b64_json: TINY_PNG_B64 }] } };
			if (req.url.endsWith("/interactions")) {
				reply = typeof interactions === "function" ? interactions(request) : { status: 200, body: interactions ?? interactionsJson() };
			}
			res.writeHead(reply.status, { "content-type": "application/json" });
			res.end(JSON.stringify(reply.body));
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const origin = `http://127.0.0.1:${server.address().port}`;
	return {
		baseUrl: `${origin}/v1`,
		origin,
		requests,
		close: () => new Promise((resolve) => server.close(resolve)),
	};
}

const PNG_BLOCK = { type: "image", mime_type: "image/png", data: TINY_PNG_B64 };
const JPEG_BLOCK = { type: "image", mime_type: "image/jpeg", data: TINY_PNG_B64 };
const WEBP_BLOCK = { type: "image", mime_type: "image/webp", data: TINY_WEBP_B64 };

/** A minimal Interactions API (Api-Revision 2026-05-20) response: one model_output step with `content`, empty outputs. */
function interactionsJson(content = [PNG_BLOCK], extra = {}) {
	return {
		id: "interaction-1",
		model: GEMINI_MODEL,
		status: "completed",
		steps: [{ type: "model_output", content }],
		outputs: [],
		...extra,
	};
}

/** Resolves a `config` / `env` test option: a plain value, or a function of the stub's /v1 base URL. */
function resolveAgainst(value, stubBaseUrl) {
	return typeof value === "function" ? value(stubBaseUrl) : value;
}

/**
 * Runs one generation against a fresh stub server; returns the result, the raw
 * requests, the parsed bodies, and whatever `inspect` returned. `inspect` runs
 * after the CLI exits but before the temp workspace is deleted, so on-disk
 * assertions (the saved image) have to happen inside it. `baseUrlPath`
 * replaces the /v1 suffix of the base URL the CLI is given, and `config` /
 * `env` may be functions of that /v1 URL when they need to point at the stub.
 */
async function generate({ args = [], config, env = {}, baseUrlPath = "/v1", interactions, inspect } = {}) {
	const server = await startStubServer({ interactions });
	const dir = makeWorkspace(resolveAgainst(config, server.baseUrl));
	try {
		const result = await runCli(
			["--prompt", "a red square", ...args],
			cleanEnv(dir, { PI_IMAGEGEN_BASE_URL: `${server.origin}${baseUrlPath}`, ...resolveAgainst(env, server.baseUrl) }),
		);
		return {
			result,
			requests: server.requests,
			sent: server.requests.map((request) => request.body),
			inspected: inspect ? inspect({ dir, result }) : undefined,
		};
	} finally {
		await server.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

/** One Gemini-model generation against the stub (Interactions responder by default). */
function gemini({ args = [], env = {}, ...rest } = {}) {
	return generate({
		args: ["--model", GEMINI_MODEL, ...args],
		// Pinned so x-goog-api-key assertions are deterministic; pass an empty
		// PI_IMAGEGEN_GEMINI_API_KEY to exercise the fallback chain.
		env: (stub) => ({ PI_IMAGEGEN_GEMINI_API_KEY: "gemini-test-key", ...resolveAgainst(env, stub) }),
		...rest,
	});
}

/** Every PI_IMAGEGEN_FILE marker path in a stdout, in order. */
function markerFilePaths(stdout) {
	return [...stdout.matchAll(/^PI_IMAGEGEN_FILE (.+)$/gm)].map((match) => match[1]);
}

/** Path from the single `PI_IMAGEGEN_FILE <path>` marker line. */
function markerFilePath(stdout) {
	const match = /^PI_IMAGEGEN_FILE (.+)$/m.exec(stdout);
	assert.ok(match, `expected a PI_IMAGEGEN_FILE marker line in:\n${stdout}`);
	return match[1];
}

/**
 * A readable .png for `--image` — the CLI does not decode it. Returns the path
 * and a cleanup function; the caller must run cleanup (in a finally block).
 */
function makeRefImage() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "imagegen-ref-"));
	const refPath = path.join(dir, "ref.png");
	fs.writeFileSync(refPath, Buffer.from(TINY_PNG_B64, "base64"));
	return { refPath, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

/** Runs a path that must fail (or exit) before any request is made. */
async function runWithoutServer(args, extraEnv = {}, config) {
	const dir = makeWorkspace(config);
	try {
		return await runCli(args, cleanEnv(dir, extraEnv));
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

/**
 * Evaluates `code` in a child process that has the CLI module imported as
 * `mod`, and returns the JSON value it prints. main() runs on import, so argv
 * is set to `--help` first — the CLI exits 0 before touching anything — which
 * keeps the pure helpers testable without real network access.
 */
async function probe(code) {
	const script = `
		process.argv = [process.execPath, ${JSON.stringify(CLI_PATH)}, "--help"];
		const mod = await import(${JSON.stringify(CLI_URL)});
		console.log("PROBE " + JSON.stringify(await (async () => { ${code} })()));
	`;
	const dir = makeWorkspace();
	try {
		const { code: exitCode, stdout, stderr } = await runNode(["--input-type=module", "-e", script], cleanEnv(dir));
		assert.equal(exitCode, 0, stderr);
		const match = /^PROBE (.+)$/m.exec(stdout);
		assert.ok(match, `expected a PROBE result line in:\n${stdout}`);
		return JSON.parse(match[1]);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

test("--help prints usage and exits 0", async () => {
	const { code, stdout } = await runWithoutServer(["--help"]);
	assert.equal(code, 0);
	assert.match(stdout, /Usage:/);
});

test("an invalid --background value fails before any request", async () => {
	const { code, stderr } = await runWithoutServer(["--prompt", "a red square", "--background", "bogus"]);
	assert.equal(code, 1);
	assert.match(stderr, /background must be one of transparent\|opaque\|auto \(got `bogus`\)/);
});

test("mixing --transparent and --background is rejected in either order", async () => {
	const transparentFirst = await runWithoutServer(["--prompt", "a red square", "--transparent", "--background", "opaque"]);
	assert.equal(transparentFirst.code, 1);
	assert.match(transparentFirst.stderr, /provide only one of --transparent or --background/);

	const backgroundFirst = await runWithoutServer(["--prompt", "a red square", "--background", "opaque", "--transparent"]);
	assert.equal(backgroundFirst.code, 1);
	assert.match(backgroundFirst.stderr, /provide only one of --transparent or --background/);
});

test("an invalid PI_IMAGEGEN_BACKGROUND value fails before any request", async () => {
	const { code, stderr } = await runWithoutServer(["--prompt", "a red square"], { PI_IMAGEGEN_BACKGROUND: "bogus" });
	assert.equal(code, 1);
	assert.match(stderr, /background must be one of transparent\|opaque\|auto \(got `bogus`\)/);
});

test("repeating the same background spelling is last-wins, not a conflict", async () => {
	const repeated = await generate({ args: ["--background", "transparent", "--background", "opaque"] });
	assert.equal(repeated.result.code, 0, repeated.result.stderr);
	assert.equal(repeated.sent[0].background, "opaque");

	const aliasRepeated = await generate({ args: ["--transparent", "--transparent"] });
	assert.equal(aliasRepeated.result.code, 0, aliasRepeated.result.stderr);
	assert.equal(aliasRepeated.sent[0].background, "transparent");
});

test("the default request sends background=auto and model=gpt-image-2.6-sunburst", async () => {
	const { result, requests, sent, inspected } = await generate({
		// Runs before the temp workspace — which is also HOME here — is deleted.
		inspect: ({ result: cli }) => {
			const filePath = markerFilePath(cli.stdout);
			return fs.existsSync(filePath) ? fs.readFileSync(filePath) : null;
		},
	});
	assert.equal(result.code, 0, result.stderr);
	assert.equal(requests.length, 1);
	assert.equal(requests[0].path, "/v1/images/generations");
	assert.equal(sent.length, 1);
	assert.equal(sent[0].background, "auto");
	assert.equal(sent[0].model, "gpt-image-2.6-sunburst");
	assert.match(result.stdout, /PI_IMAGEGEN_FILE /);
	// The marker must point at a real file: 8 bytes is what TINY_PNG_B64 decodes to.
	assert.ok(inspected, "expected the marked image file to exist on disk");
	assert.equal(inspected.length, 8);
});

test("--background overrides the default", async () => {
	const { result, sent } = await generate({ args: ["--background", "opaque"] });
	assert.equal(result.code, 0, result.stderr);
	assert.equal(sent[0].background, "opaque");
});

test("--background is lowercased", async () => {
	const { result, sent } = await generate({ args: ["--background", "TRANSPARENT"] });
	assert.equal(result.code, 0, result.stderr);
	assert.equal(sent[0].background, "transparent");
});

test("--background strips surrounding whitespace before lowercasing", async () => {
	const { result, sent } = await generate({ args: ["--background", " AUTO "] });
	assert.equal(result.code, 0, result.stderr);
	assert.equal(sent[0].background, "auto");
});

test("--background=value spelling is accepted", async () => {
	const { result, sent } = await generate({ args: ["--background=opaque"] });
	assert.equal(result.code, 0, result.stderr);
	assert.equal(sent[0].background, "opaque");
});

test("edits send a multipart body that carries the background field", async () => {
	const ref = makeRefImage();
	try {
		const { result, requests } = await generate({ args: ["--background", "transparent", "--image", ref.refPath] });
		assert.equal(result.code, 0, result.stderr);
		assert.equal(requests.length, 1);
		assert.equal(requests[0].path, "/v1/images/edits");
		assert.equal(requests[0].body, null); // multipart, so no JSON body
		assert.match(requests[0].raw, /name="background"\r\n\r\ntransparent/);
	} finally {
		ref.cleanup();
	}
});

test("the CLI flag wins over PI_IMAGEGEN_BACKGROUND", async () => {
	const { result, sent } = await generate({ args: ["--background", "auto"], env: { PI_IMAGEGEN_BACKGROUND: "transparent" } });
	assert.equal(result.code, 0, result.stderr);
	assert.equal(sent[0].background, "auto");
});

test("the config file background is used when no flag or env var is set", async () => {
	const { result, sent } = await generate({ config: { background: "transparent" } });
	assert.equal(result.code, 0, result.stderr);
	assert.equal(sent[0].background, "transparent");
});

test("PI_IMAGEGEN_BACKGROUND wins over the config file", async () => {
	const { result, sent } = await generate({ config: { background: "transparent" }, env: { PI_IMAGEGEN_BACKGROUND: "opaque" } });
	assert.equal(result.code, 0, result.stderr);
	assert.equal(sent[0].background, "opaque");
});

test("an empty PI_IMAGEGEN_BACKGROUND falls through to the config file, then the default", async () => {
	const fromConfig = await generate({ config: { background: "opaque" }, env: { PI_IMAGEGEN_BACKGROUND: "" } });
	assert.equal(fromConfig.result.code, 0, fromConfig.result.stderr);
	assert.equal(fromConfig.sent[0].background, "opaque");

	const fromDefault = await generate({ env: { PI_IMAGEGEN_BACKGROUND: "" } });
	assert.equal(fromDefault.result.code, 0, fromDefault.result.stderr);
	assert.equal(fromDefault.sent[0].background, "auto");
});

// --- complexity (GPT Image 2.6 planning effort; optional, omitted when unset) ---

test("--help documents --complexity, PI_IMAGEGEN_COMPLEXITY and the config field", async () => {
	const { code, stdout } = await runWithoutServer(["--help"]);
	assert.equal(code, 0);
	assert.match(stdout, /--complexity <level>/);
	assert.match(stdout, /PI_IMAGEGEN_COMPLEXITY/);
	assert.match(stdout, /quality \/ background \/ complexity/);
});

test("complexity is omitted from default generation and edit requests", async () => {
	const generated = await generate();
	assert.equal(generated.result.code, 0, generated.result.stderr);
	assert.equal(Object.hasOwn(generated.sent[0], "complexity"), false);

	// Multipart bodies have no JSON to inspect, so assert on the raw part name.
	const ref = makeRefImage();
	try {
		const edited = await generate({ args: ["--image", ref.refPath] });
		assert.equal(edited.result.code, 0, edited.result.stderr);
		assert.equal(edited.requests[0].path, "/v1/images/edits");
		assert.doesNotMatch(edited.requests[0].raw, /name="complexity"/);
	} finally {
		ref.cleanup();
	}
});

test("--complexity low|medium|high is sent to /images/generations", async () => {
	for (const level of ["low", "medium", "high"]) {
		const { result, sent } = await generate({ args: ["--complexity", level] });
		assert.equal(result.code, 0, result.stderr);
		assert.equal(sent[0].complexity, level);
	}
});

test("--complexity is lowercased and strips surrounding whitespace", async () => {
	const { result, sent } = await generate({ args: ["--complexity", " HIGH "] });
	assert.equal(result.code, 0, result.stderr);
	assert.equal(sent[0].complexity, "high");
});

test("--complexity=value spelling is accepted", async () => {
	const { result, sent } = await generate({ args: ["--complexity=medium"] });
	assert.equal(result.code, 0, result.stderr);
	assert.equal(sent[0].complexity, "medium");
});

test("repeating --complexity is last-wins", async () => {
	const { result, sent } = await generate({ args: ["--complexity", "low", "--complexity", "high"] });
	assert.equal(result.code, 0, result.stderr);
	assert.equal(sent[0].complexity, "high");
});

test("an invalid or empty --complexity value fails before any request", async () => {
	const invalid = await runWithoutServer(["--prompt", "a red square", "--complexity", "bogus"]);
	assert.equal(invalid.code, 1);
	assert.match(invalid.stderr, /complexity must be one of low\|medium\|high \(got `bogus`\)/);

	// An explicitly empty flag is a mistake (e.g. an unset shell variable), not
	// "fall through" — rejected like `--background ""`.
	const empty = await runWithoutServer(["--prompt", "a red square", "--complexity", ""]);
	assert.equal(empty.code, 1);
	assert.match(empty.stderr, /complexity must be one of low\|medium\|high \(got ``\)/);
});

test("an invalid PI_IMAGEGEN_COMPLEXITY value fails before any request", async () => {
	const { code, stderr } = await runWithoutServer(["--prompt", "a red square"], { PI_IMAGEGEN_COMPLEXITY: "ultra" });
	assert.equal(code, 1);
	assert.match(stderr, /complexity must be one of low\|medium\|high \(got `ultra`\)/);
});

test("an invalid config file complexity fails before any request", async () => {
	const invalidText = await runWithoutServer(["--prompt", "a red square"], {}, { complexity: "ultra" });
	assert.equal(invalidText.code, 1);
	assert.match(invalidText.stderr, /complexity must be one of low\|medium\|high \(got `ultra`\)/);

	const wrongType = await runWithoutServer(["--prompt", "a red square"], {}, { complexity: 3 });
	assert.equal(wrongType.code, 1);
	assert.match(wrongType.stderr, /complexity must be one of low\|medium\|high \(got `3`\)/);

	// A broken config file is reported even when a flag would have overridden it.
	const maskedByFlag = await runWithoutServer(["--prompt", "a red square", "--complexity", "low"], {}, { complexity: 3 });
	assert.equal(maskedByFlag.code, 1);
	assert.match(maskedByFlag.stderr, /complexity must be one of low\|medium\|high \(got `3`\)/);
});

test("edits send a multipart body that carries the complexity field", async () => {
	const ref = makeRefImage();
	try {
		const { result, requests } = await generate({ args: ["--complexity", "low", "--image", ref.refPath] });
		assert.equal(result.code, 0, result.stderr);
		assert.equal(requests.length, 1);
		assert.equal(requests[0].path, "/v1/images/edits");
		assert.equal(requests[0].body, null); // multipart, so no JSON body
		assert.match(requests[0].raw, /name="complexity"\r\n\r\nlow/);
	} finally {
		ref.cleanup();
	}
});

test("the CLI flag beats PI_IMAGEGEN_COMPLEXITY, which beats the config file", async () => {
	const fromFlag = await generate({
		args: ["--complexity", "high"],
		config: { complexity: "low" },
		env: { PI_IMAGEGEN_COMPLEXITY: "medium" },
	});
	assert.equal(fromFlag.result.code, 0, fromFlag.result.stderr);
	assert.equal(fromFlag.sent[0].complexity, "high");

	// The env var is normalized the same way as the flag.
	const fromEnv = await generate({ config: { complexity: "low" }, env: { PI_IMAGEGEN_COMPLEXITY: " Medium " } });
	assert.equal(fromEnv.result.code, 0, fromEnv.result.stderr);
	assert.equal(fromEnv.sent[0].complexity, "medium");
});

test("the config file complexity is used when no flag or env var is set", async () => {
	const { result, sent } = await generate({ config: { complexity: " HIGH " } });
	assert.equal(result.code, 0, result.stderr);
	assert.equal(sent[0].complexity, "high");
});

test("an empty PI_IMAGEGEN_COMPLEXITY falls through to the config file, then is omitted", async () => {
	const fromConfig = await generate({ config: { complexity: "low" }, env: { PI_IMAGEGEN_COMPLEXITY: "" } });
	assert.equal(fromConfig.result.code, 0, fromConfig.result.stderr);
	assert.equal(fromConfig.sent[0].complexity, "low");

	const omitted = await generate({ env: { PI_IMAGEGEN_COMPLEXITY: "   " } });
	assert.equal(omitted.result.code, 0, omitted.result.stderr);
	assert.equal(Object.hasOwn(omitted.sent[0], "complexity"), false);
});

test("an empty, whitespace-only or null config file complexity is omitted", async () => {
	for (const complexity of ["", "   ", null]) {
		const { result, sent } = await generate({ config: { complexity } });
		assert.equal(result.code, 0, result.stderr);
		assert.equal(Object.hasOwn(sent[0], "complexity"), false, `config complexity ${JSON.stringify(complexity)}`);
	}
});

// --- Google Gemini / Nano Banana (Interactions API, Api-Revision 2026-05-20) ---

test("--help documents --aspect-ratio, --thinking-level and the Gemini configuration", async () => {
	const { code, stdout } = await runWithoutServer(["--help"]);
	assert.equal(code, 0);
	assert.match(stdout, /--aspect-ratio <ratio>/);
	assert.match(stdout, /--thinking-level <level>/);
	assert.match(stdout, /PI_IMAGEGEN_ASPECT_RATIO/);
	assert.match(stdout, /PI_IMAGEGEN_THINKING_LEVEL/);
	assert.match(stdout, /PI_IMAGEGEN_GEMINI_BASE_URL/);
	assert.match(stdout, /PI_IMAGEGEN_GEMINI_API_KEY/);
	assert.match(stdout, /geminiBaseUrl \/ geminiApiKey \/\s*aspectRatio \/ thinkingLevel/);
	assert.match(stdout, /Api-Revision 2026-05-20/);
});

// --- routing & URL ---

test("a Gemini model id is routed to POST {baseUrl}/v1beta/interactions when baseUrl ends in /v1", async () => {
	const { result, requests, sent } = await gemini();
	assert.equal(result.code, 0, result.stderr);
	assert.equal(requests.length, 1);
	assert.equal(requests[0].method, "POST");
	assert.equal(requests[0].path, "/v1beta/interactions");
	assert.equal(sent[0].model, GEMINI_MODEL);
});

test("a baseUrl already ending in /v1beta or /v1beta1 is kept as is", async () => {
	for (const suffix of ["/v1beta", "/v1beta1"]) {
		const { result, requests } = await gemini({ baseUrlPath: suffix });
		assert.equal(result.code, 0, result.stderr);
		assert.equal(requests[0].path, `${suffix}/interactions`);
	}
});

test("a baseUrl without a version segment gets /v1beta appended", async () => {
	const { result, requests } = await gemini({ baseUrlPath: "/gateway/" });
	assert.equal(result.code, 0, result.stderr);
	assert.equal(requests[0].path, "/gateway/v1beta/interactions");
});

test("the config file baseUrl is mapped onto /v1beta the same way", async () => {
	const { result, requests } = await gemini({ env: (stub) => ({ PI_IMAGEGEN_BASE_URL: "" }), config: (stub) => ({ baseUrl: stub }) });
	assert.equal(result.code, 0, result.stderr);
	assert.equal(requests[0].path, "/v1beta/interactions");
});

test("geminiBaseUrl (config) and PI_IMAGEGEN_GEMINI_BASE_URL (env) replace the mapping; trailing slashes are stripped", async () => {
	const fromConfig = await gemini({
		config: (stub) => ({ baseUrl: stub, geminiBaseUrl: `${stub}/google/` }),
		env: (stub) => ({ PI_IMAGEGEN_GEMINI_BASE_URL: "" }),
	});
	assert.equal(fromConfig.result.code, 0, fromConfig.result.stderr);
	assert.equal(fromConfig.requests[0].path, "/v1/google/interactions");

	const fromEnv = await gemini({
		config: (stub) => ({ geminiBaseUrl: `${stub}/from-config` }),
		env: (stub) => ({ PI_IMAGEGEN_GEMINI_BASE_URL: `${stub}/from-env` }),
	});
	assert.equal(fromEnv.result.code, 0, fromEnv.result.stderr);
	assert.equal(fromEnv.requests[0].path, "/v1/from-env/interactions");
});

test("geminiBaseUrl falls back to Google's default when no baseUrl is configured, and maps /v1 → /v1beta otherwise", async () => {
	const cases = await probe(`
		return {
			unconfigured: mod.resolveGeminiBaseUrl("", ""),
			whitespaceGemini: mod.resolveGeminiBaseUrl("   ", ""),
			v1: mod.resolveGeminiBaseUrl("", "https://gw.example.com/v1"),
			v1TrailingSlash: mod.resolveGeminiBaseUrl("", "https://gw.example.com/v1/"),
			v1beta: mod.resolveGeminiBaseUrl("", "https://gw.example.com/v1beta/"),
			v1beta1: mod.resolveGeminiBaseUrl("", "https://gw.example.com/v1beta1"),
			bare: mod.resolveGeminiBaseUrl("", "https://gw.example.com"),
			nested: mod.resolveGeminiBaseUrl("", "https://gw.example.com/openai/"),
			geminiWins: mod.resolveGeminiBaseUrl("https://gw.example.com/google/", "https://gw.example.com/v1"),
		};
	`);
	assert.deepEqual(cases, {
		unconfigured: "https://generativelanguage.googleapis.com/v1beta",
		whitespaceGemini: "https://generativelanguage.googleapis.com/v1beta",
		v1: "https://gw.example.com/v1beta",
		v1TrailingSlash: "https://gw.example.com/v1beta",
		v1beta: "https://gw.example.com/v1beta",
		v1beta1: "https://gw.example.com/v1beta1",
		bare: "https://gw.example.com/v1beta",
		nested: "https://gw.example.com/openai/v1beta",
		geminiWins: "https://gw.example.com/google",
	});
});

test("Gemini ids are recognized with or without the models/, gemini/ and vertex_ai/ prefixes; only models/ is dropped from the request", async () => {
	const ids = [
		"gemini-nano-banana-3",
		"gemini-nano-banana-2.1",
		"gemini-3.1-flash-image",
		"gemini-3.1-flash-lite-image",
		"gemini-3-pro-image",
		"gemini-2.5-flash-image",
		"models/gemini-2.5-flash-image",
		"gemini/gemini-3-pro-image",
		"vertex_ai/gemini-3.1-flash-image",
		"GPT-IMAGE-2.5",
		"gpt-image-2.5-sunburst",
		"dall-e-3",
		"google/gemini-2.5-flash-image",
	];
	const { routed, modelIds } = await probe(`
		const ids = ${JSON.stringify(ids)};
		return {
			routed: ids.map((id) => mod.isGeminiModel(id)),
			modelIds: ids.filter((id) => mod.isGeminiModel(id)).map((id) => mod.geminiModelId(id)),
		};
	`);
	assert.deepEqual(routed, [true, true, true, true, true, true, true, true, true, false, false, false, false]);
	assert.deepEqual(modelIds, [
		"gemini-nano-banana-3",
		"gemini-nano-banana-2.1",
		"gemini-3.1-flash-image",
		"gemini-3.1-flash-lite-image",
		"gemini-3-pro-image",
		"gemini-2.5-flash-image",
		"gemini-2.5-flash-image",
		"gemini/gemini-3-pro-image",
		"vertex_ai/gemini-3.1-flash-image",
	]);
});

test("the config file model routes too, and a models/ prefix is dropped from the request body", async () => {
	const { result, requests, sent } = await generate({ config: { model: "models/gemini-2.5-flash-image" } });
	assert.equal(result.code, 0, result.stderr);
	assert.equal(requests[0].path, "/v1beta/interactions");
	assert.equal(sent[0].model, "gemini-2.5-flash-image");
});

// --- headers & API key ---

test("Interactions requests carry x-goog-api-key and Api-Revision 2026-05-20, and no Authorization header", async () => {
	const { result, requests } = await gemini();
	assert.equal(result.code, 0, result.stderr);
	assert.equal(requests[0].headers["x-goog-api-key"], "gemini-test-key");
	assert.equal(requests[0].headers["api-revision"], "2026-05-20");
	assert.equal(requests[0].headers["authorization"], undefined);
	assert.match(requests[0].headers["content-type"], /^application\/json/);
});

test("the Gemini API key resolves PI_IMAGEGEN_GEMINI_API_KEY > geminiApiKey > PI_IMAGEGEN_API_KEY > apiKey > GEMINI_API_KEY > GOOGLE_API_KEY", async () => {
	// The chain in precedence order, lowest first: each row adds the next source on top.
	const precedence = [
		{
			name: "GOOGLE_API_KEY",
			config: {},
			env: { PI_IMAGEGEN_GEMINI_API_KEY: "", PI_IMAGEGEN_API_KEY: "", GOOGLE_API_KEY: "google-key" },
			expected: "google-key",
		},
		{
			name: "GEMINI_API_KEY",
			config: {},
			env: { PI_IMAGEGEN_GEMINI_API_KEY: "", PI_IMAGEGEN_API_KEY: "", GEMINI_API_KEY: "gemini-env-key", GOOGLE_API_KEY: "google-key" },
			expected: "gemini-env-key",
		},
		{
			name: "config apiKey",
			config: { apiKey: "config-openai-key" },
			env: { PI_IMAGEGEN_GEMINI_API_KEY: "", PI_IMAGEGEN_API_KEY: "" },
			expected: "config-openai-key",
		},
		{
			name: "PI_IMAGEGEN_API_KEY",
			config: { apiKey: "config-openai-key" },
			env: { PI_IMAGEGEN_GEMINI_API_KEY: "", PI_IMAGEGEN_API_KEY: "env-openai-key" },
			expected: "env-openai-key",
		},
		{
			name: "config geminiApiKey ($VAR reference)",
			config: { apiKey: "config-openai-key", geminiApiKey: "${GEMINI_KEY_FROM_ENV}" },
			env: { PI_IMAGEGEN_GEMINI_API_KEY: "", PI_IMAGEGEN_API_KEY: "env-openai-key", GEMINI_KEY_FROM_ENV: "resolved-gemini-key" },
			expected: "resolved-gemini-key",
		},
		{
			name: "PI_IMAGEGEN_GEMINI_API_KEY",
			config: { geminiApiKey: "config-gemini-key" },
			env: { PI_IMAGEGEN_GEMINI_API_KEY: "env-gemini-key" },
			expected: "env-gemini-key",
		},
	];
	for (const { name, config, env, expected } of precedence) {
		const { result, requests } = await gemini({ config, env });
		assert.equal(result.code, 0, `${name}: ${result.stderr}`);
		assert.equal(requests[0].headers["x-goog-api-key"], expected, name);
	}
});

test("a Gemini model without any Gemini/OpenAI/Google key fails before any request", async () => {
	const { code, stderr } = await runWithoutServer(["--prompt", "a red square", "--model", GEMINI_MODEL], {
		PI_IMAGEGEN_API_KEY: "",
		OPENAI_API_KEY: "sk-openai-only",
	});
	assert.equal(code, 1);
	assert.match(stderr, /no Gemini API key configured/);
	assert.match(stderr, /geminiApiKey.*apiKey.*PI_IMAGEGEN_GEMINI_API_KEY.*GEMINI_API_KEY/);
	// OPENAI_API_KEY alone serves the OpenAI channel only.
	assert.doesNotMatch(stderr, /request failed/);
});

// --- request body ---

test("the default Gemini request is minimal: model + text input, no response_format, generation_config, background, quality, complexity or size", async () => {
	const { result, sent } = await gemini();
	assert.equal(result.code, 0, result.stderr);
	assert.deepEqual(sent[0], { model: GEMINI_MODEL, input: [{ type: "text", text: "a red square" }] });
});

test("--aspect-ratio is sent as response_format.aspect_ratio", async () => {
	const { result, sent } = await gemini({ args: ["--aspect-ratio", "16:9"] });
	assert.equal(result.code, 0, result.stderr);
	assert.deepEqual(sent[0].response_format, { type: "image", aspect_ratio: "16:9" });
});

test("--aspect-ratio is trimmed, accepts =value, and repeats are last-wins", async () => {
	const { result, sent } = await gemini({ args: ["--aspect-ratio=9:16", "--aspect-ratio", " 21:9 "] });
	assert.equal(result.code, 0, result.stderr);
	assert.equal(sent[0].response_format.aspect_ratio, "21:9");
});

test("--size maps onto response_format.image_size: tiers normalized, custom WIDTHxHEIGHT lowercased, auto omitted", async () => {
	for (const [size, expected] of [
		["512", "512"],
		["1k", "1K"],
		["2k", "2K"],
		["4K", "4K"],
		["8k", "8K"],
		["1920x1080", "1920x1080"],
		["1920X1080", "1920x1080"],
		["AUTO", undefined],
	]) {
		const { result, sent } = await gemini({ args: ["--size", size] });
		assert.equal(result.code, 0, `--size ${size}: ${result.stderr}`);
		assert.equal(sent[0].response_format?.image_size, expected, `--size ${size}`);
		if (expected === undefined) assert.equal(Object.hasOwn(sent[0], "response_format"), false, `--size ${size}`);
	}
});

test("--transparent and --background opaque are sent as response_format.background, never at the top level", async () => {
	const transparent = await gemini({ args: ["--transparent"] });
	assert.equal(transparent.result.code, 0, transparent.result.stderr);
	assert.deepEqual(transparent.sent[0].response_format, { type: "image", background: "transparent" });

	const opaque = await gemini({ args: ["--background", "opaque"] });
	assert.equal(opaque.result.code, 0, opaque.result.stderr);
	assert.deepEqual(opaque.sent[0].response_format, { type: "image", background: "opaque" });

	// The top-level `background` is the Interactions API's async-job switch.
	assert.equal(Object.hasOwn(opaque.sent[0], "background"), false);
});

test("the config file background (GPT default auto) is omitted for Gemini, while transparent/opaque values are sent", async () => {
	const auto = await gemini({ config: { background: "auto" } });
	assert.equal(auto.result.code, 0, auto.result.stderr);
	assert.equal(Object.hasOwn(auto.sent[0], "response_format"), false);

	const transparent = await gemini({ config: { background: "transparent" } });
	assert.equal(transparent.result.code, 0, transparent.result.stderr);
	assert.deepEqual(transparent.sent[0].response_format, { type: "image", background: "transparent" });

	// An explicitly given --background / PI_IMAGEGEN_BACKGROUND is sent as is.
	const explicitAuto = await gemini({ args: ["--background", "auto"] });
	assert.equal(explicitAuto.result.code, 0, explicitAuto.result.stderr);
	assert.deepEqual(explicitAuto.sent[0].response_format, { type: "image", background: "auto" });
	const envAuto = await gemini({ env: { PI_IMAGEGEN_BACKGROUND: "auto" } });
	assert.equal(envAuto.result.code, 0, envAuto.result.stderr);
	assert.deepEqual(envAuto.sent[0].response_format, { type: "image", background: "auto" });
});

test("aspect ratio, size tier and background combine into one response_format", async () => {
	const { result, sent } = await gemini({ args: ["--aspect-ratio", "16:9", "--size", "2K", "--transparent"] });
	assert.equal(result.code, 0, result.stderr);
	assert.deepEqual(sent[0].response_format, { type: "image", aspect_ratio: "16:9", image_size: "2K", background: "transparent" });
});

test("PI_IMAGEGEN_ASPECT_RATIO and the config aspectRatio apply; the flag beats the env var, which beats the config", async () => {
	const fromFlag = await gemini({ args: ["--aspect-ratio", "1:1"], config: { aspectRatio: "4:3" }, env: { PI_IMAGEGEN_ASPECT_RATIO: "3:2" } });
	assert.equal(fromFlag.result.code, 0, fromFlag.result.stderr);
	assert.equal(fromFlag.sent[0].response_format.aspect_ratio, "1:1");

	const fromEnv = await gemini({ config: { aspectRatio: "4:3" }, env: { PI_IMAGEGEN_ASPECT_RATIO: " 3:2 " } });
	assert.equal(fromEnv.result.code, 0, fromEnv.result.stderr);
	assert.equal(fromEnv.sent[0].response_format.aspect_ratio, "3:2");

	const fromConfig = await gemini({ config: { aspectRatio: "4:3" }, env: { PI_IMAGEGEN_ASPECT_RATIO: "" } });
	assert.equal(fromConfig.result.code, 0, fromConfig.result.stderr);
	assert.equal(fromConfig.sent[0].response_format.aspect_ratio, "4:3");

	// Empty / null values count as unset everywhere.
	for (const aspectRatio of ["", "   ", null]) {
		const unset = await gemini({ config: { aspectRatio } });
		assert.equal(unset.result.code, 0, `config aspectRatio ${JSON.stringify(aspectRatio)}: ${unset.result.stderr}`);
		assert.equal(Object.hasOwn(unset.sent[0], "response_format"), false, `config aspectRatio ${JSON.stringify(aspectRatio)}`);
	}
});

test("--thinking-level is normalized into generation_config.thinking_level", async () => {
	for (const [level, expected] of [["minimal", "minimal"], ["medium", "medium"], ["high", "high"], [" HIGH ", "high"]]) {
		const { result, sent } = await gemini({ args: ["--thinking-level", level] });
		assert.equal(result.code, 0, `--thinking-level ${level}: ${result.stderr}`);
		assert.deepEqual(sent[0].generation_config, { thinking_level: expected });
	}
});

test("--thinking-level accepts =value and repeats are last-wins", async () => {
	const { result, sent } = await gemini({ args: ["--thinking-level=minimal", "--thinking-level", "medium"] });
	assert.equal(result.code, 0, result.stderr);
	assert.equal(sent[0].generation_config.thinking_level, "medium");
});

test("--thinking-level: the flag beats PI_IMAGEGEN_THINKING_LEVEL, which beats the config thinkingLevel", async () => {
	const fromFlag = await gemini({
		args: ["--thinking-level", "high"],
		config: { thinkingLevel: "minimal" },
		env: { PI_IMAGEGEN_THINKING_LEVEL: "medium" },
	});
	assert.equal(fromFlag.result.code, 0, fromFlag.result.stderr);
	assert.equal(fromFlag.sent[0].generation_config.thinking_level, "high");

	const fromEnv = await gemini({ config: { thinkingLevel: "minimal" }, env: { PI_IMAGEGEN_THINKING_LEVEL: " Medium " } });
	assert.equal(fromEnv.result.code, 0, fromEnv.result.stderr);
	assert.equal(fromEnv.sent[0].generation_config.thinking_level, "medium");

	const fromConfig = await gemini({ config: { thinkingLevel: " HIGH " }, env: { PI_IMAGEGEN_THINKING_LEVEL: "" } });
	assert.equal(fromConfig.result.code, 0, fromConfig.result.stderr);
	assert.equal(fromConfig.sent[0].generation_config.thinking_level, "high");

	for (const thinkingLevel of ["", "   ", null]) {
		const unset = await gemini({ config: { thinkingLevel }, env: { PI_IMAGEGEN_THINKING_LEVEL: "" } });
		assert.equal(unset.result.code, 0, `thinkingLevel ${JSON.stringify(thinkingLevel)}: ${unset.result.stderr}`);
		assert.equal(Object.hasOwn(unset.sent[0], "generation_config"), false, `thinkingLevel ${JSON.stringify(thinkingLevel)}`);
	}
});

// --- edits ---

test("--image sends the reference as a base64 image block before the text block, as JSON to /v1beta/interactions", async () => {
	const ref = makeRefImage();
	try {
		const { result, requests, sent } = await gemini({ args: ["--image", ref.refPath] });
		assert.equal(result.code, 0, result.stderr);
		assert.equal(requests[0].path, "/v1beta/interactions");
		assert.match(requests[0].headers["content-type"], /^application\/json/); // JSON, not multipart
		assert.deepEqual(sent[0], {
			model: GEMINI_MODEL,
			input: [
				{ type: "image", mime_type: "image/png", data: TINY_PNG_B64 },
				{ type: "text", text: "a red square" },
			],
		});
	} finally {
		ref.cleanup();
	}
});

test("--last-images sends the conversation images the same way", async () => {
	const sessionDir = makeWorkspace();
	const sessionFile = path.join(sessionDir, "session.jsonl");
	fs.writeFileSync(
		sessionFile,
		`${JSON.stringify({
			id: "m1",
			type: "message",
			message: { role: "user", content: [{ type: "image", data: TINY_PNG_B64, mimeType: "image/jpeg" }] },
		})}\n`,
	);
	try {
		const { result, requests, sent } = await gemini({ args: ["--last-images", "1"], env: { PI_SESSION_FILE: sessionFile } });
		assert.equal(result.code, 0, result.stderr);
		assert.equal(requests[0].path, "/v1beta/interactions");
		assert.deepEqual(sent[0].input, [
			{ type: "image", mime_type: "image/jpeg", data: TINY_PNG_B64 },
			{ type: "text", text: "a red square" },
		]);
	} finally {
		fs.rmSync(sessionDir, { recursive: true, force: true });
	}
});

// --- --last-images: the extension's normalized ![alt](file:///…) links ---

/** The markdown the extension writes for a saved image (extensions/image-markdown.mjs): RFC 8089 with `(` / `)` encoded. */
function imageMarkdown(filePath) {
	return `![image](${pathToFileURL(filePath).href.replace(/\(/g, "%28").replace(/\)/g, "%29")})`;
}

test("fileUriToLocalPath decodes RFC 8089 file URLs (percent-encoded spaces, parentheses, non-ASCII; Windows drive letters and UNC shares) and rejects the rest", async () => {
	const hostPath = path.join(os.tmpdir(), "John Doe (1)", ".pi", "images", "图片.png");
	const hostUrl = pathToFileURL(hostPath).href.replace(/\(/g, "%28").replace(/\)/g, "%29");
	assert.match(hostUrl, /John%20Doe%20%281%29\/\.pi\/images\/%E5%9B%BE%E7%89%87\.png$/);
	const cases = await probe(String.raw`
		return {
			host: mod.fileUriToLocalPath(${JSON.stringify(hostUrl)}),
			winDrive: mod.fileUriToLocalPath("file:///C:/Users/John%20Doe%20%281%29/.pi/images/%E5%9B%BE%E7%89%87.png", "win32"),
			winUnc: mod.fileUriToLocalPath("file://server/share/.pi/images/a.png", "win32"),
			winLegacy: mod.fileUriToLocalPath("file://C:\\Users\\John Doe\\.pi\\images\\a.png", "win32"),
			winEncodedSeparator: mod.fileUriToLocalPath("file:///C:/x/.pi/images/%2F..%2F..%2Fsecret.png", "win32"),
			malformedPercent: mod.fileUriToLocalPath("file:///a%zz.png"),
			notAFileUrl: mod.fileUriToLocalPath("https://example.com/a.png"),
			relative: mod.fileUriToLocalPath("a.png"),
			notAString: mod.fileUriToLocalPath(null),
		};
	`);
	assert.deepEqual(cases, {
		host: hostPath,
		winDrive: "C:\\Users\\John Doe (1)\\.pi\\images\\图片.png",
		winUnc: "\\\\server\\share\\.pi\\images\\a.png",
		winLegacy: "C:\\Users\\John Doe\\.pi\\images\\a.png",
		winEncodedSeparator: null,
		malformedPercent: null,
		notAFileUrl: null,
		relative: null,
		notAString: null,
	});
});

test("--last-images decodes file:/// links under a HOME with spaces and parentheses, and still rejects images outside ~/.pi/images", async () => {
	// HOME (USERPROFILE on Windows) carries a space and parentheses, so every
	// path needs %20 / %28 / %29 in the link — the form the extension now writes.
	const homeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "imagegen-home-"));
	const home = path.join(homeRoot, "John Doe (test)");
	const imgDir = path.join(home, ".pi", "images");
	fs.mkdirSync(imgDir, { recursive: true });
	const inside = path.join(imgDir, "conversation.png");
	const outside = path.join(home, "outside.webp");
	fs.writeFileSync(inside, Buffer.from(TINY_PNG_B64, "base64"));
	fs.writeFileSync(outside, Buffer.from(TINY_WEBP_B64, "base64"));
	const link = imageMarkdown(inside);
	assert.match(link, /^!\[image\]\(file:\/\/\/[^\s()]+\)$/);
	assert.match(link, /\/John%20Doe%20%28test%29\/\.pi\/images\/conversation\.png\)$/);
	const sessionFile = path.join(homeRoot, "session.jsonl");
	fs.writeFileSync(
		sessionFile,
		`${JSON.stringify({
			id: "m1",
			type: "message",
			message: { role: "assistant", content: [{ type: "text", text: `Here you go.\n${link}\n${imageMarkdown(outside)}` }] },
		})}\n`,
	);
	const env = { PI_SESSION_FILE: sessionFile, HOME: home, USERPROFILE: home };
	try {
		const { result, requests, sent } = await gemini({ args: ["--last-images", "1"], env });
		assert.equal(result.code, 0, result.stderr);
		assert.equal(requests[0].path, "/v1beta/interactions");
		// The newest whitelisted image is the one inside ~/.pi/images; the newer outside.webp link was skipped.
		assert.deepEqual(sent[0].input, [
			{ type: "image", mime_type: "image/png", data: TINY_PNG_B64 },
			{ type: "text", text: "a red square" },
		]);

		// Only that one image counts as a conversation image.
		const two = await gemini({ args: ["--last-images", "2"], env });
		assert.equal(two.result.code, 1);
		assert.match(two.result.stderr, /requested the last 2 conversation images, but only 1 were available/);
		assert.equal(two.requests.length, 0);
	} finally {
		fs.rmSync(homeRoot, { recursive: true, force: true });
	}
});

// --- imageDir: PI_IMAGEGEN_IMAGE_DIR > config imageDir > ~/.pi/images (no --image-dir flag) ---

test("--help documents imageDir / PI_IMAGEGEN_IMAGE_DIR, and --image-dir is not a flag", async () => {
	const { code, stdout } = await runWithoutServer(["--help"]);
	assert.equal(code, 0);
	assert.match(stdout, /aspectRatio \/ thinkingLevel \/ imageDir\)/);
	assert.match(stdout, /imageDir: PI_IMAGEGEN_IMAGE_DIR > config imageDir > ~\/\.pi\/images/);
	assert.match(stdout, /-o, --output <path>/);
	assert.match(stdout, /there is no\n\s+--image-dir flag/);

	const unknown = await runWithoutServer(["--prompt", "a red square", "--image-dir", "/tmp/x"]);
	assert.equal(unknown.code, 1);
	assert.match(unknown.stderr, /unknown argument `--image-dir`/);
});

test("resolveImageDir / expandPath: default, config, env precedence, empty values, ~ / $VAR / relative expansion, non-string fail fast", async () => {
	const cases = await probe(`
		const os = await import("node:os");
		const path = await import("node:path");
		const home = os.homedir();
		const cwd = path.join(home, "cwd");
		const env = { IMG_ROOT: path.join(home, "from-env"), NESTED: "nested" };
		const failed = (envValue, configValue) => {
			try {
				mod.resolveImageDir(envValue, configValue, cwd, env);
				return null;
			} catch (err) {
				return err.exitCode;
			}
		};
		return {
			home,
			defaults: mod.resolveImageDir(undefined, undefined, cwd, env),
			emptyEnv: mod.resolveImageDir("", undefined, cwd, env),
			whitespaceEnv: mod.resolveImageDir("   ", undefined, cwd, env),
			whitespaceConfig: mod.resolveImageDir(undefined, "   ", cwd, env),
			nullConfig: mod.resolveImageDir(undefined, null, cwd, env),
			fromConfigRelative: mod.resolveImageDir(undefined, "cfg-images", cwd, env),
			fromConfigHome: mod.resolveImageDir(undefined, "~/cfg-images", cwd, env),
			fromConfigEnvRef: mod.resolveImageDir(undefined, "$IMG_ROOT/\${NESTED}", cwd, env),
			emptyEnvFallsToConfig: mod.resolveImageDir("", "cfg-images", cwd, env),
			envWins: mod.resolveImageDir("$IMG_ROOT/from-env-var", "cfg-images", cwd, env),
			envHome: mod.resolveImageDir("~/from-env", undefined, cwd, env),
			unsetEnvVarFallsToDefault: mod.resolveImageDir("$UNSET_IMAGE_VAR", "cfg-images", cwd, env),
			expandTilde: mod.expandPath("~", cwd, env),
			expandTildeSlash: mod.expandPath(" ~/x ", cwd, env),
			expandEnvRefs: mod.expandPath("$IMG_ROOT/a/\${NESTED}/b", cwd, env),
			expandRelative: mod.expandPath("rel/./x", cwd, env),
			expandAbsolute: mod.expandPath(path.join(home, "abs", "x"), cwd, env),
			expandUnset: mod.expandPath("$UNSET_IMAGE_VAR", cwd, env),
			nonStringConfig: failed(undefined, 3),
			nonStringConfigDespiteEnv: failed("/from-env", 3),
			arrayConfig: failed(undefined, ["/x"]),
		};
	`);
	const home = cases.home;
	const cwd = path.join(home, "cwd");
	delete cases.home;
	assert.deepEqual(cases, {
		defaults: path.join(home, ".pi", "images"),
		emptyEnv: path.join(home, ".pi", "images"),
		whitespaceEnv: path.join(home, ".pi", "images"),
		whitespaceConfig: path.join(home, ".pi", "images"),
		nullConfig: path.join(home, ".pi", "images"),
		fromConfigRelative: path.join(cwd, "cfg-images"),
		fromConfigHome: path.join(home, "cfg-images"),
		fromConfigEnvRef: path.join(home, "from-env", "nested"),
		emptyEnvFallsToConfig: path.join(cwd, "cfg-images"),
		envWins: path.join(home, "from-env", "from-env-var"),
		envHome: path.join(home, "from-env"),
		unsetEnvVarFallsToDefault: path.join(home, ".pi", "images"),
		expandTilde: home,
		expandTildeSlash: path.join(home, "x"),
		expandEnvRefs: path.join(home, "from-env", "a", "nested", "b"),
		expandRelative: path.join(cwd, "rel", "x"),
		expandAbsolute: path.join(home, "abs", "x"),
		expandUnset: null,
		nonStringConfig: 1,
		nonStringConfigDespiteEnv: 1,
		arrayConfig: 1,
	});
});

test("a non-string config imageDir fails before any request, even when PI_IMAGEGEN_IMAGE_DIR is set", async () => {
	for (const imageDir of [3, true, ["/x"], { dir: "/x" }]) {
		const { code, stderr } = await runWithoutServer(["--prompt", "a red square"], { PI_IMAGEGEN_IMAGE_DIR: "/from-env" }, { imageDir });
		assert.equal(code, 1, JSON.stringify(imageDir));
		assert.match(stderr, /^imagegen: imageDir must be a string \(got `/);
		assert.ok(stderr.includes(`imageDir must be a string (got \`${JSON.stringify(imageDir)}\`)`), stderr);
	}
	// null / empty / whitespace-only values are simply unset.
	for (const imageDir of [null, "", "   "]) {
		const { result } = await generate({ config: { imageDir } });
		assert.equal(result.code, 0, `${JSON.stringify(imageDir)}: ${result.stderr}`);
	}
});

test("a config imageDir (absolute, ~ or relative) becomes the save directory instead of ~/.pi/images", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "imagegen-dir-"));
	try {
		for (const [imageDir, expectedDir] of [
			[path.join(root, "John Doe (1)", "图片 gen"), path.join(root, "John Doe (1)", "图片 gen")],
			["~/tilde-images", undefined], // <HOME>/tilde-images — HOME is the workspace, resolved inside inspect
			["relative-images", undefined], // against the CLI's cwd, which is the workspace too
		]) {
			const { result, inspected } = await generate({
				config: { imageDir },
				// Runs before the workspace (also HOME) is deleted.
				inspect: ({ dir, result: cli }) => ({
					marker: markerFilePath(cli.stdout),
					expected: expectedDir ?? path.join(dir, path.basename(imageDir)),
					exists: fs.existsSync(markerFilePath(cli.stdout)),
					defaultDirCreated: fs.existsSync(path.join(dir, ".pi", "images")),
				}),
			});
			assert.equal(result.code, 0, result.stderr);
			assert.equal(path.dirname(inspected.marker), inspected.expected, imageDir);
			assert.match(inspected.marker, /\.[a-z]+$/);
			assert.ok(inspected.exists, `expected the marked image to exist under ${inspected.expected}`);
			assert.equal(inspected.defaultDirCreated, false, imageDir);
		}
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("PI_IMAGEGEN_IMAGE_DIR overrides the config imageDir; an empty one falls through to it", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "imagegen-dir-"));
	const fromConfig = path.join(root, "from-config");
	const fromEnv = path.join(root, "from-env");
	const dirOf = ({ result: cli }) => path.dirname(markerFilePath(cli.stdout));
	try {
		const both = await generate({ config: { imageDir: fromConfig }, env: { PI_IMAGEGEN_IMAGE_DIR: fromEnv }, inspect: dirOf });
		assert.equal(both.result.code, 0, both.result.stderr);
		assert.equal(both.inspected, fromEnv);
		assert.equal(fs.existsSync(fromConfig), false);

		const emptyEnv = await generate({ config: { imageDir: fromConfig }, env: { PI_IMAGEGEN_IMAGE_DIR: "   " }, inspect: dirOf });
		assert.equal(emptyEnv.result.code, 0, emptyEnv.result.stderr);
		assert.equal(emptyEnv.inspected, fromConfig);

		// The env var expands ~ and $VAR like the config value; $VAR comes from the CLI's environment.
		const expanded = await generate({
			config: { imageDir: fromConfig },
			env: { PI_IMAGEGEN_IMAGE_DIR: "$IMAGEGEN_TEST_ROOT/${IMAGEGEN_TEST_NAME}", IMAGEGEN_TEST_ROOT: root, IMAGEGEN_TEST_NAME: "expanded" },
			inspect: dirOf,
		});
		assert.equal(expanded.result.code, 0, expanded.result.stderr);
		assert.equal(expanded.inspected, path.join(root, "expanded"));
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("the Gemini channel saves into the configured imageDir as well", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "imagegen-dir-"));
	const imageDir = path.join(root, "gemini-images");
	try {
		const { result, inspected } = await gemini({
			config: { imageDir },
			inspect: ({ result: cli }) => ({ marker: markerFilePath(cli.stdout), exists: fs.existsSync(markerFilePath(cli.stdout)) }),
		});
		assert.equal(result.code, 0, result.stderr);
		assert.equal(path.dirname(inspected.marker), imageDir);
		assert.ok(inspected.exists);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("--last-images reads file:/// links from the configured imageDir and the default ~/.pi/images, and still rejects other directories", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "imagegen-home-"));
	const home = path.join(root, "home");
	const imageDir = path.join(root, "custom images (1)");
	const defaultDir = path.join(home, ".pi", "images");
	for (const dir of [imageDir, defaultDir]) fs.mkdirSync(dir, { recursive: true });
	const inCustom = path.join(imageDir, "custom.png");
	const inDefault = path.join(defaultDir, "default.jpg");
	const outside = path.join(root, "outside.webp");
	// Distinct bytes: collectRecentImages dedupes by content.
	fs.writeFileSync(inCustom, Buffer.from(TINY_PNG_B64, "base64"));
	fs.writeFileSync(inDefault, Buffer.from("/9j/4AAQSkZJRg==", "base64"));
	fs.writeFileSync(outside, Buffer.from(TINY_WEBP_B64, "base64"));
	const sessionFile = path.join(root, "session.jsonl");
	// Text order = age: custom.png, then outside.webp, then default.jpg (newest).
	fs.writeFileSync(
		sessionFile,
		`${JSON.stringify({
			id: "m1",
			type: "message",
			message: { role: "assistant", content: [{ type: "text", text: `Here you go.\n${imageMarkdown(inCustom)}\n${imageMarkdown(outside)}\n${imageMarkdown(inDefault)}` }] },
		})}\n`,
	);
	const env = { PI_SESSION_FILE: sessionFile, HOME: home, USERPROFILE: home, PI_IMAGEGEN_IMAGE_DIR: imageDir };
	try {
		const two = await gemini({ args: ["--last-images", "2"], env });
		assert.equal(two.result.code, 0, two.result.stderr);
		// Oldest-first input order: the custom-dir image, then the newer default-dir one; outside.webp was skipped.
		assert.deepEqual(two.sent[0].input, [
			{ type: "image", mime_type: "image/png", data: TINY_PNG_B64 },
			{ type: "image", mime_type: "image/jpeg", data: "/9j/4AAQSkZJRg==" },
			{ type: "text", text: "a red square" },
		]);

		// Only those two count as conversation images.
		const three = await gemini({ args: ["--last-images", "3"], env });
		assert.equal(three.result.code, 1);
		assert.match(three.result.stderr, /requested the last 3 conversation images, but only 2 were available/);
		assert.equal(three.requests.length, 0);

		// Through the config file instead of the env var: the same two directories are whitelisted.
		const viaConfig = await gemini({
			args: ["--last-images", "2"],
			env: { PI_SESSION_FILE: sessionFile, HOME: home, USERPROFILE: home, PI_IMAGEGEN_IMAGE_DIR: "" },
			config: { imageDir },
		});
		assert.equal(viaConfig.result.code, 0, viaConfig.result.stderr);
		assert.deepEqual(viaConfig.sent[0].input, two.sent[0].input);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("-o pointing at the canonical file (or the image dir) is a no-op — exit 0, no warning, no copy; another path is still copied", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "imagegen-out-"));
	const imageDir = path.join(root, "images");
	try {
		const first = await generate({ config: { imageDir } });
		assert.equal(first.result.code, 0, first.result.stderr);
		const canonical = markerFilePath(first.result.stdout);
		assert.equal(path.dirname(canonical), imageDir);
		assert.equal(fs.readFileSync(canonical).length, 8);

		for (const output of [canonical, imageDir + path.sep, ` ${canonical} `]) {
			const same = await generate({ config: { imageDir }, args: ["-o", output] });
			assert.equal(same.result.code, 0, `${output}: ${same.result.stderr}`);
			assert.doesNotMatch(same.result.stdout, /Warning:|Also saved to/);
			assert.doesNotMatch(same.result.stderr, /warning|failed/i);
			assert.equal(markerFilePath(same.result.stdout), canonical);
		}
		assert.deepEqual(fs.readdirSync(imageDir), [path.basename(canonical)]);

		const copyPath = path.join(root, "copies", "copy.png");
		const copied = await generate({ config: { imageDir }, args: ["-o", copyPath] });
		assert.equal(copied.result.code, 0, copied.result.stderr);
		assert.ok(copied.result.stdout.includes(`Also saved to ${copyPath}`), copied.result.stdout);
		assert.equal(fs.readFileSync(copyPath).length, 8);
		assert.deepEqual(fs.readdirSync(imageDir), [path.basename(canonical)]); // the canonical copy is untouched
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

// --- response parsing ---

test("only model_output steps count: thought images are skipped and the saved extension follows mime_type", async () => {
	const interactions = interactionsJson([{ type: "text", text: "here you go" }, JPEG_BLOCK, WEBP_BLOCK], {
		steps: [
			{ type: "thought", content: [{ type: "image", mime_type: "image/png", data: "AAAA" }] },
			{ type: "model_output", content: [{ type: "text", text: "here you go" }, JPEG_BLOCK, WEBP_BLOCK] },
		],
	});
	const { result, inspected } = await gemini({
		interactions,
		inspect: ({ result: cli }) => markerFilePaths(cli.stdout).map((filePath) => ({ filePath, exists: fs.existsSync(filePath) })),
	});
	assert.equal(result.code, 0, result.stderr);
	assert.match(result.stdout, /generated 2 images/);
	assert.equal(inspected.length, 2);
	assert.deepEqual(
		inspected.map(({ filePath }) => path.extname(filePath)),
		[".jpg", ".webp"],
	);
	assert.ok(inspected.every(({ exists }) => exists), "every marked image exists on disk");
});

test("image blocks without data are skipped; data: URLs and the mimeType spelling are tolerated", async () => {
	const interactions = interactionsJson([
		{ type: "image", mime_type: "image/png", data: "" },
		{ type: "text", text: "done" },
		{ type: "image", data: "data:image/gif;base64,R0lGODlh" },
		{ type: "image", mimeType: "image/jpeg", data: TINY_PNG_B64 },
	]);
	const { result, inspected } = await gemini({
		interactions,
		// Runs before the workspace (also HOME) is deleted.
		inspect: ({ result: cli }) =>
			markerFilePaths(cli.stdout).map((filePath) => ({ ext: path.extname(filePath), bytes: fs.readFileSync(filePath).length })),
	});
	assert.equal(result.code, 0, result.stderr);
	assert.deepEqual(
		inspected.map(({ ext }) => ext),
		[".gif", ".jpg"],
	);
	assert.equal(inspected[0].bytes, 6); // "R0lGODlh" decodes to 6 bytes, kept verbatim (no re-encoding)
});

test("outputs is the fallback when no model_output step carries an image, and is ignored otherwise", async () => {
	const fallback = await gemini({ interactions: interactionsJson([{ type: "text", text: "done" }], { outputs: [PNG_BLOCK] }) });
	assert.equal(fallback.result.code, 0, fallback.result.stderr);
	assert.equal(markerFilePaths(fallback.result.stdout).length, 1);

	const ignored = await gemini({ interactions: interactionsJson([JPEG_BLOCK], { outputs: [PNG_BLOCK, PNG_BLOCK] }) });
	assert.equal(ignored.result.code, 0, ignored.result.stderr);
	assert.equal(markerFilePaths(ignored.result.stdout).length, 1);
});

test("a failed or erroneous interaction exits 1 with the API's message", async () => {
	for (const extra of [
		{ status: "failed", error: { message: "Blocked by the safety filter" } },
		{ status: "error", error: { message: "Model overloaded" } },
		{ error: { message: "No error status, just an error object" } },
	]) {
		const { result, requests } = await gemini({ interactions: interactionsJson([], extra) });
		assert.equal(result.code, 1, JSON.stringify(extra));
		assert.match(result.stderr, /Gemini interaction failed/);
		assert.ok(result.stderr.includes(extra.error.message), result.stderr);
		assert.equal(markerFilePaths(result.stdout).length, 0);
		assert.equal(requests.length, 1);
	}
});

test("an HTTP error from the Interactions API exits 1 with the status and the API's message", async () => {
	const { result } = await gemini({
		interactions: () => ({ status: 400, body: { error: { code: 400, message: "Invalid aspect ratio" } } }),
	});
	assert.equal(result.code, 1);
	assert.match(result.stderr, /image request failed \(HTTP 400 — Invalid aspect ratio\)/);
	assert.equal(markerFilePaths(result.stdout).length, 0);
});

test("a response without images exits 1 and reports the status and the model's text", async () => {
	const { result } = await gemini({
		interactions: interactionsJson([], {
			steps: [
				{ type: "thought", content: [{ type: "text", text: "internal reasoning" }] },
				{ type: "model_output", content: [{ type: "text", text: "I cannot help with that" }] },
			],
		}),
	});
	assert.equal(result.code, 1);
	assert.match(result.stderr, /response contained no image data \(status completed; model text: I cannot help with that\)/);
	assert.doesNotMatch(result.stderr, /internal reasoning/);
	assert.equal(markerFilePaths(result.stdout).length, 0);

	const fromOutputs = await gemini({
		interactions: { id: "i2", model: GEMINI_MODEL, status: "completed", outputs: [{ type: "text", text: "legacy refusal" }] },
	});
	assert.equal(fromOutputs.result.code, 1);
	assert.match(fromOutputs.result.stderr, /model text: legacy refusal/);
});

// --- --n ---

test("--n sends that many Interactions requests and marks every image", async () => {
	const { result, requests } = await gemini({ args: ["--n", "2"] });
	assert.equal(result.code, 0, result.stderr);
	assert.equal(requests.length, 2);
	assert.ok(requests.every(({ method, path }) => method === "POST" && path === "/v1beta/interactions"));
	assert.match(result.stdout, /generated 2 images/);
	assert.equal(markerFilePaths(result.stdout).length, 2);
});

// --- cross-protocol guards ---

test("--aspect-ratio and --thinking-level are rejected for OpenAI models", async () => {
	const aspectRatio = await runWithoutServer(["--prompt", "a red square", "--aspect-ratio", "16:9"]);
	assert.equal(aspectRatio.code, 1);
	assert.match(aspectRatio.stderr, /--aspect-ratio applies to Gemini image models only/);

	const thinkingLevel = await runWithoutServer(["--prompt", "a red square", "--thinking-level", "minimal"]);
	assert.equal(thinkingLevel.code, 1);
	assert.match(thinkingLevel.stderr, /--thinking-level applies to Gemini image models only/);
});

test("--complexity and --quality are rejected for Gemini models when passed as flags", async () => {
	const complexity = await gemini({ args: ["--complexity", "low"] });
	assert.equal(complexity.result.code, 1);
	assert.match(complexity.result.stderr, /--complexity applies to OpenAI image models only; for Gemini image models use --thinking-level/);
	assert.equal(complexity.requests.length, 0);

	const quality = await gemini({ args: ["--quality", "high"] });
	assert.equal(quality.result.code, 1);
	assert.match(quality.result.stderr, /--quality applies to OpenAI image models only; for Gemini image models use --size/);
	assert.equal(quality.requests.length, 0);
});

test("a GPT-oriented config file (quality / complexity / background: auto) is silently ignored for Gemini models", async () => {
	const { result, sent } = await gemini({ config: { quality: "high", complexity: "low", background: "auto", size: "auto" } });
	assert.equal(result.code, 0, result.stderr);
	assert.deepEqual(sent[0], { model: GEMINI_MODEL, input: [{ type: "text", text: "a red square" }] });
});

test("a Gemini-oriented config file (aspectRatio / thinkingLevel) is silently ignored for OpenAI models, but invalid values are still reported", async () => {
	const ignored = await generate({ config: { aspectRatio: "16:9", thinkingLevel: "high" } });
	assert.equal(ignored.result.code, 0, ignored.result.stderr);
	assert.equal(ignored.requests[0].path, "/v1/images/generations");
	assert.equal(Object.hasOwn(ignored.sent[0], "aspectRatio"), false);
	assert.equal(Object.hasOwn(ignored.sent[0], "thinkingLevel"), false);

	const invalidRatio = await generate({ config: { aspectRatio: "bogus" } });
	assert.equal(invalidRatio.result.code, 1);
	assert.match(invalidRatio.result.stderr, /aspect-ratio must be one of 1:1\|3:2\|2:3\|3:4\|4:3\|4:5\|5:4\|9:16\|16:9\|21:9\|1:4\|4:1\|1:8\|8:1 \(got `bogus`\)/);
	assert.equal(invalidRatio.requests.length, 0);

	const invalidLevel = await generate({ config: { thinkingLevel: 7 } });
	assert.equal(invalidLevel.result.code, 1);
	assert.match(invalidLevel.result.stderr, /thinking-level must be one of minimal\|medium\|high \(got `7`\)/);
	assert.equal(invalidLevel.requests.length, 0);
});

test("--aspect-ratio cannot be combined with a custom WIDTHxHEIGHT --size on Gemini models", async () => {
	const pixels = await gemini({ args: ["--aspect-ratio", "16:9", "--size", "1920x1080"] });
	assert.equal(pixels.result.code, 1);
	assert.match(pixels.result.stderr, /--aspect-ratio cannot be combined with a custom WIDTHxHEIGHT --size on Gemini image models.*mutually exclusive/);
	assert.equal(pixels.requests.length, 0);

	// A resolution tier is fine next to an aspect ratio.
	const tier = await gemini({ args: ["--aspect-ratio", "16:9", "--size", "2K"] });
	assert.equal(tier.result.code, 0, tier.result.stderr);
	assert.deepEqual(tier.sent[0].response_format, { type: "image", aspect_ratio: "16:9", image_size: "2K" });
});

test("invalid --aspect-ratio, --thinking-level and Gemini --size values fail before any request", async () => {
	const cases = [
		{ args: ["--aspect-ratio", "4:7"], error: /aspect-ratio must be one of .* \(got `4:7`\)/ },
		{ args: ["--aspect-ratio", ""], error: /aspect-ratio must be one of .* \(got ``\)/ },
		{ args: ["--thinking-level", "ultra"], error: /thinking-level must be one of minimal\|medium\|high \(got `ultra`\)/ },
		{ args: ["--thinking-level", ""], error: /thinking-level must be one of minimal\|medium\|high \(got ``\)/ },
		{ args: ["--size", "3k"], error: /--size must be auto, a resolution tier \(512\|1K\|2K\|4K\|8K\) or WIDTHxHEIGHT for Gemini image models \(got `3k`\)/ },
		{ args: ["--size", "1024"], error: /--size must be auto, a resolution tier .* \(got `1024`\)/ }, // a bare number is no tier
		{ args: ["--size", "0x100"], error: /--size must be auto, a resolution tier .* \(got `0x100`\)/ },
		{ args: ["--size", "1920x"], error: /--size must be auto, a resolution tier .* \(got `1920x`\)/ },
	];
	for (const { args, error } of cases) {
		const { result, requests } = await gemini({ args });
		assert.equal(result.code, 1, `${args.join(" ")}: expected failure`);
		assert.match(result.stderr, error, args.join(" "));
		assert.equal(requests.length, 0, args.join(" "));
	}

	// Env and config sources are validated the same way.
	const envRatio = await gemini({ env: { PI_IMAGEGEN_ASPECT_RATIO: "bogus" } });
	assert.equal(envRatio.result.code, 1);
	assert.match(envRatio.result.stderr, /aspect-ratio must be one of .* \(got `bogus`\)/);
	assert.equal(envRatio.requests.length, 0);

	const envLevel = await gemini({ env: { PI_IMAGEGEN_THINKING_LEVEL: "ultra" } });
	assert.equal(envLevel.result.code, 1);
	assert.match(envLevel.result.stderr, /thinking-level must be one of minimal\|medium\|high \(got `ultra`\)/);
	assert.equal(envLevel.requests.length, 0);

	const configSize = await gemini({ config: { size: "bogus" } });
	assert.equal(configSize.result.code, 1);
	assert.match(configSize.result.stderr, /--size must be auto, a resolution tier .* \(got `bogus`\)/);
	assert.equal(configSize.requests.length, 0);
});
