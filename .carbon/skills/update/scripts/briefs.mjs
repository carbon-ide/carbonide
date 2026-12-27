// Built by `npm run build:skills` from src/host/briefs/script.ts in carbonide-app. Do not edit.
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
/** What is wrong with a line, or null when it can be shown. */
function briefLineProblem(line) {
	if (typeof line !== "string" || line.trim().length === 0) return "needs a line of text";
	if (/[\p{Cc}\u2028\u2029]/u.test(line)) return "must be a single line";
	return [...line].length > 60 ? `is longer than 60 characters` : null;
}
// src/host/briefs/format.ts
/**
* The brief format, its hashes and its rules. The agents' script is built from this module too,
* so it must not import Electron, TypeScript, or anything that touches the disk.
*/
var CARBON_DIR = ".carbon";
var BRIEFS_DIR = ".carbon/briefs";
function briefTextHash(line) {
	return createHash("sha256").update(line).digest("hex");
}
/**
* The SHA-1 id `git hash-object` gives the file with plain line endings, whatever line endings the
* checkout or the commit uses. So everyone gets the same hash without asking git how it is stored.
*/
function fileInputHash(bytes) {
	const content = plainLineEndings(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
	return createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
}
/** Changes when files join or leave a group, not when one of them is edited. */
function groupInputHash(memberPaths) {
	const members = [...new Set(memberPaths.filter((path) => path.length > 0))].sort();
	return createHash("sha256").update(members.join("\n")).digest("hex");
}
function plainLineEndings(content) {
	if (content.subarray(0, 8e3).includes(0) || !content.includes("\r\n")) return content;
	return Buffer.from(content.toString("latin1").replace(/\r\n/g, "\n"), "latin1");
}
function isHumanBrief(brief) {
	return briefTextHash(brief.line) !== brief.aiTextHash;
}
/** `codeUnchanged` says whether the code has the same meaning as the version behind `inputHash`. */
function briefStatus(brief, inputHash, codeUnchanged = () => false) {
	if (!brief) return "missing";
	return brief.inputHash === inputHash || codeUnchanged() ? "current" : "stale";
}
/**
* Adds an agent's drafts to a file's briefs. A line a person wrote is kept and named in `kept`.
* Confirming a brief only updates its `inputHash`, so a person's line stays theirs.
*/
function applyDrafts(current, target, inputHash, drafts, hasSymbol = () => true) {
	if (!isInputHash(inputHash)) return {
		ok: false,
		errors: ["The brief needs the hash of the code it was written for."]
	};
	if (!isRecord$1(drafts) || !onlyKeys(drafts, ["brief", "symbols"])) return {
		ok: false,
		errors: ["The drafts must hold only a brief and symbols."]
	};
	if (drafts.symbols !== void 0 && target.kind === "group") return {
		ok: false,
		errors: ["Only a source file can have symbol briefs."]
	};
	const errors = [];
	const entries = [];
	if (drafts.brief !== void 0) entries.push([null, drafts.brief]);
	if (isRecord$1(drafts.symbols)) entries.push(...Object.entries(drafts.symbols));
	else if (drafts.symbols !== void 0) errors.push("The symbols must be an object with one entry for each name.");
	const doc = copyDoc(current);
	const kept = [];
	for (const [symbol, draft] of entries) {
		const name = symbol ?? targetName(target);
		if (symbol === "") {
			errors.push("A symbol brief needs a symbol name.");
			continue;
		}
		if (symbol !== null && !hasSymbol(symbol)) {
			errors.push(`The draft for ${name} does not name a top-level function, a class or a method in the file.`);
			continue;
		}
		const existing = getBrief(doc, symbol);
		const checked = checkDraft(draft, existing);
		if (typeof checked === "string") errors.push(`The draft for ${name} ${checked}.`);
		else if (checked.line === null) setBrief(doc, symbol, {
			...checked.existing,
			inputHash
		});
		else if (existing && isHumanBrief(existing)) kept.push(name);
		else setBrief(doc, symbol, {
			line: checked.line,
			inputHash,
			aiTextHash: briefTextHash(checked.line)
		});
	}
	return errors.length > 0 ? {
		ok: false,
		errors
	} : {
		ok: true,
		doc,
		kept
	};
}
/** The new line, the brief to confirm, or what is wrong with the draft. */
function checkDraft(draft, existing) {
	if (!isRecord$1(draft)) return "must hold a line or \"confirm\": true";
	const unknown = Object.keys(draft).filter((key) => key !== "line" && key !== "confirm");
	if (unknown.length > 0) return `has fields that briefs do not use: ${unknown.join(", ")}`;
	if (!("confirm" in draft)) {
		const line = typeof draft.line === "string" ? draft.line.trim() : "";
		return briefLineProblem(line) ?? { line };
	}
	if (draft.confirm !== true || "line" in draft) return "must hold either a line or \"confirm\": true";
	return existing ? {
		line: null,
		existing
	} : "confirms a brief that does not exist, so it needs a line";
}
function getBrief(doc, symbol) {
	return (symbol === null ? doc?.brief : doc?.symbols.get(symbol)) ?? null;
}
function setBrief(doc, symbol, brief) {
	if (symbol === null) doc.brief = brief;
	else if (brief) doc.symbols.set(symbol, brief);
	else doc.symbols.delete(symbol);
}
function copyDoc(doc) {
	return {
		brief: doc?.brief ?? null,
		symbols: new Map(doc?.symbols)
	};
}
function isEmptyDoc(doc) {
	return !doc.brief && doc.symbols.size === 0;
}
/** Sorted keys and two-space indent, so the same briefs always give the same bytes. */
function serializeBriefDoc(doc) {
	const fields = [];
	if (doc.brief) fields.push(["brief", briefText(doc.brief, "  ")]);
	if (doc.symbols.size > 0) {
		const symbols = [...doc.symbols].map(([name, brief]) => [name, briefText(brief, "    ")]);
		fields.push(["symbols", objectText(symbols, "  ")]);
	}
	fields.push(["version", String(1)]);
	return `${objectText(fields, "")}\n`;
}
function parseBriefDoc(text, target) {
	let value;
	try {
		value = JSON.parse(text.replace(/^\uFEFF/, ""));
	} catch {
		return /^(?:<{7}|={7}|>{7})(?:\s|$)/m.test(text) ? {
			ok: false,
			reason: "conflict",
			detail: "has conflict markers"
		} : invalid("is not valid JSON");
	}
	if (!isRecord$1(value)) return invalid("does not hold briefs");
	if (value.version !== 1) return invalid("uses a brief format this version does not know");
	if (!onlyKeys(value, target.kind === "file" ? [
		"brief",
		"symbols",
		"version"
	] : ["brief", "version"])) return invalid("has fields that briefs do not use");
	const doc = copyDoc(null);
	if (value.brief !== void 0) {
		const brief = parseBrief(value.brief);
		if (typeof brief === "string") return invalid(`has a brief that ${brief}`);
		doc.brief = brief;
	}
	if (value.symbols !== void 0) {
		if (!isRecord$1(value.symbols)) return invalid("has symbols that are not a list of briefs");
		for (const [symbol, entry] of Object.entries(value.symbols)) {
			const brief = parseBrief(entry);
			if (symbol === "" || typeof brief === "string") return invalid(`has a brief for "${symbol}" that ${typeof brief === "string" ? brief : "has no name"}`);
			doc.symbols.set(symbol, brief);
		}
	}
	return {
		ok: true,
		doc
	};
}
function invalid(detail) {
	return {
		ok: false,
		reason: "invalid",
		detail
	};
}
/** The brief, or what is wrong with it. */
function parseBrief(value) {
	if (!isRecord$1(value) || !onlyKeys(value, [
		"aiTextHash",
		"inputHash",
		"line"
	])) return "must hold only line, inputHash and aiTextHash";
	const { line, inputHash, aiTextHash } = value;
	const problem = briefLineProblem(line);
	if (problem) return problem;
	if (!isInputHash(inputHash) || typeof aiTextHash !== "string" || !/^[0-9a-f]{64}$/.test(aiTextHash)) return "has a hash that is not valid";
	return {
		line,
		inputHash,
		aiTextHash
	};
}
function isInputHash(value) {
	return typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
}
function briefText(brief, indent) {
	return objectText([
		["aiTextHash", JSON.stringify(brief.aiTextHash)],
		["inputHash", JSON.stringify(brief.inputHash)],
		["line", JSON.stringify(brief.line)]
	], indent);
}
/** Written by hand because an object moves number-like keys first and drops `__proto__`. */
function objectText(entries, indent) {
	return `{\n${[...entries].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).map(([key, text]) => `${indent}  ${JSON.stringify(key)}: ${text}`).join(",\n")}\n${indent}}`;
}
function isRecord$1(value) {
	return !!value && typeof value === "object" && !Array.isArray(value);
}
function onlyKeys(value, allowed) {
	return Object.keys(value).every((key) => allowed.includes(key));
}
function targetName(target) {
	return target.kind === "file" ? target.path : target.id;
}
/** Path below `.carbon/briefs`, or null when the name could lead out of that folder. */
function briefPath(target) {
	if (target.kind === "file") return isSafePath(target.path) ? `files/${target.path}.json` : null;
	return target.id.length > 0 ? `groups/${target.id.split(":").map(encodeSegment).join("/")}.json` : null;
}
function isSafePath(path) {
	return !/[\\\0]|^[a-z]:/i.test(path) && path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}
/** Group ids hold characters that some systems do not allow in a file name, such as `:` and `*`. */
function encodeSegment(segment) {
	if (segment === "") return "%";
	return segment.replace(/[%<>:"/\\|?*\u0000-\u001f]|^\.+$|[. ]$/g, (found) => [...found].map((char) => `%${char.charCodeAt(0).toString(16).padStart(2, "0")}`).join(""));
}
// src/host/project.ts
var SKIP_DIRS = [
	"node_modules",
	".git",
	".next",
	".carbonide",
	".claude",
	"dist",
	"coverage",
	"out",
	".turbo",
	".vercel"
];
// src/host/graph/discover.ts
var ROOT_OUTPUT_DIRS = /* @__PURE__ */ new Set([
	"dist",
	"coverage",
	"out"
]);
function shouldSkipDirectory(name, atRoot) {
	if (ROOT_OUTPUT_DIRS.has(name)) return atRoot;
	return name === ".carbon" || SKIP_DIRS.includes(name);
}
function isCode(path) {
	return /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(path);
}
// src/host/briefs/store.ts
var MAX_FILE_BYTES = 1048576;
var READ_CHUNK_BYTES = 65536;
var READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
/** The saved briefs of one file or group, or null when there are none. */
function readBriefDoc(root, target) {
	const path = briefPath(target);
	if (!path) return {
		ok: false,
		error: "That path cannot have briefs."
	};
	const folder = checkFolders(root, briefFolders(path));
	if (folder.status === "refused") return {
		ok: false,
		error: `${folder.path} ${folder.error}.`
	};
	const read = folder.status === "missing" ? {
		ok: true,
		doc: null
	} : readDoc(root, path, target);
	return read.ok ? read : {
		ok: false,
		error: `${BRIEFS_DIR}/${path} ${read.error}.`
	};
}
function briefFolders(path) {
	return `${BRIEFS_DIR}/${path}`.split("/").slice(0, -1);
}
/**
* Applies `change` to the newest briefs on disk and writes them back only when they differ. A file
* with other formatting but the same briefs is left alone. A file without briefs is removed.
* With `dryRun` it only tells what would happen.
*/
function updateBriefDoc(root, target, change, dryRun = false) {
	const path = briefPath(target);
	if (!path) return {
		ok: false,
		error: "That path cannot have briefs."
	};
	const folders = briefFolders(path);
	const read = readBriefDoc(root, target);
	if (!read.ok) return read;
	const next = change(read.doc);
	const text = serializeBriefDoc(next);
	if (read.doc ? serializeBriefDoc(read.doc) === text : isEmptyDoc(next)) return {
		ok: true,
		changed: false
	};
	if (Buffer.byteLength(text) > MAX_FILE_BYTES) return {
		ok: false,
		error: `${BRIEFS_DIR}/${path} would be too large.`
	};
	if (dryRun) return {
		ok: true,
		changed: true
	};
	const full = join(root, BRIEFS_DIR, path);
	try {
		if (isEmptyDoc(next)) {
			rmSync(full);
			removeEmptyFolders(root, folders);
		} else {
			makeFolders(root, folders);
			writeSafely(full, text);
		}
		return {
			ok: true,
			changed: true
		};
	} catch (error) {
		return {
			ok: false,
			error: `${BRIEFS_DIR}/${path} could not be written: ${error instanceof Error ? error.message : "unknown error"}`
		};
	}
}
function readDoc(root, path, target) {
	const read = readSmallFile(join(root, BRIEFS_DIR, path));
	if (!read.ok) return read;
	if (read.text === null) return {
		ok: true,
		doc: null
	};
	const parsed = parseBriefDoc(read.text, target);
	return parsed.ok ? {
		ok: true,
		doc: parsed.doc
	} : {
		ok: false,
		error: parsed.detail
	};
}
/**
* Reads a file that the opened project controls. A symlink, a pipe, a device or a large file is
* refused, so the read cannot block the host or fill its memory. The text is null without a file.
* `latin1` keeps every byte as one character.
*/
function readSmallFile(full, encoding = "utf8") {
	let fd;
	try {
		if (lstatSync(full).isSymbolicLink()) return {
			ok: false,
			error: "is a symlink"
		};
		fd = openSync(full, READ_FLAGS);
		if (!fstatSync(fd).isFile()) return {
			ok: false,
			error: "is not a file"
		};
		const text = readBounded(fd)?.toString(encoding) ?? null;
		return text === null ? {
			ok: false,
			error: "is too large"
		} : {
			ok: true,
			text
		};
	} catch (error) {
		return isMissing(error) ? {
			ok: true,
			text: null
		} : {
			ok: false,
			error: "could not be read"
		};
	} finally {
		if (fd !== void 0) closeSync(fd);
	}
}
/** Null when there is more than the limit. The reported size is not used, as files in `/proc` can report 0. */
function readBounded(fd) {
	const chunks = [];
	let total = 0;
	while (total <= MAX_FILE_BYTES) {
		const chunk = Buffer.alloc(Math.min(READ_CHUNK_BYTES, 1048577 - total));
		const bytes = readSync(fd, chunk, 0, chunk.length, null);
		if (bytes === 0) return Buffer.concat(chunks);
		chunks.push(chunk.subarray(0, bytes));
		total += bytes;
	}
	return null;
}
/** Checks every folder below the project root, so a symlink cannot lead out of the project. */
function checkFolders(root, folders) {
	for (let depth = 1; depth <= folders.length; depth += 1) {
		const path = folders.slice(0, depth).join("/");
		try {
			const stat = lstatSync(join(root, path));
			if (!stat.isDirectory()) return {
				status: "refused",
				path,
				error: stat.isSymbolicLink() ? "is a symlink" : "is not a folder"
			};
		} catch (error) {
			return isMissing(error) ? { status: "missing" } : {
				status: "refused",
				path,
				error: "could not be read"
			};
		}
	}
	return { status: "ok" };
}
function makeFolders(root, folders) {
	for (let depth = 1; depth <= folders.length; depth += 1) {
		const full = join(root, ...folders.slice(0, depth));
		try {
			mkdirSync(full);
		} catch (error) {
			if (errorCode(error) !== "EEXIST" || !lstatSync(full).isDirectory()) throw error;
		}
	}
}
function removeEmptyFolders(root, folders) {
	for (let depth = folders.length; depth > 3; depth -= 1) try {
		rmdirSync(join(root, ...folders.slice(0, depth)));
	} catch {
		return;
	}
}
function writeSafely(full, text) {
	const temp = `${full}.${process.pid}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temp, text, {
			encoding: "utf8",
			flag: "wx"
		});
		renameSync(temp, full);
	} catch (error) {
		rmSync(temp, { force: true });
		if (error instanceof Error) error.message = error.message.replace(/, \w+ '.*$/s, "");
		throw error;
	}
}
function isMissing(error) {
	const code = errorCode(error);
	return code === "ENOENT" || code === "ENOTDIR";
}
function errorCode(error) {
	return error && typeof error === "object" && "code" in error ? error.code : void 0;
}
// src/host/briefs/git.ts
var GIT_TIMEOUT_MS = 3e4;
var LOCK_WAIT_MS = 50;
var LOCK_WAITS = 6;
/** These would point git at another repository than the folder it runs in. Git sets some of them for hooks. */
var REPOSITORY_VARIABLES = [
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_COMMON_DIR",
	"GIT_PREFIX",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES"
];
/** Files and folders git keeps in the git directory until the operation is finished or aborted. */
var OPERATION_MARKERS = [
	"MERGE_HEAD",
	"CHERRY_PICK_HEAD",
	"REVERT_HEAD",
	"rebase-merge",
	"rebase-apply",
	"sequencer"
];
/**
* Windows looks for a bare command name in the working folder before `PATH`, and that folder is the
* opened project. So git is looked up here, only in absolute `PATH` folders. Null when it is not there.
*/
function resolveGit(env = process.env, platform = process.platform) {
	if (platform !== "win32") return "git";
	for (const entry of (env.PATH ?? env.Path ?? "").split(";")) {
		const folder = entry.trim().replace(/^"(.*)"$/, "$1");
		if (!win32.isAbsolute(folder)) continue;
		for (const name of ["git.exe", "git.com"]) if (existsSync(join(folder, name))) return join(folder, name);
	}
	return null;
}
function startGit(root, args, timeoutMs = GIT_TIMEOUT_MS, errors = "ignore") {
	const command = resolveGit();
	if (!command) return null;
	const env = {
		...process.env,
		GIT_OPTIONAL_LOCKS: "0",
		GIT_NO_LAZY_FETCH: "1",
		LC_ALL: "C"
	};
	for (const name of REPOSITORY_VARIABLES) delete env[name];
	return spawn(command, [
		"-c",
		"core.fsmonitor=false",
		"-c",
		"log.showSignature=false",
		...args
	], {
		cwd: root,
		env,
		stdio: [
			"pipe",
			"pipe",
			errors
		],
		timeout: timeoutMs,
		windowsHide: true
	});
}
/**
* What git says when it looked in every folder it may and found no repository. It exits with 128 then,
* as it does for a repository it refuses or cannot use, but those messages are different.
*/
var NO_REPOSITORY = /^fatal: not a git repository \(or any /m;
/** Runs a git command that only reads. */
function runGit(root, args, input = "", timeoutMs = GIT_TIMEOUT_MS) {
	return new Promise((resolve) => {
		const failed = {
			code: null,
			output: Buffer.alloc(0),
			noRepository: false
		};
		let child = null;
		try {
			child = startGit(root, args, timeoutMs, "pipe");
		} catch {}
		if (!child) {
			resolve(failed);
			return;
		}
		const chunks = [];
		const errors = [];
		child.stdout?.on("data", (chunk) => chunks.push(chunk));
		child.stderr?.on("data", (chunk) => errors.push(chunk));
		child.on("error", () => resolve(failed));
		child.on("close", (code) => {
			const noRepository = code === 128 && NO_REPOSITORY.test(Buffer.concat(errors).toString("utf8"));
			resolve({
				code,
				output: Buffer.concat(chunks),
				noRepository
			});
		});
		child.stdin?.on("error", () => void 0);
		child.stdin?.end(input);
	});
}
function firstLine({ code, output }) {
	return code === 0 ? output.toString("utf8").replace(/\r?\n$/, "") : null;
}
/** The git directory of this checkout. A worktree has its own. Null when the project does not use git. */
async function findGitDir(root) {
	const result = await runGit(root, ["rev-parse", "--absolute-git-dir"]);
	return result.noRepository ? null : firstLine(result) ?? findGitDirOnDisk(root);
}
/** Git may be missing or refuse to run. The project can still be in the middle of an operation. */
function findGitDirOnDisk(root) {
	for (let folder = root;; folder = dirname(folder)) {
		const entry = join(folder, ".git");
		try {
			const link = statSync(entry).isFile() ? /^gitdir: (.+)/.exec(readText(realpathSync(entry))) : null;
			const gitDir = link?.[1] ? resolve(folder, link[1].trim()) : entry;
			if (existsSync(join(gitDir, "HEAD"))) return gitDir;
		} catch {}
		if (dirname(folder) === folder) return null;
	}
}
function gitOperationInProgress(gitDir) {
	return OPERATION_MARKERS.some((name) => existsSync(join(gitDir, name)));
}
/**
* Conflicts anywhere in the checkout. `merge --squash` and `stash pop` leave no other trace, so null,
* when git could not tell, must not be read as no conflicts.
*/
async function gitHasConflicts(root) {
	const { code, output } = await runGit(root, [
		"ls-files",
		"--unmerged",
		"-z",
		"--",
		":/"
	]);
	return code === 0 ? output.length > 0 : null;
}
/**
* The reftable format keeps these refs in its tables, so there is no file to look for. Null when git
* could not tell.
*/
async function gitPickInProgress(root, gitDir) {
	if (!existsSync(join(gitDir, "reftable"))) return false;
	let failed = false;
	for (const name of ["CHERRY_PICK_HEAD", "REVERT_HEAD"]) {
		const { code } = await runGit(root, [
			"rev-parse",
			"--verify",
			"--quiet",
			name
		]);
		if (code === 0) return true;
		failed ||= code !== 1;
	}
	return failed ? null : false;
}
/** Git holds this lock while it updates the index and the files of a checkout. */
function gitIndexLocked(gitDir) {
	return existsSync(join(gitDir, "index.lock"));
}
/** `git status` and `git commit` hold the index for a moment. That is not worth reporting. */
async function waitForIndexLock(gitDir) {
	for (let turn = 0; turn < LOCK_WAITS && gitIndexLocked(gitDir); turn += 1) await new Promise((resolve) => setTimeout(resolve, LOCK_WAIT_MS));
}
/**
* Whether briefs must not be written now. `updating` means that an update was really seen. `failed`
* means that git could not answer a check, and that alone only counts as busy. `conflicts` is null when
* it was the check for conflicts.
*/
async function checkGitBusy(root, gitDir) {
	const conflicts = await gitHasConflicts(root);
	const picking = await gitPickInProgress(root, gitDir);
	const updating = conflicts === true || picking === true || gitOperationInProgress(gitDir) || gitIndexLocked(gitDir);
	const failed = conflicts === null || picking === null;
	return {
		busy: updating || failed,
		updating,
		failed,
		conflicts
	};
}
/** Empty when there is no such file, or when it is not one that is safe to read. */
function readText(file) {
	const read = readSmallFile(file);
	return read.ok ? read.text ?? "" : "";
}
// src/host/briefs/names.ts
/**
* Checks symbol names for the agents' script, which has no parser. It finds declarations by their
* text, so it catches typos and most variables, but not every nested or passed function. Carbonide's
* own names come from `graph/symbols.ts`.
*
* The check is lenient on purpose and accepts a name when in doubt. A name accepted by mistake is
* harmless, because Carbonide removes a brief without code. A name refused by mistake blocks the
* whole draft.
*/
var COMMENT = String.raw`/\*(?:[^*]|\*(?!/))*\*/|//[^\n]*\n`;
/** Space and comments. Every part starts differently, so this cannot backtrack for long. */
var GAP = String.raw`(?:\s|${COMMENT})*`;
var NAME = String.raw`[\p{ID_Start}$_][\p{ID_Continue}$]*`;
var FUNCTION_VALUE = String.raw`=(?![=>])${GAP}(?:async\b|function\b|\(|<|${NAME}${GAP}=>)`;
/** The type of a variable, up to the `=` of its value. */
var TYPE = String.raw`:(?:=>|[^=;/'"\x60(){}[\]<>]|${typeParts(8)})*`;
/** Whether the source declares `greet`, `Button.render`, or for `greet#2` at least two of them. */
function declaresSymbol(source, symbol) {
	const numbered = /^(.+)#([2-9]|[1-9]\d+)$/s.exec(symbol);
	const base = numbered?.[1] ?? symbol;
	const needed = Number(numbered?.[2] ?? 1);
	const dot = base.indexOf(".");
	if (dot === -1) return isName(base) && count(source, topLevelPatterns(base)) >= needed;
	const [className, member] = [base.slice(0, dot), base.slice(dot + 1)];
	return isName(className) && member !== "" && member !== "constructor" && !/^[\p{ID_Continue}$#]+\s/u.test(member) && count(source, [classPattern(className)]) > 0 && count(source, [String.raw`(?<![\p{ID_Continue}$.#])(?<!\b[gs]et[^\S\n]+)${escape(member)}${GAP}\??${GAP}[<(]`]) >= needed;
}
/**
* Comments, strings, templates and brackets of any kind. `\x60` is a backtick. Brackets may hold an
* `=`, because a type parameter can have a default. Like in `GAP`, every part starts differently.
*/
function typeParts(depth) {
	const flat = String.raw`${COMMENT}|"[^"\n]*"|'[^'\n]*'|\x60(?:[^\x60\\]|\\[^])*\x60`;
	return depth === 0 ? flat : String.raw`${flat}|[({[<](?:=>|=(?!>)|[^=/'"\x60(){}[\]<>]|${typeParts(depth - 1)})*[)}\]>]`;
}
function topLevelPatterns(name) {
	const text = exactly(name);
	const patterns = [
		String.raw`\bfunction\b${GAP}\*?${GAP}${text}`,
		classPattern(name),
		String.raw`(?:\b(?:const|let|var)\b|,)${GAP}${text}${GAP}(?:${TYPE})?${FUNCTION_VALUE}`
	];
	if (name === "default") patterns.push(String.raw`\bexport\b${GAP}default\b${GAP}(?:async\b${GAP})?function\b${GAP}\*?${GAP}[<(]`);
	return patterns;
}
function classPattern(name) {
	return String.raw`\bclass\b${GAP}${exactly(name)}`;
}
function exactly(name) {
	return String.raw`(?<![\p{ID_Continue}$])${escape(name)}(?![\p{ID_Continue}$])`;
}
function isName(name) {
	return new RegExp(`^${NAME}$`, "u").test(name);
}
function count(source, patterns) {
	return patterns.reduce((total, pattern) => total + [...source.matchAll(new RegExp(pattern, "gu"))].length, 0);
}
function escape(text) {
	return text.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
}
// src/host/briefs/script.ts
/**
* The script that coding agents run to read and write briefs. `npm run build:skills` bundles it to
* `.carbon/skills/update/scripts/briefs.mjs`, so everything it imports must work in plain Node.
*/
var USAGE = `Usage:
  node briefs.mjs status <files>       List the version and saved briefs of source files.
  node briefs.mjs write <draft.json>   Check a draft, save its briefs, and delete the draft.
Write source paths from the project root, and put them in quotes.`;
var SCRIPT_FOLDER = `${CARBON_DIR}/skills/update/scripts`;
var Refused = class extends Error {
	problems;
	constructor(problems) {
		super(problems.join("\n"));
		this.problems = problems;
	}
};
async function main(args) {
	const [command, ...rest] = args;
	if (command === "status" && rest.length > 0) status(findRoot(), rest);
	else if (command === "write" && rest.length === 1 && rest[0]) await write(findRoot(), rest[0]);
	else throw new Refused([USAGE]);
}
function status(root, paths) {
	for (const path of new Set(paths.map((name) => fromCommandLine(root, name)))) {
		const source = readSource(root, path);
		const read = readBriefDoc(root, {
			kind: "file",
			path
		});
		if (!source.ok || !read.ok) {
			fail(!source.ok ? source.error : read.ok ? "" : read.error);
			continue;
		}
		print(`${path}: version ${source.hash}`);
		if (!read.doc || isEmptyDoc(read.doc)) {
			print(`${path}: no saved briefs`);
			continue;
		}
		const { brief, symbols } = read.doc;
		if (brief) print(`${path}: ${describeBrief(brief, source.hash)}`);
		for (const [symbol, saved] of symbols) print(`${path} ${symbol}: ${describeBrief(saved, source.hash)}`);
	}
}
function describeBrief(brief, inputHash) {
	const state = briefStatus(brief, inputHash) === "current" ? "current" : "out of date";
	return `${isHumanBrief(brief) ? "edited by a person, " : ""}${state} - ${brief.line}`;
}
async function write(root, draftPath) {
	const { jobs, problems } = readJobs(root, parseDraft(draftPath));
	for (const job of jobs) {
		const { applied, result } = save(root, job, true);
		if (!applied.ok) {
			const file = job.target.kind === "file" ? `${job.target.path}: ` : "";
			problems.push(...applied.errors.map((error) => `${file}${error}`));
		} else if (!result.ok) problems.push(result.error);
	}
	if (problems.length > 0) throw new Refused(["Nothing was saved. Fix these entries:", ...problems]);
	await refuseWhileGitIsBusy(root);
	const changed = jobs.flatMap(({ target, inputHash }) => {
		if (target.kind === "group") return [];
		const source = readSource(root, target.path);
		return source.ok && source.hash === inputHash ? [] : [`${target.path} changed while its briefs were checked.`];
	});
	if (changed.length > 0) throw new Refused(["Nothing was saved. Read the code again, then run this again:", ...changed]);
	let allSaved = true;
	for (const job of jobs) {
		const { applied, result } = save(root, job);
		const file = `${BRIEFS_DIR}/${briefPath(job.target)}`;
		if (!result.ok || !applied.ok) {
			fail(result.ok ? `${file} changed while it was saved. Run this again.` : result.error);
			allSaved = false;
			continue;
		}
		print(`${result.changed ? "Saved" : "Already up to date:"} ${file}`);
		for (const name of applied.kept) print(`Kept ${name === targetName(job.target) ? name : `${targetName(job.target)} ${name}`}: a person edited this line, so it was not replaced. If it still holds, confirm it.`);
	}
	if (allSaved) deleteDraft(draftPath);
}
/** A changed brief file can stop git from continuing a merge or rebase, so the app does not write then either. */
async function refuseWhileGitIsBusy(root) {
	const gitDir = await findGitDir(root);
	if (!gitDir) return;
	await waitForIndexLock(gitDir);
	const { busy, updating } = await checkGitBusy(root, gitDir);
	if (busy) throw new Refused([`Nothing was saved. ${updating ? "A git operation, such as a merge or rebase, is not finished." : "Git could not check the project for conflicts."}`]);
}
/** Agents often may run only this script, so it cleans up for them. The briefs are saved either way. */
function deleteDraft(path) {
	try {
		rmSync(path);
	} catch {
		print(`The draft ${path} could not be deleted. The briefs are saved.`);
	}
}
function save(root, job, dryRun = false) {
	let applied = {
		ok: true,
		doc: copyDoc(null),
		kept: []
	};
	const result = updateBriefDoc(root, job.target, (current) => {
		applied = applyDrafts(current, job.target, job.inputHash, job.drafts, job.hasSymbol);
		return applied.ok ? applied.doc : copyDoc(current);
	}, dryRun);
	return {
		applied,
		result
	};
}
function parseDraft(path) {
	let text;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		throw new Refused([`Nothing was saved. The draft ${path} could not be read.`]);
	}
	let value;
	try {
		value = JSON.parse(text.replace(/^\uFEFF/, ""));
	} catch (error) {
		throw new Refused([`Nothing was saved. The draft is not valid JSON: ${error instanceof Error ? error.message : "unknown error"}`]);
	}
	const unknown = isRecord(value) ? unknownKeys(value, ["files", "groups"]) : [];
	if (!isRecord(value) || unknown.length > 0) throw new Refused([`Nothing was saved. The draft must be an object with only files and groups${unknown.length > 0 ? `, not ${unknown.join(", ")}` : ""}.`]);
	return value;
}
function readJobs(root, draft) {
	const problems = [];
	const jobs = [];
	for (const [path, entry] of entriesOf(draft.files, "files", problems)) {
		const source = readSource(root, path);
		const problem = source.ok ? entryProblem(entry, [
			"version",
			"brief",
			"symbols"
		]) ?? versionProblem(entry, source.hash) : source.error;
		if (problem !== null || !source.ok) {
			problems.push(source.ok ? `${path}: ${problem}` : source.error);
			continue;
		}
		const { version: _version, ...drafts } = entry;
		const hasSymbol = (symbol) => isCode(path) && declaresSymbol(source.text, symbol);
		jobs.push({
			target: {
				kind: "file",
				path
			},
			drafts,
			inputHash: source.hash,
			hasSymbol
		});
	}
	for (const [id, entry] of entriesOf(draft.groups, "groups", problems)) {
		const problem = /^(?:cap|feat):./s.test(id) ? entryProblem(entry, ["brief", "members"]) ?? membersProblem(root, entry) : "is not a capability or feature that Carbonide names.";
		if (problem !== null) {
			problems.push(`${id}: ${problem}`);
			continue;
		}
		const { members, ...drafts } = entry;
		jobs.push({
			target: {
				kind: "group",
				id
			},
			drafts,
			inputHash: groupInputHash(members),
			hasSymbol: () => false
		});
	}
	if (problems.length === 0 && jobs.length === 0) problems.push("The draft names no files or groups.");
	return {
		jobs,
		problems
	};
}
function entriesOf(value, name, problems) {
	if (value === void 0) return [];
	if (!isRecord(value)) {
		problems.push(`The draft's ${name} must be an object.`);
		return [];
	}
	return Object.entries(value);
}
function entryProblem(entry, allowed) {
	if (!isRecord(entry)) return `must be an object with ${allowed.join(" and ")}.`;
	const unknown = unknownKeys(entry, allowed);
	if (unknown.length > 0) return `has fields that drafts do not use: ${unknown.join(", ")}.`;
	const symbols = isRecord(entry.symbols) ? Object.keys(entry.symbols).length : entry.symbols;
	return entry.brief === void 0 && !symbols ? "has no briefs." : null;
}
/** The version is what `status` printed before the agent read the code, so any edit since then shows. */
function versionProblem(entry, hash) {
	const version = isRecord(entry) ? entry.version : void 0;
	return version === void 0 || version === hash ? null : "is not at the version in the draft. Run status, read the code again, and correct the lines.";
}
function membersProblem(root, entry) {
	const members = isRecord(entry) ? entry.members : void 0;
	if (!Array.isArray(members) || members.length === 0 || !members.every((path) => typeof path === "string")) return "needs the members from Carbonide's request.";
	for (const path of members) {
		const source = readSource(root, path);
		if (!source.ok) return `has a member that cannot be used. ${source.error}`;
	}
	return null;
}
function unknownKeys(value, allowed) {
	return Object.keys(value).filter((key) => !allowed.includes(key));
}
function isRecord(value) {
	return !!value && typeof value === "object" && !Array.isArray(value);
}
/** The project of this copy of the script, unless it is run from another checkout, such as a worktree. */
function findRoot() {
	const cwd = process.cwd();
	const checkout = nearest(cwd, ".git");
	const own = ownRoot();
	if (own && (checkout === null || checkout === nearest(own, ".git"))) return own;
	const found = nearest(cwd, CARBON_DIR, checkout);
	if (!found) throw new Refused([`No ${CARBON_DIR} folder was found from ${cwd} up. Run this inside the project.`]);
	return found;
}
function ownRoot() {
	const folder = dirname(fileURLToPath(import.meta.url));
	const root = resolve(folder, "../../../..");
	return relative(root, folder).replace(/\\/g, "/") === SCRIPT_FOLDER ? root : null;
}
/** The closest folder from `start` up that holds `name`. Looks no higher than `top`. */
function nearest(start, name, top = null) {
	for (let folder = start;; folder = dirname(folder)) {
		if (lstatSync(join(folder, name), { throwIfNoEntry: false })) return folder;
		if (folder === top || folder === dirname(folder)) return null;
	}
}
function fromCommandLine(root, name) {
	const path = process.platform === "win32" ? name.replace(/\\/g, "/") : name;
	const base = `${process.platform === "win32" ? root.replace(/\\/g, "/") : root}/`;
	return path.startsWith(base) ? path.slice(base.length) : path.replace(/^\.\//, "");
}
function readSource(root, path) {
	if (!briefPath({
		kind: "file",
		path
	})) return {
		ok: false,
		error: `${path} is not a path inside the project.`
	};
	const names = path.split("/");
	const folders = names.slice(0, -1);
	if (folders.some((name, depth) => shouldSkipDirectory(name, depth === 0)) || names.some((name) => name.startsWith(".env"))) return {
		ok: false,
		error: `${path} is not a source file that Carbonide shows.`
	};
	const folder = checkFolders(root, folders);
	if (folder.status === "refused") return {
		ok: false,
		error: `${path} cannot be used, because ${folder.path} ${folder.error}.`
	};
	const full = join(root, path);
	try {
		const stat = lstatSync(full, { throwIfNoEntry: false });
		if (!stat) return {
			ok: false,
			error: `${path} does not exist in ${root}.`
		};
		if (!stat.isFile()) return {
			ok: false,
			error: `${path} ${stat.isSymbolicLink() ? "is a symlink" : "is not a file"}.`
		};
		const bytes = readFileSync(full);
		return {
			ok: true,
			hash: fileInputHash(bytes),
			text: bytes.toString("utf8")
		};
	} catch {
		return {
			ok: false,
			error: `${path} could not be read.`
		};
	}
}
/** Names come from files, so a line break in one must not start a new line here. */
function oneLine(text) {
	return text.replace(/[\p{Cc}\u2028\u2029]/gu, " ");
}
function print(line) {
	console.log(oneLine(line));
}
function fail(line) {
	console.error(oneLine(line));
	process.exitCode = 1;
}
try {
	await main(process.argv.slice(2));
} catch (error) {
	if (!(error instanceof Refused)) throw error;
	for (const problem of error.problems.flatMap((text) => text === USAGE ? text.split("\n") : [text])) fail(problem);
}
export {};
