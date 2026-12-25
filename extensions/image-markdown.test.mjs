import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { allowedImageDirs } from "./image-dir.mjs";
import { formatImageMarkdown, stripImageMarkdown, toImageFileUrl } from "./image-markdown.mjs";

/** The contract of toImageFileUrl on the host OS: pathToFileURL's href with `(` / `)` percent-encoded. */
function hostFileUrl(filePath) {
	return pathToFileURL(filePath).href.replace(/\(/g, "%28").replace(/\)/g, "%29");
}

test("toImageFileUrl emits a standard file:/// URL for POSIX paths, percent-encoding spaces, parentheses and non-ASCII", { skip: process.platform === "win32" }, () => {
	assert.equal(toImageFileUrl("/home/alice/.pi/images/3f2a9c1b7d5e4a60.png"), "file:///home/alice/.pi/images/3f2a9c1b7d5e4a60.png");
	assert.equal(toImageFileUrl("/home/John Doe (1)/.pi/images/图片 1.png"), "file:///home/John%20Doe%20%281%29/.pi/images/%E5%9B%BE%E7%89%87%201.png");
	// pathToFileURL leaves `(` / `)` alone; the CommonMark-safe encoding is added on top.
	assert.equal(pathToFileURL("/home/John Doe (1)/a.png").href, "file:///home/John%20Doe%20(1)/a.png");
	assert.doesNotMatch(toImageFileUrl("/home/John Doe (1)/a.png"), /[()\s]/);
});

test("toImageFileUrl follows the host OS's own path rules for host paths", () => {
	const filePath = path.join(os.tmpdir(), "John Doe (1)", ".pi", "images", "图片.png");
	assert.equal(toImageFileUrl(filePath), hostFileUrl(filePath));
	assert.doesNotMatch(toImageFileUrl(filePath), /[()\s]/);
	assert.match(toImageFileUrl(filePath), /John%20Doe%20%281%29\/\.pi\/images\/%E5%9B%BE%E7%89%87\.png$/);
});

test("toImageFileUrl spells Windows drive and UNC paths as file:///C:/… and file://server/share/… on any host", () => {
	assert.equal(toImageFileUrl("C:\\Users\\John Doe (1)\\.pi\\images\\a.png", { windows: true }), "file:///C:/Users/John%20Doe%20%281%29/.pi/images/a.png");
	assert.equal(toImageFileUrl("c:\\users\\alice\\.pi\\images\\图片 1.png", { windows: true }), "file:///c:/users/alice/.pi/images/%E5%9B%BE%E7%89%87%201.png");
	assert.equal(toImageFileUrl("\\\\server\\share\\.pi\\images\\图 片.png", { windows: true }), "file://server/share/.pi/images/%E5%9B%BE%20%E7%89%87.png");
	// A literal `%` is data and gets encoded, like pathToFileURL does.
	assert.equal(toImageFileUrl("C:\\Users\\100%\\a.png", { windows: true }), "file:///C:/Users/100%25/a.png");
});

test("formatImageMarkdown wraps the URL in ![alt](…) with a default, empty and custom alt", () => {
	const filePath = path.join(os.tmpdir(), "John Doe (1)", ".pi", "images", "a.png");
	const url = hostFileUrl(filePath);
	assert.equal(formatImageMarkdown(filePath), `![image](${url})`);
	assert.equal(formatImageMarkdown(filePath, ""), `![image](${url})`);
	assert.equal(formatImageMarkdown(filePath, undefined), `![image](${url})`);
	assert.equal(formatImageMarkdown(filePath, "a red square"), `![a red square](${url})`);
});

test("stripImageMarkdown reduces ~/.pi/images links to [image] in every spelling the extension wrote", () => {
	assert.equal(stripImageMarkdown("![image](file:///home/alice/.pi/images/3f2a9c1b7d5e4a60.png)"), "[image]");
	assert.equal(stripImageMarkdown("here: ![image](file:///home/John%20Doe%20%281%29/.pi/images/%E5%9B%BE%E7%89%87.png) (done)"), "here: [image] (done)");
	assert.equal(stripImageMarkdown("![image](file:///C:/Users/John%20Doe/.pi/images/a.png)"), "[image]");
	assert.equal(stripImageMarkdown("![image](file://server/share/.pi/images/a.png)"), "[image]");
	assert.equal(stripImageMarkdown("![image](file://C:\\Users\\John Doe\\.pi\\images\\a.png)"), "[image]"); // historical Windows spelling
	assert.equal(stripImageMarkdown("![a red square](file:///home/alice/.pi/images/a.png)"), "[image]");
	assert.equal(stripImageMarkdown("![image](file:///home/alice/.pi/images/a.png)\n![image](file:///C:/x/.pi/images/b.png)"), "[image]\n[image]");
	assert.equal(stripImageMarkdown("![image](file:///home/alice/.pi/images/a.png) ![image](file:///tmp/other.png)"), "[image] ![image](file:///tmp/other.png)");
});

test("stripImageMarkdown keeps file:// links outside ~/.pi/images and passes non-strings through", () => {
	const kept = "![image](file:///home/alice/pictures/.pi/images-backup/a.png) ![image](file:///tmp/a.png) [link](file:///home/alice/.pi/images/a.png) (file://not-a-link)";
	assert.equal(stripImageMarkdown(kept), kept);
	assert.equal(stripImageMarkdown("no links here"), "no links here");
	assert.equal(stripImageMarkdown(""), "");
	for (const value of [undefined, null, 42, {}, ["![image](file:///home/alice/.pi/images/a.png)"]]) {
		assert.equal(stripImageMarkdown(value), value);
	}
});

// --- custom imageDir (the allow-list the extension passes from image-dir.mjs) ---

test("stripImageMarkdown strips links under a custom imageDir passed as allowedDirs, and keeps them otherwise", () => {
	const custom = path.join(os.tmpdir(), "John Doe (1)", "图片 gen");
	const sibling = path.join(os.tmpdir(), "John Doe (1)", "图片 gen-backup");
	const outside = path.join(os.tmpdir(), "elsewhere");
	const link = (dir, name) => formatImageMarkdown(path.join(dir, name));
	const text = [`before ${link(custom, "a.png")}`, `mid ${link(custom, "sub dir/b 1.webp")}`, `after ${link(sibling, "c.png")} ${link(outside, "d.png")} end`].join("\n");
	const expected = ["before [image]", "mid [image]", `after ${link(sibling, "c.png")} ${link(outside, "d.png")} end`].join("\n");
	assert.equal(stripImageMarkdown(text, [custom]), expected);
	// Without the allow-list only ~/.pi/images links are touched.
	assert.equal(stripImageMarkdown(text), text);
	assert.equal(stripImageMarkdown(text, []), text);
	// A root given with a trailing separator works the same.
	assert.equal(stripImageMarkdown(link(custom, "a.png"), [custom + path.sep]), "[image]");
	// Plain links (no `!`) under the dir are not image markdown and stay.
	const plain = `[link](${toImageFileUrl(path.join(custom, "a.png"))})`;
	assert.equal(stripImageMarkdown(plain, [custom]), plain);
	// The default ~/.pi/images spelling is still stripped when the allow-list points elsewhere.
	assert.equal(stripImageMarkdown(`![image](file:///home/alice/.pi/images/a.png) ${link(outside, "d.png")}`, [custom]), "[image] " + link(outside, "d.png"));
	// The raw (unencoded) ~/.pi/images spelling of older POSIX sessions survives the new link scan too.
	assert.equal(stripImageMarkdown("![image](file:///home/John Doe/.pi/images/a.png)"), "[image]");
	assert.equal(stripImageMarkdown("![image](file:///home/John Doe/.pi/images/a.png)", [custom]), "[image]");
});

test("stripImageMarkdown strips Windows file:///D:/…, UNC and historical file://D:\\… links under a custom imageDir using win32 rules", () => {
	const winMd = (winPath) => `![image](${toImageFileUrl(winPath, { windows: true })})`;
	const custom = "D:\\Pictures\\Gen Images (1)";
	const inside = winMd(`${custom}\\图片 1.png`);
	const unc = winMd("\\\\server\\share\\gen\\a.png");
	const legacy = "![image](file://D:\\Pictures\\Gen\\a.png)"; // raw path, the historical spelling
	const outside = winMd("D:\\Pictures\\Gen Images (1) - backup\\a.png");
	assert.equal(inside, "![image](file:///D:/Pictures/Gen%20Images%20%281%29/%E5%9B%BE%E7%89%87%201.png)");
	assert.equal(unc, "![image](file://server/share/gen/a.png)");
	const text = `a ${inside} b ${legacy} c ${unc} d ${outside} e`;
	// The allow-list compares case-insensitively, like the Windows filesystem.
	assert.equal(stripImageMarkdown(text, ["d:\\pictures\\gen images (1)", "D:\\Pictures\\Gen", "\\\\SERVER\\Share\\gen"], "win32"), `a [image] b [image] c [image] d ${outside} e`);
	assert.equal(stripImageMarkdown(text, [custom], "win32"), `a [image] b ${legacy} c ${unc} d ${outside} e`);
	// With host (POSIX) rules these are not Windows paths at all: nothing is stripped.
	if (process.platform !== "win32") {
		assert.equal(stripImageMarkdown(text, [custom]), text);
		assert.equal(stripImageMarkdown(text), text);
	}
});

test("stripImageMarkdown works end to end with allowedImageDirs(): the configured imageDir plus the default ~/.pi/images", () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "image-markdown-home-"));
	try {
		fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
		fs.writeFileSync(path.join(home, ".pi", "agent", "pi-model-images.json"), JSON.stringify({ imageDir: "~/Custom Images" }));
		const allowed = allowedImageDirs({ env: {}, homeDir: home, onError: () => {} });
		assert.deepEqual(allowed, [path.join(home, "Custom Images"), path.join(home, ".pi", "images")]);
		const customLink = formatImageMarkdown(path.join(home, "Custom Images", "a.png"));
		const defaultLink = formatImageMarkdown(path.join(home, ".pi", "images", "b.png"));
		const otherLink = formatImageMarkdown(path.join(home, "Other", "c.png"));
		assert.equal(stripImageMarkdown(`${customLink} ${defaultLink} ${otherLink}`, allowed), `[image] [image] ${otherLink}`);
	} finally {
		fs.rmSync(home, { recursive: true, force: true });
	}
});

test("model-images.ts routes every emitted link and every sanitizer through image-markdown.mjs, and resolves its image dir through image-dir.mjs", () => {
	const source = fs.readFileSync(new URL("./model-images.ts", import.meta.url), "utf8");
	assert.match(source, /import \{ formatImageMarkdown, stripImageMarkdown \} from "\.\/image-markdown\.mjs";/);
	assert.match(source, /import \{ allowedImageDirs, isInsideAllowedImageDir, resolveImageDir \} from "\.\/image-dir\.mjs";/);
	assert.match(source, /markdown: formatImageMarkdown\(filePath\)/);
	assert.match(source, /return formatImageMarkdown\(saved\.filePath, alt\);/);
	// Persistence writes into the resolved image dir; the catcher whitelists imageDir + ~/.pi/images.
	assert.match(source, /const imageDir = resolveImageDir\(\);\n\tfs\.mkdirSync\(imageDir, \{ recursive: true \}\);\n\tconst filePath = path\.join\(imageDir, name\);/);
	assert.match(source, /const allowed = allowedImageDirs\(\);/);
	assert.match(source, /if \(!isInsideAllowedImageDir\(filePath, allowed\)\) continue;/);
	// Both outgoing-context sanitizers go through the lazy allowed-dirs helper.
	assert.match(source, /if \(allowed === undefined\) allowed = allowedImageDirs\(\);\n\t\treturn stripImageMarkdown\(text, allowed\);/);
	assert.equal([...source.matchAll(/imageLinkSanitizer\(\)/g)].length, 3); // definition + payload + context hook
	// Responses-protocol parts, completions string / part content, and the context hook.
	assert.match(source, /part\.text = strip\(part\.text\);/);
	assert.match(source, /item\.content = strip\(item\.content\);/);
	assert.match(source, /part\.text = strip\(text\);/);
	assert.match(source, /block\.text = strip\(block\.text\);/);
	assert.equal([...source.matchAll(/stripImageMarkdown\(/g)].length, 1); // only inside imageLinkSanitizer
	assert.doesNotMatch(source, /IMG_DIR|IMG_MARKDOWN|file:\/\/\$\{|"\[image\]"|\.pi["'], \["']images/);
});
