import { n as loadWasmModule, t as loadDisassembler } from "./disassembler-B1Vovz4V.mjs";
import { analyze } from "./elf.mjs";
import createNasm from "./wasm/nasm.mjs";
import blinkenlib from "./wasm/blinkenlib.js";
//#region src/project.ts
const X86_PROJECT_ROOT = "/__x86_project";
const stagedFiles = /* @__PURE__ */ new WeakMap();
function validateX86Project(project) {
	if (!isProjectPath(project.entry)) throw new Error(`Invalid x86 Project entry path: ${project.entry}`);
	if (!Object.hasOwn(project.files, project.entry)) throw new Error(`x86 Project entry file not found: ${project.entry}`);
	if (typeof project.files[project.entry] !== "string") throw new Error(`x86 Project entry must be a text file: ${project.entry}`);
	for (const [path, contents] of Object.entries(project.files)) {
		if (!isProjectPath(path)) throw new Error(`Invalid x86 Project file path: ${path}`);
		if (typeof contents !== "string" && !(contents instanceof Uint8Array)) throw new Error(`Invalid x86 Project file contents: ${path}`);
	}
	for (const path of Object.keys(project.startUnits ?? {})) if (Object.hasOwn(project.library ?? {}, path)) throw new Error(`Duplicate start/library path: ${path}`);
	for (const [path, contents] of Object.entries({
		...project.library,
		...project.startUnits
	})) {
		if (!isProjectPath(path)) throw new Error(`Invalid x86 Project library path: ${path}`);
		if (typeof contents !== "string" && !(contents instanceof Uint8Array)) throw new Error(`Invalid x86 Project library contents: ${path}`);
		const file = Object.keys(project.files).find((file) => file === path || file.startsWith(`${path}/`) || path.startsWith(`${file}/`));
		if (file !== void 0) throw new Error(`x86 Project library path ${path} collides with the Project File ${file}`);
	}
}
/**
* Writes a Project into the emulator filesystem and selects the Entry directory as NASM's working
* directory. NASM consequently owns `%include` and `incbin` resolution, including paths produced by
* preprocessor macros.
*/
function stageX86Project(fs, project) {
	validateX86Project(project);
	const previous = stagedFiles.get(fs) ?? /* @__PURE__ */ new Set();
	const current = /* @__PURE__ */ new Set();
	fs.mkdirTree(X86_PROJECT_ROOT);
	for (const [path, contents] of Object.entries(project.files)) {
		const absolutePath = `${X86_PROJECT_ROOT}/${path}`;
		const separator = absolutePath.lastIndexOf("/");
		if (separator > 0) fs.mkdirTree(absolutePath.slice(0, separator));
		fs.writeFile(absolutePath, contents);
		current.add(absolutePath);
	}
	for (const path of previous) {
		if (current.has(path)) continue;
		try {
			fs.unlink(path);
		} catch {}
	}
	fs.writeFile("/assembly.s", project.files[project.entry]);
	fs.chdir(projectDirectory(project.entry));
	stagedFiles.set(fs, current);
}
/**
* Points the assembler at one staged Project File and leaves that File's own directory as the
* working directory, so its `%include`s and `incbin`s resolve from where it was written rather
* than from wherever the Entry happens to live. The Entry keeps its `/assembly.s` identity, which
* is the path its existing diagnostics and source maps are written in terms of.
*/
function selectX86Source(fs, project, path) {
	fs.chdir(projectDirectory(path));
	return path === project.entry ? "/assembly.s" : `${X86_PROJECT_ROOT}/${path}`;
}
/**
* Maps a path emitted by NASM or DWARF back to the exact Project path, or library path for a unit
* of the Project's library.
*/
function x86ProjectSourcePath(sourcePath, project) {
	if (!sourcePath || sourcePath === "/assembly.s" || sourcePath === "assembly.s") return project.entry;
	const isKnown = (path) => path in project.files || project.library !== void 0 && path in project.library || project.startUnits !== void 0 && path in project.startUnits;
	const underRoot = sourcePath.startsWith(`${X86_PROJECT_ROOT}/`);
	const withoutRoot = underRoot ? sourcePath.slice(15) : sourcePath;
	if (underRoot && isKnown(withoutRoot)) return withoutRoot;
	const withoutLeadingSlash = withoutRoot.replace(/^\/+/, "");
	const relativeToEntry = resolvePath(parentPath(project.entry), withoutLeadingSlash);
	if (relativeToEntry && isKnown(relativeToEntry)) return relativeToEntry;
	const relativeToRoot = resolvePath("", withoutLeadingSlash);
	if (relativeToRoot && isKnown(relativeToRoot)) return relativeToRoot;
	const suffix = `/${withoutLeadingSlash}`;
	const suffixMatches = [
		...Object.keys(project.files),
		...Object.keys(project.library ?? {}),
		...Object.keys(project.startUnits ?? {})
	].filter((path) => path === withoutLeadingSlash || path.endsWith(suffix));
	return suffixMatches.length === 1 ? suffixMatches[0] : project.entry;
}
function projectDirectory(entry) {
	const parent = parentPath(entry);
	return parent ? `${X86_PROJECT_ROOT}/${parent}` : X86_PROJECT_ROOT;
}
function parentPath(path) {
	const separator = path.lastIndexOf("/");
	return separator < 0 ? "" : path.slice(0, separator);
}
function isProjectPath(path) {
	return typeof path === "string" && path.length > 0 && !path.includes("\\") && !path.startsWith("/") && path.split("/").every((part) => part !== "" && part !== "." && part !== "..") && !Array.from(path).some((character) => {
		const code = character.charCodeAt(0);
		return code <= 31 || code >= 127 && code <= 159;
	});
}
function resolvePath(base, written) {
	const parts = base ? base.split("/") : [];
	for (const part of written.split("/")) {
		if (!part || part === ".") continue;
		if (part === "..") {
			if (!parts.length) return null;
			parts.pop();
		} else parts.push(part);
	}
	return parts.join("/") || null;
}
/** The text of a Project File or library unit, and nothing for one that holds bytes or is absent. */
function x86ProjectText(project, path) {
	const contents = Object.hasOwn(project.files, path) ? project.files[path] : project.library?.[path];
	return typeof contents === "string" ? contents : "";
}
//#endregion
//#region src/resources.ts
function isNodeRuntime() {
	return typeof process !== "undefined" && typeof process.versions === "object" && typeof process.versions.node === "string";
}
function toResourceUrl(source) {
	if (source instanceof URL) return source;
	try {
		return new URL(source);
	} catch {
		return new URL(source, globalThis.location?.href);
	}
}
/**
* A resource's bytes as a plain Uint8Array, never a Node `Buffer`, whose `slice` would alias it.
* A Uint8Array source is not copied.
*/
async function readResourceBytes(source) {
	if (source instanceof Uint8Array) return plainBytes(source);
	if (source instanceof ArrayBuffer) return new Uint8Array(source);
	if (typeof source === "string" && isNodeRuntime()) {
		let url = null;
		try {
			url = new URL(source);
		} catch {
			const { readFile } = await import("node:fs/promises");
			const { resolve } = await import("node:path");
			return plainBytes(await readFile(resolve(source)));
		}
		if (url.protocol === "file:") {
			const { readFile } = await import("node:fs/promises");
			const { fileURLToPath } = await import("node:url");
			return plainBytes(await readFile(fileURLToPath(url)));
		}
	}
	const url = toResourceUrl(source);
	if (isNodeRuntime() && url.protocol === "file:") {
		const { readFile } = await import("node:fs/promises");
		const { fileURLToPath } = await import("node:url");
		return plainBytes(await readFile(fileURLToPath(url)));
	}
	const response = await fetch(url);
	if (!response.ok) throw new Error(`Failed to load resource ${url.href}: ${response.status} ${response.statusText}`);
	return new Uint8Array(await response.arrayBuffer());
}
/** The same memory as a plain Uint8Array, so `slice` copies as it does for any Uint8Array. */
function plainBytes(buffer) {
	return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
}
function defaultResourceUrl(relativePath, baseUrl) {
	return new URL(relativePath, baseUrl);
}
//#endregion
//#region src/translation-units.ts
/**
* Extensions that make a Project File assembler input in its own right. `.inc` is deliberately
* absent: it is what an include fragment is conventionally called, and a fragment assembled on
* its own would define its symbols a second time. A fragment under any other name is caught by
* the dependency scan instead.
*/
const SOURCE_EXTENSIONS = [
	".asm",
	".s",
	".nasm"
];
function isX86Source(path) {
	const lower = path.toLowerCase();
	return SOURCE_EXTENSIONS.some((extension) => lower.endsWith(extension));
}
/**
* Every File that could be its own translation unit: assembled separately and linked into the
* program when it defines something the program needs, which is what makes `global` in one File
* and `extern` in another resolve to each other. The Entry comes first, since its unit is the one
* the link always takes, and the rest follow in a stable order so two builds of the same Project
* lay out identically.
*/
function x86TranslationUnitCandidates(project) {
	const others = Object.keys(project.files).filter((path) => path !== project.entry).filter((path) => typeof project.files[path] === "string" && isX86Source(path)).sort();
	return [project.entry, ...others];
}
/**
* The Files named by one `nasm -M` run, as Project paths. A File that another source `%include`s
* is already part of that source: assembling it again would define every one of its symbols a
* second time, so the link would fail on duplicate definitions rather than on anything the author
* wrote. Asking NASM rather than scanning for `%include` ourselves is what keeps macro-generated
* and conditional includes right, since NASM is the only thing that knows which ones it took.
*/
function parseDependencyList(output, project) {
	const separator = output.indexOf(":");
	if (separator < 0) return [];
	return output.slice(separator + 1).replace(/\\\r?\n/g, " ").split(/\s+/).filter(Boolean).map((written) => x86ProjectSourcePath(written, project));
}
//#endregion
//#region src/wasm-assembler.ts
const OBJECT_PATH = "/program.o";
const DEPENDENCIES_PATH = "/unit.d";
/**
* `-g -F dwarf` is what makes the source map possible: the debugger reads
* `.debug_line` out of the linked executable to map an address back to the line
* it was written on. The working directory `selectX86Source` selects is what
* lets NASM resolve `%include` itself.
*/
const NASM_ARGS = [
	"-g",
	"-F",
	"dwarf",
	"-felf64"
];
const NASM_WASM = new URL("./wasm/nasm.wasm", import.meta.url);
let compiledNasm = null;
/**
* `nasm.wasm` compiled once for every instance. Left to itself, Emscripten compiles the 1.2MB
* module again for each instance it creates, which for a Project with a Runtime library, hundreds
* of units, cost more than assembling them. Null when the module cannot be loaded from here, and
* each instance then loads its own as Emscripten would.
*/
function compiledNasmModule() {
	compiledNasm ??= readResourceBytes(NASM_WASM).then((bytes) => WebAssembly.compile(bytes)).catch(() => null);
	return compiledNasm;
}
async function createNasmModule() {
	let stdout = "";
	let stderr = "";
	const compiled = await compiledNasmModule();
	let failInstantiation = () => void 0;
	const instantiationFailed = new Promise((_, reject) => {
		failInstantiation = reject;
	});
	return {
		module: await Promise.race([createNasm({
			noInitialRun: true,
			print: (line) => {
				stdout += `${line}\n`;
			},
			printErr: (line) => {
				stderr += `${line}\n`;
			},
			...compiled ? { instantiateWasm: (imports, receiveInstance) => {
				WebAssembly.instantiate(compiled, imports).then((instance) => receiveInstance(instance, compiled), failInstantiation);
			} } : {}
		}), instantiationFailed]),
		stdout: () => stdout,
		stderr: () => stderr
	};
}
/**
* Library and start units already assembled, by path and source. A Runtime library is the same
* hundreds of units on every build and every check, and assembling them was most of the work. A
* unit is kept only when NASM read nothing but the unit itself, so its object cannot depend on a
* File of the Project, and only when it does not ask for the date or time, the one other input an
* assembly has. A Map iterates in insertion order, which makes it least recently used first.
*/
const libraryObjects = /* @__PURE__ */ new Map();
const LIBRARY_OBJECT_BUDGET = 64 * 1024 * 1024;
let libraryObjectBytes = 0;
/** NASM's `__?DATE?__`, `__?TIME_NUM?__`, `__?UTC_DATE?__`, `__?POSIX_TIME?__`, and their old spellings. */
const CLOCK_MACRO = /__\??(?:UTC_)?(?:DATE|TIME)|__\??POSIX_TIME/;
function libraryObjectKey(path, source) {
	return `${path}\0${source}`;
}
function takeLibraryObject(key) {
	const cached = libraryObjects.get(key);
	if (!cached) return void 0;
	libraryObjects.delete(key);
	libraryObjects.set(key, cached);
	return cached;
}
function keepLibraryObject(key, unit) {
	const size = unit.object.byteLength + key.length + unit.stdout.length + unit.stderr.length;
	if (size > LIBRARY_OBJECT_BUDGET) return;
	libraryObjects.set(key, {
		...unit,
		size
	});
	libraryObjectBytes += size;
	for (const [oldest, cached] of libraryObjects) {
		if (libraryObjectBytes <= LIBRARY_OBJECT_BUDGET) break;
		libraryObjects.delete(oldest);
		libraryObjectBytes -= cached.size;
	}
}
/**
* Emscripten's Node path sets `process.exitCode` from the status the module
* exits with, so an assembly that failed would leave the host process exiting
* non-zero for a reason of its own. NASM's status belongs to the caller of this
* function, never to the host.
*/
function callNasm(module, args) {
	const host = globalThis.process;
	const hostExitCode = host?.exitCode;
	const status = module.callMain(args);
	if (host) host.exitCode = hostExitCode;
	return status;
}
/**
* Which Files the Project's candidate translation units `%include`, so that a fragment is
* assembled as part of whatever includes it and never a second time on its own. Every candidate
* is scanned before any of them is treated as a unit, because a fragment can be included by a
* File that sorts after it.
*/
async function scanIncludedFiles(project, candidates) {
	const included = /* @__PURE__ */ new Set();
	if (candidates.length < 2) return included;
	for (const path of candidates) {
		const { module, stdout } = await createNasmModule();
		stageX86Project(module.FS, project);
		const source = selectX86Source(module.FS, project, path);
		callNasm(module, [
			"-M",
			...NASM_ARGS,
			source,
			"-o",
			OBJECT_PATH
		]);
		for (const dependency of parseDependencyList(stdout(), project)) if (dependency !== path) included.add(dependency);
	}
	return included;
}
/**
* The Project as a library unit's assembly sees it: its Files, and the unit among them at its
* library path, so that the unit is staged and selected exactly as a File would be and its DWARF
* names it by that path. Only its own assembly stages it, which is what keeps the Project's Files
* from `%include`ing it.
*/
function withLibraryUnit(project, path) {
	return {
		entry: project.entry,
		files: {
			...project.files,
			[path]: project.startUnits?.[path] ?? project.library?.[path]
		}
	};
}
const nasmWasmAssembler = { async assemble(project) {
	const candidates = x86TranslationUnitCandidates(project);
	const included = await scanIncludedFiles(project, candidates);
	const [entry, ...others] = candidates.filter((path) => path === project.entry || !included.has(path));
	const library = new Set(Object.keys({
		...project.startUnits,
		...project.library
	}));
	const units = [
		entry,
		...[...library].sort(),
		...others
	];
	let stdout = "";
	let stderr = "";
	let status = 0;
	const assembled = [];
	for (const path of units) {
		const isLibrary = library.has(path);
		const unitSource = isLibrary ? project.startUnits?.[path] ?? project.library?.[path] : void 0;
		const key = typeof unitSource === "string" ? libraryObjectKey(path, unitSource) : void 0;
		const cached = key === void 0 ? void 0 : takeLibraryObject(key);
		if (cached) {
			stdout += cached.stdout;
			stderr += cached.stderr;
			assembled.push({
				path,
				object: cached.object.slice()
			});
			continue;
		}
		const { module, stdout: readStdout, stderr: readStderr } = await createNasmModule();
		const staged = isLibrary ? withLibraryUnit(project, path) : project;
		stageX86Project(module.FS, staged);
		const source = selectX86Source(module.FS, staged, path);
		const dependencies = key === void 0 ? [] : ["-MD", DEPENDENCIES_PATH];
		const unitStatus = callNasm(module, [
			...NASM_ARGS,
			...dependencies,
			source,
			"-o",
			OBJECT_PATH
		]);
		const unitStdout = readStdout();
		const unitStderr = readStderr();
		stdout += unitStdout;
		stderr += unitStderr;
		if (!(unitStatus === 0 && module.FS.analyzePath(OBJECT_PATH).exists)) {
			if (status === 0) status = unitStatus === 0 ? 1 : unitStatus;
			continue;
		}
		const object = module.FS.readFile(OBJECT_PATH);
		assembled.push({
			path,
			object
		});
		if (key !== void 0 && !CLOCK_MACRO.test(unitSource) && module.FS.analyzePath(DEPENDENCIES_PATH).exists) {
			if (parseDependencyList(module.FS.readFile(DEPENDENCIES_PATH, { encoding: "utf8" }), staged).length === 1) keepLibraryObject(key, {
				object: object.slice(),
				stdout: unitStdout,
				stderr: unitStderr
			});
		}
	}
	const ok = status === 0 && assembled.length === units.length;
	return {
		status,
		stdout,
		stderr,
		units: ok ? assembled : [],
		object: ok ? assembled[0]?.object ?? null : null
	};
} };
/**
* Assemble one instruction at its run-time address, for a debugger Poke. The text is NASM as the
* decoder prints it, with every address written as a number:
*
* - a direct branch names its absolute target (`je 0x401020`, `call 0x401000+0x10`); it is encoded
*   relative to `address`, short whenever the target is in reach of one;
* - `[rel 0x404010]`, `[rel 0x404010+0x8]` and `[rel 0x404010-0x8]` name the absolute address a
*   RIP-relative operand reaches, with any size keyword and segment around them
*   (`qword fs:[rel 0x404010]`, or `[fs:rel 0x404010]`); a name inside `[rel ...]` is an error,
*   since labels are the caller's to resolve;
* - such a target, and a displacement beside a 64-bit register, may be any expression of numbers
*   (in NASM's notations), `$` (the instruction's address), `+ - * / ~` and parentheses
*   (`jmp 0x401000+2*0x10`, `[rax+(0x10-0x8)]`); one written with anything else (`'ab'`,
*   `1 << 4`) is an error, since only a value known here can be checked;
* - `[0x404010]` is an absolute address (NASM's `default abs`);
* - `notrack` is encoded as the `3e` prefix it stands for, and an ignored segment prefix the
*   decoder prints (`nop word cs:[rax+rax*1]`) is encoded too.
*
* Nothing is silently encoded as something else: a value NASM would truncate is an error, not a
* warning, and so is a branch or RIP-relative target out of reach of its displacement (the
* encoding is decoded again and must reach the target the text named), a memory operand whose
* size NASM 3.00 would guess (`add [rax], 1`), and the few forms NASM 3.00 encodes wrongly.
* Errors read without NASM's file, line and severity. NASM's -Ox still chooses the shortest
* encoding, which may not be the original's: `mov rax, 0x10` becomes `mov eax, 0x10`, the same
* result in five bytes instead of seven, and the bytes never exceed 15.
*/
async function assembleInstruction(text, address) {
	const [result] = await assembleInstructions([{
		text,
		address
	}]);
	return result;
}
/**
* {@link assembleInstruction} for many lines at once, answered in order, through the same code:
* each line is rewritten and checked exactly as it is alone, and one NASM instance assembles up
* to 200 of them, each in a section of its own that starts at its address, where alone each
* would cost an instance. The lines share NASM's names, so one that defines a label (decoder text
* never does) makes it visible to the lines after it in its batch.
*/
async function assembleInstructions(requests) {
	const results = new Array(requests.length);
	const prepared = [];
	requests.forEach(({ text, address }, index) => {
		const item = prepareInstruction(text, address, index);
		if ("error" in item) results[index] = item;
		else prepared.push(item);
	});
	await assembleAll(prepared, results);
	const assembled = prepared.filter((item) => "bytes" in results[item.index]);
	const targeted = assembled.filter((item) => item.branchTarget !== void 0 || item.memoryTarget !== void 0);
	const unsized = assembled.filter((item) => item.line.includes("[") && !SIZED.test(item.line));
	if (!targeted.length && !unsized.length) return results;
	const { disassemble } = await loadDisassembler();
	for (const item of targeted) results[item.index] = checkTargets(disassemble, item, bytesOf(results[item.index]));
	await refuseGuessedSizes(disassemble, unsized, results);
	return results;
}
async function assembleAll(items, results) {
	for (let from = 0; from < items.length; from += INSTRUCTION_BATCH) await assembleBatch(items.slice(from, from + INSTRUCTION_BATCH), results);
}
const bytesOf = (result) => "bytes" in result ? result.bytes : void 0;
const SIZES = [
	"byte",
	"word",
	"dword",
	"qword",
	"tword",
	"oword",
	"yword",
	"zword"
];
/** A memory operand with a size keyword: `qword [rax]`, `dword fs:[rel 0x404010]`. */
const SIZED = new RegExp(String.raw`\b(${SIZES.join("|")})\s+(?:far\s+)?(?:[c-gs]s\s*:\s*)?\[`, "i");
/**
* NASM 3.00 does not refuse a memory operand whose size nothing gives, as NASM 2 did ("operation
* size not specified"): it picks one (`add [rax], 1` assembles as `add word [rax], 1`, and
* `idiv [rbp-8]` as a byte division). So when the encoding decodes with a size the text did not
* give, the line is assembled again with each other size, and if any of those encodes something
* else, the text was ambiguous and is refused. A size only one form has (`sete [rax]`,
* `fnstcw [rax]`) or one that changes no byte (`clflush [rax]`) needs no keyword.
*/
async function refuseGuessedSizes(disassemble, items, results) {
	const probes = [];
	const guessed = [];
	for (const item of items) {
		const [decoded] = disassemble(bytesOf(results[item.index]), item.address);
		const size = decoded && SIZED.exec(decoded.text)?.[1]?.toLowerCase();
		if (!size) continue;
		const at = item.line.search(/(?:far\s+)?(?:[c-gs]s\s*:\s*)?\[/i);
		guessed.push({
			item,
			size,
			from: probes.length
		});
		for (const other of SIZES) if (other !== size) probes.push({
			...item,
			index: probes.length,
			size: other,
			line: `${item.line.slice(0, at)}${other} ${item.line.slice(at)}`
		});
	}
	if (!probes.length) return;
	const answers = new Array(probes.length);
	await assembleAll(probes, answers);
	for (const { item, size, from } of guessed) {
		const chosen = bytesOf(results[item.index]);
		const others = probes.slice(from, from + SIZES.length - 1).filter((probe) => {
			const answer = answers[probe.index];
			return "bytes" in answer && !sameBytes(answer.bytes, chosen);
		});
		if (!others.length) continue;
		const sizes = SIZES.filter((s) => s === size || others.some((probe) => probe.size === s));
		results[item.index] = { error: `The operation size is not specified: write ${sizes.slice(0, -1).join(", ")} or ${sizes.at(-1)} before the memory operand` };
	}
}
const sameBytes = (a, b) => a.length === b.length && a.every((byte, k) => byte === b[k]);
/**
* `-Werror` because a warning is how NASM reports a value it truncated (`add eax, 0x100000000`
* assembles to `83 c0 00` with only a warning). Two warnings are exceptions, as they only say a
* prefix is redundant while NASM still encodes it, which is what such text asks for: prefix-seg
* (a cs, ds, es or ss override has no effect in 64-bit mode; the decoder prints one as
* `nop word cs:[rax+rax*1]`) and prefix-lock-xchg (xchg with memory locks without one).
*/
const INSTRUCTION_ARGS = [
	"-Ox",
	"-fbin",
	"-Werror",
	"-w-prefix-seg",
	"-w-prefix-lock-xchg"
];
const INSTRUCTION_SOURCE = "/instructions.asm";
const INSTRUCTION_OUTPUT = "/instructions.bin";
/** How many lines one NASM instance assembles; each is its own section, which NASM looks up by name. */
const INSTRUCTION_BATCH = 200;
/**
* Each line is assembled into a 32-byte record: its encoding, zeros up to byte 29, the encoding's
* length, and the line's position in the batch as a word, which is how the output is checked to
* be laid out as expected.
*/
const RECORD_SIZE = 32;
const RECORD_LENGTH_AT = 29;
/** The longest encoding of one x86 instruction. */
const MAX_INSTRUCTION_LENGTH = 15;
/** `bits 64` and `default abs` come before the first section. */
const HEADER_LINES = 2;
/** The lines of one record: section, the text, padding, length, position. */
const RECORD_LINES = 5;
const MAX_ADDRESS = 18446744073709551615n;
/** A number in any of NASM's notations, a `$` or `$$`, a name, or an operator {@link evaluate} knows. */
const TOKEN = /\s*(?:(\d[\w.$]*)|(\$\$?)(?![\w$#@~.?])|([a-z_.?][\w$#@~.?]*)|([-+*/~()]))/iy;
/** A name in NASM: not preceded by anything a name or number continues with. */
const NAME = /(?<![\w$#@~.?])[a-z_.?][\w$#@~.?]*/gi;
/** NASM's radix letters, after a leading 0 (`0x1f`) or at the end (`1fh`). */
const RADIX = {
	b: 2,
	y: 2,
	o: 8,
	q: 8,
	d: 10,
	t: 10,
	h: 16,
	x: 16
};
const DIGITS = {
	2: /^[01]+$/,
	8: /^[0-7]+$/,
	10: /^\d+$/,
	16: /^[\da-f]+$/i
};
const SEGMENT = String.raw`(?:[c-gs]s\s*:\s*)`;
const RIP_RELATIVE = new RegExp(String.raw`^(\s*${SEGMENT}?)rel\b\s*(${SEGMENT}?)(.*)$`, "is");
const BRANCH = /^((?:(?:bnd|nobnd|notrack|[ao](?:16|32|64)|rep(?:n?[ez])?|[c-gs]s)\s+)*)(jmp|call|j[a-z]{1,4}|loop(?:n?[ez])?|xbegin)\b(\s*(?:(?:strict|short|near|word|dword|qword)\b\s*)*)(\S.*)$/i;
const DIRECTIVE = /^\s*(?:[%[]|(?:bits|use16|use32|use64|default|section|segment|absolute|extern|global|common|static|required|cpu|float|org|align|alignb|sectalign|struc|endstruc|istruc|iend|incbin|warning|map|list|debug)\b)/i;
const GPR64 = /^(?:r[abcd]x|r[sd]i|r[sb]p|rip|r(?:8|9|1[0-5]))$/i;
const GPR32 = /^(?:e[abcd]x|e[sd]i|e[sb]p|eip|r(?:8|9|1[0-5])d)$/i;
/**
* Text NASM 3.00 assembles to the wrong bytes without a warning, refused instead: kunpckbw comes
* out as kunpckwd and kunpckwd as an undefined encoding, bswap of a 16-bit register as xchg, and
* smsw into a 16-bit register as the 32-bit form.
*/
const MISENCODED = [
	[/^kunpck(?:bw|wd)\b/i, "NASM encodes kunpckbw and kunpckwd wrongly"],
	[/^bswap\s+(?:[abcd]x|[sd]i|[sb]p|r(?:8|9|1[0-5])w)\s*$/i, "bswap of a 16-bit register is undefined, and NASM encodes it as xchg"],
	[/^smsw\s+(?:[abcd]x|[sd]i|[sb]p|r(?:8|9|1[0-5])w)\s*$/i, "NASM encodes smsw into a 16-bit register as its 32-bit form"]
];
const GPR16 = /^(?:[abcd]x|[sd]i|[sb]p|r(?:8|9|1[0-5])w)$/i;
const CMPXCHG = /^((?:(?:lock|xacquire|xrelease)\s+)*)(cmpxchg\s+.*,\s*([a-z0-9]+))\s*$/i;
const VECTOR = /^[xyz]mm(?:\d|[12]\d|3[01])$/i;
const hex = (value) => `0x${value.toString(16)}`;
/**
* A number as NASM reads one: `0x1f`, `1fh`, `0b101`, `101b`, `17q`, `0d17` or `17`, with any
* `_` between digits; when it has a radix letter both before and after, the larger radix wins.
*/
function readNumber(token) {
	const prefix = token.length > 2 && token[0] === "0" ? RADIX[token[1].toLowerCase()] ?? 0 : 0;
	const suffix = token.length > 1 ? RADIX[token.at(-1).toLowerCase()] ?? 0 : 0;
	const radix = prefix > suffix ? prefix : suffix > prefix ? suffix : 10;
	let digits = prefix > suffix ? token.slice(2) : suffix > prefix ? token.slice(0, -1) : token;
	digits = digits.replace(/_/g, "");
	if (!DIGITS[radix].test(digits)) return void 0;
	return BigInt(radix === 10 ? digits : `0${{
		2: "b",
		8: "o",
		16: "x"
	}[radix]}${digits}`);
}
/**
* The value of an expression NASM computes as a constant, so that a target or displacement is
* known before NASM encodes it: numbers, `$` and `$$` (both `here`, as each line is the first in
* its section), `+ - * / ~` and parentheses, `/` dividing as NASM does, unsigned. Names have the
* value `valueOf` gives them; the result is not wrapped to 64 bits. Otherwise the reason: a name
* without a value, which NASM resolves or refuses itself; text NASM may read as a constant this
* does not (`'ab'`, `1 << 40`); a number past 64 bits.
*/
function evaluate(expression, here, valueOf = () => void 0) {
	const tokens = [];
	let named = false;
	let overflow = false;
	for (let at = 0; !/^\s*$/.test(expression.slice(at)); at = TOKEN.lastIndex) {
		TOKEN.lastIndex = at;
		const match = TOKEN.exec(expression);
		if (!match) return "invalid";
		const [, number, dollar, name, operator] = match;
		if (number !== void 0) {
			const value = readNumber(number);
			if (value === void 0) return "invalid";
			overflow ||= value > MAX_ADDRESS;
			tokens.push(value);
		} else if (dollar !== void 0) tokens.push(here);
		else if (name !== void 0) {
			const value = valueOf(name);
			named ||= value === void 0;
			tokens.push(value ?? 0n);
		} else tokens.push(operator);
	}
	if (named) return "name";
	let k = 0;
	const operand = () => {
		const token = tokens[k++];
		if (typeof token === "bigint") return token;
		if (token === "(") {
			const value = sum();
			return tokens[k++] === ")" ? value : void 0;
		}
		if (token !== "-" && token !== "+" && token !== "~") return void 0;
		const value = operand();
		if (value === void 0) return void 0;
		return token === "-" ? -value : token === "~" ? ~value : value;
	};
	const product = () => {
		let value = operand();
		while (value !== void 0 && (tokens[k] === "*" || tokens[k] === "/")) {
			const times = tokens[k++] === "*";
			const right = operand();
			if (right === void 0 || !times && !BigInt.asUintN(64, right)) return void 0;
			value = times ? value * right : BigInt.asUintN(64, value) / BigInt.asUintN(64, right);
		}
		return value;
	};
	const sum = () => {
		let value = product();
		while (value !== void 0 && (tokens[k] === "+" || tokens[k] === "-")) {
			const plus = tokens[k++] === "+";
			const right = product();
			value = right === void 0 ? void 0 : plus ? value + right : value - right;
		}
		return value;
	};
	const value = sum();
	if (value === void 0 || k !== tokens.length) return "invalid";
	return overflow ? "overflow" : value;
}
/**
* The target as NASM must read it to encode a displacement: relative to the section, which starts
* at the instruction. NASM can only encode `[rel 0x4018]` or `jmp 0x401020` relative to a number
* by giving up (absolute addressing for the first, and a displacement it never range-checks for
* the second); relative to `$$` it encodes the displacement and checks that it fits.
*/
function fromHere(target, address) {
	const delta = BigInt.asIntN(64, target - address);
	return delta < 0n ? `$$-${hex(-delta)}` : `$$+${hex(delta)}`;
}
/** The code of a line without its comment: everything before a `;` outside quotes. */
function withoutComment(text) {
	let quote = "";
	for (let i = 0; i < text.length; ++i) {
		const c = text[i];
		if (quote) {
			if (c === quote) quote = "";
		} else if (c === "'" || c === "\"" || c === "`") quote = c;
		else if (c === ";") return text.slice(0, i);
	}
	return text;
}
/**
* NASM silently keeps only the low 32 bits of a displacement too large for one when the operand
* has a base register and the rest fits a byte (`[rax+0xffffffff]` assembles as `[rax-1]`, and
* `[rax+2*0x7fffffff+1]` too), so a 64-bit address's displacement is computed here, with the
* registers as 0, and checked; one written with what {@link evaluate} cannot compute is refused.
* A name is left to NASM's own checks, and 32-bit addressing wraps at 4 GiB as written.
*/
function checkDisplacement(inside, address) {
	const expression = inside.replace(new RegExp(String.raw`^\s*${SEGMENT}`, "i"), "").replace(/^\s*(?:(?:abs|nosplit|byte|word|dword|qword)\s+)*/i, "");
	const names = expression.match(NAME) ?? [];
	if (!names.some((name) => GPR64.test(name))) return void 0;
	if (names.some((name) => GPR32.test(name) || GPR16.test(name))) return void 0;
	const displacement = evaluate(expression, address, (name) => GPR64.test(name) || VECTOR.test(name) ? 0n : void 0);
	if (displacement === "name") return void 0;
	if (displacement === "overflow") return `A number in [${inside.trim()}] does not fit in 64 bits`;
	if (displacement === "invalid") return `Write the displacement in [${inside.trim()}] with numbers, + - * / ~ and parentheses, such as [rax+0x10]`;
	if (displacement < -(1n << 31n) || displacement >= 1n << 31n) return `The displacement ${displacement < 0n ? "-" : ""}${hex(displacement < 0n ? -displacement : displacement)} does not fit in 32 bits`;
}
/** The text rewritten for NASM, which {@link assembleInstruction} and the batch path share. */
function prepareInstruction(text, address, index) {
	if (!text.trim() || /[\r\n]/.test(text)) return { error: "Enter one instruction" };
	if (address < 0n || address > MAX_ADDRESS) return { error: "Invalid x86-64 address" };
	let line = withoutComment(text).trim();
	if (!line || line.endsWith("\\")) return { error: "Enter one instruction" };
	if (DIRECTIVE.test(line)) return { error: "Enter an instruction, not an assembler directive" };
	for (const [form, error] of MISENCODED) if (form.test(line)) return { error };
	let memoryTarget;
	let failure;
	line = line.replace(/\[([^\]]*)\]/g, (whole, inside) => {
		const rel = RIP_RELATIVE.exec(inside);
		if (!rel) {
			failure ??= checkDisplacement(inside, address);
			return whole;
		}
		const target = evaluate(rel[3], address);
		if (target === "overflow") failure ??= `${rel[3].trim()} does not fit in 64 bits`;
		else if (typeof target === "bigint") {
			memoryTarget = BigInt.asUintN(64, target);
			return `[${rel[1]}rel ${rel[2]}${fromHere(memoryTarget, address)}]`;
		} else failure ??= `Write the target of [rel ${rel[3].trim()}] as an address, such as [rel 0x404010] or [rel 0x404010+0x8]`;
		return whole;
	});
	if (failure) return { error: failure };
	let branchTarget;
	const branch = BRANCH.exec(line);
	if (branch && !/[[:]/.test(branch[4])) {
		const target = evaluate(branch[4], address);
		if (target === "overflow") return { error: `${branch[4].trim()} does not fit in 64 bits` };
		if (target === "invalid") return { error: `Write the target of ${branch[2]} ${branch[4].trim()} as an address, such as 0x401020 or 0x401020+0x8` };
		if (target !== "name") {
			branchTarget = BigInt.asUintN(64, target);
			line = `${branch[1]}${branch[2]}${branch[3] || " "}${fromHere(branchTarget, address)}`;
		}
	}
	const cmpxchg = CMPXCHG.exec(line);
	if (cmpxchg && (GPR64.test(cmpxchg[3]) || GPR16.test(cmpxchg[3]))) line = `${cmpxchg[1]}${GPR64.test(cmpxchg[3]) ? "o64" : "o16"} ${cmpxchg[2]}`;
	line = line.replace(/^((?:(?:lock|bnd|rep|repe|repz|repne|repnz|xacquire|xrelease)\s+)*)notrack\b/i, "$1ds");
	return {
		index,
		address,
		line,
		branchTarget,
		memoryTarget
	};
}
/** NASM's diagnostic, worded for a person: no file, line, severity or warning class. */
function diagnosticMessage(message, item, part) {
	message = message.replace(/\s*\[-w[+-][^\]]*\]\s*$/, "").trim();
	if (part === 2 || /^TIMES value .* is negative$/i.test(message)) return `The text encodes more than ${MAX_INSTRUCTION_LENGTH} bytes, the most one instruction can have`;
	const target = item.branchTarget ?? item.memoryTarget;
	if (target !== void 0 && /short jump is out of range/i.test(message)) return `${hex(target)} is out of reach of a short jump from ${hex(item.address)}`;
	if (target !== void 0 && /^signed (?:byte|dword) exceeds bounds$/i.test(message)) return `${hex(target)} is out of reach of a 32-bit displacement from ${hex(item.address)}`;
	const overflow = /^(signed |unsigned )?(byte|word|dword|qword)( displacement)? exceeds bounds$/i.exec(message);
	if (overflow) return `The ${overflow[3] ? "displacement" : "value"} does not fit in a ${overflow[1] ?? ""}${overflow[2]}`;
	if (/label alone on a line without a colon/i.test(message)) return `${item.line.split(/\s/)[0]} is not an instruction`;
	return message.charAt(0).toUpperCase() + message.slice(1);
}
const DIAGNOSTIC = new RegExp(String.raw`^(?:panic: )?${INSTRUCTION_SOURCE.replace(/[.]/g, "\\.")}:(\d+): (?:(?:error|warning|fatal|panic): )?(.*)$`);
/** One NASM instance over a batch: its output, or which lines failed and why. */
async function runBatch(items) {
	let source = "bits 64\ndefault abs\n";
	items.forEach((item, k) => {
		source += `section i${k} vstart=${hex(item.address)} align=1\n${item.line}\n..@e${k}: times ${RECORD_LENGTH_AT}-(..@e${k}-$$) db 0\ndb ..@e${k}-$$\ndw ${k}\n`;
	});
	const { module, stderr } = await createNasmModule();
	module.FS.writeFile(INSTRUCTION_SOURCE, source);
	const status = callNasm(module, [
		...INSTRUCTION_ARGS,
		INSTRUCTION_SOURCE,
		"-o",
		INSTRUCTION_OUTPUT
	]);
	const failed = /* @__PURE__ */ new Map();
	let message;
	for (const diagnostic of stderr().split("\n")) {
		if (!diagnostic.trim()) continue;
		const match = DIAGNOSTIC.exec(diagnostic);
		const offset = match ? Number(match[1]) - 1 - HEADER_LINES : -1;
		const k = Math.floor(offset / RECORD_LINES);
		if (match && offset >= 0 && k < items.length) {
			if (!failed.has(k)) failed.set(k, diagnosticMessage(match[2], items[k], offset % RECORD_LINES));
		} else message ??= diagnostic.replace(/^[^:]*: (?:error|warning|fatal|panic): /, "");
	}
	if (status !== 0 || failed.size) return {
		failed,
		message
	};
	const output = module.FS.analyzePath(INSTRUCTION_OUTPUT).exists ? module.FS.readFile(INSTRUCTION_OUTPUT) : void 0;
	return output?.length === items.length * RECORD_SIZE && items.every((_, k) => output[k * RECORD_SIZE + RECORD_SIZE - 2] + (output[k * RECORD_SIZE + RECORD_SIZE - 1] << 8) === k) ? { output } : {
		failed,
		message: "The text did not assemble as one instruction"
	};
}
/** Assemble a batch, setting aside the lines NASM rejects and assembling the others again. */
async function assembleBatch(items, results) {
	while (items.length) {
		const run = await runBatch(items);
		if ("output" in run) {
			items.forEach((item, k) => {
				const at = k * RECORD_SIZE;
				const length = run.output[at + RECORD_LENGTH_AT];
				results[item.index] = !length ? { error: "The text did not encode an instruction" } : length > MAX_INSTRUCTION_LENGTH ? { error: diagnosticMessage("TIMES value is negative", item, 2) } : { bytes: run.output.slice(at, at + length) };
			});
			return;
		}
		if (run.failed.size) {
			for (const [k, error] of run.failed) results[items[k].index] = { error };
			items = items.filter((_, k) => !run.failed.has(k));
			continue;
		}
		if (items.length === 1) {
			results[items[0].index] = { error: run.message || "The instruction did not assemble" };
			return;
		}
		const half = items.length >> 1;
		await assembleBatch(items.slice(0, half), results);
		await assembleBatch(items.slice(half), results);
		return;
	}
}
/** The encoding must reach the targets the text named, which NASM only checks for range. */
function checkTargets(disassemble, item, bytes) {
	const [decoded] = disassemble(bytes, item.address);
	const reached = (target, key) => {
		if (target === void 0) return true;
		const operand = decoded?.operands.find((o) => o[key] !== void 0);
		return !operand || operand[key] === target;
	};
	if (!reached(item.branchTarget, "branchTarget")) return { error: `${hex(item.branchTarget)} is out of reach from ${hex(item.address)}` };
	if (!reached(item.memoryTarget, "memoryTarget")) return { error: `${hex(item.memoryTarget)} is out of reach from ${hex(item.address)}` };
	return { bytes };
}
//#endregion
//#region src/assemblers.ts
const assemblerAsset = (filename) => new URL(`./assets/assemblers/${filename}`, import.meta.url);
const linkCommand = (objects) => `/linker ${objects.join(" ")} -o /program`;
const assemblers = {
	GNU_trunk: {
		id: "GNU_trunk",
		displayName: "GNU as",
		description: "GNU as + GNU ld, version 2.43.50. Compiled as a static MUSL binary",
		diagnosticsParser: gnuDiagnostics,
		binaries: {
			assembler: {
				file: assemblerAsset("gnu-as.2.43.50.elf"),
				commands: "/assembler --gdwarf-4 /assembly.s -o /program.o"
			},
			linker: {
				file: assemblerAsset("gnu-ld.2.43.50.elf"),
				link: linkCommand
			}
		}
	},
	FASM_trunk: {
		id: "FASM_trunk",
		displayName: "Fasm",
		description: "Flat assembler version 1.73.32",
		diagnosticsParser: fasmDiagnostics,
		binaries: { assembler: {
			file: assemblerAsset("fasm.1.73.32.elf"),
			commands: "/assembler /assembly.s /program"
		} }
	},
	NASM_trunk: {
		id: "NASM_trunk",
		displayName: "Nasm",
		description: "NASM 3.00 compiled to WebAssembly, + GNU ld v2.43.50 as a static MUSL binary",
		diagnosticsParser: nasmDiagnostics,
		binaries: { linker: {
			file: assemblerAsset("gnu-ld.2.43.50.elf"),
			link: linkCommand
		} },
		wasmAssembler: nasmWasmAssembler
	}
};
const DEFAULT_ASSEMBLER_ID = "NASM_trunk";
function nasmDiagnostics(str) {
	const diagnostics = [];
	const lines = str.split(/\r?\n/);
	const regex = /^(.*):(\d+): (error|warning): (.*)$/;
	const classRegex = /\s*\[-w\+([\w-]+)\]$/;
	for (const line of lines) {
		const match = line.match(regex);
		if (!match) continue;
		const text = (match[4] ?? "").trim();
		const classMatch = text.match(classRegex);
		diagnostics.push({
			file: match[1] || void 0,
			line: Number.parseInt(match[2] ?? "0", 10),
			error: classMatch ? text.slice(0, classMatch.index).trim() : text,
			severity: match[3] === "warning" ? "warning" : "error",
			...classMatch?.[1] ? { warningClass: classMatch[1] } : {}
		});
	}
	return diagnostics;
}
function gnuDiagnostics(str) {
	const diagnostics = [];
	const lines = str.split("\n");
	const regex = /^(.*):(\d+): (Error|Warning): (.+)$/;
	for (const line of lines) {
		const match = line.match(regex);
		if (!match) continue;
		diagnostics.push({
			file: match[1] || void 0,
			line: Number.parseInt(match[2] ?? "0", 10),
			error: `${match[3]}: ${match[4]}`,
			severity: match[3] === "Warning" ? "warning" : "error"
		});
	}
	return diagnostics;
}
function fasmDiagnostics(str) {
	const diagnostics = [];
	const lineRegex = /^(.*) \[(\d+)\]:/;
	const errorRegex = /error: .+/;
	const lines = str.split("\n");
	let lineNumber = null;
	let file;
	for (const line of lines) {
		const lineMatch = line.match(lineRegex);
		const errorMatch = line.match(errorRegex);
		if (lineMatch) {
			file = lineMatch[1] || void 0;
			lineNumber = Number.parseInt(lineMatch[2] ?? "0", 10);
		}
		if (errorMatch && lineNumber !== null) {
			diagnostics.push({
				file,
				line: lineNumber,
				error: errorMatch[0],
				severity: "error"
			});
			lineNumber = null;
			file = void 0;
		}
	}
	return diagnostics;
}
/**
* An object as `ld` names it: one of its inputs, `/program.o`, or a member of an archive among
* them, `/program.a(u3.o)`.
*/
const LD_OBJECT = String.raw`[^:\s]+\.o|[^:\s(]+\.a\([^():\s]+\)`;
const LD_OBJECT_ALONE = new RegExp(`^(?:${LD_OBJECT})$`);
/**
* Where `ld` locates a message: the source path and its line, `file:line:`, before a symbol
* defined twice; the section and offset, `file:(.data+0x0):`, where the debug information has no
* line for the address, as in data; or both, `file:line:(.text+0x6):`, before an undefined
* reference. When no symbol comes before the address it names the object first,
* `/program.a(u1.o):file:line:`, which says nothing the source path does not; and where it finds
* no source path at all, as for data with no label before it, the object is all it names:
* `/program.a(u1.o):(.data+0x8):`.
*
* Paths never hold a colon here, so a path runs to the first colon and the line or section has to
* follow it at once: a message that merely contains `:12:` further on is never read as a location.
*/
const LD_LOCATION = new RegExp(String.raw`^(?:(?:${LD_OBJECT}):)?([^:]+):(?:(\d+):(?:\([^)]*\):)?|\([^)]*\):)\s*(.+)$`);
/**
* Where a symbol defined twice was defined first, which `ld` writes at the end of the message
* about the second definition: `; /program.o:file:line: first defined here`, with the section and
* offset in place of the line where there is none, and in place of both where there is no source
* path either. It always names the object first, and an object is a name this package gave a
* unit, which a reader has never seen.
*/
const LD_FIRST_DEFINITION = new RegExp(String.raw`; (${LD_OBJECT}):(?:([^:]+):)?(?:(\d+)|\([^)]*\)): first defined here$`);
/**
* What `ld` said, as diagnostics. Nothing else in the toolchain reports a symbol that no
* translation unit defines, or that two of them do: NASM accepts every `extern` on the author's
* word and sees one unit at a time, so the mistake only surfaces here. Without this the link
* simply failed and the build looked like it had succeeded, leaving the program unrunnable and
* nothing on screen to say why.
*
* A message goes on the File and line `ld` locates it at, in any of the shapes `LD_LOCATION`
* reads, or on line 1 when it gives no line. `ld` writes the notes that introduce an error - "in
* function `_start':" - as lines ending in a colon, which are skipped in favour of the error
* itself. A duplicate definition's mention of the first one is rewritten to name its File and
* line instead of the object: `projectPath` names that File, and by default leaves the path as
* `ld` wrote it. `file` is always the path as written, as the other parsers here leave it.
*
* Where `ld` names only an object, `objectSource` says which source the object was assembled
* from, in the form `ld` writes a source path in, and the message is located there as if `ld` had
* written it; by default it knows none, and the message keeps the object's name.
*/
function ldDiagnostics(str, projectPath = (path) => path, objectSource = () => void 0) {
	const diagnostics = [];
	for (const line of str.split(/\r?\n/)) {
		const text = line.trim().replace(/^\/linker:\s*/, "");
		if (!text || text.startsWith("$ ") || text.endsWith(":")) continue;
		const match = text.match(LD_LOCATION);
		const file = match && LD_OBJECT_ALONE.test(match[1]) ? objectSource(match[1]) : match?.[1];
		const located = file === void 0 ? null : match;
		const message = (located?.[3] ?? text).trim().replace(LD_FIRST_DEFINITION, (written, object, path, firstLine) => {
			const source = path ?? objectSource(object);
			if (source === void 0) return written;
			const where = firstLine ? `, line ${firstLine}` : "";
			return `; first defined in ${projectPath(source)}${where}`;
		});
		if (!message) continue;
		if (message.includes("cannot find entry symbol")) continue;
		const isWarning = message.startsWith("warning:");
		diagnostics.push({
			...located && file ? { file } : {},
			line: located?.[2] ? Number.parseInt(located[2], 10) : 1,
			error: isWarning ? message.slice(8).trim() : message,
			severity: isWarning ? "warning" : "error"
		});
	}
	return diagnostics;
}
/**
* Which part of a line a diagnostic belongs on. NASM reports a line and no
* column, but it names the thing it is complaining about: `msg' in "symbol
* `msg' not defined", `.data' in a section warning. Finding that name in the
* line turns a whole-line squiggle into one under the mistake itself, and the
* name's own length is how far the squiggle runs.
*
* Falls back to the first column and no extent, which is what the caller would
* have used anyway, so a message that names nothing findable is no worse off.
*/
function locateDiagnosticSpan(message, line, warningClass) {
	if (warningClass === "label-orphan") {
		const leading = line.search(/\S/);
		if (leading < 0) return { column: 1 };
		return span(leading, identifierLength(line, leading));
	}
	const quoted = message.match(/`([^'`]+)'/)?.[1];
	if (!quoted) return { column: 1 };
	const index = findIdentifier(line, quoted);
	return index < 0 ? { column: 1 } : span(index, quoted.length);
}
/** The one-based column a diagnostic belongs on. */
function locateDiagnosticColumn(message, line, warningClass) {
	return locateDiagnosticSpan(message, line, warningClass).column;
}
function span(index, length) {
	if (length <= 0) return { column: index + 1 };
	return {
		column: index + 1,
		endColumn: index + 1 + length
	};
}
/** How far the identifier starting at `from` runs, zero when none starts there. */
function identifierLength(line, from) {
	let length = 0;
	while (isIdentifierChar(line[from + length])) length += 1;
	return length;
}
const isIdentifierChar = (character) => character !== void 0 && /[\w$#@~.?]/.test(character);
/**
* Where a name appears in a line as itself, rather than inside a longer one.
* Identifier characters on either side mean this is a different symbol that
* merely contains the name.
*/
function findIdentifier(line, name) {
	let from = 0;
	while (from <= line.length - name.length) {
		const index = line.indexOf(name, from);
		if (index < 0) return -1;
		if (!isIdentifierChar(line[index - 1]) && !isIdentifierChar(line[index + name.length])) return index;
		from = index + 1;
	}
	return -1;
}
//#endregion
//#region src/source-map.ts
var SourceMap = class {
	entries;
	constructor(entries) {
		this.entries = entries.filter((entry) => entry.address >= 0n && entry.lineIndex >= 0).sort((left, right) => compareBigInt(left.address, right.address));
	}
	get size() {
		return this.entries.length;
	}
	getLineIndex(address) {
		return this.getLocation(address)?.lineIndex ?? null;
	}
	getLocation(address) {
		let left = 0;
		let right = this.entries.length - 1;
		let match = null;
		while (left <= right) {
			const middle = Math.floor((left + right) / 2);
			const entry = this.entries[middle];
			if (!entry) break;
			if (entry.address <= address) {
				match = entry;
				left = middle + 1;
			} else right = middle - 1;
		}
		return match ? { ...match } : null;
	}
	getAddressesForLine(lineIndex) {
		return this.getAddressesForLocation(lineIndex);
	}
	getAddressesForLocation(lineIndex, file) {
		return this.getAddressesMatching(lineIndex, (candidate) => file === void 0 || candidate === file);
	}
	getAddressesMatching(lineIndex, matchesFile) {
		const addresses = [];
		const seen = /* @__PURE__ */ new Set();
		for (const entry of this.entries) {
			if (entry.lineIndex !== lineIndex || !matchesFile(entry.file)) continue;
			const key = entry.address.toString();
			if (seen.has(key)) continue;
			seen.add(key);
			addresses.push(entry.address);
		}
		return addresses;
	}
	getAddresses() {
		const addresses = [];
		let previous;
		for (const entry of this.entries) {
			if (entry.address === previous) continue;
			addresses.push(entry.address);
			previous = entry.address;
		}
		return addresses;
	}
};
function parseSourceMap(bytes) {
	const section = findElfSection(bytes, ".debug_line");
	if (!section) return null;
	const entries = parseDebugLine(bytes.subarray(section.offset, section.offset + section.size));
	return entries.length ? new SourceMap(entries) : null;
}
function findElfSection(bytes, name) {
	if (bytes.length < 64) return null;
	if (bytes[0] !== 127 || bytes[1] !== 69 || bytes[2] !== 76 || bytes[3] !== 70) return null;
	if (bytes[4] !== 2 || bytes[5] !== 1) return null;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const sectionHeaderOffset = readU64Number(view, 40);
	const sectionHeaderEntrySize = view.getUint16(58, true);
	const sectionHeaderCount = view.getUint16(60, true);
	const sectionNameTableIndex = view.getUint16(62, true);
	if (sectionHeaderEntrySize <= 0 || sectionHeaderCount <= 0) return null;
	if (sectionNameTableIndex >= sectionHeaderCount) return null;
	const sectionNameHeader = sectionHeaderOffset + sectionNameTableIndex * sectionHeaderEntrySize;
	const sectionNameOffset = readU64Number(view, sectionNameHeader + 24);
	const sectionNameSize = readU64Number(view, sectionNameHeader + 32);
	const sectionNames = bytes.subarray(sectionNameOffset, sectionNameOffset + sectionNameSize);
	for (let index = 0; index < sectionHeaderCount; index += 1) {
		const header = sectionHeaderOffset + index * sectionHeaderEntrySize;
		if (header + 64 > bytes.length) return null;
		if (readNullTerminatedString(sectionNames, view.getUint32(header, true), sectionNames.length)[0] !== name) continue;
		const offset = readU64Number(view, header + 24);
		const size = readU64Number(view, header + 32);
		if (offset + size > bytes.length) return null;
		return {
			offset,
			size
		};
	}
	return null;
}
function parseDebugLine(bytes) {
	const entries = [];
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let offset = 0;
	while (offset + 10 <= bytes.length) {
		const unitLength = view.getUint32(offset, true);
		offset += 4;
		if (unitLength === 0 || unitLength === 4294967295) break;
		const unitEnd = offset + unitLength;
		if (unitEnd > bytes.length) break;
		const version = view.getUint16(offset, true);
		offset += 2;
		if (version < 2 || version > 4) {
			offset = unitEnd;
			continue;
		}
		const headerLength = view.getUint32(offset, true);
		offset += 4;
		const headerEnd = offset + headerLength;
		if (headerEnd > unitEnd || offset + 5 > headerEnd) {
			offset = unitEnd;
			continue;
		}
		const minimumInstructionLength = bytes[offset++] ?? 1;
		const maximumOperationsPerInstruction = version >= 4 ? bytes[offset++] ?? 1 : 1;
		const defaultIsStatement = (bytes[offset++] ?? 0) !== 0;
		const lineBase = view.getInt8(offset++);
		const lineRange = bytes[offset++] ?? 1;
		const opcodeBase = bytes[offset++] ?? 1;
		const standardOpcodeLengths = bytes.subarray(offset, offset + Math.max(0, opcodeBase - 1));
		offset += standardOpcodeLengths.length;
		const includeDirectories = [""];
		while (offset < headerEnd) {
			const [directory, nextOffset] = readNullTerminatedString(bytes, offset, headerEnd);
			offset = nextOffset;
			if (!directory) break;
			includeDirectories.push(directory);
		}
		const files = [{ name: "" }];
		while (offset < headerEnd) {
			const [fileName, nextOffset] = readNullTerminatedString(bytes, offset, headerEnd);
			offset = nextOffset;
			if (!fileName) break;
			const directoryIndex = readUleb128(bytes, offset, headerEnd);
			offset = directoryIndex.offset;
			offset = readUleb128(bytes, offset, headerEnd).offset;
			offset = readUleb128(bytes, offset, headerEnd).offset;
			files.push({
				name: fileName,
				directory: includeDirectories[Number(directoryIndex.value)]
			});
		}
		offset = headerEnd;
		let address = 0n;
		let operationIndex = 0;
		let file = 1;
		let line = 1;
		let isStatement = defaultIsStatement;
		const resetState = () => {
			address = 0n;
			operationIndex = 0;
			file = 1;
			line = 1;
			isStatement = defaultIsStatement;
		};
		const addRow = () => {
			const sourceFile = files[file];
			entries.push({
				address,
				lineIndex: Math.max(0, line - 1),
				file: dwarfSourcePath(sourceFile)
			});
		};
		const advanceAddress = (operationAdvance) => {
			const maxOps = Math.max(1, maximumOperationsPerInstruction);
			const totalOperations = operationIndex + operationAdvance;
			address += BigInt(Math.floor(totalOperations / maxOps) * minimumInstructionLength);
			operationIndex = totalOperations % maxOps;
		};
		while (offset < unitEnd) {
			const opcode = bytes[offset++] ?? 0;
			if (opcode === 0) {
				const length = readUleb128(bytes, offset, unitEnd);
				offset = length.offset;
				const extendedEnd = offset + Number(length.value);
				if (extendedEnd > unitEnd || offset >= extendedEnd) {
					offset = unitEnd;
					break;
				}
				const subOpcode = bytes[offset++] ?? 0;
				if (subOpcode === 1) resetState();
				else if (subOpcode === 2) {
					const remaining = extendedEnd - offset;
					if (remaining >= 8) address = view.getBigUint64(offset, true);
					else if (remaining >= 4) address = BigInt(view.getUint32(offset, true));
					operationIndex = 0;
				}
				offset = extendedEnd;
				continue;
			}
			if (opcode < opcodeBase) {
				switch (opcode) {
					case 1:
						addRow();
						break;
					case 2: {
						const value = readUleb128(bytes, offset, unitEnd);
						offset = value.offset;
						advanceAddress(Number(value.value));
						break;
					}
					case 3: {
						const value = readSleb128(bytes, offset, unitEnd);
						offset = value.offset;
						line += Number(value.value);
						break;
					}
					case 4: {
						const value = readUleb128(bytes, offset, unitEnd);
						offset = value.offset;
						file = Number(value.value);
						break;
					}
					case 5: {
						const value = readUleb128(bytes, offset, unitEnd);
						offset = value.offset;
						Number(value.value);
						break;
					}
					case 6:
						isStatement = !isStatement;
						break;
					case 7: break;
					case 8: {
						const adjustedOpcode = 255 - opcodeBase;
						advanceAddress(Math.floor(adjustedOpcode / lineRange));
						break;
					}
					case 9:
						address += BigInt(view.getUint16(offset, true));
						operationIndex = 0;
						offset += 2;
						break;
					default: {
						const operandCount = standardOpcodeLengths[opcode - 1] ?? 0;
						for (let operand = 0; operand < operandCount; operand += 1) offset = readUleb128(bytes, offset, unitEnd).offset;
						break;
					}
				}
				continue;
			}
			const adjustedOpcode = opcode - opcodeBase;
			advanceAddress(Math.floor(adjustedOpcode / lineRange));
			line += lineBase + adjustedOpcode % lineRange;
			addRow();
		}
		offset = unitEnd;
	}
	return entries;
}
function dwarfSourcePath(sourceFile) {
	if (!sourceFile?.name) return void 0;
	if (!sourceFile.directory || sourceFile.name.startsWith("/")) return sourceFile.name;
	return `${sourceFile.directory.replace(/\/$/, "")}/${sourceFile.name}`;
}
function readU64Number(view, offset) {
	const value = view.getBigUint64(offset, true);
	if (value > BigInt(Number.MAX_SAFE_INTEGER)) return Number.MAX_SAFE_INTEGER;
	return Number(value);
}
function readNullTerminatedString(bytes, offset, limit) {
	let end = offset;
	while (end < limit && bytes[end] !== 0) end += 1;
	return [new TextDecoder().decode(bytes.subarray(offset, end)), Math.min(end + 1, limit)];
}
function readUleb128(bytes, offset, limit) {
	let result = 0n;
	let shift = 0n;
	while (offset < limit) {
		const byte = BigInt(bytes[offset++] ?? 0);
		result |= (byte & 127n) << shift;
		if ((byte & 128n) === 0n) break;
		shift += 7n;
	}
	return {
		value: result,
		offset
	};
}
function readSleb128(bytes, offset, limit) {
	let result = 0n;
	let shift = 0n;
	let byte = 0n;
	while (offset < limit) {
		byte = BigInt(bytes[offset++] ?? 0);
		result |= (byte & 127n) << shift;
		shift += 7n;
		if ((byte & 128n) === 0n) break;
	}
	if (shift < 64n && (byte & 64n) !== 0n) result |= -(1n << shift);
	return {
		value: result,
		offset
	};
}
function compareBigInt(left, right) {
	if (left < right) return -1;
	if (left > right) return 1;
	return 0;
}
//#endregion
//#region src/elf-symbols.ts
/**
* The entry symbol `ld` looks for when no `-e` is given. A program without it
* still links: `ld` warns, defaults the entry address to the start of the text
* segment, and the program runs from whatever happens to be there.
*/
const DEFAULT_ENTRY_SYMBOL = "_start";
const SYMBOL_ENTRY_SIZE = 24;
const SHN_UNDEF = 0;
const STB_LOCAL = 0;
/**
* Names every symbol an object file defines and exports, which is what decides
* whether the linker can find an entry point. A symbol that is merely referenced
* (`st_shndx` of SHN_UNDEF) is not defined here, and a local one - a label
* without a matching `global` directive - is invisible to the linker.
*/
function readDefinedGlobalSymbols(objectBytes) {
	const symbolTable = findElfSection(objectBytes, ".symtab");
	const stringTable = findElfSection(objectBytes, ".strtab");
	if (!symbolTable || !stringTable) return [];
	const view = new DataView(objectBytes.buffer, objectBytes.byteOffset, objectBytes.byteLength);
	const strings = objectBytes.subarray(stringTable.offset, stringTable.offset + stringTable.size);
	const names = [];
	for (let offset = 0; offset + SYMBOL_ENTRY_SIZE <= symbolTable.size; offset += SYMBOL_ENTRY_SIZE) {
		const entry = symbolTable.offset + offset;
		const nameOffset = view.getUint32(entry, true);
		const binding = view.getUint8(entry + 4) >> 4;
		const sectionIndex = view.getUint16(entry + 6, true);
		if (binding === STB_LOCAL || sectionIndex === SHN_UNDEF) continue;
		if (nameOffset >= strings.length) continue;
		const [name] = readNullTerminatedString(strings, nameOffset, strings.length);
		if (name) names.push(name);
	}
	return names;
}
/**
* `SHN_LORESERVE`: an `st_shndx` from here up names no section of the file but something special
* (absolute, common, processor- or OS-specific), except {@link SHN_XINDEX}.
*/
const SHN_LORESERVE = 65280;
/** `st_shndx` saying the real index is in the `SHT_SYMTAB_SHNDX` section. */
const SHN_XINDEX = 65535;
/** `sh_flags` bits. */
const ELF_SECTION_FLAGS = {
	write: 1n,
	alloc: 2n,
	execute: 4n
};
const ELF_HEADER_SIZE = 64;
const SECTION_HEADER_SIZE = 64;
const SHT_SYMTAB = 2;
const SHT_SYMTAB_SHNDX = 18;
const BINDINGS = {
	0: "local",
	1: "global",
	2: "weak",
	10: "unique"
};
const TYPES = {
	0: "notype",
	1: "object",
	2: "function",
	3: "section",
	4: "file",
	5: "common",
	6: "tls",
	10: "ifunc"
};
const VISIBILITIES = [
	"default",
	"internal",
	"hidden",
	"protected"
];
/**
* Every symbol of a little-endian ELF64 file - local, global, weak, common and undefined alike,
* with its name, value, size, binding, type, visibility and section - and the section headers, so
* that a symbol's section name and bytes can be found. Unlike {@link readDefinedGlobalSymbols},
* which answers a narrow question and ignores what it cannot read, this throws for a file that is
* not ELF64 or whose tables do not fit in it: a reader that silently returned nothing would make
* every comparison built on it pass.
*/
function readElfSymbolTable(bytes) {
	const magic = bytes[0] === 127 && bytes[1] === 69 && bytes[2] === 76 && bytes[3] === 70;
	if (bytes.length < ELF_HEADER_SIZE || !magic) throw new Error("Not an ELF file");
	if (bytes[4] !== 2 || bytes[5] !== 1) throw new Error("Not a little-endian ELF64 file");
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const fileType = view.getUint16(16, true);
	const entry = view.getBigUint64(24, true);
	const tableOffset = fileNumber(view.getBigUint64(40, true), "the section header table offset");
	const headerSize = view.getUint16(58, true);
	let count = view.getUint16(60, true);
	let namesIndex = view.getUint16(62, true);
	if (tableOffset === 0) return {
		fileType,
		entry,
		sections: [],
		symbols: []
	};
	if (headerSize !== SECTION_HEADER_SIZE) throw new Error(`Unexpected section header size ${headerSize}`);
	requireRange(bytes, tableOffset, SECTION_HEADER_SIZE, "The section header table");
	if (count === 0) count = fileNumber(view.getBigUint64(tableOffset + 32, true), "the section count");
	if (namesIndex === SHN_XINDEX) namesIndex = view.getUint32(tableOffset + 40, true);
	requireRange(bytes, tableOffset, count * SECTION_HEADER_SIZE, "The section header table");
	const raw = Array.from({ length: count }, (_, index) => {
		const header = tableOffset + index * SECTION_HEADER_SIZE;
		return {
			index,
			nameOffset: view.getUint32(header, true),
			type: view.getUint32(header + 4, true),
			flags: view.getBigUint64(header + 8, true),
			address: view.getBigUint64(header + 16, true),
			offset: fileNumber(view.getBigUint64(header + 24, true), "a section offset"),
			size: fileNumber(view.getBigUint64(header + 32, true), "a section size"),
			link: view.getUint32(header + 40, true),
			info: view.getUint32(header + 44, true),
			addressAlignment: view.getBigUint64(header + 48, true),
			entrySize: fileNumber(view.getBigUint64(header + 56, true), "a section entry size")
		};
	});
	const names = namesIndex === 0 ? null : raw[namesIndex];
	if (names === void 0) throw new Error(`The section name table ${namesIndex} does not exist`);
	const sectionNames = names ? sectionContents(bytes, names, "The section name table") : null;
	const sections = raw.map(({ nameOffset, ...header }) => ({
		...header,
		name: sectionNames && header.index !== 0 ? readName(sectionNames, nameOffset, "section") : ""
	}));
	const table = sections.find((section) => section.type === SHT_SYMTAB);
	if (!table) return {
		fileType,
		entry,
		sections,
		symbols: []
	};
	if (table.entrySize !== SYMBOL_ENTRY_SIZE) throw new Error(`Unexpected symbol entry size ${table.entrySize}`);
	if (table.size % SYMBOL_ENTRY_SIZE !== 0) throw new Error(`The symbol table's ${table.size} bytes are not a whole number of ${SYMBOL_ENTRY_SIZE}-byte entries`);
	const strings = sections[table.link];
	if (!strings) throw new Error(`The symbol table names string table ${table.link}, which does not exist`);
	const symbolNames = sectionContents(bytes, strings, "The symbol name table");
	const extended = sections.find((section) => section.type === SHT_SYMTAB_SHNDX && section.link === table.index);
	const extendedBytes = extended ? sectionContents(bytes, extended, "The extended section index table") : null;
	const extendedIndexes = extendedBytes ? new DataView(extendedBytes.buffer, extendedBytes.byteOffset, extendedBytes.byteLength) : null;
	const symbolBytes = sectionContents(bytes, table, "The symbol table");
	const symbolView = new DataView(symbolBytes.buffer, symbolBytes.byteOffset, symbolBytes.byteLength);
	const symbols = [];
	for (let index = 0; (index + 1) * SYMBOL_ENTRY_SIZE <= symbolBytes.length; index += 1) {
		const entryOffset = index * SYMBOL_ENTRY_SIZE;
		const info = symbolView.getUint8(entryOffset + 4);
		const name = readName(symbolNames, symbolView.getUint32(entryOffset, true), "symbol");
		const written = symbolView.getUint16(entryOffset + 6, true);
		let sectionIndex = written;
		if (written === SHN_XINDEX) {
			if (!extendedIndexes) throw new Error(`Symbol ${index} (${name}) has an extended section index, but the file has no SHT_SYMTAB_SHNDX section for its symbol table`);
			if ((index + 1) * 4 > extendedIndexes.byteLength) throw new Error(`Symbol ${index} (${name}) lies past the end of the extended section index table`);
			sectionIndex = extendedIndexes.getUint32(index * 4, true);
		}
		const section = written === 0 || written >= SHN_LORESERVE && written !== SHN_XINDEX ? null : sections[sectionIndex];
		if (section === void 0) throw new Error(`Symbol ${index} (${name}) names section ${sectionIndex}, which does not exist`);
		symbols.push({
			index,
			name,
			value: symbolView.getBigUint64(entryOffset + 8, true),
			size: symbolView.getBigUint64(entryOffset + 16, true),
			binding: BINDINGS[info >> 4] ?? "other",
			type: TYPES[info & 15] ?? "other",
			visibility: VISIBILITIES[symbolView.getUint8(entryOffset + 5) & 3],
			sectionIndex,
			section
		});
	}
	return {
		fileType,
		entry,
		sections,
		symbols
	};
}
function sectionContents(bytes, section, what) {
	requireRange(bytes, section.offset, section.size, what);
	return bytes.subarray(section.offset, section.offset + section.size);
}
function requireRange(bytes, offset, size, what) {
	if (offset + size > bytes.length) throw new Error(`${what} runs past the end of the file`);
}
function fileNumber(value, what) {
	if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`Unreadable ELF file: ${what} is ${value}`);
	return Number(value);
}
function readName(strings, offset, what) {
	if (offset >= strings.length) {
		if (offset === 0) return "";
		throw new Error(`A ${what} name at ${offset} lies outside its string table`);
	}
	return readNullTerminatedString(strings, offset, strings.length)[0];
}
/**
* The symbol a misspelling was probably meant to be, or null when nothing in the
* object looks close enough to say. Deliberately strict: naming the wrong symbol
* is worse than naming none, so this only answers for a small edit distance on a
* name of a similar length.
*/
function findNearestSymbol(target, candidates) {
	let best = null;
	let bestDistance = Number.POSITIVE_INFINITY;
	for (const candidate of candidates) {
		if (candidate === target) return null;
		if (Math.abs(candidate.length - target.length) > 2) continue;
		const distance = editDistance(candidate, target);
		if (distance < bestDistance) {
			bestDistance = distance;
			best = candidate;
		}
	}
	const allowed = target.length <= 4 ? 1 : 2;
	return bestDistance <= allowed ? best : null;
}
function editDistance(left, right) {
	let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
	for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
		const current = [leftIndex];
		for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
			const substitution = previous[rightIndex - 1] + (left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1);
			current.push(Math.min(substitution, previous[rightIndex] + 1, current[rightIndex - 1] + 1));
		}
		previous = current;
	}
	return previous[right.length];
}
//#endregion
//#region src/memory-layout.ts
function readMemoryLayout(elf, units, project) {
	const table = readElfSymbolTable(elf);
	const sections = table.sections.filter((section) => section.size && section.flags & ELF_SECTION_FLAGS.alloc && section.name !== ".eh_frame" && section.name !== ".eh_frame_hdr" && !section.name.startsWith(".note") && !section.name.startsWith(".got"));
	const result = {
		sections: sections.map((section) => section.name),
		items: [],
		symbols: []
	};
	const index = new Map(sections.map((section, i) => [section.index, i]));
	for (const [i, section] of sections.entries()) result.items.push(section.address, BigInt(section.size), section.flags & ELF_SECTION_FLAGS.execute ? 0n : section.type === 8 ? 2n : 1n, BigInt(i), section.addressAlignment);
	const owners = /* @__PURE__ */ new Map();
	for (const unit of units) for (const symbol of readElfSymbolTable(unit.object).symbols) if (symbol.binding !== "local" && symbol.sectionIndex !== 0 && symbol.name) owners.set(symbol.name, unit.path);
	let file;
	const sourceNames = /* @__PURE__ */ new Map();
	const namesInUnit = (owner) => {
		const cached = sourceNames.get(owner);
		if (cached) return cached;
		const names = /* @__PURE__ */ new Map();
		const visited = /* @__PURE__ */ new Set();
		const directory = owner.includes("/") ? owner.slice(0, owner.lastIndexOf("/") + 1) : "";
		const visit = (path) => {
			if (visited.has(path)) return;
			visited.add(path);
			const text = project?.files[path] ?? project?.startUnits?.[path] ?? project?.library?.[path];
			if (typeof text !== "string") return;
			for (const match of text.matchAll(/^\s*([\w.$?@~#]+):/gm)) names.set(match[1], {
				name: match[1],
				file: path
			});
			for (const match of text.matchAll(/^\s*; compiler-symbol (\S+) (\S+)$/gm)) names.set(match[1], {
				name: match[2],
				file: path
			});
			for (const match of text.matchAll(/^\s*%include\s+"([^"\n]+)"/gm)) {
				const parts = [];
				for (const part of (directory + match[1]).split("/")) if (part === "..") parts.pop();
				else if (part && part !== ".") parts.push(part);
				visit(parts.join("/"));
			}
		};
		visit(owner);
		sourceNames.set(owner, names);
		return names;
	};
	for (const symbol of table.symbols) {
		if (symbol.type === "file") {
			file = symbol.name === "/assembly.s" ? project?.entry : symbol.name.replace(`${X86_PROJECT_ROOT}/`, "");
			continue;
		}
		if (!symbol.name || symbol.type === "section" || !symbol.section || symbol.section.flags & ELF_SECTION_FLAGS.execute) continue;
		const section = index.get(symbol.sectionIndex);
		if (section === void 0) continue;
		const owner = symbol.binding === "local" ? file : owners.get(symbol.name);
		const source = owner ? namesInUnit(owner).get(symbol.name) : void 0;
		result.symbols.push({
			name: source?.name ?? symbol.name,
			address: symbol.value,
			section,
			fromLibrary: !!project && (!owner || !Object.hasOwn(project.files, owner)),
			file: source?.file ?? owner
		});
	}
	return result;
}
//#endregion
//#region src/wasm/blinkenlib.wasm?init
function __wasm_init(imports) {
	return loadWasmModule(false, null, "AGFzbQEAAAABoQVZYAR/fn5+AGABfwF/YAN/fn4BfmADf39/AX9gAX8AYAJ/fwBgAn9/AX9gAABgAAF/YAN/f38AYAR/f39/AX9gA39+fgF/YAJ/fgF/YAJ/fgBgBn9/f39/fwF/YAJ+fwF+YAABfmAEf39/fwBgA39+fwBgBX9/f39/AX9gBX9/f39/AGADf35/AX9gBH9/f34Bf2AGf39/f39/AGABfwF+YAN/fn8BfmABfAF8YAV/f39+fwF/YAJ/fgF+YAJ+fwF/YAN+f34AYAR/fn5/AGAEf35+fwF/YAR/fn9/AX9gBH9/fn8BfmAEf39+fgBgCH9/f39/f39/AGABfwF8YAZ/f39/f34Bf2ABfgF/YAN/f34Bf2ACfn8AYAd/f39/f39/AX9gBH9+f38AYAV/f39/fgF/YAN/f34BfmAEf35/fgF/YAN/fn4AYAV/f35/fwF/YAV/f35+fwF/YAN8fH8BfGABfAF/YAJ8fwF8YAV/f39/fwF8YAV/f39+fgBgAAF8YAl/f39/f39/f38Bf2AHf39/f35/fwF/YAJ/fwF+YAR/fn5+AX5gA39/fwF+YAZ/fn5+fn8Bf2AIf39/f35/fn8BfmACf3wAYAR/fn5+AX9gBX9+f35/AX9gBH9/fn4Bf2AGf35/f39/AX9gBX9+f39/AX9gBH5/f38AYAV/fn9+fgF/YAJ+fgF/YAV/fn5/fgF/YAd/fn5+f35/AX5gB39+fn9/f38AYAZ/fn5+f38AYAN/f34AYAV/f35/fgF+YAZ/f35/fn8BfmAFf39+fn4Bf2AHf39+fn5/fwF/YAV/fn5/fwBgB39+f35/f38Bf2ACfn4AYAJ8fAF8YAJ8fwF/YAd/f39/f39/AGAHf3x/f39/fwF/YAZ/fn5+fn8AAoAVaANlbnYZX2VtYmluZF9yZWdpc3Rlcl9mdW5jdGlvbgAkA2VudhFfZW12YWxfbmV3X29iamVjdAAIA2VudhJfZW12YWxfbmV3X2NzdHJpbmcAAQNlbnYTX2VtdmFsX3NldF9wcm9wZXJ0eQAJA2Vudg1fZW12YWxfZGVjcmVmAAQDZW52EV9lbXZhbF9nZXRfZ2xvYmFsAAEDZW52FV9lbXZhbF9jcmVhdGVfaW52b2tlcgADA2Vudg1fZW12YWxfaW52b2tlADUDZW52Fl9lbXZhbF9ydW5fZGVzdHJ1Y3RvcnMABANlbnYTX2VtdmFsX2dldF9wcm9wZXJ0eQAGA2VudhBfZW12YWxfbmV3X2FycmF5AAgDZW52DV9lbXZhbF9pbmNyZWYABANlbnYVX2VtYmluZF9yZWdpc3Rlcl92b2lkAAUDZW52FV9lbWJpbmRfcmVnaXN0ZXJfYm9vbAARA2VudhhfZW1iaW5kX3JlZ2lzdGVyX2ludGVnZXIAFANlbnYXX2VtYmluZF9yZWdpc3Rlcl9iaWdpbnQANgNlbnYWX2VtYmluZF9yZWdpc3Rlcl9mbG9hdAAJA2VudhtfZW1iaW5kX3JlZ2lzdGVyX3N0ZF9zdHJpbmcABQNlbnYcX2VtYmluZF9yZWdpc3Rlcl9zdGRfd3N0cmluZwAJA2VudhZfZW1iaW5kX3JlZ2lzdGVyX2VtdmFsAAQDZW52HF9lbWJpbmRfcmVnaXN0ZXJfbWVtb3J5X3ZpZXcACQNlbnYQSG9zdE1pbGxpc2Vjb25kcwAlA2VudgRleGl0AAQDZW52EmVtc2NyaXB0ZW5fZ2V0X25vdwA3A2Vudg1Ib3N0U3Bhd25DYWxsADgDZW52Ckhvc3RSYW5kb20ABgNlbnYQZW1zY3JpcHRlbl9zbGVlcAAEA2VudhVOZXh0QnJvd3NlckRlc2NyaXB0b3IACANlbnYaTm90aWZ5VW5pbXBsZW1lbnRlZFN5c2NhbGwABANlbnYTSXNQcm9qZWN0RGVzY3JpcHRvcgABA2VudhRIb3N0UHJvamVjdEZjbnRsTG9jawADA2VudhBIb3N0UHJvamVjdEZsb2NrAAMDZW52EU5vdGlmeUhvc3RUZXJtaW9zABcDZW52EU5vdGlmeUhvc3RXaW5zaXplAAUDZW52Ek5vdGlmeUhvc3RVbml4U29jawAkFndhc2lfc25hcHNob3RfcHJldmlldzEJcHJvY19leGl0AAQDZW52CV9hYm9ydF9qcwAHA2Vudg9fX3N5c2NhbGxfY2hkaXIAARZ3YXNpX3NuYXBzaG90X3ByZXZpZXcxDmNsb2NrX3RpbWVfZ2V0ABUWd2FzaV9zbmFwc2hvdF9wcmV2aWV3MQhmZF9jbG9zZQABA2Vudg1fX3N5c2NhbGxfZHVwAAEDZW52Dl9fc3lzY2FsbF9kdXAzAAMDZW52E19fc3lzY2FsbF9mYWNjZXNzYXQACgNlbnYQX19zeXNjYWxsX2ZjaGRpcgABA2VudhBfX3N5c2NhbGxfZmNobW9kAAYDZW52D19fc3lzY2FsbF9jaG1vZAAGA2VudhNfX3N5c2NhbGxfZmNobW9kYXQyAAoDZW52EF9fc3lzY2FsbF9vcGVuYXQACgNlbnYSX19zeXNjYWxsX2ZjaG93bjMyAAMDZW52El9fc3lzY2FsbF9mY2hvd25hdAATA2VudhFfX3N5c2NhbGxfZmNudGw2NAADA2VudhNfX3N5c2NhbGxfZmRhdGFzeW5jAAEDZW52EV9fc3lzY2FsbF9mc3RhdDY0AAYDZW52EF9fc3lzY2FsbF9zdGF0NjQABgNlbnYUX19zeXNjYWxsX25ld2ZzdGF0YXQACgNlbnYRX19zeXNjYWxsX2xzdGF0NjQABhZ3YXNpX3NuYXBzaG90X3ByZXZpZXcxB2ZkX3N5bmMAAQNlbnYVX19zeXNjYWxsX2Z0cnVuY2F0ZTY0AAwDZW52EF9fc3lzY2FsbF9nZXRjd2QABgNlbnYTX19zeXNjYWxsX2dldGVnaWQzMgAIA2VudhNfX3N5c2NhbGxfZ2V0ZXVpZDMyAAgDZW52El9fc3lzY2FsbF9nZXRnaWQzMgAIA2VudhJfX3N5c2NhbGxfZ2V0dWlkMzIACANlbnYPX19zeXNjYWxsX2lvY3RsAAMDZW52EF9fc3lzY2FsbF9saW5rYXQAExZ3YXNpX3NuYXBzaG90X3ByZXZpZXcxB2ZkX3NlZWsAIQNlbnYRX19zeXNjYWxsX21rZGlyYXQAAwNlbnYJX3R6c2V0X2pzABEDZW52DV9sb2NhbHRpbWVfanMAHQNlbnYKX211bm1hcF9qcwAmA2VudglfbXN5bmNfanMAJgNlbnYIX21tYXBfanMAOQNlbnYaX19zeXNjYWxsX3BvbGxfbm9uYmxvY2tpbmcABgNlbnYOX19zeXNjYWxsX3BvbGwAAxZ3YXNpX3NuYXBzaG90X3ByZXZpZXcxCGZkX3ByZWFkABsWd2FzaV9zbmFwc2hvdF9wcmV2aWV3MQlmZF9wd3JpdGUAGwNlbnYjX2Vtc2NyaXB0ZW5fcnVudGltZV9rZWVwYWxpdmVfY2xlYXIABwNlbnYRX19jYWxsX3NpZ2hhbmRsZXIABRZ3YXNpX3NuYXBzaG90X3ByZXZpZXcxB2ZkX3JlYWQACgNlbnYUX19zeXNjYWxsX2dldGRlbnRzNjQAAwNlbnYUX19zeXNjYWxsX3JlYWRsaW5rYXQACgNlbnYSX19zeXNjYWxsX3JlbmFtZWF0AAoDZW52El9fc3lzY2FsbF9zdGF0ZnM2NAADA2VudhNfX3N5c2NhbGxfZnN0YXRmczY0AAMWd2FzaV9zbmFwc2hvdF9wcmV2aWV3MQhmZF93cml0ZQAKA2VudhNfX3N5c2NhbGxfc3ltbGlua2F0AAMDZW52F2Vtc2NyaXB0ZW5fZ2V0X2hlYXBfbWF4AAgDZW52D19fc3lzY2FsbF91bWFzawABA2VudhJfX3N5c2NhbGxfdW5saW5rYXQAAwNlbnYTX19zeXNjYWxsX3V0aW1lbnNhdAAKFndhc2lfc25hcHNob3RfcHJldmlldzENZmRfZmRzdGF0X2dldAAGA2VudhZlbXNjcmlwdGVuX3Jlc2l6ZV9oZWFwAAEDZW52EV9fc3lzY2FsbF9hY2NlcHQ0AA4DZW52Dl9fc3lzY2FsbF9iaW5kAA4DZW52EV9fc3lzY2FsbF9jb25uZWN0AA4DZW52FV9fc3lzY2FsbF9nZXRwZWVybmFtZQAOA2VudhVfX3N5c2NhbGxfZ2V0c29ja25hbWUADgNlbnYUX19zeXNjYWxsX2dldHNvY2tvcHQADgNlbnYQX19zeXNjYWxsX2xpc3RlbgAOA2VudhFfX3N5c2NhbGxfcmVjdm1zZwAOA2VudhFfX3N5c2NhbGxfc2VuZG1zZwAOA2VudhRfX3N5c2NhbGxfc2V0c29ja29wdAAOA2VudhJfX3N5c2NhbGxfc2h1dGRvd24ADgNlbnYQX19zeXNjYWxsX3NvY2tldAAOA6AInggHEBAEBwcJBAcEBwcEBwcHBwUHBwcYDBAQEBAICAgBBBAHBwUBHR0ICAgIJwYBBwc6GCgMBQQEAQQEBgEVEhUSEikEBAQMDREJAwYEBBgFBAQJBgEDBgYBBwQJCQYFCQkJCQkJCQcFBwQEGBw7AhwcBCcHCQ0NDx4eHg8eDwYBBQcHBwgEBwEIEAEEBBcICAgBCAgGAQYFBQU8AwMHBAEFBgUNBAkHCAgQEAQIAQEECQgECAgICAgICAgICAgICAgICAEBAQEGBgUEGwEDAwMGAwMKBgQBDRwMDQcIAQQGBgUBAwMDBAoDCQoBBT0GAQoUKgMFBQUNBgMBBw4+EyIJFBEAAAICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAAAAAAAAAAAAAAArAAAAPyUAAA0NBA0NEgQNBAAAAAAfAAAAAB8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAPDw8PAA8PDw8AAAAALBISK0AMEhUtBBwMDAwgQSNCLi4EIUMhREUGRhUMFQwMDAQVAQEBCwUEGEdIDElKSw0LAgsgIwILCwsLCwsLIAsLCwsLCwsLCwsLCwsLCwBMCwYEAQkDBQkFAAAAAB8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABQAAAAAAAAAFAAUABQAFAAUABQAFAAUABQAFAAUABQAFAAUABQAFAAUABQAFAAUABQAFAAUABQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAvABkAAAAAAAAAAAAABwASAAAAAAAAADAbGwMWFhUEBDEwAwMGBgYBBgUFAChNTk8xIiIGIyBQCglRBQFSGQYZBAcIDBAGAQMDAwMDBgYDAQMDAwQFBAQEDQQAAAAGCQkBAQQEAwoGAyoDEwoKEwoBAwMDL1MSFhYDAwMBBAMBAQEBAAAAAgICAgAAAAEBAQEBAQEBAQEBAQEBFgAAAAABAQEBAQYGAQYBAwMFBQUFAQEEBxoBAQYGAQQBAVRVMhoBBhoaMwoDAxMDBgoMAQMBMwMDERMaGQMDAwkGLAYDCgEDCgUEAxYWBRYRFAVWBQEJAwQECjQFAQYDGgoFAQMZGQYGBgUBAQEDBgEGBgEGLQMBATIGAwEDCjQTCQEJHRRXBQoDAQEGAwMBBAYGBgYDBQEFAB9YAQYGBQQFBgkEAQEEBQkHBwcHBAQDAwMJERERFBQXFwEBBAEDEwMDEwQBCAcBBAUBcACbBAUHAQGFAoCAAg0FAgAEAAQGEgN/AUGAyBMLfwFBAAt/AUEACwenDkUGbWVtb3J5AgARX193YXNtX2NhbGxfY3RvcnMAaA1fX2dldFR5cGVOYW1lAJUBIGJsaW5rZW5saWJfaW5zdHJ1Y3Rpb25zX2V4ZWN1dGVkAGkdYmxpbmtlbmxpYl9hY3RpdmVfaW5zdHJ1Y3Rpb24AahlibGlua2VubGliX3NldF9ob3N0X2Vycm9yAGscYmxpbmtlbmxpYl9hYmFuZG9uX2V4ZWN1dGlvbgBsHmJsaW5rZW5saWJfcmVjb3Zlcl9uYXRpdmVfZXhpdABtGV9faW5kaXJlY3RfZnVuY3Rpb25fdGFibGUBABpibGlua2VubGliX2NsZWFyX2V4ZWN1dGlvbgBzE2JsaW5rZW5saWJfcnVuX2Zhc3QAdQ5ibGlua2VubGliX3J1bgB2EWJsaW5rZW5saWJfc3RhcnRpAHcQYmxpbmtlbmxpYl9zdGFydAB2EGJsaW5rZW5saWJfc3RlcGkAeBRibGlua2VubGliX3J1bl9zbGljZQB5E2JsaW5rZW5saWJfY29udGludWUAehlibGlua2VubGliX3ByZWVtcHRfcmVzdW1lAHsZYmxpbmtlbmxpYl9mYWtldHR5X3Jlc3VtZQB8EWJsaW5rZW5saWJfZ2V0X3BjAH8SYmxpbmtlbmxpYl9nZXRfYnJrAIABGGJsaW5rZW5saWJfZ2V0X2Jya19zdGFydACBARhibGlua2VubGliX2dldF9zdGFja190b3AAggEUYmxpbmtlbmxpYl9nZXRfZmxhZ3MAgwEgYmxpbmtlbmxpYl9nZXRfcmVnaXN0ZXJfc25hcHNob3QAhAEbYmxpbmtlbmxpYl9nZXRfZnB1X3NuYXBzaG90AIUBF2JsaW5rZW5saWJfZ2V0X2Nsc3RydWN0AI8BGmJsaW5rZW5saWJfZ2V0X2FyZ2Nfc3RyaW5nAJABGmJsaW5rZW5saWJfZ2V0X2FyZ3Zfc3RyaW5nAJEBHmJsaW5rZW5saWJfZ2V0X3Byb2duYW1lX3N0cmluZwCSARZibGlua2VubGliX3NweV9hZGRyZXNzAJMBEF9fbWFpbl9hcmdjX2FyZ3YAlAEjYmxpbmtlbmxpYl91bml4c29ja191bnJlZ2lzdGVyX2hvc3QAnwceYmxpbmtlbmxpYl91bml4c29ja19ob3N0X2Nsb3NlAKEHFGJsaW5rZW5saWJfbWVtZmRfcHRyAKMHFWJsaW5rZW5saWJfbWVtZmRfc2l6ZQCkByFibGlua2VubGliX3VuaXhzb2NrX3JlZ2lzdGVyX2hvc3QAngcdYmxpbmtlbmxpYl91bml4c29ja19ob3N0X3NlbmQAoAcgYmxpbmtlbmxpYl91bml4c29ja19ob3N0X2Nvbm5lY3QAogcGbWFsbG9jAMwIJGJsaW5rZW5saWJfaGlzdG9yeV9tYXJrX2lycmV2ZXJzaWJsZQDpAQRmcmVlAM0IGmJsaW5rZW5saWJfaGlzdG9yeV92ZXJzaW9uAOsBG2JsaW5rZW5saWJfaGlzdG9yeV9jYXBhY2l0eQDsARhibGlua2VubGliX2hpc3RvcnlfY2xlYXIA7QEZYmxpbmtlbmxpYl9oaXN0b3J5X2J1ZGdldADuARhibGlua2VubGliX2hpc3RvcnlfY291bnQA7wEbYmxpbmtlbmxpYl9oaXN0b3J5X3JlY29yZGVkAPABGGJsaW5rZW5saWJfaGlzdG9yeV9lbnRyeQDxARtibGlua2VubGliX2hpc3RvcnlfY2FuX3VuZG8A9QEXYmxpbmtlbmxpYl9oaXN0b3J5X3VuZG8A9gEeYmxpbmtlbmxpYl9oaXN0b3J5X3N0YWNrX2RlcHRoAPcBGGJsaW5rZW5saWJfaGlzdG9yeV9mcmFtZQD4AR1ibGlua2VubGliX2hpc3RvcnlfYmVnaW5fcG9rZQD5ARtibGlua2VubGliX2hpc3RvcnlfZW5kX3Bva2UA+gEWYmxpbmtlbmxpYl93YWl0X2NhbmNlbACNAhdibGlua2VubGliX3dhaXRfcGVuZGluZwCOAhVibGlua2VubGliX3dhaXRfaW5wdXQAjwIYYmxpbmtlbmxpYl93YWl0X2RlYWRsaW5lAJACGWJsaW5rZW5saWJfdGltZXJfZGVhZGxpbmUAkQIVYmxpbmtlbmxpYl93YWl0X2Nsb2NrAJMCHGJsaW5rZW5saWJfdGVybWluYWxfZGVhZGxpbmUA5wYFaHRvbnMAhQkbZW1zY3JpcHRlbl9idWlsdGluX21lbWFsaWduANAIBW50b2hzAIUJBl9fdHJhcACECRlfZW1zY3JpcHRlbl9zdGFja19yZXN0b3JlAIEJF19lbXNjcmlwdGVuX3N0YWNrX2FsbG9jAIIJHGVtc2NyaXB0ZW5fc3RhY2tfZ2V0X2N1cnJlbnQAgwkJuAgBAEEBC5oEcZYBmAGZAZoBmwGcAZ0BnAGeAZ8BoAGhAaIBowGkAaUBpgGnAagBqQGqAasBrAGtAa4BrwGwAbEBsgGzAbQBtQGIAbYBtwG4AYkBigG5AYsBugG7AZwBnwe8Ab0BvgGhB78BowekB/kIlwHnAfsB/QGzArQCtQK2ArcCuAK3ArcCyQLKAssCzAK3ArgCtwK3AuIC7ALtAu4C7wLwAvEC8gLzAvQC9QL2AvcC+AL5AvoC+wL8Av0C/gL/AoADgQOCA4MDhAOFA4YDhwOoB6kHqgerB4gDiQOKA4sDjAONA44DjwOQA5EDkgOTA5QDlQOWA5cDmAOZA5oDmwOcA50DngOfA6ADoQOiA6MDpAOlA6YDpwOoA6kDqgOrA6wDrQOuA68D9gXqAsUFxgWTBscF6wKUBf0GqgSrBKwErQSvBLAEsQSyBLADsQPfA+AD4QPiA+MDpAamBuQD5QO8A7cGtwbmA+cD6AO9A+kDwAfBB+oD6wPsA+0D7gOvBu8D8APxA/IDwQPzA/QD9QP2A/cD+AP5A/oDuAaxBrMG+wO5BrQGtQa2BvwD/QP+A/8DrQasBoAEqgarBoEEggSDBIQEhQSGBIcEiATCA4kEigSLBIwEjQSnBo4EjwT+BpAEkQSSBJMElASVBJYElwSYBM4DmQSGBZoEzgabBJsEmgaUBpwGnQb4BfkFngafBpwEkwbUA5sG1gPXA4IG/wadBJ4EnwT+Bf8FgAaBBooGiwaMBo0GgwaFBtgD2QOEBocGhgaIBpYFlwWYBZkFyAXKBZoFmwWcBZ0FngWfBaAFoQWVBpYG/AWRBZIFkwXMBc4FogWgBI4GjwaYBpkGoQSiBKME2wPcA6QEpQS6A90D3gOmBKcEqASpBK4EswS0BL4HvweJBpIG+wX6Bf0FtQS2BJAGowWkBaUFpgXQBaAGoQanBagF0gXUBakF1gXYBdoF3AWqBasF3gWsBeAF2gOXBq0F4gWuBeQFrwXmBbAF6AWRBrEFsgWzBbQFtQW2BaIG6gXsBbcFuAXuBfAFuQW6BbsFvAXyBb0FvgW/BfQFwAXCBcMFxAW+A8wDzQO3A7YDswOyA88D0QO5A7gDtQO0A9ID0wOoBqkGrgaQBckFywXNBc8F0QXTBdUF1wXZBdsF3QXfBeEF4wXlBecF6QXrBe0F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ahDdCAkACwAZIAMkACAFEN0ICQALAAsgBRDdCCADQRBqJAAjAEEQayIDJABBtJsLKAIAIgRB/wdNBEBBtJsLIARBAWo2AgAgBEEDdCAANwPAmwsgAyAANwMAIANCADcDCCADENgBCyADQRBqJAAZIAIkACACLAATQQBIBEAgAigCEBogAigCCBDNCAsJAAsZIAIkACACQRhqEMEBCQALIAIsABNBAEgEQCACKAIQGiACKAIIEM0ICyACKAIcIgNBCU8EQAZAIAMQBBkgAiQAEOoIAAsLIAIoAhRBAWohAwwACwAL+gQBCH8jAEEgayICJAAgABABIgY2AgQCQAZAIAIQCjYCFAZAQYiOCygCACEHA0AgAiABNgIMIAEgB08EQCACQfgZEAIiATYCHAZAIAYgASACKAIUEAMMBRkgAiQAIAJBGGoQwQEJAAsACyACQYiOCygCACABSwR+QZCOCygCACABQQR0aikDAAVCAAs3AxggAkEMaiEDIAJBGGohBSMAQSBrIgEkACACQRBqKAIEIQgCQEHI3AstAABBAXEEQEHE3AsoAgAhBAwBC0ECQbCVAUEDEAYhBEHI3AtBAToAAEHE3AsgBDYCAAsgASADKAIANgIYIAFBADYCBCABIARBAEEAIAFBBGogAUEYahAH/AMiBDYCECABKAIEIgMEQAZAIAMQCBkgASQAEOoIAAsLBkACQEHA3AstAABBAXEEQEG83AsoAgAhAwwBC0ECQaiVAUEDEAYhA0HA3AtBAToAAEG83AsgAzYCAAsgASAFKQMANwMYIAFBADYCFCABIANBAEEAIAFBFGogAUEYahAH/AMiAzYCCCABKAIUIgUEQAZAIAUQCBkgASQAEOoIAAsLBkAgCCAEIAMQAxkgASQAIAFBBGoQwQEJAAsZIAEkACABQQxqEMEBCQALIANBCU8EQAZAIAMQBBkgASQAEOoIAAsLIARBCU8EQAZAIAQQBBkgASQAEOoIAAsLIAFBIGokACACKAIMQQFqIQEMAAsAGSACJAAgAkEQahDBAQkACwAZIAIkACAAEMEBCQALAAsgAUEJTwRABkAgARAEGSACJAAQ6ggACwsgAigCFCIBQQlPBEAGQCABEAQZIAIkABDqCAALCyACQSBqJAALigEBAn8jAEEQayIBJAAgABABNgIEBkAgAUGYFkHrFkGjO0HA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KAIUIAAgARshAUEAIQBBqMoCQQA6AAACQAJAIARFBEBBsMoKQQA2AgAMAQsgBEGAgAhLDQEgAyAEakEBay0AAA0BIAQEQEGwygIgAyAE/AoAAAtBACEDAkADQCADQQJ0IABBsMoCaiIGNgKwygogA0EBaiEDIAYQqgggAGpBAWoiACAETw0BIANBgQhHDQALQQAMAwsgA0ECdEEANgKwygoLAkAgAUUEQEHAigtBADYCAAwBCyABQYAgSw0BIAEgBWpBAWstAAANASABBEBBwOoKIAUgAfwKAAALQQAhA0EAIQADQAJAIANBAnQgAEHA6gpqIgQ2AsCKCyADQQFqIQMgBBCqCCAAakEBaiIAIAFPDQAgA0HAAEcNAQwDCwsgA0ECdEEANgLAigsLQQEhB0GoygJBAToAAAsgBwshABkgAiQAIAIsABtBAEgEQCACKAIYGiACKAIQEM0ICyACLAArQQBIBEAgAigCKBogAigCIBDNCAsJAAsgAiwAG0EASARAIAIoAhgaIAIoAhAQzQgLIAIsACtBAEgEQCACKAIoGiACKAIgEM0ICyACQTBqJAAgAAvQBAEKfyMAQUBqIgEkACAAEAo2AgQDQCABIAM2AhwGQAZAAkACfyABQTxqIQcgAUEwaiEIIAFBKGohCSABQSBqIQpBACEEAkACQEHkjQsoAgAiAkUNACACKAK4ASIGRQ0AIAYoAgAiAkUNAANAAkAgAkEQayIFKQMAQgBTDQAgAkEYaykDAFANACADIARGDQMgBEEBaiEECyACIAZGDQEgAigCACICDQALC0EADAELIAcgAkEIaygCADYCACAIIAJBKGspAwA3AwAgCSACQSBrKQMANwMAIAogBSkDADcDAEEBCwRABkAQASEDGAMgASADNgIYIAEoAjwiBRCqCCIDQff///8HTwRAEM0BAAsCQCADQQpNBEAgASADOgATIAFBCGohAgwBCyADQfj///8HcUEIaiIEENkIIQIgASADNgIMIAEgAjYCCCABIARBgICAgHhyNgIQCyADBEAgAiAFIAP8CgAACyACIANqQQA6AAAGQCABQRRqQbw1IAFBCGoQyQEMAhkgASQAIAEsABNBAEgEQCABKAIQGiABKAIIEM0ICwkACwALIAFBQGskAA8LIAEsABNBAEgEQCABKAIQGiABKAIIEM0ICyABQRRqQfcbIAFBMGoQwgEgAUEUakGAOSABQShqEMIBIAFBFGpB5BcgAUEgahDCASAAIAFBHGogAUEUahDMARkgASQAIAFBFGoQwQEJAAsZIAEkACAAEMEBCQALIAEoAhgiA0EJTwRABkAgAxAEGSABJAAQ6ggACwsgASgCHEEBaiEDDAALAAv4AwEGfyMAQTBrIgEkACAAEAo2AgQgAUEANgIsIAFBADYCKCABQQA2AiQGQANAIAEgAjYCIAZAAkACQCACQakBTw0AIAFBLGoiA0EARyABQShqIgRBAEdxIAJBqQFJcSABQSRqIgVBAEdxIgYEQCADIAJBA3RB5LoCaiICLwEANgIAIAQgAi0AAjYCACAFIAIoAgQ2AgALIAZFDQAGQBABIQIYBCABIAI2AhwgAUEYakGiKiABQSxqEMMBIAEoAiQiBBCqCCICQff///8HTwRAEM0BAAsCQCACQQpNBEAgASACOgAXIAFBDGohAwwBCyACQfj///8HcUEIaiIFENkIIQMgASACNgIQIAEgAzYCDCABIAVBgICAgHhyNgIUCyACBEAgAyAEIAL8CgAACyACIANqQQA6AAAGQCABQRhqQew7IAFBDGoQyQEMAhkgASQAIAEsABdBAEgEQCABKAIUGiABKAIMEM0ICwkACwALIAFBMGokAA8LIAEsABdBAEgEQCABKAIUGiABKAIMEM0ICyABQRhqQYMKIAFBKGoQwwEgACABQSBqIAFBGGoQzAEZIAEkACABQRhqEMEBCQALIAEoAhwiAkEJTwRABkAgAhAEGSABJAAQ6ggACwsgASgCIEEBaiECDAALABkgASQAIAAQwQEJAAsACwcAIAAREAALVAEBfyMAQRBrIgIkACACIAE2AgwGQCACQQhqIAARBAAZIAIkACACQQhqEMEBCQALIAIoAgwiAUEJTwRABkAgARAEGSACJAAQ6ggACwsgAkEQaiQAC9oFAQd/IwBBIGsiASQAIAAoAgQhBCABQbU1EAIiAjYCHAZAIAQgAhAJIQQZIAEkACABQRhqEMEBCQALIAEgBDYCECACQQlPBEAGQCACEAQZIAEkABDqCAALCwZAIAQgAUEMahDEASECGSABJAAgAUEMahDBAQkACyABKAIQIgRBCU8EQAZAIAQQBBkgASQAEOoIAAsLIAIEQAZAAkAgAkEATgRABkAgAhDZCCEEGAQgAgRAIARBACAC/AsACwJAQdjcCy0AAEEBcQRAQdTcCygCACEDDAELQQJBwJUBQQMQBiEDQdjcC0EBOgAAQdTcCyADNgIACyABIAQ2AhwgASACNgIYIAFBADYCFCABIANBAEEAIAFBFGogAUEYahAH/AMiAzYCECABKAIUIgVFDQEGQCAFEAgMAhkgASQAEOoIAAsACwZAEM8BGAMACwZAIAMgABDFARkgASQAIAFBDGoQwQEJAAsgA0EJTwRABkAgAxAEGSABJAAQ6ggACwsjAEEQayIGJAACQAJAAkACQCACBEBBASAGEIgCDQFB0KkPIAYpAwg3AwBByKkPIAYpAwA3AwACQCACQdipDygCACIDQdypDygCACIAa00NAEHgqQ8oAgAiBQRAIAAgBWsiAARAQeSpDygCACIHIAUgB2ogAPwKAAALQdypDyAANgIAQeCpD0EANgIAIAIgAyAAa00NAQsgAiAAQf////8Hc0sNA0HkqQ8oAgBBgAIgACACaiIFIANBAXQiAyADIAVJGyIDIANBgAJNGyIDEM8IIgVFDQRB2KkPIAM2AgBB5KkPIAU2AgALIAIEQEHkqQ8oAgAgAGogBCAC/AoAAAtB3KkPIAAgAmo2AgALIAZBEGokAAwDC0HBNUESQf3oABDbAQALQaXKAEH5AEH0MRDbAQALQaXKAEH7AEGZ+wAQ2wEACxkgASQAIAQQzQgJAAsgBBDNCAsgAUEgaiQACwcAIAARBwALCwAgASACIAARBQAL3wEBBH8jAEEQayICJAACQCABKAIAIgNB9////wdJBEACQCADQQpNBEAgAiADOgAPIAJBBGohBAwBCyADQfj///8HcSIFQQhqENkIIQQgAiAFQfj///8HazYCDCACIAM2AgggAiAENgIECyADBEAgBCABQQRqIAP8CgAACyADIARqQQA6AAAGQCACQQRqIAARAQAhAwwCGSACJAAgAiwAD0EASARAIAIoAgwaIAIoAgQQzQgLCQALAAsQzQEACyACLAAPQQBIBEAgAigCDBogAigCBBDNCAsgAkEQaiQAIAMLFQAgACgCACAAIAAsAAtBAEgbEJ4HC1oBAX8jAEEQayIDJAAgAyACNgIMBkAgASADQQhqIAARBgAhAhkgAyQAIANBCGoQwQEJAAsgAygCDCIBQQlPBEAGQCABEAQZIAMkABDqCAALCyADQRBqJAAgAgu3AwEFfyMAQSBrIgIkACABKAIEIQMgAkG1NRACIgQ2AhwGQCADIAQQCSEDGSACJAAgAkEYahDBAQkACyACIAM2AhAgBEEJTwRABkAgBBAEGSACJAAQ6ggACwsGQCADIAJBDGoQxAEhBBkgAiQAIAJBDGoQwQEJAAsgAigCECIDQQlPBEAGQCADEAQZIAIkABDqCAALCwZAAkAgBEUEQEEAIQMMAQsCQCAEQQBOBEAGQCAEENkIIQMYBCAEBEAgA0EAIAT8CwALAkBB2NwLLQAAQQFxBEBB1NwLKAIAIQUMAQtBAkHAlQFBAxAGIQVB2NwLQQE6AABB1NwLIAU2AgALIAIgAzYCHCACIAQ2AhggAkEANgIUIAIgBUEAQQAgAkEUaiACQRhqEAf8AyIFNgIQIAIoAhQiBkUNAQZAIAYQCAwCGSACJAAQ6ggACwALBkAQzwEYAwALBkAgBSABEMUBGSACJAAgAkEMahDBAQkACyAFQQlJDQAGQCAFEAQZIAIkABDqCAALCyAAIAMgBBCgByEEGSACJAAgAwRAIAMQzQgLCQALIAMEQCADEM0ICyACQSBqJAAgBAsJACABIAARAQALFQAgACgCACAAIAAsAAtBAEgbEKIHCwkAQb82ENEBAAslAQF/IAAoAgQiAEEJTwRAIwAhAQZAIAAQBBkgASQAEOoIAAsLC4ECAQJ/IwBBIGsiAyQAIAAoAgQhBCADIAEQAiIANgIQBkACQEHA3AstAABBAXEEQEG83AsoAgAhAQwBC0ECQaiVAUEDEAYhAUHA3AtBAToAAEG83AsgATYCAAsgAyACKQMANwMYIANBADYCFCADIAFBAEEAIANBFGogA0EYahAH/AMiATYCCCADKAIUIgIEQAZAIAIQCBkgAyQAEOoIAAsLBkAgBCAAIAEQAxkgAyQAIANBBGoQwQEJAAsZIAMkACADQQxqEMEBCQALIAFBCU8EQAZAIAEQBBkgAyQAEOoIAAsLIABBCU8EQAZAIAAQBBkgAyQAEOoIAAsLIANBIGokAAuBAgECfyMAQSBrIgMkACAAKAIEIQQgAyABEAIiADYCEAZAAkBByNwLLQAAQQFxBEBBxNwLKAIAIQEMAQtBAkGwlQFBAxAGIQFByNwLQQE6AABBxNwLIAE2AgALIAMgAigCADYCGCADQQA2AhQgAyABQQBBACADQRRqIANBGGoQB/wDIgE2AgggAygCFCICBEAGQCACEAgZIAMkABDqCAALCwZAIAQgACABEAMZIAMkACADQQRqEMEBCQALGSADJAAgA0EMahDBAQkACyABQQlPBEAGQCABEAQZIAMkABDqCAALCyAAQQlPBEAGQCAAEAQZIAMkABDqCAALCyADQSBqJAALmAECAn8BfCMAQRBrIgIkAEHo3AstAABBAXFFBEBBAkH8lQFBAxAGIQNB6NwLQQE6AABB5NwLIAM2AgALIAEoAgQiAUEJTwRAIAEQCwsgAiABNgIIIAJBADYCBEHk3AsoAgAgAEEAIAJBBGogAkEIahAHIQQgAigCBCIBBEAGQCABEAgZIAIkABDqCAALCyACQRBqJAAgBPwDC5IBAQJ/IwBBEGsiAiQAQfDcCy0AAEEBcUUEQEECQYSWAUEBEAYhA0Hw3AtBAToAAEHs3AsgAzYCAAsgASgCBCIBQQlPBEAgARALCyACIAE2AgggAkEANgIEQezcCygCACAAQecXIAJBBGogAkEIahAHGiACKAIEIgEEQAZAIAEQCBkgAiQAEOoIAAsLIAJBEGokAAuBAgECfyMAQSBrIgMkACAAKAIEIQQgAyABEAIiADYCEAZAAkBB+NwLLQAAQQFxBEBB9NwLKAIAIQEMAQtBAkGglgFBAxAGIQFB+NwLQQE6AABB9NwLIAE2AgALIAMgAi0AADYCGCADQQA2AhQgAyABQQBBACADQRRqIANBGGoQB/wDIgE2AgggAygCFCICBEAGQCACEAgZIAMkABDqCAALCwZAIAQgACABEAMZIAMkACADQQRqEMEBCQALGSADJAAgA0EMahDBAQkACyABQQlPBEAGQCABEAQZIAMkABDqCAALCyAAQQlPBEAGQCAAEAQZIAMkABDqCAALCyADQSBqJAAL9QIBAn8jAEEgayIDJAAgACgCBCEEAkBByNwLLQAAQQFxBEBBxNwLKAIAIQAMAQtBAkGwlQFBAxAGIQBByNwLQQE6AABBxNwLIAA2AgALIAMgASgCADYCGCADQQA2AgQgAyAAQQBBACADQQRqIANBGGoQB/wDIgA2AhAgAygCBCIBBEAGQCABEAgZIAMkABDqCAALCwZAAkBBgN0LLQAAQQFxBEBB/NwLKAIAIQEMAQtBAkGolgFBAxAGIQFBgN0LQQE6AABB/NwLIAE2AgALIAMgAi0AADYCGCADQQA2AhQgAyABQQBBACADQRRqIANBGGoQB/wDIgE2AgggAygCFCICBEAGQCACEAgZIAMkABDqCAALCwZAIAQgACABEAMZIAMkACADQQRqEMEBCQALGSADJAAgA0EMahDBAQkACyABQQlPBEAGQCABEAQZIAMkABDqCAALCyAAQQlPBEAGQCAAEAQZIAMkABDqCAALCyADQSBqJAAL0wEBAn8jAEEgayIDJAAgASgCBCEEAkBByNwLLQAAQQFxBEBBxNwLKAIAIQEMAQtBAkGwlQFBAxAGIQFByNwLQQE6AABBxNwLIAE2AgALIAMgAigCADYCGCADQQA2AhQgAyABQQBBACADQRRqIANBGGoQB/wDIgE2AhAgAygCFCICBEAGQCACEAgZIAMkABDqCAALCwZAIAQgARAJIQIZIAMkACADQQxqEMEBCQALIAAgAjYCBCABQQlPBEAGQCABEAQZIAMkABDqCAALCyADQSBqJAAL3gICBX8BfCMAQRBrIgMkACAAKAIEIQYgAyABEAIiADYCDAZAIwBBEGsiBCQAQYjdCy0AAEEBcUUEQEECQcSWAUEDEAYhAUGI3QtBAToAAEGE3QsgATYCAAsgAigCBCACLAALIgEgAUEASBtBBGoQzAgiASACKAIEIAIsAAsiBSAFQQBIIgcbIgU2AgAgBQRAIAFBBGogAigCACACIAcbIAX8CgAACyAEIAE2AgggBEEANgIEQYTdCygCAEEAQQAgBEEEaiAEQQhqEAchCCAEKAIEIQIgAyAI/AM2AgQgAgRABkAgAhAIGSAEJAAQ6ggACwsgBEEQaiQABkAgBiAAIAMoAgQQAxkgAyQAIAMQwQEJAAsZIAMkACADQQhqEMEBCQALIAMoAgQiAUEJTwRABkAgARAEGSADJAAQ6ggACwsgAEEJTwRABkAgABAEGSADJAAQ6ggACwsgA0EQaiQAC78CAgR/AXwjAEEQayIDJABBkN0LLQAAQQFxRQRAQQJB4JYBQQMQBiEEQZDdC0EBOgAAQYzdCyAENgIACyACKAIEIgJBCU8EQCACEAsLIAMgAjYCCCADQQA2AgRBjN0LKAIAIAFBACADQQRqIANBCGoQByEHIAMgAygCBCIFNgIAAkAGQCAH/AMiASgCACICQff///8HTwRAEM0BAAsgAkEKTQRAIAAgAjoACwwCCyACQfj///8HcUEIaiIGENkIIQQZIAMkACADKAIAIgMEQCMAIQAGQCADEAgZIAAkABDqCAALCwkACyAAIAI2AgQgACAENgIAIAAgBkGAgICAeHI2AgggBCEACyACBEAgACABQQRqIAL8CgAACyAAIAJqQQA6AAAgBQRABkAgBRAIGSADJAAQ6ggACwsgA0EQaiQAC40BAQJ/IwBBEGsiAyQAIAAoAgQhBCADIAEQAiIBNgIMBkAgAyACKAIAEAIiADYCBAZAIAQgASAAEAMZIAMkACADEMEBCQALGSADJAAgA0EIahDBAQkACyAAQQlPBEAGQCAAEAQZIAMkABDqCAALCyABQQlPBEAGQCABEAQZIAMkABDqCAALCyADQRBqJAALzwEBAn8jAEEgayIDJAAgACgCBCEEAkBByNwLLQAAQQFxBEBBxNwLKAIAIQAMAQtBAkGwlQFBAxAGIQBByNwLQQE6AABBxNwLIAA2AgALIAMgASgCADYCGCADQQA2AhQgAyAAQQBBACADQRRqIANBGGoQB/wDIgA2AhAgAygCFCIBBEAGQCABEAgZIAMkABDqCAALCwZAIAQgACACKAIEEAMZIAMkACADQQxqEMEBCQALIABBCU8EQAZAIAAQBBkgAyQAEOoIAAsLIANBIGokAAsJAEG/NhDQAQAL6wcBCH8jAEEgayIDJAAgACgCBCEFIANBtTUQAiICNgIMBkAgBSACEAkhBRkgAyQAIANBCGoQwQEJAAsgAyAFNgIcIAJBCU8EQAZAIAIQBBkgAyQAEOoIAAsLBkAgBSADQRhqEMQBIQkZIAMkACADQRhqEMEBCQALIAMoAhwiAkEJTwRABkAgAhAEGSADJAAQ6ggACwtBACECA0AgAyACNgIUIAIgCU8EQCADQSBqJAAPCyADQRhqIAAgA0EUahDIAQZAIANBCGogAygCHCADQRhqEMoBBkACQCADKAIIIANBCGogAywAEyICQQBIIgUbIQcgAygCDCACIAUbIgIgASgCCEH/////B3FBAWtBCiABLAALIgZBAEgiBBsiBSABKAIEIAYgBBsiBGtLBEAjAEEgayIGJAAgBkEUaiABIAIgBGogBWsgBWoQ3wgQ3AggASgCACABIAEsAAtBAEgbIQgCQCAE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QYAQcRs6AAAgBCATNwMAIARB4PkMNgIIQeD7DCEFQeD7DEGAgAFBtYsBIAQQnggaIAMgEToAuosECyAEQbAKaiQAIAdB394ANgIYIAcgBTYCFCAHIA42AhAgByACNgIMIAcgDTYCCCAHIAE2AgQgByAANgIAQbDdC0GgnAFB7IUBIAcQnggaQbDdCxCWAgsQ2gEACyEBAX8gAachAiAAQQFxRQRAIAAgAjsBAA8LIAAgAjsAAAshAQF/IAGnIQIgAEEDcUUEQCAAIAI2AgAPCyAAIAI2AAALKAAgAELAAINCAFIEQCABKQAADwsgAEIgg1AEQCABNQAADwsgATMAAAs1ACAAQsAAg0IAUgRAIAEgAjcAAA8LIABCIINQBEAgASACQv////8PgzcAAA8LIAEgAj0AAAujAQIBfwF+IABCwACDIQQgAEKAgIAGg0KAgIAGUQRAIARCAFIEQCABIAI3AAAPCyAAQiCDUARAIAEgAkL/////D4M3AAAPCyABIAI9AAAPCyAEQgBSBEAgASACNwAADwsgAEIgg1AEQCACpyEDIAFBA3FFBEAgASADNgIADwsgASADNgAADwsgAqchAyABQQFxRQRAIAEgAzsBAA8LIAEgAzsAAAtGAAJAAkACQAJAIACnQRx2QQNxQQFrDgMDAQACCyABIAI3AAAPCyABIAJC/////w+DNwAADwsgASACPAAADwsgASACPQAACzcAAkACQAJAAkAgAKdBHHZBA3FBAWsOAwMBAAILIAEpAAAPCyABNQAADwsgATEAAA8LIAEzAAALwwECAX8BfiAAQhyIQgODIQQgAEKAgIAGg0KAgIAGUQRAAkACQAJAAkAgBKdBAWsOAwMBAAILIAEgAjcAAA8LIAEgAkL/////D4M3AAAPCyABIAI8AAAPCyABIAI9AAAPCwJAAkACQAJAIASnQQFrDgMDAQACCyABIAI3AAAPCyACpyEDIAFBA3FFBEAgASADNgIADwsgASADNgAADwsgASACPAAADwsgAqchAyABQQFxRQRAIAEgAzsBAA8LIAEgAzsAAAt1AQF+IABCHIhCA4MhAgJAIABCgICABoNCgICABlEEQAJAAkACQCACp0EBaw4DBAEAAgsgASkAAA8LIAE1AAAPCyABMQAADwsCQAJAAkAgAqdBAWsOAwMBAAILIAEpAAAPCyAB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QAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkAgAEEBaw6VAQULOTo4CUkHKw5NCD5GPyEwH0wPDBlIKC1KAhQDQRMmFh0xViI7PTwVQBEABiNXCiczGiRCEiVPL1oXBCxOWx4qNDIgHBsBS0UYEFpaWlpaWlpaWlpaWlpaWlpaWlpaWlpaWlRaWlpaDVpaWlpaWlpaWlpVUFNRWilaWlpaWlpaWlpaWlpSWi41NjdDREdaWlpaWlhZWgtB7M4ADwtB29QADwtB0dAADwtB+9EADwtB79EADwtBy9YADwtB9dgADwtB3dYADwtB5NcADwtB49IADwtBqNMADwtBmtAADwtB884ADwtBtNQADwtB7swADwtB+M0ADwtB0c0ADwtB180ADwtB3dAADwtB5dAADwtBzNMADwtBuNcADwtBv9cADwtB3cwADwtB9MwADwtBxdYADwtB7tgADwtBltcADwtBh9AADwtBpdQADwtBpdcADwtBntMADwtB3dcADwtBrNQADwtBs9YADwtB0dQADwtBqM8ADwtB5MwADwtB0NEADwtBg9UADwtBmNMADwtB7NYADwtB6NEADwtBitUADwtBjM0ADwtBktEADwtByc8ADwtBvNQADwtBmdEADwtB49YADwtB/9YADwtBys4ADwtBj84ADwtB/80ADwtBptEADwtBn84ADwtBrM4ADwtB9NYADwtBvtMADwtBvNIADwtB99QADwtBjM8ADwtB89cADwtBls8ADwtB/88ADwtBztIADwtBxdIADwtBqNIADwtBjdAADwtB7s0ADwtBzNgADwtBstIADwtB6tQADwtB/MwADwtBvc8ADwtB1tcADwtB1s4ADwtB2dgADwtB49gADwtBxtcADwtBstcADwtBoc8ADwtBwc4ADwtB19AADwtBytAADwtBldkADwtB1tEADwtBndQADwtB7tIADwtBitcADwtB0IAOIQFB0IAOIACsEMECCyABC4kBAgJ/An4CQCAAKQMAIgQgASkDACIFUQ0AIAQgBVMEQEF/DwsgBCAFVw0AQQEPCwJAIAAtABQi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AkBBgIEOLQAABEAgA0GQgQ4pAwA3AwggA0GIgQ4pAwA3AwAMAQsgAyABKQMINwMIIAMgASkDADcDAAtBkIEOIAMpAwg3AwBBiIEOIAMpAwA3AwBBgIEOQQE6AABBqIEOIAI6AABBqoEOQQA6AAAgAEFyEPcGAAsLAEGpgQ5BAToAAAsJAEGAgQ4tAAALCQBBqIEOLQAAC5AFAwR+An8CfAJAAkACQAJAAkACQAJAAkACQAJAQeWADi0AAEEBRgRAQfCADikDACIAQoP6ha4iVQ0BQfiADigCACIEQYCU69wDTg0DQv///////////wAgBKwgAEKAlOvcA358IABCheaa0R5ZGyEBQYiBDikDACIAQv///////////wBRDQIMBAtCfyEBQYiBDikDACIAQv///////////wBSDQNBqoEOQQE6AABBgKUCQfykAigCADYCAEJ/DwtC////////////ACEBQYiBDikDACIAQv///////////wBSDQJBqoEOQQE6AAAMAwtBqoEOQQE6AABBgKUCQfykAigCADYCACABQgBZDQJCfw8LQcE1QfsAQazmABDbAQALQZCBDigCACIEQYCU69wDTg0DQaqBDkEBOgAAQYClAkH8pAIoAgA2AgBC////////////ACAErCAAQoCU69wDfnwgAEKF5prRHlkbIQAgAUIAUw0CIABCAFkNAQtBgKUCQQE2AgAgAQ8LQQEQFSEGQfykAigCABAVIQcgBiAGRAAAAAAAQI9Ao/wGIgK5RAAAAAAAQI9AoqFEAAAAAICELkGi/AIiBEGAlOvcA04NAiAHIAdEAAAAAABAj0Cj/AYiA7lEAAAAAABAj0CioUQAAAAAgIQuQaL8AiIFQYCU69wDTg0DIAFC////////////ACAErCACQoCU69wDfnwgAkKF5prRHlkbfSAAQv///////////wAgBawgA0KAlOvcA358IANCheaa0R5ZG31ZDQBBgKUCQQE2AgAgASEACyAADwtBwTVB+wBBrOYAENsBAAtBwTVB+wBBrOYAENsBAAtBwTVB+wBBrOYAENsBAAt5AgF+AX9B5YAOLQAAQQFHBEBCfw8LQfCADikDACIAQoP6ha4iVQRAQv///////////wAPC0H4gA4oAgAiAUGAlOvcA0gEQEL///////////8AIAGsIABCgJTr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IgNBfkcNAUEAIQVBHSEBIAQtAICAAUUNAANAIARBgIABaiAFQQN0IgMoAuCYARCmCARAIAVBAWoiBUEzRw0BDAILCyADQeCYAWooAgQhAQtBmKsPIAE2AgAMAQsgAyAFaiEFIANBAEoNAQsLIAIoAggiBUEASA0AIARCADcDuIABIARCADcDsIABIARCADcDqIABIARCADcDoIABIARCADcDmIABIARCADcDkIABIARCADcDiIABIARCADcDgIABQQYgBUEAQQBBAEEAQQAgBEGAgAFqQcAAEBhBfkcNAEEAIQVBHSEBAkAgBC0AgIABRQ0AA0AgBEGAgAFqIAVBA3QiAygC4JgBEKYIBEAgBUEBaiIFQTNHDQEMAgsLIANB4JgBaigCBCEBC0GYqw8gATYCAAsgBygCABDNCAsgAigCFBDNCCAJQQFqIgkgCkcNAAsMAwtBxskAQagGQavAABDbAQALQcbJAEHjDkHXIhDbAQALIAQQ8AcEQCAEEKgIIQULIARBADYCjIIBIABBAEEBIAUgBEGgggFqENgCIABBAUEAIAUgBEG0ggFqENgCIABBAkEAIAUgBEHIggFqENgCQX8hCCABIAIgAyAFQQEgBEGgggFqIARBkIIBahDZAkF/RwRAIAUQzQggBCgCpIIBEM0IIAQoAriCARDNCCAEKALMggEQzQggBCgCoIIBQQFGBEAgBEEANgKAgAFBACAEQYCAAWoQrgIhASAEKAKUggEhAkEAIQUDQAJAIAQoAoCAASIDIAVNDQAgBEIANwM4IARCADcDMCAEQgA3AyggBEIANwMgIARCADcDGCAEQgA3AxAgBEIANwMIIARCADcDAAJAAkAgAkEASARAQcAAIQYMAQtBBSACIAMgBWtBASABIAVqQQBBACAEQcAAEBgiA0F+Rw0BQR0hBiAELQAARQ0AQQAhBQNAIAQgBUEDdCIDKALgmAEQpggEQCAFQQFqIgVBM0cNAQwCCwsgA0HgmAFqKAIEIQYLQZirDyAGNgIADAELIAMgBWohBSADQQBKDQELCyABEM0IIwBBQGoiASQAAkAgAkEASA0AIAFCADcDOCABQgA3AzAgAUIANwMoIAFCADcDICABQgA3AxggAUIANwMQIAFCADcDCCABQgA3AwBBBiACQQBBAEEAQQBBACABQcAAEBhBfkcNAEEdIQMCQCABLQAARQ0AQQAhAgNAIAEgAkEDdCIFKALgmAEQpggEQCACQQFqIgJBM0cNAQwCCwsgBUHgmAFqKAIEIQMLQZirDyADNgIACyABQUBrJAALIAQoAsiCAUEBRyIBIAQoApyCASIGQQBIciEDIAQoArSCAUEBRyICIAQoApiCASIHQQBIciEFQX8gByACGyICQX8gBiABGyIBcUF/c0EfdiEHIAQoApCCASEJAkADQCAFQQFxIQZBASEFAkAgBg0AA0ACQCAEQgA3A5iDASAEQgA3A5CDASAEQgA3A4iDASAEQgA3A4CDASAEQgA3A/iCASAEQgA3A/CCASAEQgA3A+iCASAEQgA3A+CCAUEdIQUCQAJAIAJBAEgNAEEEIAJBgIABQQFBACAEQYCAASAEQeCCAWpBwAAQGCIGQX5HDQFBACEGIAQtAOCCAUUNAANAIARB4IIBaiAGQQN0IggoAuCYARCmCARAIAZBAWoiBkEzRw0BDAILCyAIQeCYAWooAgQhBQtBmKsPIAU2AgAMAQtBACEFIAZBAWoOAgIAAQsLQQEhBQsCQAJAIANBAXENAAJAA0AgBEIANwOYgwEgBEIANwOQgwEgBEIANwOIgwEgBEIANwOAgwEgBEIANwP4ggEgBEIANwPwggEgBEIANwPoggEgBEIANwPgggFBHSEDIAFBAEgNAUEEIAFBgIABQQFBACAEQYCAASAEQeCCAWpBwAAQGCIGQX5HBEBBACEDIAZBAWoOAgQDAQsLQQAhBiAELQDgggFFDQADQCAEQeCCAWogBkEDdCIIKALgmAEQpggEQCAGQQFqIgZBM0cNAQwCCwsgCEHgmAFqKAIEIQMLQZirDyADNgIAC0EBIQMLIARCADcDOCAEQgA3AzAgBEIANwMoIARCADcDICAEQgA3AxggBEIANwMQIARCADcDCCAEQgA3AwBBAiAJIAdBAEEAIARBgIABakH/ASAEQcAAEBgiBkF+RgRAQR0hBgJAIAQtAABFDQBBACEFA0AgBCAFQQN0IgMoAuCYARCmCARAIAVBAWoiBUEzRw0BDAILCyADQeCYAWooAgQhBgtBmKsPIAY2AgAgBEH/ADYC4IIBDAILIAZBAEgEQBAXRAAAAAAAAPA/oCEOA0AQFyAOYw0ACwwBCwsgBEGAgAFqQf8BIAYgBkH/AU8bakEAOgAAIARBADYC4IIBIARBgIABakGsPyAEQeCCAWoQ0AIgBEGAgAFqQc4yIARBjIIBahDQAgsgAkEASA0DA0AgBEIANwO4gAEgBEIANwOwgAEgBEIANwOogAEgBEIANwOggAEgBEIANwOYgAEgBEIANwOQgAEgBEIANwOIgAEgBEIANwOAgAFBBCACQYCAAUEBQQAgBEGAgAEgBEGAgAFqQcAAEBgiBUF+RgRAQR0hBgJAIAQtAICAAUUNAEEAIQUDQCAEQYCAAWogBUEDdCIDKALgmAEQpggEQCAFQQFqIgVBM0cNAQwCCwsgA0HgmAFqKAIEIQYLQZirDyAGNgIADAQLIAVBAEoNAAsMAgtBmKsPKAIAIQIgBCgCpIIBEM0IIAQoAriCARDNCCAEKALMggEQzQggBRDNCEGYqw8gAjYCAAsgBEGggwFqJAAgCA8LIARCADcDuIABIARCADcDsIABIARCADcDqIABIARCADcDoIABIARCADcDmIABIARCADcDkIABIARCADcDiIABIARCADcDgIABQQAhBUEGIAJBAEEAQQBBAEEAIARBgIABakHAABAYQX5HDQBBHSECAkAgBC0AgIABRQ0AA0AgBEGAgAFqIAVBA3QiAygC4JgBEKYIBEAgBUEBaiIFQTNHDQEMAgsLIANB4JgBaigCBCECC0GYqw8gAjYCAAsCQCABQQBIDQACQANAAkAgBEIANwO4gAEgBEIANwOwgAEgBEIANwOogAEgBEIANwOggAEgBEIANwOYgAEgBEIANwOQgAEgBEIANwOIgAEgBEIANwOAgAFBBCABQYCAAUEBQQAgBEGAgAEgBEGAgAFqQcAAEBgiBUF+Rg0AIAVBAEoNAQwCCwtBHSECAkAgBC0AgIABRQ0AQQAhBQNAIARBgIABaiAFQQN0IgMoAuCYARCmCARAIAVBAWoiBUEzRw0BDAILCyADQeCYAWooAgQhAgtBmKsPIAI2AgALIARCADcDuIABIARCADcDsIABIARCADcDqIABIARCADcDoIABIARCADcDmIABIARCADcDkIABIARCADcDiIABIARCADcDgIABQQAhBUEGIAFBAEEAQQBBAEEAIARBgIABakHAABAYQX5HDQBBHSECAkAgBC0AgIABRQ0AA0AgBEGAgAFqIAVBA3QiAygC4JgBEKYIBEAgBUEBaiIFQTNHDQEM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QAJAIAJB/wFxIgFBCGsOGwEFAwcCBAcHBwcHBwcHBwcHBwcHBwcHBwcHAAYLIAAtAAwNCQJAIAAoAgQiAUEDaiIDIAAoAggiAk0EQCAAKAIAIQIMAQsgAkGABCACGyECA0AgAiIBQQF0IQIgASADSQ0ACyAAKAIAIAEQzwgiAkUNCSAAIAE2AgggACACNgIAIAAoAgQhAQsgASACakHcxAA7AAAgACAAKAIEQQJqIgE2AgQgACgCACABakEAOgAADAkLIAAtAAwNCAJAIAAoAgQiAUEDaiIDIAAoAggiAk0EQCAAKAIAIQIMAQsgAkGABCACGyECA0AgAiIBQQF0IQIgASADSQ0ACyAAKAIAIAEQzwgiAkUNCCAAIAE2AgggACACNgIAIAAoAgQhAQsgASACakHcxAE7AAAgACAAKAIEQQJqIgE2AgQgACgCACABakEAOgAADAgLIAAtAAwNBwJAIAAoAgQiAUEDaiIDIAAoAggiAk0EQCAAKAIAIQIMAQsgAkGABCACGyECA0AgAiIBQQF0IQIgASADSQ0ACyAAKAIAIAEQzwgiAkUNByAAIAE2AgggACACNgIAIAAoAgQhAQsgASACakHczAE7AAAgACAAKAIEQQJqIgE2AgQgACgCACABakEAOgAADAcLIAAtAAwNBgJAIAAoAgQiAUEDaiIDIAAoAggiAk0EQCAAKAIAIQIMAQsgAkGABCACGyECA0AgAiIBQQF0IQIgASADSQ0ACyAAKAIAIAEQzwgiAkUNBiAAIAE2AgggACACNgIAIAAoAgQhAQsgASACakHc3AE7AAAgACAAKAIEQQJqIgE2AgQgACgCACABakEAOgAADAYLIAAtAAwNBQJAIAAoAgQiAUEDaiIDIAAoAggiAk0EQCAAKAIAIQIMAQsgAkGABCACGyECA0AgAiIBQQF0IQIgASADSQ0ACyAAKAIAIAEQzwgiAkUNBSAAIAE2AgggACACNgIAIAAoAgQhAQsgASACakHc5AE7AAAgACAAKAIEQQJqIgE2AgQgACgCACABakEAOgAADAULIAAtAAwNBAJAIAAoAgQiAUEDaiIDIAAoAggiAk0EQCAAKAIAIQIMAQsgAkGABCACGyECA0AgAiIBQQF0IQIgASADSQ0ACyAAKAIAIAEQzwgiAkUNBCAAIAE2AgggACACNgIAIAAoAgQhAQsgASACakHc6AE7AAAgACAAKAIEQQJqIgE2AgQgACgCACABakEAOgAADAQLIAFB3ABGDQELIAFBH00EQCAGIAE2AgAgBkEIakEIQYwPIAYQnggaIAZBCGoQqgghBSAALQAMDQMCQCAFIAAoAgQiAmpBAWoiAyAAKAIIIgFNBEAgACgCACEDDAELIAFBgAQgARshAgNAIAIiAUEBdCECIAEgA0kNAAsgACgCACABEM8IIgNFDQMgACABNgIIIAAgAzYCACAAKAIEIQILIAUEQCACIANqIAZBCGogBfwKAAALIAAgACgCBCAFaiIBNgIEIAAoAgAgAWpBADoAAAwDCyAALQAMDQICQCAAKAIEIgFBAmoiAyAAKAIIIgVNBEAgACgCACEDDAELIAVBgAQgBRshAgNAIAIiAUEBdCECIAEgA0kNAAsgACgCACABEM8IIgNFDQIgACABNgIIIAAgAzYCACAAKAIEIQEgBC0AACECCyABIANqIAI6AAAgACAAKAIEQQFqIgE2AgQgACgCACABakEAOgAADAILIAAtAAwNAQJAIAAoAgQiAUEDaiIDIAAoAggiAk0EQCAAKAIAIQIMAQsgAkGABCACGyECA0AgAiIBQQF0IQIgASADSQ0ACyAAKAIAIAEQzwgiAkUNASAAIAE2AgggACACNgIAIAAoAgQhAQsgASACakHcuAE7AAAgACAAKAIEQQJqIgE2AgQgACgCACABakEAOgAADAELIABBAToADAsgBEEBaiEBIAQtAAEiAg0ACwsCQCAALQAMDQACQAJAIAAoAgQiBEECaiICIAAoAggiAU0EQCAAKAIAIQEMAQsgAUGABCABGyEBA0AgASIEQQF0IQEgAiAESw0ACyAAKAIAIAQQzwgiAUUNASAAIAQ2AgggACABNgIAIAAoAgQhBAsgASAEakEiOgAAIAAgACgCBEEBaiIENgIEIAAoAgAgBGpBADoAAAwBCyAAQQE6AAwLIAZBEGokAAuiBAEFfwJAIAAtAAwNAAJAAkAgACgCBCIDQQJqIgQgACgCCCICTQRAIAAoAgAhAgwBCyACQYAEIAIbIQIDQCACIgNBAXQhAiADIARJDQALIAAoAgAgAxDPCCICRQ0BIAAgAzYCCCAAIAI2AgAgACgCBCEDCyACIANqQdsAOgAAIAAgACgCBEEBaiIDNgIEIAAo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IAAgAUL/////D4M3ABggAUKAgICACH1CgICAgHBUDAELIAAgAC4AGCAEMwAAp8FsIgQ7ABggACAEQRB2OwAoIARBgIACa0GAgHxJCyIEIAAoAgxB/m9xckGAEEEAIAQbcjYCDAuNAgIBfwJ+IAAgASACEPoEIQQgAAJ/IAFCwACDQgBSBEAgACAAKQAYIgFC/////w+DIgMgBCkAACICQv////8PgyIFfiIGQiCIIAFCIIgiASAFfnwiBUIgiCABIAJCIIgiAn58IAIgA34gBUL/////D4N8IgFCIIh8IgM3ACggACAGQv////8PgyABQiCGhDcAGCADQgBSDAELIAFCIINQBEAgACAENQAAIAA1ABh+IgFCIIg3ACggACABQv////8PgzcAGCABQv////8PVgwBCyAAIAAvABggBDMAAKdsIgQ7ABggACAEQRB2OwAoIARB//8DSwsiBCAAKAIMQf5vcXJBgBBBACAEG3I2AgwLIQAgACABIAAgAadBD3FBA3RqQRhqIAAgASACEPoEELsDC9ECAQd+An8gAULAAINCAFIEQCAAIAGnQQ9xQQN0aiADKQAAIgEgAUI/hyIEhSAEfSIGQv////8PgyIHIAIpAAAiBCAEQj+HIgWFIAV9IgVC/////w+DIgh+IglCIIggByAFQiCIIgV+fCIHQv////8PgyAGQiCIIgogCH58IghCIIYgCUL/////D4OEIgZCACAGfSABIASFQgBZIgMbIgE3ABggAUI/hyAFIAp+IAdCIIh8IAhCIIh8IgRCf0IAIAZCAFIbIAR9IAMbUgwBCyABQiCDUARAIAAgAadBD3FBA3RqIAI0AAAgAzUAAMR+IgFC/////w+DNwAYIAFCgICAgAh9QoCAgIBwVAwBCyAAIAGnQQ9xQQN0aiACLgAAIAMzAACnwWwiAzsAGCADQYCAAmtBgIB8SQshAyAAIAAoAgxB/m9xQYEQQQAgAxtyNgIMCzABAX8jAEEQayIEJAAgBCADNwMIIAAgASAAIAEgAhD6BCAEQQhqELsDIARBEGokAAt5AQJ/IAFCB4NCB1EEQCABp0EadkEMcUGwnQFqKAJQIQQgACABIAAgASACEIQFEOQBIAMgBBECABoPCyABpyIEQQdxQQR0QbCdAWogBEEadkEMcWooAgAhBSABIAAgASACEIUFIgQgACAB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BEG+e3FBwQByDAELIAAgBUEHcUEDdGorA9iHBCEPIARB/3txCyIENgKYiAQCfCAOvSIBQv///////////wCDIhJCgICAgICAgPj/AFYiBUUgD70iAkL///////////8AgyIDQoGAgICAgID4/wBUcUUEQCAFIAFCgICAgICAgASDIhNQcSIFIAJCgICAgICAgASDUCADQoCAgICAgID4/wBWcSIGcgRAIAAgBEEBciIENgKYiAQLAkAgEkKBgICAgICA+P8AVA0AIAYgE0IAUiADQoGAgICAgID4/wBUcnJFDQAgA0KBgICAgICA+P8AVARAIAEhAgwBCyAFIAZFckUEQCABIQIMAQsgAyASVARAIAEhAgwBCyAOIA8gAyASURsgDyABIAJUG70hAgsgAkKAgICAgICABIS/DAELAkAgDplEAAAAAAAA8H9iDQAgD5lEAAAAAAAA8H9iDQAgASAChUIAUw0AIAAgBEEBciIENgKYiAREAAAAAAAA+P8MAQsgDiAPoQshDiAAIARBCHZBOHFqIA45A9iHBCAAIAhBAyAEQQp2QQ5xIgR0QX9zcUEBQQJBACAOvUIBhkKAgICAgICAcFobIA5EAAAAAAAAAABhGyAEdHI2ApyIBAxuCwJ8IAAoApyIBCIIIAAoApiIBCIEQQt2IgUgAadBB3ZBB3FqIgZBAXRBDnF2QQNxQQNGBEAgBEG+e3FBwQByIQREAAAAAAAA+P8MAQsgACAGQQdxQQN0aisD2IcECyEOIAACfyAIIAVBAXRBDnF2QQNxQQNGBEBEAAAAAAAA+P8hDyAEQb57cUHBAHIMAQsgACAFQQdxQQN0aisD2IcEIQ8gBEH/e3ELIgQ2ApiIBAJ8IA69IgFC////////////AIMiEkKAgICAgICA+P8AViIFRSAPvSICQv///////////wCDIgNCgYCAgICAgPj/AFRxRQRAIAUgAUKAgICAgICABIMiE1BxIgUgAkKAgICAgICABINQIANCgICAgICAgPj/AFZxIgZyBEAgACAEQQFyIgQ2ApiIBAsCQCASQoGAgICAgID4/wBUDQAgE0IAUiADQoGAgICAgID4/wBUciAGckEBcUUNACADQoGAgICAgID4/wBUBEAgASECDAELIAUgBkEBc3JFBEAgASECDAELIAMgElQEQCABIQIMAQsgDiAPIAMgElEbIA8gASACVBu9IQILIAJCgICAgICAgASEvwwBCwJAIA6ZRAAAAAAAAPB/Yg0AIA+ZRAAAAAAAAPB/Yg0AIAEgAoVCAFMNACAAIARBAXIiBDYCmIgERAAAAAAAAPj/DAELIA4gD6ELIQ4gACAEQQh2QThxaiAOOQPYhwQgACAIQQMgBEEKdkEOcSIEdEF/c3FBAUECQQAgDr1CAYZCgICAgICAgHBaGyAORAAAAAAAAAAAYRsgBHRyNgKciAQMbQsgASEDIAAoApiIBCIEQQt2IQUCfCAAKAKciAQiCCAEQQp2QQ5xdkEDcUEDRgRAIARBvntxQcEAciEERAAAAAAAAPj/DAELIAAgBUEHcUEDdGorA9iHBAshDiAAAn8gCCAFIAOnQQd2QQdxaiIFQQF0QQ5xdkEDcUEDRgRARAAAAAAAAPj/IQ8gBEG+e3FBwQByDAELIAAgBUEHcUEDdGorA9iHBCEPIARB/3txCyIENgKYiAQCfCAOvSIBQv///////////wCDIhJCgICAgICAgPj/AFYiBUUgD70iAkL///////////8AgyIDQoGAgICAgID4/wBUcUUEQCAFIAFCgICAgICAgASDIhNQcSIFIAJCgICAgICAgASDUCADQoCAgICAgID4/wBWcSIGcgRAIAAgBEEBciIENgKYiAQLAkAgEkKBgICAgICA+P8AVA0AIAYgE0IAUiADQoGAgICAgID4/wBUcnJFDQAgA0KBgICAgICA+P8AVARAIAEhAgwBCyAFIAZFckUEQCABIQIMAQsgAyASVARAIAEhAgwBCyAOIA8gAyASURsgDyABIAJUG70hAgsgAkKAgICAgICABIS/DAELAkACQCAORAAAAAAAAAAAYSAPRAAAAAAAAAAAYXFFBEAgDplEAAAAAAAA8H9iDQEgD5lEAAAAAAAA8H9iDQILIAAgBEEBciIENgKYiAREAAAAAAAA+P8MAgsgD0QAAAAAAAAAAGINACAAIARBBHIiBDYCmIgECyAOIA+jCyEOIAAgBEEIdkE4cWogDjkD2IcEIAAgCEEDIARBCnZBDnEiBHRBf3NxQQFBAkEAIA69QgGGQoCAgICAgIBwWhsgDkQAAAAAAAAAAGEbIAR0cjYCnIgEDGwLAnwgACgCnIgEIgggACgCmIgEIgRBC3YiBSABp0EHdkEHcWoiBkEBdEEOcXZBA3FBA0YEQCAEQb57cUHBAHIhBEQAAAAAAAD4/wwBCyAAIAZBB3FBA3RqKwPYhwQLIQ4gAAJ/IAggBUEBdEEOcXZBA3FBA0YEQEQAAAAAAAD4/yEPIARBvntxQcEAcgwBCyAAIAVBB3FBA3RqKwPYhwQhDyAEQf97cQsiBDYCmIgEAnwgDr0iAUL///////////8AgyISQoCAgICAgID4/wBWIgVFIA+9IgJC////////////AIMiA0KBgICAgICA+P8AVHFFBEAgBSABQoCAgICAgIAEgyITUHEiBSACQoCAgICAgIAEg1AgA0KAgICAgICA+P8AVnEiBnIEQCAAIARBAXIiBDYCmIgECwJAIBJCgYCAgICAgPj/AFQNACATQgBSIANCgYCAgICAgPj/AFRyIAZyQQFxRQ0AIANCgYCAgICAgPj/AFQEQCABIQIMAQsgBSAGQQFzckUEQCABIQIMAQsgAyASVARAIAEhAgwBCyAOIA8gAyASURsgDyABIAJUG70hAgsgAkKAgICAgICABIS/DAELAkACQCAORAAAAAAAAAAAYSAPRAAAAAAAAAAAYXFFBEAgDplEAAAAAAAA8H9iDQEgD5lEAAAAAAAA8H9iDQILIAAgBEEBciIENgKYiAREAAAAAAAA+P8MAgsgD0QAAAAAAAAAAGINACAAIARBBHIiBDYCmIgECyAOIA+jCyEOIAAgBEEIdkE4cWogDjkD2IcEIAAgCEEDIARBCnZBDnEiBHRBf3NxQQFBAkEAIA69QgGGQoCAgICAgIBwWhsgDkQAAAAAAAAAAGEbIAR0cjYCnIgEDGsLIwBBEGsiCCQAAnwgACgCnIgEIAAoApiIBCIEQQp2QQ5xdkEDcUEDRgRAIAAgBEG+e3FBwQByNgKYiAREAAAAAAAA+P8MAQsgACAEQQt2QQdxQQN0aisD2IcECyEOAnwgACAAKQO4iARBBCAIQQxqEM4EKAAAIgRB/////wdxQYGAgPwHTwRAIARBH3atQj+GIAStQh2GhEKAgICAgICA+P8AhL8MAQsgBL67CyEPIAAgACgCmIgEQf97cSIENgKYiAQCfCAOvSIBQv///////////wCDIhNCgICAgICAgPj/AFYiBUUgD70iAkL///////////8AgyISQoGAgICAgID4/wBUcUUEQCAFIAFCgICAgICAgASDIgNQcSIFIAJCgICAgICAgASDUCASQoCAgICAgID4/wBWcSIGcgRAIAAgBEEBciIENgKYiAQLAkAgE0KBgICAgICA+P8AVA0AIAYgA0IAUiASQoGAgICAgID4/wBUcnJFDQAgEkKBgICAgICA+P8AVARAIAEhAgwBCyAFIAZFckUEQCABIQIMAQsgEiATVARAIAEhAgwBCyAOIA8gEiATURsgDyABIAJUG70hAgsgAkKAgICAgICABIS/DAELAkAgDplEAAAAAAAA8H9iDQAgD5lEAAAAAAAA8H9iDQAgASAChUIAWQ0AIAAgBEEBciIENgKYiAREAAAAAAAA+P8MAQsgDiAPoAshDiAAIARBCHZBOHFqIA45A9iHBCAAIAAoApyIBEEDIARBCnZBDnEiBHRBf3NxQQFBAkEAIA69QgGGQoCAgICAgIBwWhsgDkQAAAAAAAAAAGEbIAR0cjYCnIgEIAhBEGokAAxqCyMAQRBrIggkAAJ8IAAoApyIBCAAKAKYiAQiBEEKdkEOcXZBA3FBA0YEQCAAIARBvntxQcEAcjYCmIgERAAAAAAAAPj/DAELIAAgBEELdkEHcUEDdGorA9iHBAshDgJ8IAAgACkDuIgEQQQgCEEMahDOBCgAACIEQf////8HcUGBgID8B08EQCAEQR92rUI/hiAErUIdhoRCgICAgICAgPj/AIS/DAELIAS+uwshDyAAIAAoApiIBEH/e3EiBDYCmIgEAnwgDr0iAUL///////////8AgyITQoCAgICAgID4/wBWIgVFIA+9IgJC////////////AIMiEkKBgICAgICA+P8AVHFFBEAgBSABQoCAgICAgIAEgyIDUHEiBSACQoCAgICAgIAEg1AgEkKAgICAgICA+P8AVnEiBnIEQCAAIARBAXIiBDYCmIgECwJAIBNCgYCAgICAgPj/AFQNACAGIANCAFIgEkKBgICAgICA+P8AVHJyRQ0AIBJCgYCAgICAgPj/AFQEQCABIQIMAQsgBSAGRXJFBEAgASECDAELIBIgE1QEQCABIQIMAQsgDiAPIBIgE1EbIA8gASACVBu9IQILIAJCgICAgICAgASEvwwBCwJAIA6ZRAAAAAAAAPB/YSAPRAAAAAAAAAAAYXFFBEAgDkQAAAAAAAAAAGINASAPmUQAAAAAAADwf2INAQsgACAEQQFyIgQ2ApiIBEQAAAAAAAD4/wwBCyAOIA+iCyEOIAAgBEEIdkE4cWogDjkD2IcEIAAgACgCnIgEQQMgBEEKdkEOcSIEdEF/c3FBAUECQQAgDr1CAYZCgICAgICAgHBaGyAORAAAAAAAAAAAYRsgBHRyNgKciAQgCEEQaiQADGkLIAAQxQMMaAsgABDFAwJAIAAoApyIBCIGIAAoApiIBCIFQQp2QQ5xIgh2QQNxQQNHBEAgAEEDIAh0IAZyNgKciAQMAQsgBUG+e3FBwQByIQULIAAgBUGAEGpBgPAAcSAFQf+Pf3FyNgKYiAQMZwsjAEEQayIIJAACfCAAKAKciAQgACgCmIgEIgRBCnZBDnF2QQNxQQNGBEAgACAEQb57cUHBAHI2ApiIBEQAAAAAAAD4/wwBCyAAIARBC3ZBB3FBA3RqKwPYhwQLIQ4CfCAAIAApA7iIBEEEIAhBDGoQzgQoAAAiBEH/////B3FBgYCA/AdPBEAgBEEfdq1CP4YgBK1CHYaEQoCAgICAgID4/wCEvwwBCyAEvrsLIQ8gACAAKAKYiARB/3txIgQ2ApiIBAJ8IA69IgFC////////////AIMiE0KAgICAgICA+P8AViIFRSAPvSICQv///////////wCDIhJCgYCAgICAgPj/AFRxRQRAIAUgAUKAgICAgICABIMiA1BxIgUgAkKAgICAgICABINQIBJCgICAgICAgPj/AFZxIgZyBEAgACAEQQFyIgQ2ApiIBAsCQCATQoGAgICAgID4/wBUDQAgBiADQgBSIBJCgYCAgICAgPj/AFRyckUNACASQoGAgICAgID4/wBUBEAgASECDAELIAUgBkVyRQRAIAEhAgwBCyASIBNUBEAgASECDAELIA4gDyASIBNRGyAPIAEgAlQbvSECCyACQoCAgICAgIAEhL8MAQsCQCAOmUQAAAAAAADwf2INACAPmUQAAAAAAADwf2INACABIAKFQgBTDQAgACAEQQFyIgQ2ApiIBEQAAAAAAAD4/wwBCyAOIA+hCyEOIAAgBEEIdkE4cWogDjkD2IcEIAAgACgCnIgEQQMgBEEKdkEOcSIEdEF/c3FBAUECQQAgDr1CAYZCgICAgICAgHBaGyAORAAAAAAAAAAAYRsgBHRyNgKciAQgCEEQaiQADGYLIwBBEGsiCCQAAnwgACAAKQO4iARBBCAIQQxqEM4EKAAAIgdB/////wdxQYGAgPwHTwRAIAdBH3atQj+GIAetQh2GhEKAgICAgICA+P8AhL8MAQsgB767CyEOIAACfyAAKAKciAQiBiAAKAKYiAQiBEEKdkEOcXZBA3FBA0YEQEQAAAAAAAD4/yEPIARBvntxQcEAcgwBCyAAIARBC3ZBB3FBA3RqKwPYhwQhDyAEQf97cQsiBzYCmIgEAnwgDr0iAUL///////////8AgyITQoCAgICAgID4/wBWIgRFIA+9IgJC////////////AIMiEkKBgICAgICA+P8AVHFFBEAgBCABQoCAgICAgIAEgyIDUHEiBCACQoCAgICAgIAEg1AgEkKAgICAgICA+P8AVnEiBXIEQCAAIAdBAXIiBzYCmIgECwJAIBNCgYCAgICAgPj/AFQNACAFIANCAFIgEkKBgICAgICA+P8AVHJyRQ0AIBJCgYCAgICAgPj/AFQEQCABIQIMAQsgBCAFRXJFBEAgASECDAELIBIgE1QEQCABIQIMAQsgDiAPIBIgE1EbIA8gASACVBu9IQILIAJCgICAgICAgASEvwwBCwJAIA6ZRAAAAAAAAPB/Yg0AIA+ZRAAAAAAAAPB/Yg0AIAEgAoVCAFMNACAAIAdBAXIiBzYCmIgERAAAAAAAAPj/DAELIA4gD6ELIQ4gACAHQQh2QThxaiAOOQPYhwQgACAGQQMgB0EKdkEOcSIHdEF/c3FBAUECQQAgDr1CAYZCgICAgICAgHBaGyAORAAAAAAAAAAAYRsgB3RyNgKciAQgCEEQaiQADGULIwBBEGsiCCQAAnwgACgCnIgEIAAoApiIBCIEQQp2QQ5xdkEDcUEDRgRAIAAgBEG+e3FBwQByNgKYiAREAAAAAAAA+P8MAQsgACAEQQt2QQdxQQN0aisD2IcECyEOAnwgACAAKQO4iARBBCAIQQxqEM4EKAAAIgRB/////wdxQYGAgPwHTwRAIARBH3atQj+GIAStQh2GhEKAgICAgICA+P8AhL8MAQsgBL67CyEPIAAgACgCmIgEQf97cSIENgKYiAQCfCAOvSIBQv///////////wCDIhNCgICAgICAgPj/AFYiBUUgD70iAkL///////////8AgyISQoGAgICAgID4/wBUcUUEQCAFIAFCgICAgICAgASDIgNQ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/wCDIRICfCAOvSIBQv///////////wCDIhNCgICAgICAgPj/AFYiBUUgEkKBgICAgICA+P8AVHFFBEAgBSABQoCAgICAgIAEgyIDUHEiBSACQoCAgICAgIAEg1AgEkKAgICAgICA+P8AVnEiBnIEQCAAIARBAXIiBDYCmIgECwJAIBNCgYCAgICAgPj/AFQNACAGIANCAFIgEkKBgICAgICA+P8AVHJyRQ0AIBJCgYCAgICAgPj/AFQEQCABIQIMAQsgBSAGRXJFBEAgASECDAELIBIgE1QEQCABIQIMAQsgDiAPIBIgE1EbIA8gASACVBu9IQILIAJCgICAgICAgASEvwwBCyAOIA+gCyEOIAAgBEEIdkE4cWogDjkD2IcEIAAgACgCnIgEQQMgBEEKdkEOcSIEdEF/c3FBAUECQQAgDr1CAYZCgICAgICAgHBaGyAORAAAAAAAAAAAYRsgBHRyNgKciAQgCEEQaiQADFMLIwBBEGsiCCQAAnwgACgCnIgEIAAoApiIBCIEQQp2QQ5xdkEDcUEDRgRAIAAgBEG+e3FBwQByNgKYiAREAAAAAAAA+P8MAQsgACAEQQt2QQdxQQN0aisD2IcECyEOIAAgACkDuIgEQQQgCEEMahDOBCgAACEFIAAgACgCmIgEQf97cSIENgKYiAQCfCAOvSIBQv///////////wCDIhNCgICAgICAgPj/AFYiBkUgBbciD70iAkL///////////8AgyISQoGAgICAgID4/wBUcUUEQCAGIAFCgICAgICAgASDIgNQcSIGIAJCgICAgICAgASDUCASQoCAgICAgID4/wBWcSIFcgRAIAAgBEEBciIENgKYiAQLAkAgE0KBgICAgICA+P8AVA0AIANCAFIgEkKBgICAgICA+P8AVHIgBXJBAXFFDQAgEkKBgICAgICA+P8AVARAIAEhAgwBCyAGIAVBAXNyRQRAIAEhAgwBCyASIBNUBEAgASECDAELIA4gDyASIBNRGyAPIAEgAlQbvSECCyACQoCAgICAgIAEhL8MAQsgDiAPoiAFRSAOmUQAAAAAAADwf2FxRQ0AGiAAIARBAXIiBDYCmIgERAAAAAAAAPj/CyEOIAAgBEEIdkE4cWogDjkD2IcEIAAgACgCnIgEQQMgBEEKdkEOcSIEdEF/c3FBAUECQQAgDr1CAYZCgICAgICAgHBaGyAORAAAAAAAAAAAYRsgBHRyNgKciAQgCEEQaiQADFILIwBBEGsiCCQAIAAgACkDuIgEQQQgCEEMahDOBCEGAnwgACgCnIgEIAAoApiIBCIFQQp2QQ5xdkEDcUEDRgRAIAVBwQByIQVEAAAAAAAA+P8MAQsgACAFQQt2QQdxQQN0aisD2IcECyEOIAYoAAAhBiAAIAVB//F+cSIFNgKYiAQCQCAAAn8CQCAOvUL///////////8Ag0KAgICAgICA+P8AVg0AIAa3Ig+9Qv///////////wCDQoCAgICAgID4/wBWDQAgDiAPZUUNAiAFQYACciAFIA4gD2MbIgVBgIABciAFIA4gD2EbDAELIAVBgYoBcgs2ApiIBAsgCEEQaiQADFELIwBBEGsiCCQAIAAgACkDuIgEQQQgCEEMahDOBCEFAnwgACgCnIgEIgYgACgCmIgEIgRBCnZBDnF2QQNxQQNGBEAgBEHBAHIhBEQAAAAAAAD4/wwBCyAAIARBC3ZBB3FBA3RqKwPYhwQLIQ4gBEH/8X5xIQQCQCAGAn8CQCAOvUL///////////8Ag0KAgICAgICA+P8AVg0AIAUoAAC3Ig+9Qv///////////wCDQoCAgICAgID4/wBWDQAgBEGAAnIgBCAOIA9jGyIFQYCAAXIgBSAOIA9hGyAEIA4gD2UbDAELIARBgYoBcgsiBEEKdkEOcSIFdkEDcUEDRwRAIABBAyAFdCAGcjYCnIgEDAELIARBvntxQcEAciEECyAAIARBgBBqQYDwAHEgBEH/j39xcjYCmIgEIAhBEGokAAxQCyMAQRBrIggkAAJ8IAAoApyIBCAAKAKYiAQiBEEKdkEOcXZBA3FBA0YEQCAAIARBvntxQcEAcjYCmIgERAAAAAAAAPj/DAELIAAgBEELdkEHcUEDdGorA9iHBAshDiAAIAApA7iIBEEEIAhBDGoQzgQoAAAhBSAAIAAoApiIBEH/e3EiBDYCmIgEIAW3Ig+9IgJC////////////AIMhEgJ8IA69IgFC////////////AIMiE0KAgICAgICA+P8AViIFRSASQoGAgICAgID4/wBUcUUEQCAFIAFCgICAgICAgASDIgNQcSIFIAJCgICAgICAgASDUCASQoCAgICAgID4/wBWcSIGcgRAIAAgBEEBciIENgKYiAQLAkAgE0KBgICAgICA+P8AVA0AIAYgA0IAUiASQoGAgICAgID4/wBUcnJFDQAgEkKBgICAgICA+P8AVARAIAEhAgwBCyAFIAZFckUEQCABIQIMAQsgEiATVARAIAEhAgwBCyAOIA8gEiATURsgDyABIAJUG70hAgsgAkKAgICAgICABIS/DAELIA4gD6ELIQ4gACAEQQh2QThxaiAOOQPYhwQgACAAKAKciARBAyAEQQp2QQ5xIgR0QX9zcUEBQQJBACAOvUIBhkKAgICAgICAcFobIA5EAAAAAAAAAABhGyAEdHI2ApyIBCAIQRBqJAAMTwsjAEEQayIIJAAgACAAKQO4iARBBCAIQQxqEM4EKAAAtyEPAnwgACgCnIgEIgYgACgCmIgEIgRBCnZBDnF2QQNxQQNGBEAgBEG+e3FBwQByIQdEAAAAAAAA+P8MAQsgBEH/e3EhByAAIARBC3ZBB3FBA3RqKwPYhwQLIQ4gACAHNgKYiAQCfCAPvSIBQv///////////wCDIhNCgICAgICAgPj/AFYiBEUgDr0iAkL///////////8AgyISQoGAgICAgID4/wBUcUUEQCAEIAFCgICAgICAgASDIgNQcSIEIAJCgICAgICAgASDUCASQoCAgICAgID4/wBWcSIFcgRAIAAgB0EBciIHNgKYiAQLAkAgE0KBgICAgICA+P8AVA0AIAUgA0IAUiASQoGAgICAgID4/wBUcnJFDQAgEkKBgICAgICA+P8AVARAIAEhAgwBCyAEIAVFckUEQCABIQIMAQsgEiATVARAIAEhAgwBCyAPIA4gEiATURsgDiABIAJUG70hAgsgAkKAgICAgICABIS/DAELIA8gDqELIQ4gACAHQQh2QThxaiAOOQPYhwQgACAGQQMgB0EKdkEOcSIHdEF/c3FBAUECQQAgDr1CAYZCgICAgICAgHBaGyAORAAAAAAAAAAAYRsgB3RyNgKciAQgCEEQaiQADE4LIwBBEGsiCCQAAnwgACgCnIgEIAAoApiIBCIEQQp2QQ5xdkEDcUEDRgRAIAAgBEG+e3FBwQByNgKYiAREAAAAAAAA+P8MAQsgACAEQQt2QQdxQQN0aisD2IcECyEOIAAgACkDuIgEQQQgCEEMahDOBCgAACEFIAAgACgCmIgEQf97cSIENgKYiAQCfCAOvSIBQv///////////wCDIhNCgICAgICAgPj/AFYiBkUgBbciD70iAkL///////////8AgyISQoGAgICAgID4/wBUcUUEQCAGIAFCgICAgICAgASDIgNQcSIGIAJCgICAgICAgASDUCASQoCAgICAgID4/wBWcSIFcgRAIAAgBEEBciIENgKYiAQLAkAgE0KBgICAgICA+P8AVA0AIANCAFIgEkKBgICAgICA+P8AVHIgBXJBAXFFDQAgEkKBgICAgICA+P8AVARAIAEhAgwBCyAGIAVBAXNyRQRAIAEhAgwBCyASIBNUBEAgASECDAELIA4gDyASIBNRGyAPIAEgAlQbvSECCyACQoCAgICAgIAEhL8MAQsgBUUgDkQAAAAAAAAAAGFxRQRAAkAgDplEAAAAAAAA8H9hDQAgBQ0AIAAgBEEEciIENgKYiAQLIA4gD6MMAQsgACAEQQFyIgQ2ApiIBEQAAAAAAAD4/wshDiAAIARBCHZBOHFqIA45A9iHBCAAIAAoApyIBEEDIARBCnZBDnEiBHRBf3NxQQFBAkEAIA69QgGGQoCAgICAgIBwWhsgDkQAAAAAAAAAAGEbIAR0cjYCnIgEIAhBEGokAAxNCyMAQRBrIggkACAAIAApA7iIBEEEIAhBDGoQzgQoAAAiBbchDwJ8IAAoApyIBCIGIAAoApiIBCIEQQp2QQ5xdkEDcUEDRgRAIARBvntxQcEAciEHRAAAAAAAAPj/DAELIARB/3txIQcgACAEQQt2QQdxQQN0aisD2IcECyEOIAAgBzYCmIgEAnwgD70iAUL///////////8AgyITQoCAgICAgID4/wBWIgRFIA69IgJC////////////AIMiEkKBgICAgICA+P8AVHFFBEAgBCABQoCAgICAgIAEgyIDUHEiBCACQoCAgICAgIAEg1AgEkKAgICAgICA+P8AVnEiBXIEQCAAIAdBAXIiBzYCmIgECwJAIBNCgYCAgICAgPj/AFQNACADQgBSIBJCgYCAgICAgPj/AFRyIAVyQQFxRQ0AIBJCgYCAgICAgPj/AFQEQCABIQIMAQsgBCAFQQFzckUEQCABIQIMAQsgEiATVARAIAEhAgwBCyAPIA4gEiATURsgDiABIAJUG70hAgsgAkKAgICAgICABIS/DAELIAVFIA5EAAAAAAAAAABhcUUEQCAORAAAAAAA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Qv///////////wCDIgNCgYCAgICAgPj/AFRxRQRAIAQgAUKAgICAgICABIMiE1BxIgQgAkKAgICAgICABINQIANCgICAgICAgPj/AFZxIgVyBEAgACAHQQFyIgc2ApiIBAsCQCASQoGAgICAgID4/wBUDQAgE0IAUiADQoGAgICAgID4/wBUciAFckEBcUUNACADQoGAgICAgID4/wBUBEAgASECDAELIAQgBUEBc3JFBEAgASECDAELIAMgElQEQCABIQIMAQsgDiAPIAMgElEbIA8gASACVBu9IQILIAJCgICAgICAgASEvwwBCwJAIA6ZRAAAAAAAAPB/YSAPRAAAAAAAAAAAYXFFBEAgDkQAAAAAAAAAAGINASAPmUQAAAAAAADwf2INAQsgACAHQQFyIgc2ApiIBEQAAAAAAAD4/wwBCyAOIA+iCyEOIAAgB0ELdiAIaiIHQQdxQQN0aiAOOQPYhwQgACAGQQMgB0EBdEEOcSIHdEF/c3FBAUECQQAgDr1CAYZCgICAgICAgHBaGyAORAAAAAAAAAAAYRsgB3RyNgKciAQMPgsgACABEMMDDD0LIAAgARDEAww8CyABIQMgACgCmIgEIgdBC3YhBAJ8IAAoApyIBCIIIAdBCnZBDnF2QQNxQQNGBEAgB0G+e3FBwQByIQdEAAAAAAAA+P8MAQsgACAEQQdxQQN0aisD2IcECyEOIAACfyAIIAQgA6dBB3ZBB3EiBmoiBEEBdEEOcXZBA3FBA0YEQEQAAAAAAAD4/yEPIAdBvntxQcEAcgwBCyAAIARBB3FBA3RqKwPYhwQhDyAHQf97cQsiBzYCmIgEAnwgDr0iAUL///////////8AgyISQoCAgICAgID4/wBWIgRFIA+9IgJC////////////AIMiA0KBgICAgICA+P8AVHFFBEAgBCABQoCAgICAgIAEgyITUHEiBCACQoCAgICAgIAEg1AgA0KAgICAgICA+P8AVnEiBXIEQCAAIAdBAXIiBzYCmIgECwJAIBJCgYCAgICAgPj/AFQNACAFIBNCAFIgA0KBgICAgICA+P8AVHJyRQ0AIANCgYCAgICAgPj/AFQEQCABIQIMAQsgBCAFRXJFBEAgASECDAELIAMgElQEQCABIQIMAQsgDiAPIAMgElEbIA8gASACVBu9IQILIAJCgICAgICAgASEvwwBCwJAIA6ZRAAAAAAAAPB/Yg0AIA+ZRAAAAAAAAPB/Yg0AIAEgAoVCAFMNACAAIAdBAXIiBzYCmIgERAAAAAAAAPj/DAELIA4gD6ELIQ4gACAHQQt2IAZqIgdBB3FBA3RqIA45A9iHBCAAIAhBAyAHQQF0QQ5xIgd0QX9zcUEBQQJBACAOvUIBhkKAgICAgICAcFobIA5EAAAAAAAAAABhGyAHdHI2ApyIBAw7CwJ8IAAoApyIBCIGIAAoApiIBCIHQQt2IgQgAadBB3ZBB3EiCGoiBUEBdEEOcXZBA3FBA0YEQCAHQb57cUHBAHIhB0QAAAAAAAD4/wwBCyAAIAVBB3FBA3RqKwPYhwQLIQ4gAAJ/IAYgBEEBdEEOcXZBA3FBA0YEQEQAAAAAAAD4/yEPIAdBvntxQcEAcgwBCyAAIARBB3FBA3RqKwPYhwQhDyAHQf97cQsiBzYCmIgEAnwgDr0iAUL///////////8AgyISQoCAgICAgID4/wBWIgRFIA+9IgJC////////////AIMiA0KBgICAgICA+P8AVHFFBEAgBCABQoCAgICAgIAEgyITUHEiBCACQoCAgICAgIAEg1AgA0KAgICAgICA+P8AVnEiBXIEQCAAIAdBAXIiBzYCmIgECwJAIBJCgYCAgICAgPj/AFQNACATQgBSIANCgYCAgICAgPj/AFRyIAVyQQFxRQ0AIANCgYCAgICAgPj/AFQEQCABIQIMAQsgBCAFQQFzckUEQCABIQIMAQsgAyASVARAIAEhAgwBCyAOIA8gAyASURsgDyABIAJUG70hAgsgAkKAgICAgICABIS/DAELAkAgDplEAAAAAAAA8H9iDQAgD5lEAAAAAAAA8H9iDQAgASAChUIAUw0AIAAgB0EBciIHNgKYiAREAAAAAAAA+P8MAQsgDiAPoQshDiAAIAdBC3YgCGoiB0EHcUEDdGogDjkD2IcEIAAgBkEDIAdBAXRBDnEiB3RBf3NxQQFBAkEAIA69QgGGQoCAgICAgIBwWhsgDkQAAAAAAAAAAGEbIAd0cjYCnIgEDDoLIAEhAyAAKAKYiAQiB0ELdiEEAnwgACgCnIgEIgggB0EKdkEOcXZBA3FBA0YEQCAHQb57cUHBAHIhB0QAAAAAAAD4/wwBCyAAIARBB3FBA3RqKwPYhwQLIQ4gAAJ/IAggBCADp0EHdkEHcSIGaiIEQQF0QQ5xdkEDcUEDRgRARAAAAAAAAPj/IQ8gB0G+e3FBwQByDAELIAAgBEEHcUEDdGorA9iHBCEPIAdB/3txCyIHNgKYiAQCfCAOvSIBQv///////////wCDIhJCgICAgICAgPj/AFYiBEUgD70iAkL///////////8AgyIDQoGAgICAgID4/wBUcUUEQCAEIAFCgICAgICAgASDIhNQcSIEIAJCgICAgICAgASDUCADQoCAgICAgID4/wBWcSIFcgRAIAAgB0EBciIHNgKYiAQLAkAgEkKBgICAgICA+P8AVA0AIAUgE0IAUiADQoGAgICAgID4/wBUcnJFDQAgA0KBgICAgICA+P8AVARAIAEhAgwBCyAEIAVFckUEQCABIQIMAQsgAyASVARAIAEhAgwBCyAOIA8gAyASURsgDyABIAJUG70hAgsgAkKAgICAgICABIS/DAELAkACQCAORAAAAAAAAAAAYSAPRAAAAAAAAAAAYXFFBEAgDplEAAAAAAAA8H9iDQEgD5lEAAAAAAAA8H9iDQILIAAgB0EBciIHNgKYiAREAAAAAAAA+P8MAgsgD0QAAAAAAAAAAGINACAAIAdBBHIiBzYCmIgECyAOIA+jCyEOIAAgB0ELdiAGaiIHQQdxQQN0aiAOOQPYhwQgACAIQQMgB0EBdEEOcSIHdEF/c3FBAUECQQAgDr1CAYZCgICAgICAgHBaGyAORAAAAAAAAAAAYRsgB3RyNgKciAQMOQsCfCAAKAKciAQiBiAAKAKYiAQiB0ELdiIEIAGnQQd2QQdxIghqIgVBAXRBDnF2QQNxQQNGBEAgB0G+e3FBwQByIQdEAAAAAAAA+P8MAQsgACAFQQdxQQN0aisD2IcECyEOIAACfyAGIARBAXRBDnF2QQNxQQNGBEBEAAAAAAAA+P8hDyAHQb57cUHBAHIMAQsgACAEQQdxQQN0aisD2IcEIQ8gB0H/e3ELIgc2ApiIBAJ8IA69IgFC////////////AIMiEkKAgICAgICA+P8AViIERSAPvSICQv///////////wCDIgNCgYCAgICAgPj/AFRxRQRAIAQgAUKAgICAgICABIMiE1BxIgQgAkKAgICAgICABINQIANCgICAgICAgPj/AFZxIgVyBEAgACAHQQFyIgc2ApiIBAsCQCASQoGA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DDULIwBBEGsiCCQAIAAgACkDuIgEQQggCEEIahDOBCEFAnwgACgCnIgEIgYgACgCmIgEIgRBCnZBDnF2QQNxQQNGBEAgBEHBAHIhBEQAAAAAAAD4/wwBCyAAIARBC3ZBB3FBA3RqKwPYhwQLIQ4gBEH/8X5xIQQCQCAGAn8CQCAOvUL///////////8Ag0KAgICAgICA+P8AVg0AIAUrAAAiD71C////////////AINCgICAgICAgPj/AFYNACAEQYACciAEIA4gD2MbIgVBgIABciAFIA4gD2EbIAQgDiAPZRsMAQsgBEGBigFyCyIEQQp2QQ5xIgV2QQNxQQNHBEAgAEEDIAV0IAZyNgKciAQMAQsgBEG+e3FBwQByIQQLIAAgBEGAEGpBgPAAcSAEQf+Pf3FyNgKYiAQgCEEQaiQADDQLIwBBEGsiCCQAAnwgACgCnIgEIAAoApiIBCIEQQp2QQ5xdkEDcUEDRgRAIAAgBEG+e3FBwQByNgKYiAREAAAAAAAA+P8MAQsgACAEQQt2QQdxQQN0aisD2IcECyEOIAAgACkDuIgEQQggCEEIahDOBCsAACEPIAAgACgCmIgEQf97cSIENgKYiAQCfCAOvSIBQv///////////wCDIhNCgICAgICAgPj/AFYiBUUgD70iAkL///////////8AgyISQoGAgICAgID4/wBUcUUEQCAFIAFCgICAgICAgASDIgNQcSIFIAJCgICAgICAgASDUCASQoCAgICAgID4/wBWcSIGcgRAIAAgBEEBciIENgKYiAQLAkAgE0KBgICAgICA+P8AVA0AIAYgA0IAUiASQoGAgICAgID4/wBUcnJFDQAgEkKBgICAgICA+P8AVARAIAEhAgwBCyAFIAZFckUEQCABIQIMAQsgEiATVARAIAEhAgwBCyAOIA8gEiATURsgDyABIAJUG70hAgsgAkKAgICAgICABIS/DAELAkAgDplEAAAAAAAA8H9iDQAgD5lEAAAAAAAA8H9iDQAgASAChUIAUw0AIAAgBEEBciIENgKYiAREAAAAAAAA+P8MAQsgDiAPoQshDiAAIARBCHZBOHFqIA45A9iHBCAAIAAoApyIBEEDIARBCnZBDnEiBHRBf3NxQQFBAkEAIA69QgGGQoCAgICAgIBwWhsgDkQAAAAAAAAAAGEbIAR0cjYCnIgEIAhBEGokAAwzCyMAQRBrIggkACAAIAApA7iIBEEIIAhBCGoQzgQrAAAhDiAAAn8gACgCnIgEIgYgACgCmIgEIgRBCnZBDnF2QQNxQQNGBEBEAAAAAAAA+P8hDyAEQb57cUHBAHIMAQsgACAEQQt2QQdxQQN0aisD2IcEIQ8gBEH/e3ELIgc2ApiIBAJ8IA69IgFC////////////AIMiE0KAgICAgICA+P8AViIERSAPvSICQv///////////wCDIhJCgYCAgICAgPj/AFRxRQRAIAQgAUKAgICAgICABIMiA1BxIgQgAkKAgICAgICABINQIBJCgICAgICAgPj/AFZxIgVyBEAgACAHQQFyIgc2ApiIBAsCQCATQoGAgICAgID4/wBUDQAgBSADQgBSIBJCgYCAgICAgPj/AFRyckUNACASQoGAgICAgID4/wBUBEAgASECDAELIAQgBUVyRQRAIAEhAgwBCyASIBNUBEAgASECDAELIA4gDyASIBNRGyAPIAEgAlQbvSECCyACQoCAgICAgIAEhL8MAQsCQCAOmUQAAAAAAADwf2INACAPmUQAAAAAAADwf2INACABIAKFQgBTDQAgACAHQQFyIgc2ApiIBEQAAAAAAAD4/wwBCyAOIA+hCyEOIAAgB0EIdkE4cWogDjkD2IcEIAAgBkEDIAdBCnZBDnEiB3RBf3NxQQFBAkEAIA69QgGGQoCAgICAgIBwWhsgDkQAAAAAAAAAAGEbIAd0cjYCnIgEIAhBEGokAAwyCyMAQRBrIggkAAJ8IAAoApyIBCAAKAKYiAQiBEEKdkEOcXZBA3FBA0YEQCAAIARBvntxQcEAcjYCmIgERAAAAAAAAPj/DAELIAAgBEELdkEHcUEDdGorA9iHBAshDiAAIAApA7iIBEEIIAhBCGoQzgQrAAAhDyAAIAAoApiIBEH/e3EiBDYCmIgEAnwgDr0iAUL///////////8AgyITQoCAgICAgID4/wBWIgVFIA+9IgJC////////////AIMiEkKBgICAgICA+P8AVHFFBEAgBSABQoCAgICAgIAEgyIDUHEiBSACQoCAgICAgIAEg1AgEkKAgICAgICA+P8AVnEiBnIEQCAAIARBAXIiBDYCmIgECwJAIBNCgYCAgICAgPj/AFQNACAGIANCAFIgEkKBgICAgICA+P8AVHJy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mIgEAnwgD70iAUL///////////8AgyITQoCAgICAgID4/wBWIgRFIA69IgJC////////////AIMiEkKBgICAgICA+P8AVHFFBEAgBCABQoCAgICAgIAEgyIDUHEiBCACQoCAgICAgIAEg1AgEkKAgICAgICA+P8AVnEiBXIEQCAAIAdBAXIiBzYCmIgECwJAIBNCgYCAgICAgPj/AFQNACAFIANCAFIgEkKBgICAgICA+P8AVHJyRQ0AIBJCgYCAgICAgPj/AFQEQCABIQIMAQsgBCAFRXJFBEAgASECDAELIBIgE1QEQCABIQIMAQsgDyAOIBIgE1EbIA4gASACVBu9IQILIAJCgICAgICAgASEvwwBCyAPIA6hCyEOIAAgB0EIdkE4cWogDjkD2IcEIAAgBkEDIAdBCnZBDnEiB3RBf3NxQQFBAkEAIA69QgGGQoCAgICAgIBwWhsgDkQAAAAAAAAAAGEbIAd0cjYCnIgEIAhBEGokAAwWCyMAQRBrIggkAAJ8IAAoApyIBCAAKAKYiAQiBEEKdkEOcXZBA3FBA0YEQCAAIARBvntxQcEAcjYCmIgERAAAAAAAAPj/DAELIAAgBEELdkEHcUEDdGorA9iHBAshDiAAIAApA7iIBEECIAhBDmoQzgQuAAAhBSAAIAAoApiIBEH/e3EiBDYCmIgEAnwgDr0iAUL///////////8AgyITQoCAgICAgID4/wBWIgZFIAW3Ig+9IgJC////////////AIMiEkKBgICAgICA+P8AVHFFBEAgBiABQoCAgICAgIAEgyIDUHEiBiACQoCAgICAgIAEg1AgEkKAgICAgICA+P8AVnEiBXIEQCAAIARBAXIiBDYCmIgECwJAIBNCgYCAgICAgPj/AFQNACADQgBSIBJCgYCAgICAgPj/AFRyIAVyQQFxRQ0AIBJCgYCAgICAgPj/AFQEQCABIQIMAQsgBiAFQQFzckUEQCABIQIMAQsgEiATVARAIAEhAgwBCyAOIA8gEiATURsgDyABIAJUG70hAgsgAkKAgICAgICABIS/DAELIAVFIA5EAAAAAAAAAABhcUUEQAJAIA6ZRAAAAAAAAPB/YQ0AIAUNACAAIARBBHIiBDYCmIgECyAOIA+jDAELIAAgBEEBciIENgKYiAREAAAAAAAA+P8LIQ4gACAEQQh2QThxaiAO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IBDJBBogACABQiB8IABB2IcEakKAARDJBBogACABQqABfCAAQaABakKAAhDJBBogACABQaADELkEDAULIANCgICABlIEQCAAIAAgASACEO4EIgFBoAMQuAQgACAEIAFCIBDHBCAAIABB2IcEaiABQiB8QoABEMcEIAAgAEGgAWogAUKgAXxCgAIQxwQgACAEMwAAPgKwiAQgACAEQQJyMwAAPgKYiAQgACAEQQRyMQAAPgKciAQgACAEQQZyMwAAPgKgiAQgACAEQQhyNQAANwOoiAQgACAEQRhqNQAAPgLAiAQMBQsgASAAIAVBBHZB+ABxakEYaiAAKQOwhwQQ3wEMBAsgA0KAgIAGUgRAIAAgACABIAIQ7wQ1AAA+AsCIBAwECyAAIAEgACAFQQR2QfgAcWpBGGoQ3gE3A6CHBAwDCyADQoCAgAZSBEAgACABIAIQ8QQgADUCwIgEEN0BDAMLIAAgASAAIAVBBHZB+ABxakEYahDeATcDsIcEDAILIANCgICABlINASAAEPwGAAsgASAAIAVBBHZB+ABxakEYaiAAKQOghwQQ3wELIARBIGokAAsiACABIAAgAadBD3FBA3RqQRhqIAAgASACEPQEMQAAEN8BCyIAIAEgACABp0EPcUEDdGpBGGogACABIAIQ9wQzAAAQ3wELZgAgAUKAgICAgICADINCgICAgICAgAxRBEAgAEHAgIAIQYCAgAggASAAIAEgAhD6BBDeASIDUBsgACgCDEG+7v8HcXI2AgwgASAAIAGnQQ9xQQN0akEYaiADexDfAQ8LIAAQ/AYAC2oBAX8Cf0GcASABQoCAgICAgIAMg0KAgICAgICADFINABpBnQEgAULAAINCAFINABpBngFBnwEgAUIgg1AbCyEEIAEgACABp0EPcUEDdGpBGGogASAAIAEgAhD6BBDeASAAIAQRDwAQ3wELJAAgASABKAIMQb9/cUHAAEEAIABQIgEbcjYCDEIAIAB6IAEbCyMAIAEgASgCDEG+f3EgAFBBwABBACAAeiIAUBtycjYCDCAACyoAIAEgASgCDEG+f3FBwABBAEIgIAB6IABQIgEbIgBQGyABcnI2AgwgAAsqACABIAEoAgxBvn9xQcAAQQBCECAAeiAAUCIBGyIAUBsgAXJyNgIMIAALagEBfwJ/QaABIAFCgICAgICAgAyDQoCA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AyAEVhsgAiAGKQMQQjWIQg+DIAN8IgMgAiADVBtUCyELIAApA6gDIgMgBCADIARVGyIFIAIgACkDuAMgA3wiAyACIANTGyIDUyEIAkAgBkUNACADIAVVDQBBACEIAkACQCAGKQMQQiiIp0H/D3EiCkEHaw7FAQECAgICAgICAQICAgICAgIBAgICAgICAgECAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgEBAQEBAQEBAgECAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIBAgICAgICAgICAgICAgECAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIBAQICAgICAQEBAAsgCkGhA2sOCQABAQEBAQEBAAELIAApAzgiAyAEIAMgBFYbIAIgA0IIfSIDIAIgA1QbVCEICyAAKQOwAyIDIAQgAyAEVRsiBSACIAApA8ADIAN8IgMgAiADUxsiA1MhCgJAIAZFDQAgAyAFVQ0AQQAhCgJAIAYpAxBCKIinQf8PcSIGQcgBTQRAIAZBBmsOlwEBAgICAgICAgECAgICAgICAQICAgICAgIBAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgEBAQEBAQEBAgICAgICAgIBAgICAgICAgECAQICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAQIBAgsCQCAGQaADaw4JAQICAgICAgIBAAsgBkHoAUYNACAGQckBRw0BCyAAKQM4IgMgBCADIARWGyACIANCCHwiAyACIANUG1QhCgsgAiAAKQOgiwQiA0IBfCIFUyEAIAMgBFUhBgJAQYSlAi0AAEEBRw0AIAsEQCABIAEoAgQiCSABKAIUakGAgAFBgIABIAkgCUGAgAFOG2tB2TBBABCeCCABKAIEajYCBAsgCARAIAEgASgCBCIJIAEoAhRqQYCAAUGAgAEgCSAJQYCAAU4ba0HeMEEAEJ4IIAEoAgRqNgIECyAKRQ0AIAEgASgCBCIJIAEoAhRqQYCAAUGAgAEgCSAJQYCAAU4ba0HjMEEAEJ4IIAEoAgRqNgIECyACIAUgABshBSADIAQgBhshBCABKAIEIQAgASgCFCEGIAEpAxghAyAHIAJCAX03AzggByADNwMwIAEgACAGakGAgAFBgIABIAAgAEGAgAFOG2tBsAwgB0EwahCeCCABKAIEaiIANgIEAkBBhKUCLQAAQQFHDQAgCyAIIApyckEBcUUNACABIAEoAhQgAGpBgIABQYCAASAAIABBgIABThtrQekwQQAQngggASgCBGo2AgQLIAdBQGshAAJ/AkACf0KAgICAgICAgBAhA0HlACACIAEpAxh9IgJCgICAgICAgICQf1oNABogAkKAgICAgICAEloEQEKAgICAgICAAiEDQfAADAELIAJCgICAgICgAloEQEKAgICAgCAhA0H0AAwBCyACQoCAgIAkWgRAQoCAgIAEIQNB5wAMAQsgAkKAgMAEWgRAQoCAwAAhA0HtAAwBCyACQoDIAFQNAUKACCEDQesACyEGIAAgA0IBiCACfCADgBDAAiIAIAY6AAAgAEEBagwBCyAAIAIQwAILQQA6AAAgASgCBCEAIAEoAhQhBiAHQSpBICAEIAVTGzYCICAHIAdBQGs2AiQgASAAIAZqQYCAAUGAgAEgACAAQYCAAU4ba0GFhAEgB0EgahCeCCABKAIEaiIANgIEQQAhBkG8gQ4tAABBAUYEQCABKAIUIQggByABKAIMtyABKAIIt6NEAAAAAAAAWUCim/wCNgIQIAEgACAIakGAgAFBgIABIAAgAEGAgAFOG2tBjIUBIAdBEGoQngggASgCBGoiADYCBAsgASkDICICQgSDQgBSBEAgASABKAIUIABqQYCAAUGAgAEgACAAQYCAAU4ba0HCKkEAEJ4IIAEoAgRqIgA2AgRBASEGIAEpAyAhAgsgAkICg0IAUgR+IAEgASgCFCAAakGAgAFBgIABIAAgAEGAgAFOG2tBgRJBABCeCCABKAIEaiIANgIEIAZBAWohBiABKQMgBSACC0IAWQRAIAEgASgCFCAAakGAgAFBgIABIAAgAEGAgAFOG2tB8BFBABCeCCABKAIEaiIANgIEIAZBAWohBgsDQCABIAEoAhQgAGpBgIABQYCAASAAIABBgIABThtrQZGFAUEAEJ4IIAEoAgRqIgA2AgQgBkEBaiIGQQRHDQALIAEoAigiBgRAIAEoAhQhCCAHIAYoAiA2AgAgASAAIAhqQYCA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AQohCCAELwEIIQogACABp0EPcUEEdGoiAC8ArgEhCyAAIAQvAQwgBC8BDms7AK4BIAAvAKwBIQQgACAKIAhrOwCsASAALwCqASEIIAAgCSAHazsAqgEgAC8AqAEhByAAIAYgBWs7AKgBIAAvAKYBIQUgACAEIAtrOwCmASAALwCkASEEIAAgByAIazsApAEgAC8AogEhBiAAIAQgBWs7AKIBIAAgAC8AoAEgBms7AKABC4QBAQR/IAFCIINQBEAgABD8BgALIAAgASACEIMFIgQoAgQhBSAEKAIAIQYgACABp0EPcUEEdGoiACgArAEhByAAIAQoAgggBCgCDGs2AKwBIAAoAKgBIQQgACAGIAVrNgCoASAAKACkASEFIAAgBCAHazYApAEgACAAKACgASAFazYAoAELQQEBfyABQiCDUARAIAAQ/AYACyAAIAGnQQ9xQQR0aiIEQaABaiAAIAEgAhCDBSIAEMEFIARBqAFqIABBCGoQwQULzQIBAX8CQCAAIAEsAAAiAgR/IAJBAE4NAUEAIAAtAABrBUEACzoAAAsCQCABLAABIgIEQCACQQBODQEgAEEAIAAtAAFrOgABDAELIABBADoAAQsCQCABLAACIgIEQCACQQBODQEgAEEAIAAtAAJrOgACDAELIABBADoAAgsCQCABLAADIgIEQCACQQBODQEgAEEAIAAtAANrOgADDAELIABBADoAAwsCQCABLAAEIgIEQCACQQBODQEgAEEAIAAtAARrOgAEDAELIABBADoABAsCQCABLAAFIgIEQCACQQBODQEgAEEAIAAtAAVrOgAFDAELIABBADoABQsCQCABLAAGIgIEQCACQQBODQEgAEEAIAAtAAZrOgAGDAELIABBADoABgsCQCABLAAHIgEEQCABQQBODQEgAEEAIAAtAAdrOgAHDwsgAEEAOgAHCwvyAgECfyABQiCDQgBSBEACQCAAIAGnQQ9xQQR0akGgAWoiBCAAIAEgAhCDBSIALgEAIgUEfyAFQQBODQFBACAELwAAawVBAAs7AAALAkAgAC4BAiIFBEAgBUEATg0BIARBACAELwACazsAAgwBCyAEQQA7AAILAkAgAC4BBCIFBEAgBUEATg0BIARBACAELwAEazsABAwBCyAEQQA7AAQLAkAgAC4BBiIFBEAgBUEATg0BIARBACAELwAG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C80DBAR/An4CfQJ8IAFCgICAgIAggyEJIAAgAadBD3FBBHRqQaABaiEEAkAgAAJ/AkACQAJAAkACfyABQiCDUARAIAQoAAAhBCAAIAEgAhD/BCgAACIGQf////8HcSEFAkAgBEH/////B3EiB0GAgID8B0sNACAFQYCAgPwHSw0AIAS+IgogBr4iC10hBCAKIAtbDAILIAlCAFINBCAEQYCAgAJxRSAHQYCAgPwHS3EiBA0DIAVBgYCA/AdJDQMgBkGAgIACcUUNBAwFCyAEKQAAIQggACABIAIQgAUpAAAiA0L///////////8AgyEBIAhC////////////AIMiAkKAgICAgICA+P8AVg0BIAFCgICAgICAgPj/AFYNASAIvyIMIAO/Ig1jIQQgDCANYQshBUHAgIAIQYCAgAggBRsgBHIMBAsgCUIAUg0BIAhCgICAgICAgASDUCACQoCAgICAgID4/wBWcSIEDQAgAUKBgICAgICA+P8AVA0AIANCgICAgICAgASDUA0BDAILIARFDQELIAAgACgCwIgEIgRBAXI2AsCIBCAEQYABcUUNAgtBwQALIAAoAgxBru7/B3FyNgIMDwsgAEF3EPcGAAuhAgMBfwF8A30gAUIziEIDg0ICfSIDQgFYBEAgA6dBAUcEQCAAIAEgAhCABSEEIAAgAadBD3FBBHRqQaABaiIAIAQrAAAgACsAAKA5AAAPCyAAIAGnQQ9xQQR0aiIEIAAgASACEP8EKgAAIAQqAKABkjgAoAEPCyAAIAEgAhCBBSEEIAFCIINCAFIEQCAEKwAAIQUgACABp0EPcUEEdGoiACAEKwAIIAArAKgBoDkAqAEgACAFIAArAKABoDkAoAEPCyAEKgAAIQYgBCoABCEHIAQqAAghCCAAIAGnQQ9xQQR0aiIAIAQqAAwgACoArAGSOACsASAAIAggACoAqAGSOACoASAAIAcgACoApAGSOACkASAAIAYgACoAoAGSOACgAQulAgMBfwF8A30gAUIziEIDg0ICfSIDQgFYBEAgA6dBAUcEQCAAIAEgAhCABSEEIAAgAadBD3FBBHRqQaABaiIAIAArAAAgBCsAAKE5AAAPCyAAIAEgAhD/BCEEIAAgAadBD3FBBHRqIgAgACoAoAEgBCoAAJM4AKABDwsgACABIAIQgQUhBCABQiCDQgBSBEAgBCsAACEFIAAgAadBD3FBBHRqIgAgACsAqAEgBCsACKE5AKgBIAAgACsAoAEgBaE5AKABDwsgBCoAACEGIAQqAAQhByAEKgAIIQggACABp0EPcUEEdGoiACAAKgCsASAEKgAMkzgArAEgACAAKgCoASAIkzgAqAEgACAAKgCkASAHkzgApAEgACAAKgCgASAGkzgAoAELoQIDAX8BfAN9IAFCM4hCA4NCAn0iA0IBWARAIAOnQQFHBEAgACABIAIQgAUhBCAAIAGnQQ9xQQR0akGgAWoiACAEKwAAIAArAACiOQAADwsgACABp0EPcUEEdGoiBCAAIAEgAhD/BCoAACAEKgCgAZQ4AKABDwsgACABIAIQgQUhBCABQiCDQgBSBEAgBCsAACEFIAAgAadBD3FBBHRqIgAgBCsACCAAKwCoAaI5AKgBIAAgBSAAKwCgAaI5AKABDwsgBCoAACEGIAQqAAQhByAEKgAIIQggACABp0EPcUEEdGoiACAEKgAMIAAqAKwBlDgArAEgACAIIAAqAKgBlDgAqAEgACAHIAAqAKQBlDgApAEgACAGIAAqAKABlDgAoAELpQIDAX8BfAN9IAFCM4hCA4NCAn0iA0IBWARAIAOnQQFHBEAgACABIAIQgAUhBCAAIAGnQQ9xQQR0akGgAWoiACAAKwAAIAQrAACjOQAADwsgACABIAIQ/wQhBCAAIAGnQQ9xQQR0aiIAIAAqAKABIAQqAACVOACgAQ8LIAAgASACEIEFIQQgAUIgg0IAUgRAIAQrAAAhBSAAIAGnQQ9xQQR0aiIAIAArAKgBIAQrAAijOQCoASAAIAArAKABIAWjOQCgAQ8LIAQqAAAhBiAEKgAEIQcgBCoACCEIIAAgAadBD3FBBHRqIgAgACoArAEgBCoADJU4AKwBIAAgACoAqAEgCJU4AKgBIAAgACoApAEgB5U4AKQBIAAgACoAoAEgBpU4AKABC+UCAwF/BX0DfCABQjOIQgODQgJ9IgNCAVgEQCADp0EBRwRAIAAgASACEIAFIQQgACABp0EPcUEEdGpBoAFqIgAgACsAACIKIAQrAAAiCyAKIAtjGzkAAA8LIAAgASACEP8EIQQgACABp0EPcUEEdGoiACAAKgCgASIGIAQqAAAiBSAFIAZeGzgAoAEPCyAAIAEgAhCBBSEEIAFCIINCAFIEQCAEKwAAIQsgACABp0EPcUEEdGoiACAAKwCoASIKIAQrAAgiDCAKIAxjGzkAqAEgACAAKwCgASIKIAsgCiALYxs5AKABDwsgBCoAACEGIAQqAAQhBSAEKgAIIQcgACABp0EPcUEEdGoiACAAKgCsASIIIAQqAAwiCSAIIAldGzgArAEgACAAKgCoASIIIAcgByAIXhs4AKgBIAAgACoApAEiByAFIAUgB14bOACkASAAIAAqAKABIgUgBiAFIAZdGzgAoAEL5QIDAX8FfQN8IAFCM4hCA4NCAn0iA0IBWARAIAOnQQFHBEAgACABIAIQgAUhBCAAIAGnQQ9xQQR0akGgAWoiACAAKwAAIgogBCsAACILIAogC2QbOQAADwsgACABIAIQ/wQhBCAAIAGnQQ9xQQR0aiIAIAAqAKABIgYgBCoAACIFIAUgBl0bOACgAQ8LIAAgASACEIEFIQQgAUIgg0IAUgRAIAQrAAAhCyAAIAGnQQ9xQQR0aiIAIAArAKgBIgogBCsACCIMIAogDGQbOQCoASAAIAArAKABIgogCyAKIAtkGzkAoAEPCyAEKgAAIQYgBCoABCEFIAQqAAghByAAIAGnQQ9xQQR0aiIAIAAqAKwBIgggBCoADCIJIAggCV4bOACsASAAIAAqAKgBIgggByAHIAhdGzgAqAEgACAAKgCkASIHIAUgBSAHXRs4AKQBIAAgACoAoAEiBSAGIAUgBl4bOACgAQvMDwQFfwR8CH0BfiADpyEIIAFCM4hCA4NCAn0iFUIBWARAIBWnQQFHBEAgACABIAIQgAUrAAAhCSAAIAGnQQ9xQQR0aiIEQaABaiEAIAQrAKABIQpCACEBAkACQAJAAkACQAJAAkACQAJAIAgOCAABAgMEBQYHCAsgAEJ/QgAgCSAKYRs3AAAPCyAAQn9CACAJIApkGzcAAA8LIABCf0IAIAkgCmYbNwAADwtCfyEBIAq9Qv///////////wCDQoCAgICAgID4/wBWDQQgAEJ/QgAgCb1C////////////AINCgICAgICAgPj/AFYbNwAADwsgAEJ/QgAgCSAKYhs3AAAPCyAAQgBCfyAJIApkGzcAAA8LIABCAEJ/IAkgCmYbNwAADwsgCr1C////////////AINCgICAgICAgPj/AFYNAEJ/QgAgCb1C////////////AINCgYCAgICAgPj/AFQbIQELIAAgATcAAA8LIAAgASACEP8EKgAAIQ0gACABp0EPcUEEdGoiBEGgAWohACAEKgCgASEOQQAhBAJAAkACQAJAAkACQAJAAkACQCAIDggAAQIDBAUGBwgLIABBf0EAIA0gDlsbNgAADwsgAEF/QQAgDSAOXhs2AAAPCyAAQX9BACANIA5gGzYAAA8LQX8hBCAOvEH/////B3FBgICA/AdLDQQgAEF/QQAgDbxB/////wdxQYCAgPwHSxs2AAAPCyAAQX9BACANIA5cGzYAAA8LIABBAEF/IA0gDl4bNgAADwsgAEEAQX8gDSAOYBs2AAAPCyAOvEH/////B3FBgICA/AdLDQBBf0EAIA28Qf////8HcUGBgID8B0kbIQQLIAAgBDYAAA8LIAAgASACEIEFIQQCQAJAAkACQCABQiCDQgBSBEAgACABp0EPcUEEdGoiAEGgAWohByAAKwCoASEKIAArAKABIQkgBCsACCELIAQrAAAhDEIAIQNCACEBAkACQAJAAkACQAJAAkACQCAIDggAAQIDBAUGBwwLQn9CACAKIAthGyEBQn9CACAJIAxhGyEDDAsLQn9CACAKIAtjGyEBQn9CACAJIAxjGyEDDAoLQn9CACAKIAtlGyEBQn9CACAJIAxlGyEDDAkLQgAgCb1C////////////AINCgICAgICAgPj/AFYgDL1C////////////AINCgICAgICAgPj/AFZyrX0hAyAKvUL///////////8Ag0KAgICAgICA+P8AWA0FQn8hAQwIC0J/QgAgCiALYhshAUJ/QgAgCSAMYhshAwwHC0IAQn8gCiALYxshAUIAQn8gCSAMYxshAwwGC0IAQn8gCiALZRshAUIAQn8gCSAMZRshAwwFC0IAIAm9Qv///////////wCDQoGAgICAgID4/wBUIAy9Qv///////////wCDQoGAgICAgID4/wBUca19IQMgCr1C////////////AINCgICAgICAgPj/AFYNBEJ/QgAgC71C////////////AINCgYCAgICAgPj/AFQbIQEMBAsgACABp0EPcUEEdGoiAEGgAWohByAAKgCsASEOIAAqAKgBIQ0gACoApAEhDyAAKgCgASEQIAQqAAwhESAEKgAIIRIgBCoABCETIAQqAAAhFEEAIQRBACEAAkACQAJAAkACQAJAAkACQCAIDggAAQIDBAUGBwoLQX9BACAOIBFbGyEAQX9BACANIBJbGyEEQX9BACAPIBNbGyEGQX9BACAQIBRbGyEFDAkLQX9BACAOIBFdGyEAQX9BACANIBJdGyEEQX9BACAPIBNdGyEGQX9BACAQIBRdGyEFDAgLQX9BACAOIBFfGyEAQX9BACANIBJfGyEEQX9BACAPIBNfGyEGQX9BACAQIBRfGyEFDAcLQQAgDbxB/////wdxQYCAgPwHSyASvEH/////B3FBgICA/AdLcmshBEEAIA+8Qf////8HcUGAgID8B0sgE7xB/////wdxQYCAgPwHS3JrIQZBACAQvEH/////B3FBgICA/AdLIBS8Qf////8HcUGAgID8B0tyayEFIA68Qf////8HcUGAgID8B00NBUF/IQAMBgtBf0EAIA4gEVwbIQBBf0EAIA0gElwbIQRBf0EAIA8gE1wbIQZBf0EAIBAgFFwbIQUMBQtBAEF/IA4gEV0bIQBBAEF/IA0gEl0bIQRBAEF/IA8gE10bIQZBAEF/IBAgFF0bIQUMBAtBAEF/IA4gEV8bIQBBAEF/IA0gEl8bIQRBAEF/IA8gE18bIQZBAEF/IBAgFF8bIQUMAwtBACANvEH/////B3FBgYCA/AdJIBK8Qf////8HcUGBgID8B0lxayEEQQAgD7xB/////wdxQYGAgPwHSSATvEH/////B3FBgYCA/AdJcWshBkEAIBC8Qf////8HcUGBgID8B0kgFLxB/////wdxQYGAgPwHSXFrIQUgDrxB/////wdxQYCAgPwHSw0CQX9BACARvEH/////B3FBgYCA/AdJGyEADAILQn9CACALvUL///////////8Ag0KAgICAgICA+P8AVhshAQwCC0F/QQAgEbxB/////wdxQYCAgPwHSxshAAsgByAANgAMIAcgBDYACCAHIAY2AAQgByAFNgAADwsgByABNwAIIAcgAzcAAAtLAgF/An4gACABp0EPcUEEdGoiBCkDoAEhBSAEKQOoASEGIAAgASACEIEFIgApAAAhASAEIAYgACkACIM3A6gBIAQgASAFgzcDoAELUQIBfwJ+IAAgAadBD3FBBHRqIgQpA6ABIQUgBCkDqAEhBiAAIAEgAhCBBSIAKQAAIQEgBCAAKQAIIAZCf4WDNwOoASAEIAEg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AAwCCyAFMwAADAELIAU1AAALNwMAIARBEGokAAsWACAAIAAgASADp0H//wNxEKUGNwMAC2ABAn8gACABIAIgAadBBXZBAXFBA2wtAK60ASIFEPYEIQQCQAJAAkAgBUECaw4HAQICAgICAAILIAAgASAEKQAAEKMGDwsgACABIAQzAAAQowYPCyAAIAEgBDUAABCjBgvlAQEEfyMAQRBrIgckACAAIQQgAadBBXZBAXFBA2wtAK60ASEFIwBBEGsiBiQAIAFCgICABoNCgICABlEEfyAAIAGnQQR2QfgAcWpBGGoFIAYgBCABIAIQ7QQgBCAEIAEgBikDACAGKQMIENQBIAVBARDMBAshBCAGQRBqJAAgACAAKQA4IgEgBa18NwA4IAAgASAFIAcgB0EIakEBEM0EIQACQAJAAkACQCAFQQJrDgcBAgICAgIAAgsgBCAAKQAANwAADAILIAQgADMAABDcAQwBCyAEIAA1AAAQ3QELIAdBEGokAAusMgIDfwF8IwBBgCtrIgEkACABQQA6AIALQfClDygCACICBEAgASACNgL0CiABQZ7GADYC8AogAUGAC2pBgCBBuYgBIAFB8ApqEJ4IIQALQfSlDygCACICBEAgASACNgLkCiABQeDGADYC4AogAUGAC2ogAGpBgCBBgCAgACAAQYAgThtrQbmIASABQeAKahCeCCAAaiEAC0H4pQ8oAgAiAgRAIAEgAjYC1AogAUGGxgA2AtAKIAFBgAtqIABqQYAgQYAgIAAgAEGAIE4ba0G5iAEgAUHQCmoQngggAGohAAtB/KUPKAIAIgIEQCABIAI2AsQKIAFBksIANgLACiABQYALaiAAakGAIEGAICAAIABBgCBOG2tBuYgBIAFBwApqEJ4IIABqIQALQYCmDygCACICBEAgASACNgK0CiABQdscNgKwCiABQYALaiAAakGAIEGAICAAIABBgCBOG2tBuYgBIAFBsApqEJ4IIABqIQALQYSmDygCACICBEAgASACNgKkCiABQbEeNgKgCiABQYALaiAAakGAIEGAICAAIABBgCBOG2tBuYgBIAFBoApqEJ4IIABqIQALQYimDygCACICBEAgASACNgKUCiABQescNgKQCiABQYALaiAAakGAIEGAICAAIABBgCBOG2tBuYgBIAFBkApqEJ4IIABqIQALQYymDygCACICBEAgASACNgKECiABQY0WNgKACiABQYALaiAAakGAIEGAICAAIABBgCBOG2tBuYgBIAFBgApqEJ4IIABqIQALQZCmDygCACICBEAgASACNgL0CSABQawhNgLwCSABQYALaiAAakGAIEGAICAAIABBgCBOG2tBuYgBIAFB8AlqEJ4IIABqIQALQZSmDygCACICBEAgASACNgLkCSABQZ8yNgLgCSABQYALaiAAakGAIEGAICAAIABBgCBOG2tBuYgBIAFB4AlqEJ4IIABqIQALQZimDygCACICBEAgASACNgLUCSABQYYLNgLQCSABQYALaiAAakGAIEGAICAAIABBgCBOG2tBuYgBIAFB0AlqEJ4IIABqIQALQZymDygCACICBEAgASACNgLECSABQe4KNgLACSABQYALaiAAakGAIEGAICAAIABBgCBOG2tBuYgBIAFBwAlqEJ4IIABqIQALQaCmDygCACICBEAgASACNgK0CSABQdEpNgKwCSABQYALaiAAakGAIEGAICAAIABBgCBOG2tBuYgBIAFBsAlqEJ4IIABqIQALQaSmDygCACICBEAgASACNgKkCSABQbAaNgKgCSABQYALaiAAakGAIEGAICAAIABBgCBOG2tBuYgBIAFBoAlqEJ4IIABqIQALQaimDygCACICBEAgASACNgKUCSABQbIsNgKQCSABQYALaiAAakGAIEGAICAAIABBgCBOG2tBuYgBIAFBkAlqEJ4IIABqIQALQaymDygCACICBEAgASACNgKECSABQbIVNgKACSABQYALaiAAakGAIEGAICAAIABBgCBOG2tBuYgBIAFBgAlqEJ4IIABqIQALQbCmDygCACICBEAgASACNgL0CCABQZ/HADYC8AggAUGAC2ogAGpBgCBBgCAgACAAQYAgThtrQbmIASABQfAIahCeCCAAaiEAC0G0pg8oAgAiAgRAIAEgAjYC5AggAUHpxAA2AuAIIAFBgAtqIABqQYAgQYAgIAAgAEGAIE4ba0G5iAEgAUHgCGoQngggAGohAAtBuKYPKAIAIgIEQCABIAI2AtQIIAFBqx82AtAIIAFBgAtqIABqQYAgQYAgIAAgAEGAIE4ba0G5iAEgAUHQCGoQngggAGohAAtBwKYPKwMAIgNEAAAAAAAAAABiBEAgASADOQPICCABQb4fNgLACCAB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zKcPKAIAIgIEQCABIAI2ArQFIAFB1zM2ArAFIAFBgAtqIABqQYAgQYAgIAAgAEGAIE4ba0G5iAEgAUGwBWoQngggAGohAAtB0KcPKAIAIgIEQCABIAI2AqQFIAFBhj82AqAFIAFBgAtqIABqQYAgQYAgIAAgAEGAIE4ba0G5iAEgAUGgBWoQngggAGohAAtB1KcPKAIAIgIEQCABIAI2ApQFIAFB9cYANgKQBSABQYALaiAAakGAIEGAICAAIABBgCBOG2tBuYgBIAFBkAVqEJ4IIABqIQALQdinDygCACICBEAgASACNgKEBSABQcbiADYCgAUgAUGAC2ogAGpBgCBBgCAgACAAQYAgThtrQbmIASABQYAFahCeCCAAaiEAC0Hcpw8oAgAiAgRAIAEgAjYC9AQgAUGf4gA2AvAEIAFBgAtqIABqQYAgQYAgIAAgAEGAIE4ba0G5iAEgAUHwBGoQngggAGohAAtB4KcPKAIAIgIEQCABIAI2AuQEIAFBwMYANgLgBCABQYALaiAAakGAIEGAICAAIABBgCBOG2tBuYgBIAFB4ARqEJ4IIABqIQALQeSnDygCACICBEAgASACNgLUBCABQbrFADYC0AQgAUGAC2ogAGpBgCBBgCAgACAAQYAgThtrQbmIASABQdAEahCeCCAAaiEAC0Hopw8oAgAiAgRAIAEgAjYCxAQgAUGPxAA2AsAEIAFBgAtqIABqQYAgQYAgIAAgAEGAIE4ba0G5iAEgAUHABGoQngggAGohAAtB7KcPKAIAIgIEQCABIAI2ArQEIAFBuMMANgKwBCABQYALaiAAakGAIEGAICAAIABBgCBOG2tBuYgBIAFBsARqEJ4IIABqIQALQfCnDygCACICBEAgASACNgKkBCABQcocNgKgBCABQYALaiAAakGAIEGAICAAIABBgCBOG2tBuYgBIAFBoARqEJ4IIABqIQALQfSnDygCACICBEAgASACNgKUBCABQaQdNgKQBCABQYALaiAAakGAIEGAICAAIABBgCBOG2tBuYgBIAFBkARqEJ4IIABqIQALQfinDygCACICBEAgASACNgKEBCABQb4aNgKABCABQYALaiAAakGAIEGAICAAIABBgCBOG2tBuYgBIAFBgARqEJ4IIABqIQALQfynDygCACICBEAgASACNgL0AyABQaEbNgLwAyABQYALaiAAakGAIEGAICAAIABBgCBOG2tBuYgBIAFB8ANqEJ4IIABqIQALQYCoDysDACIDRAAAAAAAAAAAYgRAIAEgAzkD6AMgAUGTHjYC4AMgAUGAC2ogAGpBgCBBgCAgACAAQYAgThtrQauIASABQeADahCeCCAAaiEAC0GQqA8rAwAiA0QAAAAAAAAAAGIEQCABIAM5A9gDIAFB/Ro2AtADIAFBgAtqIABqQYAgQYAgIAAgAEGAIE4ba0GriAEgAUHQA2oQngggAGohAAtBoKgPKAIAIgIEQCABIAI2AsQDIAFBqCM2AsADIAFBgAtqIABqQYAgQYAgIAAgAEGAIE4ba0G5iAEgAUHAA2oQngggAGohAAtBpKgPKAIAIgIEQCABIAI2ArQDIAFBtSM2ArADIAFBgAtqIABqQYAgQYAgIAAgAEGAIE4ba0G5iAEgAUGwA2oQngggAGohAAtBqKgPKAIAIgIEQCABIAI2AqQDIAFBqyI2AqADIAFBgAtqIABqQYAgQYAgIAAgAEGAIE4ba0G5iAEgAUGgA2oQngggAGohAAtBrKgPKAIAIgIEQCABIAI2ApQDIAFB1xQ2ApADIAFBgAtqIABqQYAgQYAgIAAgAEGAIE4ba0G5iAEgAUGQA2oQngggAGohAAtBsKgPKAIAIgIEQCABIAI2AoQDIAFB+ssANgKAAyABQYALaiAAakGAIEGAICAAIABBgCBOG2tBuYgBIAFBgANqEJ4IIABqIQALQbSoDygCACICBEAgASACNgL0AiABQYkwNgLwAiABQYALaiAAakGAIEGAICAAIABBgCBOG2tBuYgBIAFB8AJqEJ4IIABqIQALQbioDygCACICBEAgASACNgLkAiABQe8UNgLgAiABQYALaiAAakGAIEGAICAAIABBgCBOG2tBuYgBIAFB4AJqEJ4IIABqIQALQbyoDygCACICBEAgASACNgLUAiABQZ8wNgLQAiABQYALaiAAakGAIEGAICAAIABBgCBOG2tBuYgBIAFB0AJqEJ4IIABqIQALQcCoDygCACICBEAgASACNgLEAiABQfgrNgLAAiABQYALaiAAakGAIEGAICAAIABBgCBOG2tBuYgBIAFBwAJqEJ4IIABqIQALQcSoDygCACICBEAgASACNgK0AiABQZ0/NgKwAiABQYALaiAAakGAIEGAICAAIABBgCBOG2tBuYgBIAFBsAJqEJ4IIABqIQALQcioDygCACICBEAgASACNgKkAiABQYE0NgKgAiABQYALaiAAakGAIEGAICAAIABBgCBOG2tBuYgBIAFBoAJqEJ4IIABqIQALQcyoDygCACICBEAgASACNgKUAiABQew+NgKQAiABQYALaiAAakGAIEGAICAAIABBgCBOG2tBuYgBIAFBkAJqEJ4IIABqIQALQdCoDygCACICBEAgASACNgKEAiABQbweNgKAAiABQYALaiAAakGAIEGAICAAIABBgCBOG2tBuYgBIAFBgAJqEJ4IIABqIQALQdSoDygCACICBEAgASACNgL0ASABQbghNgLwASABQYALaiAAakGAIEGAICAAIABBgCBOG2tBuYgBIAFB8AFqEJ4IIABqIQALQdioDygCACICBEAgASACNgLkASABQYXCADYC4AEgAUGAC2ogAGpBgCBBgCAgACAAQYAgThtrQbmIASABQeABahCeCCAAaiEAC0HcqA8oAgAiAgRAIAEgAjYC1AEgAUHmGjYC0AEgAUGAC2ogAGpBgCBBgCAgACAAQYAgThtrQbmIASABQdABahCeCCAAaiEAC0HgqA8rAwAiA0QAAAAAAAAAAGIEQCABIAM5A8gBIAFBuhk2AsABIAFBgAtqIABqQYAgQYAgIAAgAEGAIE4ba0GriAEgAUHAAWoQngggAGohAAtB8KgPKwMAIgNEAAAAAAAAAABiBEAgASADOQO4ASABQesfNgKwASABQYALaiAAakGAIEGAICAAIABBgCBOG2tBq4gBIAFBsAFqEJ4IIABqIQALQYCpDysDACIDRAAAAAAAAAAAYgRAIAEgAzkDqAEgAUHRHzYCoAEgAUGAC2ogAGpBgCBBgCAgACAAQYAgThtrQauIASABQaABahCeCCAAaiEAC0GQqQ8oAgAiAgRAIAEgAjYClAEgAUHD4gA2ApABIAFBgAtqIABqQYAgQYAgIAAgAEGAIE4ba0G5iAEgAUGQAWoQngggAGohAAtBlKkPKAIAIgIEQCABIAI2AoQBIAFB6+EANgKAASABQYALaiAAakGAIEGAICAAIABBgCBOG2tBuYgBIAFBgAFqEJ4IIABqIQALQZipDygCACICBEAgASACNgJ0IAFByeEANgJwIAFBgAtqIABqQYAgQYAgIAAgAEGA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pQGlAX6lAaUBpQGlAaUBpQGlAaUBpQFeX6UBOlxgYWJjZGVmGA6ZAaUBgwGEAaUBpQGlAaUBpQFdpQGlAaUBpQGlAaUBpQFqpQGlAaUBlQGJAaUBlgGXAaUBpQFwpQGlAZgBpQGlAaUBpQFvpQGlAaUBpQGlAaUBpQGlAZoBpQGbAZwBpQGlAX2lAaUBpQGjAZ0BngGlAaUBpQGlAaUBhQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAXufAaUBpQEZpQGlAaUBpQGjAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGlAaUBpQGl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lwwgEBDpAhCdAqwhAQsgAC0AvosERQRAAkAgAUJ/UgRAICZCtANWDQECQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAIBJBAmsOswMNDQ8PDw8KDQ0NBQ8PDwYPAgAADw0PDw0NDw8PDw8NCQ8PDw8PDwMPDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PBw8PDw0NDw8NDQ0NDQ0NDQ0PDQ0NDQ0NDw8PDw8NDw8PDQ0PDw0PDw0NDQ8NDQ8NDw8PDw8PDw8PDw8MDQ8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDwgEDw0PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDwINDw8PDw8PDw8PDw8PDw8PDw0PDw8PDw8PDw8PDw8PDw8PDw8PDw8NDQ8NDQ8NDQ0NDw0PDw8PDQ8PDw8PDw0PDw8PDw8PDw8PDw0NDw8CDw8PDw8LDw8PDw8PDw8PDw8PDw0PDw8PDw8PDw8PAQIPDw8PDw0PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw0ACyABQgBXDQ4gACgCqIsEQYAFaiADpxC7AiISRQ0OIBIQ8gZFDQwMDgsgIUJ/Ug0NIAFCAFcNDSAAIAOnENYGRQ0LDA0LIAFCAFUNCgwMCyABQgBXDQsgH1ANCSAAIAOnENYGRQ0JDAsLIANCgSB9IiZCEVYNCkIBICaGQoOACINCAFINCAwKCyAAKAKoiwQpA1ggL1INBwwJCyAeQoKoAX0iJkLPAFYEQCAeQquosYEEfUIDVA0HDAkLICanQQNrDksICAgICAgICAgICAYICAgGCAgICAgICAgICAgIBggICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgGCyAeQiZWBEAgHkKGCFENBgwICyAep0EBaw4kBwUHBQcFBQUHBwcHBwcFBwcHBwcHBwcHBwcHBwcHBwcHBwcHBQsgA0IBfSImQiVWDQYgJqdBAWsOJAYGBAYGBgYGBgYGBgYEBgYGBgYGBgYGBgQGBgYGBgYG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AgAgACABKAAAQf//AXE2AgAgASgABCIDQf0DcSECAkACQAJAAkAgA0EJdkEDcUEBaw4DAAECAwsgAkGABHIhAgwCCyACQYAIciECDAELIAJBgAxyIQILAkACQAJAAkAgA0ELdkEDcUEBaw4DAAECAwsgAkGAEHIhAgwCCyACQYAgciECDAELIAJBgDByIQILIAAgAiADQYLAAHFyNgIEIAEoAAgiA0HAH3EhAgJAAkACQAJAIANBBHZBA3FBAWsOAwABAgMLIAJBEHIhAgwCCyACQSByIQIMAQsgAkEwciECCyAAIAI2AgggACABKAAMQf+/A3E2AgwgASgACEGPIHEiAkGAIEYEQCAEQYAgNgIAQZLJAEGrDkGpESAEEOkCQQ8hAgsgACACENoHGiAAIAIQ2QcaIAAgAS0AEToAESAAIAEtABI6ABIgACABLQATOgATIAAgAS0AFDoAFCAAIAEtABU6ABUgACABLQAWOgAWIAAgAS0AFzoAFyAAIAEtABk6ABkgACABLQAaOgAaIAAgAS0AGzoAGyAAIAEtABw6ABwgACABLQAYOgAYIAAgAS0AHToAHSAAIAEtAB46AB4gACABLQAfOgAfIAAgAS0AIDoAICAAIAEtACE6ACEgBEEQaiQAC98EAQN/IwBBIGsiAyQAIABBADYAICAAQgA3ABggAEIANwAQIABCADcACCAAQgA3AAAgACABKAIAQf//AXE2AAAgASgCBCIEQf0DcSECAkACQAJAAkAgBEEJdkEDcUEBaw4DAAECAwsgAkGABHIhAgwCCyACQYAIciECDAELIAJBgAxyIQILAkACQAJAAkAgBEELdkEDcUEBaw4DAAECAwsgAkGAEHIhAgwCCyACQYAgciECDAELIAJBgDByIQILIAAgAiAEQYLAA3FyNgAEIAEoAggiBEHAH3EhAgJAAkACQAJAIARBBHZBA3FBAWsOAwABAgMLIAJBEHIhAgwCCyACQSByIQIMAQsgAkEwciECCyAAIAI2AAggACABKAIMQf+/A3E2AAwCQAJAAkACQCABKAIIQY8gcSICQQFqDhEBAwMDAwMDAwMDAwMDAwMDAwALIAJBgSBrQQ9JDQIgAyACNgIAQZLJAEGaD0G9wAAgAxDpAgwBCyADQZirDygCABD8ATYCEEGSyQBBng9BuSUgA0EQahDpAgtBDyEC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AxA2DAELIAEgAhA3CxC0CAsLACAAIAEQORC0CAt/AQR/IwAiASEEQYAgIQIgAUEQQYAgIAAbayIDJAAgAyEBIAAEQEGBICECIAAhAQtBACEAAkAgASACEDoQtAgiAkEASA0AAkAgAgRAIAEtAABBL0YNAQtBmKsPQSw2AgAMAQsgASADRwRAIAEhAAwBCyABEKgIIQALIAQkACAAC2oCAX8BfkFBIQMCQCABDQBBACEDIAJFDQACQAJAAkAgAEEDaw4FAQICAgACCyACQoAgNwMIIAJCgCA3AwBBAA8LIAIjAiMBa60iBDcDCCACIAQ3AwBBAA8LIAJCfzcDCCACQn83AwALIAMLFQBBKkG5fyAAQSpGG0EqIAAbELQIC4EBAgF/AX4CQAJAIAC9IgJCNIinQf8PcSIBQf8PRwRAIAENASACQgyGIgJQBEBBgICAgHgPC0GBeCEBIAJCAFMNAgNAIAFBAWshASACQgGGIgJCAFkNAAsMAgtB/////wdBgICAgHggAkL/////////B4NQGw8LIAFB/wdrIQELIAELiwQBA38gAkGABE8EQCACBEAgACABIAL8CgAACyAADwsgACACaiEDAkAgACABc0EDcUUEQAJAIABBA3FFBEAgACECDAELIAJFBEAgACECDAELIAAhAgNAIAIgAS0AADoAACABQQFqIQEgAkEBaiICQQNxRQ0BIAIgA0kNAAsLIANBfHEhBAJAIANBwABJDQAgAiAEQUBqIgVLDQADQCACIAEoAgA2AgAgAiABKAIENgIEIAIgASgCCDYCCCACIAEoAgw2AgwgAiABKAIQNgIQIAIgASgCFDYCFCACIAEoAhg2AhggAiABKAIcNgIcIAIgASgCIDYCICACIAEoAiQ2AiQgAiABKAIoNgIoIAIgASgCLDYCLCACIAEoAjA2AjAgAiABKAI0NgI0IAIgASgCODYCOCACIAEoAjw2AjwgAUFAayEBIAJBQGsiAiAFTQ0ACwsgAiAETw0BA0AgAiABKAIANgIAIAFBBGohASACQQRqIgIgBEkNAAsMAQsgA0EESQRAIAAhAgwBCyACQQRJBEAgACECDAELIANBBGshBCAAIQIDQCACIAEtAAA6AAAgAiABLQABOgABIAIgAS0AAjoAAiACIAEtAAM6AAMgAUEEaiEBIAJBBGoiAiAETQ0ACwsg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ACACQQdJDQAgACABOgADIANBBGsgAToAACACQQlJDQAgAEEAIABrQQNxIgRqIgMgAUH/AXFBgYKECGwiATYCACADIAIgBGtBfHEiBGoiAkEEayABNgIAIARBCUkNACADIAE2AgggAyABNgIEIAJBCGsgATYCACACQQxrIAE2AgAgBEEZSQ0AIAMgATYCGCADIAE2AhQgAyABNgIQIAMgATYCDCACQRBrIAE2AgAgAkEUayABNgIAIAJBGGsgATYCACACQRxrIAE2AgAgBCADQQRxQRhyIgRrIgJBIEkNACABrUKBgICAEH4hBSADIARqIQEDQCABIAU3AxggASAFNwMQIAEgBTcDCCABIAU3AwAgAUEgaiEBIAJBIGsiAkEfSw0ACwsLOAEBf0H4qw8oAgAiAgRAA0AgACACKAIARgRAIAIPCyABBEAgASACNgIACyACKAIkIgINAAsLQQALlwIBA38gBEL/n4CAgIB8g0IAUgRAQZirD0EcNgIAQX8PCyAAQf////8HTwRAQZirD0EwNgIAQX8PC0FBQVAgAkEQcRshBgJ/IARCgGCDIQQCQAJAIAJBIHEEQEGAgAQgAEEPakFwcSIFQShqENAIIgMNAUFQDAMLIAAgASACIAMgBEEoEMwIIgVBCGogBRBHIgdBAE4EQCAFIAM2AgwMAgsgBRDNCCAHDAILIANBACAFEP0HIAMgBWoiBSADNgIAIAVCgYCAgHA3AwgLIAUgATYCICAFIAQ3AxggBSACNgIQIAUgADYCBCAFQfirDygCADYCJEH4qw8gBTYCACAFKAIACyIAIAZBQSACQSBxGyAAQUFHGxC0CAu+AQEEfyMAQRBrIgMkACADQQA2AgwCQCABQQAgACADQQxqEP4HIgIbRQRAQWQhAQwBCyABIAIoAgRHBEBBZCEBDAELIAIoAiQhBAJAIAMoAgwiBQRAIAUgBDYCJAwBC0H4qw8gBDYCAAsgAigCECIEQSBxRQRAIAAgASACKAIgIAQgAigCDCACKQMYEEUaCyACKAIIBEAgAigCABDNCAtBACEBIAItABBBIHENACACEM0ICyADQRBqJAAgARC0CAtfAQF/IwBBEGsiAyQAIAMCfyABQcAAcUUEQEEAIAFBgICEAnFBgICEAkcNARoLIAMgAkEEajYCDCACKAIACzYCAEGcfyAAIAFBgIACciADEC8QtAghASADQRBqJAAgAQteAQF/IwBBEGsiBCQAIAQCfyACQcAAcUUEQEEAIAJBgICEAnFBgICEAkcNARoLIAQgA0EEajYCDCADKAIACzYCACAAIAEgAkGAgAJyIAQQLxC0CCECIARBEGokACACC1kBAX8gACAAKAJIIgFBAWsgAXI2AkggACgCACIBQQhxBEAgACABQSByNgIAQX8PCyAAQgA3AgQgACAAKAIsIgE2AhwgACABNgIUIAAgASAAKAIwajYCEEEAC8QBAQN/AkAgAigCECIDBH8gAwUgAhCDCA0BIAIoAhALIAIoAhQiBGsgAUkEQCACIAAgASACKAIkEQMADwsCQAJAIAIoAlBBAEgNACABRQ0AIAEhAwNAIAAgA2oiBUEBay0AAEEKRwRAIANBAWsiAw0BDAILCyACIAAgAyACKAIkEQMAIgQgA0kNAiABIANrIQEgAigCFCEEDAELIAAhBUEAIQMLIAQgBSABEPQHGiACIAIoAhQgAWo2AhQgASADaiEECyAECyUAIAAgASACbCIAIAMQhAgiAyAARgRAIAJBACABGw8LIAMgAW4LgQEBAn8jAEEQayICJAAgAiABOgAPAkACQCAAKAIQIgMEfyADBSAAEIMIDQIgACgCEAsgACgCFCIDRg0AIAAoAlAgAUH/AXFGDQAgACADQQFqNgIUIAMgAToAAAwBCyAAIAJBD2pBASAAKAIkEQMAQQFHDQAgAi0ADxoLIAJBEGokAAvsAQECfwJAAkBB/KUCKAIAIgFBAE4EQCABRQ0BQZSsDygCACABQf////8DcUcNAQsCQCAAQf8BcSIBQYCmAigCAEYNAEHEpQIoAgAiAkHApQIoAgBGDQBBxKUCIAJBAWo2AgAgAiAAOgAADAILQbClAiABEIYIDAELQfylAkH8pQIoAgAiAUH/////AyABGzYCAAJAAkAgAEH/AXEiAkGApgIoAgBGDQBBxKUCKAIAIgFBwKUCKAIARg0AQcSlAiABQQFqNgIAIAEgADoAAAwBC0GwpQIgAhCGCAtB/KUCKAIAGkH8pQJBADYCAAsLHgACfyACRQRAIAAgARBIDAELIAAgASACEEkLELQIC0cBAX8jAEEQayIEJAAgBCACNgIMIAQgATYCCCAAIARBCGpBASADIARBBGoQShDHCCECIAQoAgQhASAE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DQALIAELtAQAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkAgAUEJaw4SAAECBQMEBgcICQoLDA0ODxAREgsgAiACKAIAIgFBBGo2AgAgACABKAIANgIADwsgAiACKAIAIgFBBGo2AgAgACABNAIANwMADwsgAiACKAIAIgFBBGo2AgAgACABNQIANwMADwsgAiACKAIAIgFBBGo2AgAgACABNAIANwMADwsgAiACKAIAIgFBBGo2AgAgACABNQIANwMADwsgAiACKAIAQQdqQXhxIgFBCGo2AgAgACABKQMANwMADwsgAiACKAIAIgFBBGo2AgAgACABMgEANwMADwsgAiACKAIAIgFBBGo2AgAgACABMwEANwMADwsgAiACKAIAIgFBBGo2AgAgACABMAAANwMADwsgAiACKAIAIgFBBGo2AgAgACABMQAANwMADwsgAiACKAIAQQdqQXhxIgFBCGo2AgAgACABKQMANwMADwsgAiACKAIAIgFBBGo2AgAgACABNQIANwMADwsgAiACKAIAQQdqQXhxIgFBCGo2AgAgACABKQMANwMADwsgAiACKAIAQQdqQXhxIgFBCGo2AgAgACABKQMANwMADwsgAiACKAIAIgFBBGo2AgAgACABNAIANwMADwsgAiACKAIAIgFBBGo2AgAgACABNQIANwMADwsgAiACKAIAQQdqQXhxIgFBCGo2AgAgACABKwMAOQMADwsgACACEMQICwuIAQICfwF+IABCgICAgBBaBEADQCABQQFrIgEgACIEIABCCoAiAEIKfn2nQTByOgAAIARC/////58BVg0ACwsgAKchAiAAQgpaBEADQCABQQFrIgEgAiIDIAJBCm4iAkEKbGtBMHI6AAAgA0HjAEsNAAsLIAIEQCABQQFrIgEgAkEwcjoAAAsgAQttAQF/IwBBgAJrIgUkAAJAIAIgA0wNACAEQYDABHENACAFIAEgAiADayIDQYACIANBgAJJIgIbEP0HIAJFBEADQCAAIAVBgAIQvgggA0GAAmsiA0H/AUsNAAsLIAAgBSADEL4ICyAFQYACaiQAC+wXAxF/AXwDfiMAQbAEayIMJAAgDEEANgKsBAJAIAG9IhlCAFMEQEEBIRBBow8hEyABmiIBvSEZDAELIARBgBBxBEBBASEQQaYPIRMMAQtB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cjoAACABIAe3oUQAAAAAAAAwQKIhAQJAIAZBAWoiByAMQZAEamtBAUcNACABRAAAAAAAAAAAYSAIcQ0AIAZBLjoAASAGQQJqIQcLIAFEAAAAAAAAAABiDQALQX8hCiADQfv///8HIBAgEiANayIJamtKDQAgAEEgIAIgA0ECaiAHIAxBkARqayIGIAZBAmsgA0gbIAYgAxsiCCAJIA5qaiIHIAQQwgggACAPIA4QvgggAEEwIAIgByAEQYCABHMQwgggACAMQZAEaiAGEL4IIABBMCAIIAZrQQBBABDCCCAAIA0gCRC+CCAAQSAgAiAHIARBgMAAcxDCCCACIAcgAiAHShshCgsgDEGwBGokACAKC+oEAgR+A38gASABKAIAQQdqQXhxIgFBEGo2AgAgACABKQMAIQMgASkDCCEFIwBBIGsiASQAIAVC////////P4MhAgJ+IAVCMIhC//8BgyIEpyIAQYH4AGtB/Q9NBEAgAkIEhiADQjyIhCECIABBgPgAa60hBAJAIANC//////////8PgyIDQoGAgICAgICACFoEQCACQgF8IQIMAQsgA0KAgICAgICAgAhSDQAgAkIBgyACfCECC0IAIAIgAkL/////////B1YiABshAyAArSAEfAwBCwJAIAIgA4RQDQAgBEL//wFSDQAgAkIEhiADQjyIhEKAgICAgICABIQhA0L/DwwBCyAAQf6HAUsEQEIAIQNC/w8MAQtBgPgAQYH4ACAEUCIHGyIIIABrIgZB8ABKBEBCACEDQgAMAQsgAiACQoCAgICAgMAAhCAHGyECQQAhByAAIAhHBEAgAUEQaiADIAJBgAEgBmsQ1wggASkDECABKQMYhEIAUiEHCwJAIAZBwABxBEAgAiAGQUBqrYghA0IAIQIMAQsgBkUNACACQcAAIAZrrYYgAyAGrSIEiIQhAyACIASIIQILIAEgAzcDACABIAI3AwggASkDCEIEhiABKQMAIgJCPIiEIQMCQCAHrSACQv//////////D4OEIgJCgYCAgICAgIAIWgRAIANCAXwhAwwBCyACQoCAgICAgICACFINACADQgGDIAN8IQMLIANCgICAgICAgAiFIAMgA0L/////////B1YiABshAyAArQshAiABQSBqJAAgBUKAgICAgICAgIB/gyACQjSGhCADhL85AwALpQMBA38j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ASACdCIEcUUEQEH4vw8gBCAFcjYCACADIAA2AgAgACADNgIYDAELIAFBGSACQQF2a0EAIAJBH0cbdCECIAMoAgAhBQNAIAUiAygCBEF4cSABRg0CIAJBHXYhBSACQQF0IQIgAyAFQQRxaiIEKAIQIgUNAAsgBCAANgIQIAAgAzYCGAsgACAANgIMIAAgADYCCA8LIAMoAggiASAANgIMIAMgADYCCCAAQQA2AhggACADNgIMIAAgATYCCAsLVwIBfwF+AkAgAK1CB3xC+P///x+DQdSnAigCACIArXwiAkL/////D1gEQCACpyIBPwBBEHRNDQEgARBbDQELQZirD0EwNgIAQX8PC0HUpwIgATYCACAACx8AIABBASABIAFBAU0bNgIMIAAgADYCCCAAQQhqCAALbwECfiAAIAIgA34gA0IgiCICIAFCIIgiBH58IANC/////w+DIgMgAUL/////D4MiAX4iBUIgiCADIAR+fCIDQiCIfCABIAJ+IANC/////w+DfCIBQiCIfDcDCCAAIAVC/////w+DIAFCIIaENwMAC1ABAX4CQCADQcAAcQRAIAEgA0FAaq2GIQJCACEBDAELIANFDQAgAiADrSIEhiABQcAAIANrrYiEIQIgASAEhiEBCyAAIAE3AwAgACACNwMIC6IGAgZ+A38jAEEQayIMJAACQAJAIAEgA1ogAiAEWiACIARRG0UEQCAFRQRADAILIAUgATcDACAFIAI3AwgMAQsgBFAEQAJAIAIgA1QEQCACIAN5IgeGIAFCAYggB0J/hYiEIgggCCADIAeGIglCIIgiAoAiBCACfn0hAyABIAeGIgFC/////w+DIQogAUIgiCEBIAlC/////w+DIQYDQAJAIARC/////w9YBEAgBCAGfiADQiCGIAGEWA0BCyAEQgF9IQQgAiADfCIDQoCAgIAQVA0BCwsgASAIQiCGhCAEIAl+fSIIIAggAoAiAyACfn0hAQNAAkAgA0L/////D1gEQCADIAZ+IAFCIIYgCoRYDQELIANCAX0hAyABIAJ8IgFCgICAgBBUDQELCyAIQiCGIAqEIAMgCX59IAeIIQFCACEKDAELIAIgAiADgCIKIAN+fSADeSIJhiABQgGIIAlCf4WIhCILIAsgAyAJhiIIQiCIIgKAIgQgAn59IQMgASAJhiIBQv////8PgyEHIAFCIIghASAIQv////8PgyEGA0ACQCAEQv////8PWARAIAQgBn4gA0IghiABhFgNAQsgBEIBfSEEIAIgA3wiA0KAgICAEFQNAQsLIAtCIIYgAYQgBCAIfn0iCyALIAKAIgMgAn59IQEDQAJAIANC/////w9YBEAgAyAGfiABQiCGIAeEWA0BCyADQgF9IQMgASACfCIBQoCAgIAQVA0BCwsgC0IghiAHhCADIAh+fSAJiCEBCyADIARCIIZ8IQYgBUUNAiAFQgA3AwggBSABNwMADAILIAR5pyACeadrIg1BAE4EQCAMIAMgBCANENcIIAwpAwAhBCAMKQMIIQMDQCACIAQgAUJ/hXwgBFStIAMgAkJ/hXx8IgpCP4ciByADg30gASAEIAeDIgdUrX0hAiADQj+GIARCAYiEIQQgBkIBhiAKQj+IhCEGIAEgB30hASANIg5BAWshDSADQgGIIQMgDg0ACwsgBUUNACAFIAI3AwggBSABNwMAC0IAIQoLIAAgBjcDACAAIAo3AwggDEEQaiQAC08BAX9BASAAIABBAU0bIQECQANAIAEQzAgiAA0BQezDDygCACIABEAgABEHAAwBCwtBBBDjCCIAQdCiAjYCACAAQfSiAkGCBBDmCAALIAALaAEDfyMAIQIgAEGYowI2AgAGQCAAQQRqIQQgARCqCCIDQQ1qENkIIgJBADYCCCACIAM2AgQgAiADNgIAIAJBDGohAiADQQFqIgMEQCACIAEgA/wKAAALIAQgAjYCABkgAiQACQALIAALYAEBfyMAQRBrIgIkACABQff///8HSQRAAkAgAUEKTQRAIAAgAToACwwBCyACQQRqIAEQ3AggACACKAIMNgIIIAAgAikCBDcCACAAKAIAIQALIAJBEGokACAADwsQzQEACy8BAn8gAUF4cUEIaiICENkIIQMgACACQYCAgIB4cjYCCCAAIAE2AgQgACADNgIACzIBAX8jAEEgayIBJAAgASABKAIcNgIQIAEgASkCFDcDCCAAIAFBCGoQ3gggAUEgaiQACy8AIAAsAAtBAEgEQCAAKAIIGiAAKAIAEM0ICyAAIAEoAgg2AgggACABKQIANwIAC00BAX8gAUH3////B08EQBDNAQALQfb///8HIAFBCiAAKAIIQf////8HcUEBayAALAALQQBOGyIAQQF0IgIgASACSxsgAEHz////A0sbC9EBAQR/IwBBMGsiAyQAIAEoAgAhBSABKAIEIQYgASwACyEEIAMgAjYCHCADIAYgBCAEQQBIIgQbNgIoIAMgBSABIAQbNgIkIAMgAhCqCDYCICADIAMpAiQ3AxAgAyADKQIcNwMIIAAgA0EIaiIEKAIEIgEgA0EQaiIFKAIEIgJqENsIGiAAKAIAIAAgACwAC0EASBshACACBEAgACAFKAIAIAL8CgAACyAAIAJqIQAgAQRAIAAgBCgCACAB/AoAAAsgACABakEAOgAAIANBMGokAAs+AQJ/IwAhAgZABkBBCBDjCCEBGAEgASAAENoIIgBByKMCNgIAGSACJAAgARDkCAkACyAAQdSjAkE1EOYIAAsXACAAKQMAQoB+g0KA1qyZ9MiTpsMAUQvyAwEJfyMAIQkGQCMAQRBrIgMkAEEBIABB3wBqQXBxIgYiACAAQQFNGyICIgAgAEEPakFwcSIEIAAgBEsbIgBBD3FFBEAgA0EMakEQIAAQ0gghAEEAIAMoAgwgABshAQsgA0EQaiQAIAEiAEUEQAJ/QQAhAyMAQSBrIgEkACACQQNqQQJ2IQdB8MMPKAIAIgBFBEBBjMQPQYCB9AM2AgBB8MMPQYzEDzYCAEGMxA8hAAsgB0EBaiEEA0ACQAJAAkAgAEGAyA9GBEBBACEFDAELIABBBGoiBUEPcQ0BIAAvAQIiAiAEa0EDcUEAIAIgBEsbIARqIgggAkkEQCAAIAIgCGsiAjsBAiAAIAJB//8DcUECdGoiACAIOwECIABBADsBACAAQQRqIgVBD3FFDQEgAUG1jQE2AgggAUGnATYCBCABQaQrNgIAEOcIAAsgAiAHTQ0CIAAvAQAhAgJAIANFBEBB8MMPIAJBAnRBgMQPajYCAAwBCyADIAI7AQALIABBADsBAAsgAUEgaiQAIAUMAwsgAUG1jQE2AhggAUGSATYCFCABQaQrNgIQEOcIAAsgACEDIAAvAQBBAnRBgMQPaiEADAALAAshAAsZIAkkABDqCAALIAAEQCAGBEAgAEEAIAb8CwALIABB0ABqDwsQ6ggAC4kCAQZ/IwAhAgZAAkACQCAAQdAAayIAQYDED0kNACAAQYDID08NAEEAIQIgAEECayEEIABBBGshAUHwww8oAgAiBSEDAkADQAJAIAMiAEUNACAAQYDID0YNACABIAAgAC8BAiIDQQJ0akYEQCAAIAQvAQAgA2o7AQIMAwsgACABIAQvAQAiBkECdGpGBEAgBCADIAZqOwEAIAJFBEBB8MMPIAE2AgAgASAALwEAOwEADAQLIAIgAUGAxA9rQQJ2OwEADAMFIAAvAQBBAnRBgMQPaiEDIAAhAgwCCwALCyABIAVBgMQPa0ECdjsBAEHwww8gATYCAAsMAQsgABDNCAsZIAIkABDqCAALC2sBAX8gAEEBRwRAIAFBJGsoAgAQ6wgACyMAIQICQCABQSBqIgFFDQAgAUEkayIAIAAoAgAiAEEBazYCACAAQQFHDQAgAUHMAGsoAgAiAARABkAgASAAEQEAGhkgAiQAEOoIAAsLIAEQ5AgLC4cBAQF/QejDD0Howw8oAgBBAWo2AgAgAEEka0EANgIAIABByABrQdynAigCADYCAEHYpwIoAgAhAyAAQRhrQYMENgIAIABBIGtCgNasmfTIk6bDADcDACAAQcwAayACNgIAIABB0ABrIgIgATYCACAAQcQAayADNgIAIAJBATYCLCACQTBqCAELBgAQ1QcAC9QBAQR/IwBBMGsiACQAAkACQEHkww8oAgAiAQRAIAFBMGoiAhDiCEUNASAAIAIpAwBCgdasmfTIk6bDAFIEfyABQdAAagUgASgCLAs2AiwgASgCACIBKAIEIQJB3KICIAEgAEEsakHcogIoAgAoAhARAwANAiAAIAI2AhQgAEHgpwIoAgA2AhAQ5wgACxDnCAALIABB4KcCKAIANgIgEOcIAAtB4KcCKAIAIQEgACAAKAIsIgMgAygCACgCCBEBADYCCCAAIAI2AgQgACABNgIAEOcIAAsRAEHgpwJBysMANgIAEOoIAAtIAQJ/IwAhAAJAAkAGQEHkww8oAgAiAUUNASABQTBqEOIIIQAZIAAkABDqCAALIAANAQtB2KcCKAIAEOsIAAsgASgCDBDrCAALxQEBA38jACEDBkAGQCAAEQcAEOcIBwEhACADJAAgAEEwayECAkAgACkDAEKAfoNCgNasmfTIk6bDAFEEQCAAQRxrIgEgASgCACIBIAFBH3UiAXMgAWtBAWo2AgBB5MMPKAIAIgEgAkcEQCAAQSBrIAE2AgBB5MMPIAI2AgALQejDD0Howw8oAgBBAWs2AgAgAEEIaygCABoMAQtB5MMPKAIARQRAQeTDDyACNgIADAELEOoIAAsQ5wgACxkgAyQAEOoIAAsACwcAIAAQzQgLDQAgACgCBCABKAIERgstACACRQRAIAAoAgQgASgCBEYPCyAAIAFGBEBBAQ8LIAAoAgQgASgCBBCmCEUL3QQBB38jAEHQAGsiBCQAAkACQCAAKAIEIAEoAgRGBEBBASEIDAELIwBBQGoiAyQAIAEgASgCACIFQQhrKAIAIglqIQYCQCAFQQRrKAIAIgcoAgRBlJ8CKAIARgRAQQAgBiAJGyEFDAELIAYgASIFTARAIANCADcCFCADQQA2AhAgA0GQnwI2AgwgAyABNgIIIAMgBzYCBCADQgA3AhwgA0IANwIkIANCADcCLCADQQA2AjwgA0KBgICAgICAgAE3AjQgByADQQRqIAYgBkEBQQAgBygCACgCFBEXACADKAIcDQELIANCADcCFCADQQA2AhAgA0HgngI2AgwgAyABNgIIIANBkJ8CNgIEIANCADcCHCADQgA3AiQgA0IANwIsIANCADcAMyADQQA2AjwgA0EBOgA7IAcgA0EEaiAGQQFBACAHKAIAKAIYERQAQQAhBQJAAkAgAygCKA4CAAECCyADKAIYQQAgAygCJEEBRhtBACADKAIgQQFGG0EAIAMoAixBAUYbIQUMAQsgAygCHEEBRwRAIAMoAiwNASADKAIgQQFHDQEgAygCJEEBRw0BCyADKAIUIQULIANBQGskACAFIgFFDQAgAigCACIIRQ0BIARBGGpBAEE4/AsAIARBAToASyAEQX82AiAgBCAANgIcIAQgATYCFCAEQQE2AkQgASAEQRRqIAhBASABKAIAKAIcEREAIAQoAiwiAUEBRgRAIAIgBCgCJDYCAAsgAUEBRiEICyAEQdAAaiQAIAgPCyAEQZ3ZADYCCCAEQecDNgIEIARB5Co2AgAQ5wgAC3YBAX8gACgCJCIDRQRAIAAgAjYCGCAAIAE2AhAgAEEBNgIkIAAgACgCODYCFA8LAkACQCAAKAIUIAAoAjhHDQAgACgCECABRw0AIAAoAhhBAkcNASAAIAI2AhgPCyAAQQE6ADYgAEECNgIYIAAgA0EBajYCJAsLHAAgACgCBCABKAIIKAIERgRAIAEgAiADEPAICws1ACAAKAIEIAEoAggoAgRGBEAgASACIAMQ8AgPCyAAKAIIIgAgASACIAMgACgCACgCHBERAAuaAQAgAEEBOgA1AkAgAiAAKAIERw0AIABBAToANAJAIAAoAhAiAkUEQCAAQQE2AiQgACADNgIYIAAgATYCECADQQFHDQIgACgCMEEBRg0BDAILIAEgAkYEQCAAKAIYIgJBAkYEQCAAIAM2AhggAyECCyAAKAIwQQFHDQIgAkEBRg0BDAILIAAgACgCJEEBajYCJAsgAEEBOgA2CwuKAgACQCAAIAEoAgggBBDuCARAIAIgASgCBEcNASABKAIcQQFGDQEgASADNgIcDwsgACABKAIAIAQQ7ggEQAJAIAEoAhAgAkcEQCACIAEoAhRHDQELIANBAUcNAiABQQE2AiAPCyABIAM2AiACQCABKAIsQQRGDQAgAUEAOwE0IAAoAggiACABIAIgAkEBIAQgACgCACgCFBEXACABLQA1QQFGBEAgAUEDNgIsIAEtADRFDQEMAwsgAUEENgIsCyABIAI2AhQgASABKAIoQQFqNgIoIAEoAiRBAUcNASABKAIYQQJHDQEgAUEBOgA2DwsgACgCCCIAIAEgAiADIAQgACgCACgCGBEUAAsLpgEAAkAgACABKAIIIAQQ7ggEQCACIAEoAgRHDQEgASgCHEEBRg0BIAEgAzYCHA8LIAAgASgCACAEEO4IRQ0AAkAgASgCECACRwRAIAIgASgCFEcNAQsgA0EBRw0BIAFBATYCIA8LIAEgAjYCFCABIAM2AiAgASABKAIoQQFqNgIoAkAgASgCJEEBRw0AIAEoAhhBAkcNACABQQE6ADYLIAFBBDYCLAsLOQAgACABKAIIIAUQ7ggEQCABIAIgAyAEEPMIDwsgACgCCCIAIAEgAiADIAQgBSAAKAIAKAIUERcACxwAIAAgASgCCCAFEO4IBEAgASACIAMgBBDzCAsLBgBBoMgACzgBAn8gAEGYowI2AgAgACgCBCICQQRrIgEgASgCAEEBayIBNgIAIAFBAEgEQCACQQxrEM0ICyAACw0AIAAQ+QgaIAAQzQgLBwAgACgCBAsTACAAIAEgAkEAQQBBABBgELQIC+ABAQJ/IwBBEGsiBiQAIAAgASACIAMgBEEAEGEhBQJ/AkAgAUEBRw0AIAVBTkcNAEFOIQUCQAJAIAJBP2sOBQEBAgAAAgsgBCgCAEEPTQRAQWQQtAgMAwsgBkEINgIEIABBAUEVQRQgAiACQcIARhsiBSAFQcMARhsgBkEIaiAGQQRqQQAQYSIFQQBIDQEgAyAGNAIINwMAIAMgBigCDDYCCCAEQRA2AgAMAQsgAEEBQSNBHSACIAJBP0YbIgUgBUHAAEYbIAMgBEEAEGEhBQsgBRC0CAshBSAGQRBqJAAgBQvLAgEFfyABKAIUIQQgACABIAJBAEEAQQAQYxC0CCICQQBOBEAgBCEAIwBBIGsiBSQAAkAgASgCECIERQ0AIAEoAhQiA0UNACADQQxJDQADQAJAIAQiAygCBEEBRw0AIAMoAggiBEEjRgR/QcAABSAEQR1HDQEgBg0BQT8LIQYgBUEcaiADQQxqQQQQ9AcaIAUgBTQCHDcDACAFQRxqIANBEGpBBBD0BxogBSAFNAIcNwMICyADKAIAIgRBDE8EQCADIARBA2pBfHEiB2ohBCAHQQxqIAEoAhAgASgCFGogA2tJDQELCyAGRQ0AIAAgASgCFCIEa0EbTQRAIAEgASgCGEEIcjYCGAwBCyABIARBHGo2AhQgAyADKAIAQQNqQXxxaiIDIAY2AgggA0KcgICAEDcCACADQQxqIAVBEBD0BxoLIAVBIGokAAsgAgsTACAAIAEgAkEAQQBBABBkELQIC+YBAgJ/AX4jAEEQayIGJAAgACABIAIgAyAEQQAQZSEFAn8CQCABQQFHDQAgBUFORw0AQU4hBQJAAkAgAkE/aw4FAQECAAACCyAEQQ9NBEBBZBC0CAwDCyADKQMAIgdCgICAgAh8QoCAgIAQWgRAQfZ+ELQIDAMLIAYgAygCCDYCDCAGIAc+AgggAEEBQRVBFCACIAJBwgBGGyIFIAVBwwBGGyAGQQhqQQhBABBlIQUMAQsgAEEBQSNBHSACIAJBP0YbIgUgBUHAAEYbIAMgBEEAEGUhBQsgBRC0CAshBSAGQRBqJAAgBQsGACAAJAALEAAjACAAa0FwcSIAJAAgAAsEACMACwMAAAsSACAAQQh0IABBCHZyQf//A3ELC+ChAkQAQYAIC/OOAShzeXMpIGRlbGl2ZXJpbmcgJXMgey5zaV9jb2RlID0gJWQsIC5zaV9hZGRyID0gJSNsbHh9ACwiYXBwZW5kIjp0cnVlfQAsImFwcGVuZCI6ZmFsc2V9AChzeXMpIGRlbGl2ZXJpbmcgJXMsIHsuc2lfY29kZSA9ICVkfQB7Im1vZGUiOiJpbmhlcml0In0AeyJtb2RlIjoibnVsbCJ9AHsibW9kZSI6InBpcGUifQAwMTIzNDU2Nzg5YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXoAYmFkIHBoZHIgZmlsZXN6AC9kZXYvdHR5AGV4ZWN1dGFibGUgZmlsZSBlbXB0eQBhcml0eQBzY2hlZF9nZXRhZmZpbml0eQBtbWFwKCUjbGx4LCAlI2xseCkgcmFuIG91dCBvZiBob3N0IG1lbW9yeQBmYWlsZWQgdG8gcmVzZXJ2ZSBzdGFjayBtZW1vcnkAYW5jaWxsYXJ5AHBhdGhfY29ubmVjdGVkX2RpcmVjdGx5AHBhdGhfY29ubmVjdGVkX2xhemlseQBzb2NrZXQgZmFtaWx5AFVpbnQ4QXJyYXkAZ2V0dGltZW9mZGF5AHNvY2thZGRyX2luX2xpbnV4AHNvY2thZGRyX2luNl9saW51eABzb2NrYWRkcl91biBwYXRoIHRvbyBsb25nIGZvciBsaW51eABMaW51eAAhbmF1eABtaXNzaW5nIHN5c2NhbGwgMHglMDNsbHgAJTAxMmxseC0lMDEybGx4AG5vdCBlbm91Z2ggdmlydHVhbCBtZW1vcnkgKCVseCAvICVseCBwYWdlcykgdG8gbWFwIHNpemUgJWxseABwcm9ncmFtIGhlYWRlcnMgYXJlbid0IG9yZGVyZWQsIGV4cGVjdGVkICVsbHggPj0gJWxseABtaXNzaW5nIGlvY3RsICUjbGx4AG5vdCBlbm91Z2ggdmlydHVhbCBtZW1vcnkgKCVseCAvICUjbHggcGFnZXMpIHRvIG1hcCBzaXplICUjbGx4AHRvbyBtYW55IHRocmVhZHMgbG9ja2VkIHBhZ2UgJSNsbHgAdW5yZWNvZ25pemVkIHNpZ2FjdGlvbigpIGZsYWdzOiAlI2xseABjb3VsZG4ndCBzY2hsZXAgbmV3IHNpZ2FsdHN0YWNrOiAlI2xseABmdXRleAByZHgAcmN4AHJieAByYXgAXHUlMDR4ACAlMDJ4AC0rICAgMFgweAAtMFgrMFggMFgtMHgrMHggMHgAZXhlY3ZlIG5lZWRzIGNobW9kICt4AHNpZ2FsdHN0YWNrIHNzX3NpemU9JSNsbHggbXVzdCBiZSBhdCBsZWFzdCAlI3gAdW5zdXBwb3J0ZWQgJXMgZmxhZ3MgJSN4AE9fVE1QRklMRSB1bnN1cHBvcnRlZCBmbGFncyAlI3gAdW5zdXBwb3J0ZWQgbXN5bmMoKSBmbGFncyAlI3gAdW5zdXBwb3J0ZWQgJXMgb3AgJSN4AHVuc3VwcG9ydGVkICVzIGZsYWdzOiAlI3gAdW5zdXBwb3J0ZWQgbXByb3RlY3QoKSBwcm90ZWN0aW9uOiAlI3gAdW5rbm93biBiYXVkIHJhdGU6ICUjeABiYWQgZmxvY2soKSB0eXBlOiAlI3gAJXMgZmxhZ3Mgbm90IHN1cHBvcnRlZDogJSN4AGNvbnRyb2xGbG93AC5yYXcAcHdyaXRldgB3cml0ZXZfaW1wbCA9IGZkLT5jYi0+d3JpdGV2AHByZWFkdgByZWFkdl9pbXBsID0gZmQtPmNiLT5yZWFkdgByZWN2ACUuKnMucmVuYW1lYXQyLSV6dQBhbmNpbGxhcnkgY29ycnVwdGVkIGxlbj0ldSBsZXZlbD0ldSB0eXBlPSV1IGF2YWlsPSV6dSBuZWVkPSV1AGJsaW5rZW5saWJDbGVhcklucHV0AGJsaW5rZW5saWJQcm92aWRlRW5kT2ZJbnB1dABibGlua2VubGliUHJvdmlkZUlucHV0AC9kZXYvc3Rkb3V0AHNvY2thZGRyX3VuIHBhdGggdG9vIGxvbmcgZm9yIGhvc3QAYmxpbmtlbmxpYlVuaXhTb2NrVW5yZWdpc3Rlckhvc3QAYmxpbmtlbmxpYlVuaXhTb2NrUmVnaXN0ZXJIb3N0AGppdF9pbnRzX2FsbG9jX2ZyZWVsaXN0AGppdF9qdW1wX2FsbG9jX2ZyZWVsaXN0AHNldF9yb2J1c3RfbGlzdABnZXRfcm9idXN0X2xpc3QAIWZkcy0+bGlzdABwYXRoX2xvbmdlc3QAdW5zaWduZWQgc2hvcnQAc2V0c29ja29wdABnZXRzb2Nrb3B0AGFjY2VwdAAhcHQAYmxpbmtlbmxpYkdldFJlZ2lzdGVyU25hcHNob3QAcGF0aF9jb3VudABicmVha3BvaW50AHVuc2lnbmVkIGludABjdXJyZW50ACFtLT5ub2ZhdWx0AHNlZ2ZhdWx0AG0tPmNhbmhhbHQAZXhpdABzZXRybGltaXQAZ2V0cmxpbWl0AHVuY2F1Z2h0AHJsaW1pdCAlZCBub3Qgc3VwcG9ydGVkIHlldAAlcyAlZCBub3Qgc3VwcG9ydGVkIHlldABzb2NrZXQgbGV2ZWwgJWQgb3B0bmFtZSAlZCBub3Qgc3VwcG9ydGVkIHlldABiYWQgcGhkciBvZmZzZXQAc29ja2V0AG1wcm90ZWN0AGNvbm5lY3QAYmxpbmtlbmxpYlVuaXhTb2NrSG9zdENvbm5lY3QAc2VsZWN0AGxzdGF0AGZzdGF0AG5ld2ZzdGF0YXQAZmFjY2Vzc2F0AHV0aW1lbnNhdABmdXRpbWVzYXQAbWtkaXJhdABmbG9hdABmY2hvd25hdABvcGVuYXQAdW5saW5rYXQAc3ltbGlua2F0AHJlYWRsaW5rYXQAZXhlY3ZlYXQAY3JlYXQAcmVuYW1lYXQAZmNobW9kYXQAcmVkcmF3X2xhdGVuY3lfdXMAc2hlbGwgc2NyaXB0cyBjYW4ndCBpbnRlcnByZXQgc2hlbGwgc2NyaXB0cwBicmVha3BvaW50cwBibGlua2VubGliU2V0UHJvZ3JhbUFyZ3VtZW50cwBpb3ZfZnJhZ21lbnRzAHBhdGhfZWxlbWVudHMAaml0X2hhc2hfZWxlbWVudHMAcGF0aF9hdmVyYWdlX2VsZW1lbnRzAHNtY19zZWdmYXVsdHMAdGxiX2hpdHMAaml0X3BhZ2VfYXZlcmFnZV9iaXRzAGljYWNoZV9yZXNldHMAaml0X3BhZ2VfcmVzZXRzAHNtY19yZXNldHMAdGxiX3Jlc2V0cwBzZXRfdGlkX2FkZHJlc3MAd29uJ3QgbG9hZCBwcm9ncmFtIHRvIG51bGwgYmFzZSBhZGRyZXNzAGFjY2VzcwBmYWlsZWQgdG8gYWxsb2NhdGUgcHJvZ3JhbSBoZWFkZXIgYnNzAHJlZ2lzdGVycwBzZXRncm91cHMAZ2V0Z3JvdXBzAGppdF9oYXNoX2xvb2t1cHMAaW50ZXJwcwBhbHVfb3BzAHBhZ2Vfb3ZlcmxhcHMAYmxpbmtlbmxpYkdldEZpbGVNYXBzAGV4ZWN1dGVkSW5zdHJ1Y3Rpb25zAGppdF9oYXNoX2NvbGxpc2lvbnMAcGF0aF9vb21zAGJsaW5rZW5saWJTZXRSdW5Db250cm9scwBibGlua2VubGliR2V0UnVuQ29udHJvbHMAc3lzY2FsbHMAYmxpbmtlbmxpYkdldFN5c2NhbGxzAGppdF9wYWdlX3Jlc2V0c19hdmVyYWdlX2hvb2tzAHBhZ2VfbG9ja3MAc21jX2NoZWNrcwBzLT5kaXMARXJyb3IuIG1haW4gZXhwZWN0ZWQgNCBhcmdzAGJsaW5rZW5saWJTZXRFbXVsYXRpb25BcmdzAG9wZW4gZmxhZ3MAYmxpbmtlbmxpYlNldEZsYWdzAGZzdGF0ZnMAcGF0aF9sb25nZXN0X2J5dGVzAHBhdGhfYXZlcmFnZV9ieXRlcwByZWRyYXdfdW5jb21wcmVzc2VkX2J5dGVzAHJlZHJhd19jb21wcmVzc2VkX2J5dGVzAGJsaW5rZW5saWJXcml0ZU1lbW9yeUJ5dGVzAGJsaW5rZW5saWJSZWFkTWVtb3J5Qnl0ZXMAYmxpbmtlbmxpYkdldElucHV0TWF4Qnl0ZXMAd3JpdHRlbkJ5dGVzAHJlYWRCeXRlcwBtZW1vcnlXcml0ZXMAdHJ1bmNhdGVkTWVtb3J5V3JpdGVzAHRsYl9taXNzZXMAY2xvY2tfZ2V0cmVzAHV0aW1lcwBwYXRoX2N5Y2xlcwBzbWNfZmx1c2hlcwBpb3Zfc3RyZXRjaGVzAHBhdGhfcGF0Y2hlcwBmdXNlZF9icmFuY2hlcwBmbS0+cGFnZXMAbXByb3RlY3QoJSNsbHgsICUjbGx4KSBpbnRlcnZhbCBoYXMgdW5tYXBwZWQgcGFnZXMAaml0X2ZyZWVzAFZmc0R1cDIoaG9zdGZkLCBmaWxkZXMpID09IGZpbGRlcwBjb252LT5vcmlnX2ZkcwB0b28gbWFueSBzY21fcmlnaHRzIGZkcwB0cnVuY2F0ZWQgJXpkIHNjbV9yaWdodHMgZmRzAGlvdl9yZWFsbG9jcwBqaXRfcmVhbGxvY3MAaml0X2NhbGxvY3MAc29ja2FkZHIgc2l6ZSB0b28gc21hbGwgZm9yICVzAHNvY2thZGRyIHNpemUgJWQgdG9vIHNtYWxsIGZvciAlcwAoc3lzKSBMb2FkSW50ZXJwcmV0ZXIgJXMAKHN5cykgTG9hZFByb2dyYW0gJXMAKHN5cykgZXhwbGljaXRseSBpZ25vcmluZyAlcwAoc3lzKSBpZ25vcmluZyAlcwB0ZXJtaW5hdGluZyBkdWUgdG8gJXMgZXhjZXB0aW9uIG9mIHR5cGUgJXMAdGVybWluYXRpbmcgZHVlIHRvICVzIGV4Y2VwdGlvbiBvZiB0eXBlICVzOiAlcwBmYWlsZWQgdG8gZ2V0IGJhdWQgcmF0ZTogJXMAJXM6IGNhbid0IGVtdWxhdGU6ICVzAHNlbmRmaWxlKCkgcGFydGlhbCBmYWlsdXJlOiAlcwBpZ25vcmluZyAlenUgYnl0ZSBkX25hbWU6ICVzAG1wcm90ZWN0KHB0PSUjbGx4LCByZWFsPSVwLCBzaXplPSUjbHgsIHByb3Q9JWQpIGZhaWxlZDogJXMAJXM6JWQ6ICVzAChzeXMpIFBUX0xPQUQgJWMlYyVjIFslbGx4LCVsbHgpICVzAG1zeW5jKCVwIFtwdD0lI2xseF0sIHNpemU9JSNseCwgZmxhZ3M9JWQpIGZhaWxlZDogJXMKJXMAdGNzZXRhdHRyX2ltcGwgPSBmZC0+Y2ItPnRjc2V0YXR0cgB0Y2dldGF0dHJfaW1wbCA9IGZkLT5jYi0+dGNnZXRhdHRyAC5keW5zdHIAYmxpbmtlbmxpYk1lbUZkUHRyAC9kZXYvc3RkZXJyAHZlY3RvcgBVbmtub3duIGVycm9yAFZmc0R1cDIoZmlsZGVzLCB0bXBkaXIpID09IHRtcGRpcgBybWRpcgBta2RpcgBmY2hkaXIAc29ja2V0cGFpcgBibGlua2VubGliU2V0UmVnaXN0ZXIAYmxpbmtlbmxpYkdldFJlZ2lzdGVyAGZsYWdzQWZ0ZXIAc3BBZnRlcgBwY0FmdGVyAHBhdGhfY29ubmVjdGVkX2ludGVycHJldGVyAHNldGl0aW1lcgBnZXRpdGltZXIAbG9hZGVyAGNvcnJ1cHQgZWxmIHByb2dyYW0gaGVhZGVyAG51bWJlcgBtLT5zdGFzaGFkZHIAdW5zaWduZWQgY2hhcgByc2VxAGV4aXRfZ3JvdXAAZHVwAHJzcABnZXRwZ3JwAC9lbXNkay9lbXNjcmlwdGVuL3N5c3RlbS9saWIvbGliY3h4YWJpL3NyYy9wcml2YXRlX3R5cGVpbmZvLmNwcAAvZW1zZGsvZW1zY3JpcHRlbi9zeXN0ZW0vbGliL2xpYmN4eGFiaS9zcmMvZmFsbGJhY2tfbWFsbG9jLmNwcABibGlua2VubGliR2V0UnVuU3RvcABqaXRfTmV3Sml0SnVtcAByaXAAY2xvY2tfbmFub3NsZWVwAHJicABtdW5tYXAAbW1hcABtcmVtYXAAcGF0aF9lbGVtZW50c19hdXRvAHNlbmR0bwBzeXNpbmZvAGJsaW5rZW5saWJHZXRMYXN0U3RlcEluZm8AbGNob3duAGZjaG93bgBzaHV0ZG93bgBydF9zaWdyZXR1cm4AdGVybWluYXRpbmcgZHVlIHRvICVzIGZvcmVpZ24gZXhjZXB0aW9uAHRlcm1pbmF0ZV9oYW5kbGVyIHVuZXhwZWN0ZWRseSB0aHJldyBhbiBleGNlcHRpb24AcnRfc2lnYWN0aW9uAHNpZ2FsdHN0YWNrIHNzX3NwPSUjbGx4IHNzX3NpemU9JSNsbHggZGlkbid0IGV4aXN0IHdpdGggcmVhZCt3cml0ZSBwZXJtaXNzaW9uADogbm8gY29udmVyc2lvbgAvZGV2L3N0ZGluAC5iaW4Ac29ja2FkZHJfaW4AbGlzdGVuAGVtc2NyaXB0ZW4ARW1zY3JpcHRlbgBvcGVuAG5hbgBpID09IG4Ac2VsZWN0KCkgbmZkcz0lZCBjYW4ndCBleGNlZWQgJWQgb24gdGhpcyBwbGF0Zm9ybQBhbGFybQByZWN2ZnJvbQAvZGV2L3VyYW5kb20AZ2V0cmFuZG9tAC9kZXYvcmFuZG9tAC5jb20Aaml0X2ludHNfYWxsb2Nfc3lzdGVtAGppdF9qdW1wX2FsbG9jX3N5c3RlbQAhcGFyZW50IHx8IHN5c3RlbSA9PSBwYXJlbnQtPnN5c3RlbQAbWzdtABtbMW0AG1szMW0AG1swbQBmY250bABhcmNoX3ByY3RsAGlvY3RsAGJvb2wAc29ja2V0IHByb3RvY29sAGJsaW5rZW5saWJSZXNvbHZlU3ltYm9sAHN0b3VsbAAvZGV2L251bGwAcHBvbGwAcG9sbF9pbXBsID0gZmQtPmNiLT5wb2xsAHRraWxsAHRna2lsbABjYWxsAHNpemUgPD0gKHNpemVfdCktMSAvIDIgLSB0YWlsAHNvY2tldCBsZXZlbABwYXRoX2Nvbm5lY3RlZF90b3RhbABzdGFjayBvdmVyZmxvdyBkZWxpdmVyaW5nIHNpZ25hbABzLT5yZWFsAG0tPnN5c3RlbS0+cmVhbAB1bWFzawBydF9zaWdwcm9jbWFzawAlcyByYWlzZWQgJXMgYWZ0ZXIgZG9pbmcgd29yawB2Zm9yawBicmsAb2sAdW5saW5rAHN5bWxpbmsAcmVhZGxpbmsAbHNlZWsAZmxvY2sAY2xvY2sAaml0X21heF9wYXRoc19wZXJfYmxvY2sAaml0X2F2ZXJhZ2VfYmxvY2sAaml0X05ld0ppdEJsb2NrAGNhbid0IGNoYW5nZSBzaWdhbHRzdGFjayB3aGlsc3Qgb24gc2lnYWx0c3RhY2sAcnNpAHJkaQAhbS0+cGFnZWxvY2tzLmkgfHwgbS0+c3lzZGVwdGgAIW0tPnBhZ2Vsb2Nrcy5pIHx8IG0tPnBhZ2Vsb2Nrcy5wW20tPnBhZ2Vsb2Nrcy5pIC0gMV0uc3lzZGVwdGggPD0gbS0+c3lzZGVwdGgAbGVuZ3RoAHBhdGgALi9ibGluay90aW1lc3BlYy5oAG11ZwBkZWJ1ZwByZWN2bXNnAHJlY3ZtbXNnAHNlbmRtbXNnAHNlbmRtc2cAcHJvZwB1bnNpZ25lZCBsb25nIGxvbmcAdW5zaWduZWQgbG9uZwB0ZXJtaW5hdGluZwBzdGQ6OndzdHJpbmcAYmFzaWNfc3RyaW5nAHN0ZDo6c3RyaW5nAHN0ZDo6dTE2c3RyaW5nAHN0ZDo6dTMyc3RyaW5nAG1tYXAoYWRkcj0lI2xseCwgc2l6ZT0lI2xseCkgaXMgbm90IGEgbGVnYWwgbWFwcGluZwBicmsoJSNsbHgpIHdvdWxkIGNvbWUgdG9vIGNsb3NlIHRvIGEgbWFwcGluZwBibGlua2VubGliU2V0U3RlcFJlY29yZGluZwBydF9zaWdwZW5kaW5nAC5pbWcAYmlnACVzLmRiZwBpbmYAZHVwMigpIGViYWRmAHRjc2V0d2luc2l6ZV9pbXBsID0gZmQtPmNiLT50Y3NldHdpbnNpemUAdGNnZXR3aW5zaXplX2ltcGwgPSBmZC0+Y2ItPnRjZ2V0d2luc2l6ZQBpbnZhbGlkIGFkZHIgc2l6ZQBibGlua2VubGliU2V0VGVybWluYWxTaXplAGJsaW5rZW5saWJNZW1GZFNpemUAZXhlY3ZlACwiZXhlYyI6dHJ1ZQAuYnl0ZQB3cml0ZQBibGlua2VubGliU2V0RnB1U3RhdGUAYmxpbmtlbmxpYkdldEZwdVN0YXRlAG1lbWZkX2NyZWF0ZQBmdHJ1bmNhdGUAcGF1c2UAY2xvc2UAYmxpbmtlbmxpYlVuaXhTb2NrSG9zdENsb3NlACwiZXhlYyI6ZmFsc2UAbWFkdmlzZQBmbGFnc0JlZm9yZQBzcEJlZm9yZQBwY0JlZm9yZQBzb2NrZXQgdHlwZQBwaXBlAHN0ZG91dFBpcGUAc3RkZXJyUGlwZQBzdGRpblBpcGUAbm9uZQBjbG9uZQBnX21hY2hpbmUAdXRpbWUAY2xvY2tfZ2V0dGltZQB1bmFtZQBnZXRwZWVybmFtZQBnZXRzb2NrbmFtZQByZW5hbWUAc2VuZGZpbGUAZXhlY3ZlIG5lZWRzIHJlZ3VsYXIgZmlsZQBub3QgRUxGLCBub3QgQVBFLCBhbmQgbm90IGEgLmJpbiBmaWxlAGRvdWJsZQBGaW5kVmlydHVhbCBbJSNsbHgsJSNsbHgpIC0+IFslI2xseCwlI2xseCkgbm90IHBvc3NpYmxlAHNpZ2FjdGlvbigpIFNBX1JFU1RPUkVSIGF0ICVsbHggaXNuJ3QgZXhlY3V0YWJsZQBjb3VsZG4ndCBkZXRlcm1pbmUgYm91bmRhcmllcyBvZiBsb2FkZWQgZXhlY3V0YWJsZQBFTEYgaXMgT3BlbkJTRCBleGVjdXRhYmxlAEVMRiBpcyBGcmVlQlNEIGV4ZWN1dGFibGUAY291bGQgbm90IGxvYWQgZWxmIHN5bWJvbCB0YWJsZQBjb3VsZCBub3QgbG9hZCBlbGYgc3RyaW5nIHRhYmxlAGNsb3NlX3JhbmdlADogb3V0IG9mIHJhbmdlAGppdF9OZXdKaXRTdGFnZQBnZXRydXNhZ2UAaml0X21heF9lZGdlc19wZXJfcGFnZQBqaXRfTmV3Sml0UGFnZQBjb2RlAHNsaWNlAHB0cmFjZQBnZXRjd2QAZmNobW9kAGtpbmQAYmluZABzZW5kAHJ0X3NpZ3N1c3BlbmQAYmxpbmtlbmxpYlVuaXhTb2NrSG9zdFNlbmQAdmFkZHIgKyBmaWxlc3ogPD0gZW5kAHN0YXJ0IDw9IGVuZABvbGQAY2hpbGQAc2NoZWRfeWllbGQAdW5yZWNvZ25pemVkIGJhdWQgcmF0ZTogJWxkAHNldHVpZABnZXR1aWQAc2V0cmVzdWlkAGdldHJlc3VpZABnZXRldWlkAHNldHJldWlkAGdldHRpZAB3YWl0aWQAc2V0c2lkAGdldHNpZABnZXRwaWQAZ2V0cHBpZAB2b2lkAHZhbGlkAHNldGdpZABnZXRnaWQAc2V0cmVzZ2lkAGdldHJlc2dpZABzZXRwZ2lkAGdldHBnaWQAZ2V0ZWdpZABzZXRyZWdpZABzbWNfZW5xdWV1ZWQAaW5zdHJ1Y3Rpb25zX2ppdHRlZABmcmVlbGlzdGVkAHVuc3VwcG9ydGVkACVzKCkgZmxhZ3MgJSN4IG5vdCBzdXBwb3J0ZWQAJXMgJSN4IG5vdCBzdXBwb3J0ZWQAJXMoKSBmbGFncyAlZCBub3Qgc3VwcG9ydGVkADMyLWJpdCBFTEYgbm90IHN1cHBvcnRlZABhbmNpbGxhcnkgY29ycnVwdGVkAGppdF9ob29rc19kZWxldGVkAHVuZXhwZWN0ZWQAaW92X2NyZWF0ZWQAdHJ1bmNhdGVkAGppdF9ibG9ja3Nfd2lyZWQAaml0X2Jsb2Nrc19yZXRpcmVkAGppdF9ob29rc19jbG9iYmVyZWQAdmlydHVhbCBhZGRyZXNzIGlzIG5vdCBtYXBwZWQAdGVybWluYXRlX2hhbmRsZXIgdW5leHBlY3RlZGx5IHJldHVybmVkAHBhdGhfYWJhbmRvbmVkAG1tYXAob2Zmc2V0PSUjbGx4KSBpc24ndCA0MDk2LWJ5dGUgcGFnZSBhbGlnbmVkAGppdF9ibG9ja3Nfa2lsbGVkAGppdF9ob29rc19pbnN0YWxsZWQAdGhyZWFkaW5nIHN1cHBvcnQgZGlzYWJsZWQAanVtcHNfYXBwbGllZABhbHVfc2ltcGxpZmllZABpbnN0cnVjdGlvbnNfZGlzcGF0Y2hlZABpbnN0cnVjdGlvbnNfY2FjaGVkAGFsdV91bmZsYWdnZWQAaml0X2hvb2tzX3N0YWdlZABqdW1wc19yZWNvcmRlZABpbnN0cnVjdGlvbnNfZGVjb2RlZABqaXRfY3ljbGVzX2F2b2lkZWQAa01heEFuY2lsbGFyeSBleGNlZWRlZABwYXRoX3NwbGljZWQAcmVhZAAlcyBhbmNpbGxhcnkgbGV2ZWw9JWQgdHlwZT0lZABtaXNzaW5nIGZjbnRsKCkgY29tbWFuZCAlZAAlcygpIHVuc3VwcG9ydGVkIGZsYWdzOiAlZAB1bnJlY29nbml6ZWQgd2hlbmNlOiAlZABwYwBzdGQ6OmJhZF9hbGxvYwBtc3luYwBmc3luYwBmZGF0YXN5bmMAYmxpbmsvbWVtb3J5LmMAYmxpbmsvYW5jaWxsYXJ5LmMAYmxpbmsvdGhyb3cuYwBibGluay9hcmd2LmMAYmxpbmsvcG1sNHRmbXQuYwBibGluay94bGF0LmMAYmxpbmsvYnVzLmMAYmxpbmsvZmRzLmMAYmxpbmsvbG9hZGVyLmMAYmxpbmsvaG9zdHNwYXduLmMAYmxpbmsvaW5zdHJ1Y3Rpb24uYwBibGluay9vcGVuLmMAYmxpbmsvbW9kcm0uYwBibGluay9pb2N0bC5jAGJsaW5rL3N5c2NhbGwuYwBibGluay90ZXJtaW5hbC5jAGJsaW5rL3NpZ25hbC5jAGJsaW5rL2xvZy5jAGJsaW5rL2Rpc2VsZi5jAGJsaW5rL2Nsb3NlLmMAYmxpbmsvYnJvd3NlcnBpcGUuYwBibGluay9waXBlLmMAYmxpbmsvbWFjaGluZS5jAGJsaW5rL3RpbWUuYwBibGluay9yZHJhbmQuYwBibGluay9tZW1vcnltYWxsb2MuYwBibGluay94ODYuYwBibGluay9kZWJ1ZzIuYwBmZC0+Y2IALnN0cnRhYgBqaXRfaW50c19hbGxvY19zbGFiAGZhaWxlZCB0byBtYXAgZWxmIHByb2dyYW0gaGVhZGVyIGZpbGUgZGF0YQB2XwBbaGVhcF0AW3N0YWNrXQBwWzFdAHBbMF0AU0lHWEZTWgBFTk9UVFkARU5PVEVNUFRZAEVCVVNZAEVUWFRCU1kARUFMUkVBRFkAWFhYWFhYAEVPVkVSRkxPVwAuUkFXAGVudHJ5ICYgUEFHRV9WAHB0ICYgUEFHRV9WAH5lbnRyeSAmIFBBR0VfUlNSVgBTSUdTRUdWAEVYREVWAEVOT0RFVgBTSUdYQ1BVAFNJR1RUT1UARVRJTUVET1VUAEVFWElTVABFU09DS1ROT1NVUFBPUlQARVBST1RPTk9TVVBQT1JUAEVQRk5PU1VQUE9SVABFQUZOT1NVUFBPUlQAU0lHQUJSVABFUkVTVEFSVABFTk9QUk9UT09QVABFRFFVT1QAU0lHQ09OVABTSUdJTlQARU5PRU5UAEVGQVVMVABTSUdTVEtGTFQAU0lHUVVJVABFTkVUUkVTRVQARUNPTk5SRVNFVABFTk9ORVQARU5PU1lTAFNJR1NZUwBTSUdCVVMARUlOUFJPR1JFU1MARVVTRVJTAGVudHJ5ICYgUEFHRV9MT0NLUwBMb2FkUHRlKHBzbG90KSAmIFBBR0VfTE9DS1MARU5PQlVGUwBFUk9GUwBFVE9PTUFOWVJFRlMARUFDQ0VTAFNJR1BXUgBPX1RNUEZJTEUgbXVzdCBPX1dST05MWSBvciBPX1JEV1IARU5PU1RSAEVJTlRSAEVOT1NSAEVOT1RESVIARUlTRElSAHNpZ2FjdGlvbigpIGZsYWdzIG1pc3NpbmcgU0FfUkVTVE9SRVIARUlMU0VRAEVERVNUQUREUlJFUQBFTk9UU1VQAFNJR0hVUABTSUdUU1RQAEVPUE5PVFNVUFAAU0lHU1RPUABFTE9PUABFTVVMVElIT1AAU0lHVFJBUABFUFJPVE8ARU5YSU8AU0lHSU8ARUlPAFNJR0lORk8ARUxGIGlzIG5laXRoZXIgRVRfRVhFQyBvciBFVF9EWU4ARVNIVVRET1dOAEVIT1NURE9XTgBFTkVURE9XTgBFTk9UQ09OTgBFSVNDT05OAFNJR1RUSU4ALkJJTgBFQUdBSU4ATkFOAEVOT01FRElVTQBTSUdWVEFMUk0AU0lHQUxSTQBTSUdURVJNAEVQRVJNAEVJRFJNAEVET00ALkNPTQBFTk9NRU0AU0lHS0lMTABTSUdJTEwARUFERFJOT1RBVkFJTABFSU5WQUwAbW9kZSA9PSBYRURfTU9ERV9MT05HIHx8IG1vZGUgPT0gWEVEX01PREVfTEVHQUNZIHx8IG1vZGUgPT0gWEVEX01PREVfUkVBTABFTk9MSU5LAEVNTElOSwBFREVBRExLAEVOT1RCTEsARU5PVFNPQ0sARVdPVUxEQkxPQ0sARU5PTENLAEVJAEVTUkNIAFNJR1dJTkNIAEVIT1NUVU5SRUFDSABFTkVUVU5SRUFDSABFTk9NU0cARUJBRE1TRwBTSUdVUkcAcy0+bW9kZS5vbW9kZSA9PSBYRURfTU9ERV9MT05HAG0tPm1vZGUub21vZGUgPT0gWEVEX01PREVfTE9ORwBtb2RlLm9tb2RlID09IFhFRF9NT0RFX1JFQUwgfHwgbW9kZS5vbW9kZSA9PSBYRURfTU9ERV9MRUdBQ1kgfHwgbW9kZS5vbW9kZSA9PSBYRURfTU9ERV9MT05HAEVOQU1FVE9PTE9ORwAuSU1HAEVGQklHAEUyQklHAFNJR1BST0YASU5GAEVCQURGAEVNU0dTSVpFAEVSRU1PVEUARUFERFJJTlVTRQBFUFJPVE9UWVBFAEVNRURJVU1UWVBFAEVTUElQRQBTSUdQSVBFAEVQSVBFAFNJR0ZQRQBFVElNRQBFTkZJTEUARU1GSUxFAEVOT1RSRUNPVkVSQUJMRQBFU1RBTEUARVJBTkdFAEVDSElMRABTSUdDSExEAEVDT05OQUJPUlRFRABtb2RlLmdlbm1vZGUgPT0gWEVEX0dFTl9NT0RFX1JFQUwgfHwgbW9kZS5nZW5tb2RlID09IFhFRF9HRU5fTU9ERV9QUk9URUNURUQARUNPTk5SRUZVU0VEAEVDQU5DRUxFRABFT1dORVJERUFEAEVOT1NQQwBFTk9FWEVDAGNvZGUgIT0gMHhCAGNvZGUgIT0gMHhBAEVOT0RBVEEAY2F0Y2hpbmcgYSBjbGFzcyB3aXRob3V0IGFuIG9iamVjdD8AZW1zY3JpcHRlbjo6bWVtb3J5X3ZpZXc8c2hvcnQ+AGVtc2NyaXB0ZW46Om1lbW9yeV92aWV3PHVuc2lnbmVkIHNob3J0PgBlbXNjcmlwdGVuOjptZW1vcnlfdmlldzxpbnQ+AGVtc2NyaXB0ZW46Om1lbW9yeV92aWV3PHVuc2lnbmVkIGludD4AZW1zY3JpcHRlbjo6bWVtb3J5X3ZpZXc8ZmxvYXQ+AGVtc2NyaXB0ZW46Om1lbW9yeV92aWV3PHVpbnQ4X3Q+AGVtc2NyaXB0ZW46Om1lbW9yeV92aWV3PGludDhfdD4AZW1zY3JpcHRlbjo6bWVtb3J5X3ZpZXc8dWludDE2X3Q+AGVtc2NyaXB0ZW46Om1lbW9yeV92aWV3PGludDE2X3Q+AGVtc2NyaXB0ZW46Om1lbW9yeV92aWV3PHVpbnQ2NF90PgBlbXNjcmlwdGVuOjptZW1vcnlfdmlldzxpbnQ2NF90PgBlbXNjcmlwdGVuOjptZW1vcnlfdmlldzx1aW50MzJfdD4AZW1zY3JpcHRlbjo6bWVtb3J5X3ZpZXc8aW50MzJfdD4AZW1zY3JpcHRlbjo6bWVtb3J5X3ZpZXc8Y2hhcj4AZW1zY3JpcHRlbjo6bWVtb3J5X3ZpZXc8dW5zaWduZWQgY2hhcj4AZW1zY3JpcHRlbjo6bWVtb3J5X3ZpZXc8c2lnbmVkIGNoYXI+AGVtc2NyaXB0ZW46Om1lbW9yeV92aWV3PGxvbmc+AGVtc2NyaXB0ZW46Om1lbW9yeV92aWV3PHVuc2lnbmVkIGxvbmc+AGVtc2NyaXB0ZW46Om1lbW9yeV92aWV3PGRvdWJsZT4APG1hY2hpbmUgc3RhdGUgdW5hdmFpbGFibGU+ADxibGluayBiYWNrdHJhY2UgdW5hdmFpbGFibGU+ACwiZW52IjoALCJzdGRvdXQiOgAsInN0ZGVyciI6ACwic3RkaW4iOgB7Im1vZGUiOiJmaWxlIiwicGF0aCI6ACwiY3dkIjoAeDkAcjkANi4wLjkAeDgAcjgAR2V0UmFuZG9tKCZ4LCA4LCAwKSA9PSA4AEdldFJhbmRvbSgmcm5nLCA4LCAwKSA9PSA4AHg3AHg2AHBzZWxlY3Q2AHNvY2thZGRyX2luNgBuIDw9IDQwOTYAIzEgTk9KSVQgTk9TT0NLIE1vbiBPY3QgIDUgMDA6MDA6MDAgVVRDIDIwMjYAeDUAcjE1AG4gPD0gMTUAeDQAYWNjZXB0NAB3YWl0NABwcmxpbWl0NjQAZ2V0ZGVudHM2NABwd3JpdGU2NABmYWR2aXNlNjQAcHJlYWQ2NAB4ODZfNjQARUxGIGlzIG5vdCBBTUQ2NAByMTQAeDMAbS0+c3lzdGVtLT5jcjMAZHVwMwBjbG9uZTMAcjEzAHgyAHB3cml0ZXYyAHByZWFkdjIAZmFjY2Vzc2F0MgByZW5hbWVhdDIAZHVwMgBwaXBlMgBqaXRfcGFnZXNfaGl0c18yAFNJR1VTUjIAd2FzbTMyAHIxMgB4MQBqaXRfcGFnZXNfaGl0c18xAFNJR1VTUjEAcjExAENvcHlUb1VzZXJXcml0ZShtLCBjb250cm9sICsgaSArIGhkcnNwYWNlLCBkYXRhLCBsZW4pICE9IC0xAENvcHlUb1VzZXJXcml0ZShtLCBtc2dzYWRkciArIGkgKiBzaXplb2YoKm1zZ3MpICsgb2Zmc2V0b2Yoc3RydWN0IG1tc2doZHJfbGludXgsIGxlbiksIHdvcmQsIDQpICE9IC0xAENvcHlUb1VzZXJXcml0ZShtLCBtc2dhZGRyLCAmZ20sIHNpemVvZihnbSkpICE9IC0xAENvcHlUb1VzZXJXcml0ZShtLCBjb250cm9sICsgaSwgJmdjbXNnLCBzaXplb2YoZ2Ntc2cpKSAhPSAtMQAoZ19sb2cuZmQgPSBmY250bChmZCwgRl9EVVBGRF9DTE9FWEVDLCBrTWluQmxpbmtGZCkpICE9IC0xAChob3N0ZmQgPSBWZnNPcGVuKEFUX0ZEQ1dELCAiLyIsIE9fUkRPTkxZIHwgT19ESVJFQ1RPUlksIDApKSAhPSAtMQAob2ZsYWdzID0gVmZzRmNudGwoZmlsZGVzLCBGX0dFVEZMLCAwKSkgIT0gLTEAIzEAeDEwAHIxMAB0cy50dl9uc2VjIDwgMTAwMDAwMDAwMAA0LjUuMC1ibGluay0xLjEuMABtLT5zeXNkZXB0aCA+IDAAcmVjZWl2ZWQgPiAwAC0tbS0+c3lzZGVwdGggPj0gMAAvZGV2LwAvcHJvYy9zZWxmL2ZkLwAuAFNJR1JUTUlOKwAoc3lzKSAlcyglI2xseCkAKHN5cykgcnRfc2lncmV0dXJuKCUjbGx4KQAhVmZzRnN0YXQoZmQsICZzdCkAIUNvcHlUb1VzZXIobSwgdmFkZHIsICh1OCAqKWltYWdlICsgb2Zmc2V0LCBhbXQpAGJsYW5rID0gY2FsbG9jKDEsIGFtdCkAQWRkRmlsZU1hcChtLT5zeXN0ZW0sIHN0YXJ0LCBmaWxlc3osIHBhdGgsIG9mZnNldCkAIUhvc3ROb3coQ0xPQ0tfUkVBTFRJTUUsICZ0cykAIUhvc3ROb3coQ0xPQ0tfTU9OT1RPTklDLCAmdHMpACFwdGhyZWFkX3NpZ21hc2soU0lHX0JMT0NLLCAmc3MsICZvbGRzcykAIXNpZ2ZpbGxzZXQoJnNzKQBmZCA9IEFkZEZkKCZtLT5zeXN0ZW0tPmZkcywgZmlsZGVzLCBzeXNmbGFncykAZmQgPSBBZGRGZCgmbS0+c3lzdGVtLT5mZHMsIGZkc1sxXSwgc3lzZmxhZ3MpAGZkID0gQWRkRmQoJm0tPnN5c3RlbS0+ZmRzLCBmZHNbMF0sIHN5c2ZsYWdzKQB3ID0gQWRkRmQoJm0tPnN5c3RlbS0+ZmRzLCBmZHNbMV0sIE9fV1JPTkxZIHwgb2ZsYWdzKQByID0gQWRkRmQoJm0tPnN5c3RlbS0+ZmRzLCBmZHNbMF0sIE9fUkRPTkxZIHwgb2ZsYWdzKQBGb3JrRmQoJm0tPnN5c3RlbS0+ZmRzLCBmZCwgbmV3ZmlsZGVzLCBvZmxhZ3MpAGRsbF9pc19lbXB0eShzLT5tYWNoaW5lcykAcmFuIG91dCBvZiByZXNpZGVudCBtZW1vcnkgKCVseCAvICVseCBwYWdlcykAcmFuIG91dCBvZiByZXNpZGVudCBtZW1vcnkgKCUjbHggLyAlI2x4IHBhZ2VzKQAhVmZzQ2xvc2UoZmlsZGVzKQBmZCA9IEdldEZkKCZtLT5zeXN0ZW0tPmZkcywgZmlsZGVzKQBDaGVja01lbW9yeUludmFyaWFudHMocykAIVZmc0Nsb3NlKHRtcGRpcikAIUNvcHlUb1VzZXIobSwgc3AsIHMsIG4pACFNdW5tYXAocCwgbikAQ2hlY2tNZW1vcnlJbnZhcmlhbnRzKG0tPnN5c3RlbSkAKHMgPSBtLT5zeXN0ZW0pAHV0aW1lbnNhdChwYXRoPW51bGwpAChudWxsKQAhcHRocmVhZF9zaWdtYXNrKFNJR19CTE9DSywgJmJsb2NrLCAmb2xkbWFzaykAIXNpZ2ZpbGxzZXQoJmJsb2NrKQBHZXRSYW5kb20oZWxmLT5ybmcsIHNpemVvZihlbGYtPnJuZyksIDApID09IHNpemVvZihlbGYtPnJuZykAIVZmc011bm1hcChtYXAsIG1hcHNpemUpACFNdW5tYXAobWFwLCBzdC5zdF9zaXplKQAhTXVubWFwKGVoZHJpLCBzdC5zdF9zaXplKQAhVmZzTXVubWFwKGltZywgc3Quc3Rfc2l6ZSkAIU11bm1hcCgodm9pZCAqKW11ZywgcmVhbCAtIG11ZyArIHNpemUpACFQcm90ZWN0VmlydHVhbChtLT5zeXN0ZW0sIGJhc2UsIHZhZGRyICsgYW10IC0gYmFzZSwgcHJvdCwgZmFsc2UpACFQcm90ZWN0VmlydHVhbChtLT5zeXN0ZW0sIGJhc2UsIHZhZGRyICsgYW10IC0gYmFzZSwgUFJPVF9SRUFEIHwgUFJPVF9XUklURSwgZmFsc2UpAChub25lKQAhSXNNb2RybVJlZ2lzdGVyKHJkZSkAIVJlZ0xvZzIocmRlKQAhVmZzQ2xvc2UoaG9zdGZkKQBmZCA9IEdldEZkKCZtLT5zeXN0ZW0tPmZkcywgb3V0X2ZkKQAhY2xvc2UoZmQpACFWZnNDbG9zZShmZCkAKHN5cykgUmVjZWl2ZVNjbVJpZ2h0cyhmZD0lZCkAKHN5cykgU2VuZFNjbVJpZ2h0cyhmZD0lZCkAIVZmc0ZjbnRsKGZkLCBGX1NFVEZMLCBPX05ERUxBWSkAaXNfY3IzIHx8IChlbnRyeSAmIFBBR0VfVikAIShlbnRyeSAmIFBBR0VfUlNSVikAIShmbGFncyAmIFBBR0VfUlNSVikAIShmbGFncyAmIFBBR0VfSE9TVCkAIShyYyA9PSAtMSAmJiBlcnJubyA9PSBFSU5UUikAKGVudHJ5ICYgKFBBR0VfSE9TVCB8IFBBR0VfTUFQKSkgPT0gKFBBR0VfSE9TVCB8IFBBR0VfTUFQKQAhKGZsYWdzICYgUEFHRV9NQVApACFWZnNGY250bChuZXdmaWxkZXMsIEZfU0VURkQsIEZEX0NMT0VYRUMpACFWZnNGY250bChmaWxkZXMsIEZfU0VURkQsIEZEX0NMT0VYRUMpACFWZnNGY250bChmZCwgRl9TRVRGRCwgRkRfQ0xPRVhFQykAIShyZWFsICYgflBBR0VfVEEpACEoZmxhZ3MgJiBQQUdFX1RBKQAhQ29weVRvVXNlcihtLCBzcCwgYnl0ZXMsIG5hbGwgKiA4KQAhKHZpcnQgJiA0MDk1KQAhKHBhZ2UgJiA0MDk1KQAoZW50cnkgPSBtLT5zeXN0ZW0tPmNyMykAQWRkRmlsZU1hcChzLCBzLT5icmtzdGFydCwgbmV3ZW5kIC0gcy0+YnJrc3RhcnQsICJbaGVhcF0iLCAtMSkAQWRkRmlsZU1hcChtLT5zeXN0ZW0sIHN0YWNrLCBrU3RhY2tTaXplLCAiW3N0YWNrXSIsIC0xKQBGcmVlRW1wdHlQYWdlVGFibGVzKHMsIHMtPmNyMywgMSkAIWNmc2V0b3NwZWVkKHRpbywgQjM4NDAwKQAhY2ZzZXRpc3BlZWQodGlvLCBCMzg0MDApACFGcmVlVmlydHVhbChzLCAtMHg4MDAwMDAwMDAwMDAsIDB4MTAwMDAwMDAwMDAwMCkAIXB0aHJlYWRfc2lnbWFzayhTSUdfU0VUTUFTSywgJm9sZHNzLCAwKQAhcHRocmVhZF9zaWdtYXNrKFNJR19TRVRNQVNLLCAmb2xkbWFzaywgMCkAIVZmc1VubGluayh0bXBkaXIsIG5hbWUsIDApAGdfYnVzID0gKHN0cnVjdCBCdXMgKilBbGxvY2F0ZUJpZyhzaXplb2YoKmdfYnVzKSwgUFJPVF9SRUFEIHwgUFJPVF9XUklURSwgQlVTX01FTU9SWSB8IE1BUF9BTk9OWU1PVVNfLCAtMSwgMCkAIUNvcHlUb1VzZXJXcml0ZShtLCBwaXBlZmRzX2FkZHIsIGZkc19saW51eCwgc2l6ZW9mKGZkc19saW51eCkpAChncm93biA9ICh1OCAqKXJlYWxsb2MoaW5wdXQsIHdhbnQpKQBkLT5zeW1zLnAgPSAoc3RydWN0IERpc1N5bSAqKXJlYWxsb2MoIGQtPnN5bXMucCwgZC0+c3ltcy5uICogc2l6ZW9mKCpkLT5zeW1zLnApKQBkLT5sb2Fkcy5wID0gKHN0cnVjdCBEaXNMb2FkICopcmVhbGxvYyggZC0+bG9hZHMucCwgZC0+bG9hZHMubiAqIHNpemVvZigqZC0+bG9hZHMucCkpACFDb3B5RnJvbVVzZXJSZWFkKG0sICZzZiwgUmVhZDY0KG0tPnNwKSAtIDgsIHNpemVvZihzZikpAGQtPnN5bXMucFtkLT5zeW1zLmldLm5hbWUgPSBzdHJkdXAoc3RhYiArIFJlYWQzMihzdFtpXS5uYW1lKSkAIUNvcHlUb1VzZXJXcml0ZShtLCBvZmZzZXRhZGRyLCB3b3JkLCBzaXplb2Yod29yZCkpAChmZCA9IEFkZEZkKGZkcywgZmlsZGVzLCBPX1JEV1IpKQBwcm90ICYmICEocHJvdCAmIH4oUFJPVF9SRUFEIHwgUFJPVF9XUklURSB8IFBST1RfRVhFQykpACEob2Zmc2V0ICYgKHBhZ2VzaXplIC0gMSkpAGZkID0gQWRkRmQoJm0tPnN5c3RlbS0+ZmRzLCBuZXdmZCwgT19SRFdSIHwgKGZsYWdzICYgU09DS19DTE9FWEVDX0xJTlVYID8gT19DTE9FWEVDIDogMCkgfCAoZmxhZ3MgJiBTT0NLX05PTkJMT0NLX0xJTlVYID8gT19OREVMQVkgOiAwKSkAZmQgPSBBZGRGZCgmbS0+c3lzdGVtLT5mZHMsIGZpbGRlcywgT19SRFdSIHwgKGZsYWdzICYgMSA/IE9fQ0xPRVhFQyA6IDApKQAoaW92cyA9IChjb25zdCBzdHJ1Y3QgaW92ZWNfbGludXggKilTY2hsZXBSKCBtLCBpb3ZhZGRyLCBpb3ZsZW4gKiBzaXplb2Yoc3RydWN0IGlvdmVjX2xpbnV4KSkpAChncm93biA9ICh1NjQgKilyZWFsbG9jKGVuZHMsIGVuZF9hbGxvY2F0ZWQgKiBzaXplb2YoKmVuZHMpKSkAKGggPSBOZXdIb3N0UGFnZSgpKQBob3N0IHBsYXRmb3JtIGRvZXNuJ3Qgc3VwcG9ydCBzZWVrZGlyKCkAQWRkRmQoJm0tPnN5c3RlbS0+ZmRzLCBmaWxkZXMsIFhsYXRPcGVuRmxhZ3Mob2ZsYWdzKSB8IE9fVE1QRklMRSApACEiaW1wb3NzaWJsZSBtZW1vcnkiACEiaW1wb3NzaWJsZSBjb25kaXRpb24iACEiaW5jb25zaXN0ZW50IGFuY2lsbGFyeSBsZXZlbCIAISJpbmNvbnNpc3RlbnQgYW5jaWxsYXJ5IHR5cGUiACEibm90IHBvc3NpYmxlIgAhImluY29uc2lzdGVudCBjb2RlIgAlYyU1cyAAOiBmYWlsZWQgdG8gbG9hZCBpbnRlcnByZXRlciAoZXJybm8gADogZmFpbGVkIHRvIGxvYWQgZXhlY3V0YWJsZSAoZXJybm8gADogZmFpbGVkIHRvIGxvYWQgYWx0ZXJuYXRlIEJJT1MgKGVycm5vIAAlYyVzOiVzOiVkOiVkIAAlM2QlJSAAJXM6IGFwZSBwcmludGYgZWxmIGhlYWRlciB0b28gc2hvcnQKACVzOiBwcmludGYgc3RhdGVtZW50IG5vdCBmb3VuZCBpbiBmaXJzdCA0MDk2IGJ5dGVzCgAlczolZDolZCBhc3NlcnRpb24gZmFpbGVkOiAlcyAoJXMpCgklcwoJJXMKAHBfdmFkZHIgcF9vZmZzZXQgc2tldyB1bmVxdWFsIHcuci50LiBwYWdlIHNpemU7IHRyeSBlaXRoZXIgKDEpIHJlYnVpbGRpbmcgeW91ciBwcm9ncmFtIHVzaW5nIHRoZSBsaW5rZXIgZmxhZ3M6IC1zdGF0aWMgLVdsLC16LGNvbW1vbi1wYWdlLXNpemU9NjU1MzYsLXosbWF4LXBhZ2Utc2l6ZT02NTUzNiBvciAoMikgdXNpbmcgYGJsaW5rIC1tYCB0byBkaXNhYmxlIHRoZSBsaW5lYXIgbWVtb3J5IG9wdGltaXphdGlvbgoAJXM6IGFwZSBwcmludGYgZWxmIGhlYWRlciB0b28gbG9uZwoAJS0zMnMgPSAlLjZnCgAlLTMycyA9ICVsZAoAYXNzZXJ0aW9uIGZhaWxlZAoAJXM6IGFwZSBwcmludGYgZWxmIGhlYWRlciBkaWRuJ3QgaGF2ZSBlbGYgbWFnaWMKAGVycm9yOiB1bnN1cHBvcnRlZCBleGVjdXRhYmxlOyB3ZSBuZWVkOgotIHg4Nl82NC1saW51eCBlbGYgZXhlY3V0YWJsZXMKLSBmbGF0IGV4ZWN1dGFibGVzICguYmluIGZpbGVzKQotIGFjdHVhbGx5IHBvcnRhYmxlIGV4ZWN1dGFibGVzIChNWnFGcEQvamFydHNyKQotIHNjcmlwdHMgd2l0aCAjIXNoZWJhbmcgbWVldGluZyBhYm92ZSBjcml0ZXJpYQoAOiBmYWlsZWQgdG8gbG9hZCBhbHRlcm5hdGUgQklPUyAoZmlsZSB0b28gc21hbGwpCgA6IGZhaWxlZCB0byBsb2FkIGFsdGVybmF0ZSBCSU9TIChmaWxlIHRvbyBsYXJnZSkKACBQQyAlbGx4ICVzCgkgQVggJTAxNmxseCAgQ1ggJTAxNmxseCAgRFggJTAxNmxseCAgQlggJTAxNmxseAoJIFNQICUwMTZsbHggIEJQICUwMTZsbHggIFNJICUwMTZsbHggIERJICUwMTZsbHgKCSBSOCAlMDE2bGx4ICBSOSAlMDE2bGx4IFIxMCAlMDE2bGx4IFIxMSAlMDE2bGx4CglSMTIgJTAxNmxseCBSMTMgJTAxNmxseCBSMTQgJTAxNmxseCBSMTUgJTAxNmxseAoJIEZTICUwMTZsbHggIEdTICUwMTZsbHggT1BTICUtMTZsZCBGTEcgJXMKCSVzCgkAAADMkAAAwEYAAE5TdDNfXzIxMmJhc2ljX3N0cmluZ0l3TlNfMTFjaGFyX3RyYWl0c0l3RUVOU185YWxsb2NhdG9ySXdFRUVFAADMkAAACEcAAE5TdDNfXzIxMmJhc2ljX3N0cmluZ0lEc05TXzExY2hhcl90cmFpdHNJRHNFRU5TXzlhbGxvY2F0b3JJRHNFRUVFAAAAzJAAAFRHAABOU3QzX18yMTJiYXNpY19zdHJpbmdJRGlOU18xMWNoYXJfdHJhaXRzSURpRUVOU185YWxsb2NhdG9ySURpRUVFRQAAAMyQAACgRwAATjEwZW1zY3JpcHRlbjExbWVtb3J5X3ZpZXdJY0VFAADMkAAAyEcAAE4xMGVtc2NyaXB0ZW4xMW1lbW9yeV92aWV3SWFFRQAAzJAAAPBHAABOMTBlbXNjcmlwdGVuMTFtZW1vcnlfdmlld0lzRUUAAMyQAAAYSAAATjEwZW1zY3JpcHRlbjExbWVtb3J5X3ZpZXdJdEVFAADMkAAAQEgAAE4xMGVtc2NyaXB0ZW4xMW1lbW9yeV92aWV3SWlFRQAAzJAAAGhIAABOMTBlbXNjcmlwdGVuMTFtZW1vcnlfdmlld0lqRUUAAMyQAACQSAAATjEwZW1zY3JpcHRlbjExbWVtb3J5X3ZpZXdJbEVFAADMkAAAuEgAAE4xMGVtc2NyaXB0ZW4xMW1lbW9yeV92aWV3SW1FRQAAzJAAAOBIAABOMTBlbXNjcmlwdGVuMTFtZW1vcnlfdmlld0l4RUUAAMyQAAAISQAATjEwZW1zY3JpcHRlbjExbWVtb3J5X3ZpZXdJeUVFAADMkAAAMEkAAE4xMGVtc2NyaXB0ZW4xMW1lbW9yeV92aWV3SWZFRQAAzJAAAFhJAABOMTBlbXNjcmlwdGVuMTFtZW1vcnlfdmlld0lkRUUAAKCQAACASQAAzJAAAIhJAABOU3QzX18yMTJiYXNpY19zdHJpbmdJY05TXzExY2hhcl90cmFpdHNJY0VFTlNfOWFsbG9jYXRvckljRUVFRQBqcHAAAAAAAACIBwAAAAAAAIQHAAABAAAAgAcAAAIAAAB8BwAAAwAAAFgVAAAEAAAAGxYAAAUAAABAGgAABgAAAEQaAAAHAAAA0y8AAAgAAADHLwAACQAAACgzAAAKAAAAXzEAAAsAAAA/MQAADAAAAOcwAAANAAAAxTAAAA4AAABgMAAADwAAAAcWAAAQAAAAHJAAAIBJAACgkAAAaXBwagAAAAAQkAAAcJAAAHZwaQAQkAAAHJAAAHZwaQCISgAAzJAAAJBKAABOMTBlbXNjcmlwdGVuM3ZhbEUAcHAAAACISgAAoJAAAIhKAABwkAAAiEoAAGSQAACISgAAyEoAAMyQAADQSgAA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AQAADwEAAA8BAAAPAQAADwEAABIBAAATAQAAFAEAABUBAAAWAQAAFwEAABgBAAAZAQAAGgEAABsBAAAcAQAAHQEAAB4BAAAfAQAAIAEAACEBAAAiAQAAIwEAACQBAAAlAQAAJgEAACcBAAAoAQAAKQEAACoBAAArAQAALAEAAC0BAAAuAQAALwEAADABAAAxAQAAMgEAADMBAAA0AQAANQEAADYBAAA3AQAAOAEAADkBAACbAAAAmwAAAJsAAACbAAAAOgEAADsBAAA8AQAAPQEAALIAAACyAAAAsgAAALIAAACyAAAAsgAAALIAAACyAAAAsgAAALIAAACzAAAAtAAAALIAAACyAAAAsgAAALIAAAA+AQAAPgEAAD4BAAA+AQAAPgEAAD4BAAA+AQAAPgEAAD4BAAA+AQAAPwEAAEABAAA+AQAAPgEAAD4BAAA+AQAAmwAAAJsAAABBAQAAQgEAAEMBAABDAQAAmwAAAJsAAACbAAAAmwAAAJsAAABCAQAAQwEAAEMBAABEAQAARQEAAEYBAABHAQAAmwAAAEIBAACbAAAAmwAAAEgBAABJAQAASgEAAJsAAABCAQAAQgEAAEsBAABMAQAATQEAAE4BAABPAQAAUAEAAFEBAABSAQAAUwEAAFQBAABVAQAAVgEAAFcBAABXAQAAVwEAAFcBAABXAQAAVwEAAFcBAABXAQAAWAEAAFkBAABaAQAAWwEAAFwBAABdAQAAXgEAAF8BAABgAQAAYQEAAGIBAABjAQAAZAEAAGUBAABmAQAAZwEAAGgBAABpAQAAagEAAGsBAABsAQAAbQEAAG4BAABvAQAAcAEAAHEBAAByAQAAcwEAAHQBAAB1AQAAdgEAAHcBAAB4AQAAeQEAAHoBAAB7AQAAfAEAAH0BAAB+AQAAfwEAAIABAACBAQAAggEAAIMBAACEAQAAhQEAAIYBAACbAAAAhwEAAIgBAACJAQAAigEAAIsBAACMAQAAjQEAAI4BAACPAQAAkAEAAJEBAACSAQAAkwEAAJMBAACUAQAAlQEAAJYBAACXAQAAmAEAAJkBAACTAQAAkwEAAJoBAACbAQAAnAEAAJ0BAACeAQAAnwEAAKABAAChAQAAogEAAJsAAACjAQAAmwAAAKQBAACbAAAAAgMBAwBB4LEBCxUvdG1wL2JsaW5rLmRhdC5YWFhYWFgAQYyyAQsDwJIDAEGpsgELgQEBAAIAAAABrigAAGUnAACEJwAAtykAAOAoAAA5JwAAticAAKsrAACvKQAAVzEAAMkmAAAwMQAAnSsAAIIpAACKKQAAeicAAOsrAABdJwAAyCgAALUoAABWKQAA5iYAAJIqAADeJgAAVSYAAHgpAABRKwAAYSoAAPUoAAAhKAAArycAQai0AQsK/ygAAAQECAICAgBBxLQBC5IDMgAAAEsAAABuAAAAhgAAAJYAAADIAAAALAEAAFgCAACwBAAACAcAAGAJAADAEgAAgCUAAABLAAAAlgAAAAAAAADhAAAAwgEAAIQDAAAIBwAgoQcAAMoIAAAQDgBAQg8AAJQRAGDjFgCAhB4AoCUmAMDGLQDgZzUAAAk9AMABAADBAQAAwgEAAMMBAADEAQAAxQEAAMYBAADHAQAAAQIAAAUGAAgGHAgCPy4dihsQAADIAQAAyQEAAMoBAADLAQAAzAEAAM0BAADOAQAAzwEAAMgBAADJAQAA0AEAAMsBAADMAQAAzQEAAM4BAADPAQAAyAEAANEBAADSAQAA0wEAANQBAADVAQAA1gEAANcBAADYAQAA2QEAANoBAADbAQAA3AEAAN0BAADeAQAA3wEAANgBAADgAQAA4QEAAOIBAADcAQAA3QEAAN4BAADfAQAA4wEAAOQBAADlAQAA5gEAAOcBAADoAQAAAAAAAOkBAADqAQAA6wEAAOwBAADtAQAA7gEAAO8BAADwAQAA8QEAAPIBAEHgtwELHvMBAAD0AQAA9QEAAPYBAAACAwEDAAAAAAABAgEAAQBBorgBCxEBAAAAAAAAAAEAAAAAAAAAAQBBwrgBCxEBAAAAAAAAAAEAAAAAAAAAAQBB5LgBCxICAAEBAQEBAQEBAgICAgICAgIAQYO5AQsTBAAAAQEBAQEBAQEEBAQEBAQEBABBo7kBC9oEBAAAAQEBAQEBAQEEBAQEBAQEBAAAAAAAAAAAAQEBAQUHAQEBAQEBCQcBAAEBAQEFBwEBAQEBAQUHAQEBAQEBBQcAAQEBAQEFBwABAQEBAQkHAAEBAQEBBQcAAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQAAAAAGBwUFAQEBAQEBAQEBAQEBAQEBAQEBAQEFBwUFAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQgBAQEBAQEBAQEBAQEBBQcBAQEBAQEJCQkJCQkJCQoKCgoKCgoKCQkIAQEBCQILAQgBAQkBAQEBAQEJCQEBAQEBAQEBAQEBAQEBCQkJCQEBCAEBAQEBAAEAAAEBAwQBAQEBAQEBAQEBAQEAAQEBAQEAAQABAQABAQEBAQEBAQEBAQEBAQEBAQEBAQAAAAABAQEBAQEBAQEBAQEBAQABAAAAAAAAAAABAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEJCQkJAQEBAQwBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBCQEAAAEBAQEJAQEBAQEBAQEBAQEBAQkBAQEBAQEBCQEJCQkBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAAAAAAEBAQEAAAADAQEBAQAAAAABAQEBAAAAAAEBAQEAAAMAAQEBAQAAAwABAQEBAAADAAEBAQEAAAMAQaC+AQsKAQEDAwMDAAEAAQBBvr4BCxABAQEBAQEBAQEBAQEBAQEBAEH+vgELIAEBAAABAQEBAAAAAAAAAAABAQEBAAAAAAEBAQEBAQEBAEGuvwELkAEDAAMDAAABAQAAAAAAAAEBAQEBAQMAAAAAAAMAAwEAAwEBAQEBAQEBAQEBAQEBAQECAgICAwMDAwEBAQEBAQEBAAAAAAAAAwADAwMDAwMDAwEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEAAQEBAQEBAQEAQc7AAQuvBQEBAQEBAQEBAQEBAQEBAQEAAAABAQEDAwAAAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAAAAAAAAAAABAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEEBAQEBAQEBAQEBAQEBAQABAQEBAQEBAQEBAQEBAQEBAQEBAQEBAAEBAQEBAQEAAQEBAQEBAQABAQEBAQEBAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEAAAAAAQEBAQEBAQEAQEBAQEBAQEBAQEBAQEBAQQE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biB0aW1lZCBvdXQAQ29ubmVjdGlvbiByZWZ1c2VkAEhvc3QgaXMgZG93bgBIb3N0IGlzIHVucmVhY2hhYmxlAEFkZHJlc3MgaW4gdXNlAEJyb2tlbiBwaXBlAEkvTyBlcnJvcgBObyBzdWNoIGRldmljZSBvciBhZGRyZXNzAEJsb2NrIGRldmljZSByZXF1aXJlZABObyBzdWNoIGRldmljZQBOb3QgYSBkaXJlY3RvcnkASXMgYSBkaXJlY3RvcnkAVGV4dCBmaWxlIGJ1c3kARXhlYyBmb3JtYXQgZXJyb3IASW52YWxpZCBhcmd1bWVudABBcmd1bWVudCBsaXN0IHRvbyBsb25nAFN5bWJvbGljIGxpbmsgbG9vcABGaWxlbmFtZSB0b28gbG9uZwBUb28gbWFueSBvcGVuIGZpbGVzIGluIHN5c3RlbQBObyBmaWxlIGRlc2NyaXB0b3JzIGF2YWlsYWJsZQBCYWQgZmlsZSBkZXNjcmlwdG9yAE5vIGNoaWxkIHByb2Nlc3MAQmFkIGFkZHJlc3MARmlsZSB0b28gbGFyZ2UAVG9vIG1hbnkgbGlua3MATm8gbG9ja3MgYXZhaWxhYmxlAFJlc291cmNlIGRlYWRsb2NrIHdvdWxkIG9jY3VyAFN0YXRlIG5vdCByZWNvdmVyYWJsZQBPd25lciBkaWVkAE9wZXJhdGlvbiBjYW5jZWxlZABGdW5jdGlvbiBub3QgaW1wbGVtZW50ZWQATm8gbWVzc2FnZSBvZiBkZXNpcmVkIHR5cGUASWRlbnRpZmllciByZW1vdmVkAERldmljZSBub3QgYSBzdHJlYW0ATm8gZGF0YSBhdmFpbGFibGUARGV2aWNlIHRpbWVvdXQAT3V0IG9mIHN0cmVhbXMgcmVzb3VyY2VzAExpbmsgaGFzIGJlZW4gc2V2ZXJlZABQcm90b2NvbCBlcnJvcgBCYWQgbWVzc2FnZQBGaWxlIGRlc2NyaXB0b3IgaW4gYmFkIHN0YXRlAE5vdCBhIHNvY2tldABEZXN0aW5hdGlvbiBhZGRyZXNzIHJlcXVpcmVkAE1lc3NhZ2UgdG9vIGxhcmdlAFByb3RvY29sIHdyb25nIHR5cGUgZm9yIHNvY2tldABQcm90b2NvbCBub3QgYXZhaWxhYmxlAFByb3RvY29sIG5vdCBzdXBwb3J0ZWQAU29ja2V0IHR5cGUgbm90IHN1cHBvcnRlZABOb3Qgc3VwcG9ydGVkAFByb3RvY29sIGZhbWlseSBub3Qgc3VwcG9ydGVkAEFkZHJlc3MgZmFtaWx5IG5vdCBzdXBwb3J0ZWQgYnkgcHJvdG9jb2wAQWRkcmVzcyBub3QgYXZhaWxhYmxlAE5ldHdvcmsgaXMgZG93bgBOZXR3b3JrIHVucmVhY2hhYmxlAENvbm5lY3Rpb24gcmVzZXQgYnkgbmV0d29yawBDb25uZWN0aW9uIGFib3J0ZWQATm8gYnVmZmVyIHNwYWNlIGF2YWlsYWJsZQBTb2NrZXQgaXMgY29ubmVjdGVkAFNvY2tldCBub3QgY29ubmVjdGVkAENhbm5vdCBzZW5kIGFmdGVyIHNvY2tldCBzaHV0ZG93bgBPcGVyYXRpb24gYWxyZWFkeSBpbiBwcm9ncmVzcwBPcGVyYXRpb24gaW4gcHJvZ3Jlc3MAU3RhbGUgZmlsZSBoYW5kbGUARGF0YSBjb25zaXN0ZW5jeSBlcnJvcgBSZXNvdXJjZSBub3QgYXZhaWxhYmxlAFJlbW90ZSBJL08gZXJyb3IAUXVvdGEgZXhjZWVkZWQATm8gbWVkaXVtIGZvdW5kAFdyb25nIG1lZGl1bSB0eXBlAE11bHRpaG9wIGF0dGVtcHRlZABSZXF1aXJlZCBrZXkgbm90IGF2YWlsYWJsZQBLZXkgaGFzIGV4cGlyZWQAS2V5IGhhcyBiZWVuIHJldm9rZWQAS2V5IHdhcyByZWplY3RlZCBieSBzZXJ2aWNlAAAAAv8ABGQAIAAABP//EAABAAEAAQD//wH/Af//////Af8B/wH/Af8B/wH/Af8B//////8K/yAA//8D/wH/BP8eAAABBf//////YwAACGMA6AMCAAAA//////8AAAAB/wH//////////////wBB+ZcCCwEEAEGGmAILRAH/Af//////AAEgAAQAgAAACP//Af8B////////////Bv8H/wj/Cf//////vAK8AgEA//8BAAEA//8AAP//////////AEHamAILARQAQfqYAgse//8BAAr///////////8B/wH/AAAAAAAAAf8B/wH/AEGqmQILSAH/AAAAAAAAAf8B/wEAAAABAAAAAf//////AAAAAAH///8AAAAA/////////////ygACv//////AQAK/////wD//////////wBB1poCCyAB/wH///8BAP//////////////////Cv//////DP8N/wBBgJsCC0EZAAsAGRkZAAAAAAUAAAAAAAAJAAAAAAsAAAAAAAAAABkACgoZGRkDCgcAAQAJCxgAAAkGCwAACwAGGQAAABkZGQBB0ZsCCyEOAAAAAAAAAAAZAAsNGRkZAA0AAAIACQ4AAAAJAA4AAA4AQYucAgsBDABBl5wCCxUTAAAAABMAAAAACQwAAAAAAAwAAAwAQcWcAgsBEABB0ZwCCxUPAAAABA8AAAAACRAAAAAAABAAABAAQf+cAgsBEgBBi50CCx4RAAAAABEAAAAACRIAAAAAABIAABIAABoAAAAaGhoAQcKdAgsOGgAAABoaGgAAAAAAAAkAQfOdAgsBFABB/50CCxUXAAAAABcAAAAACRQAAAAAABQAABQAQa2eAgsBFgBBuZ4CC7sGFQAAAAAVAAAAAAkWAAAAAAAWAAAWAAAwMTIzNDU2Nzg5QUJDREVG9JAAAGyPAABgkgAATjEwX19jeHhhYml2MTE2X19zaGltX3R5cGVfaW5mb0UAAAAA9JAAAJyPAABgjwAATjEwX19jeHhhYml2MTE3X19jbGFzc190eXBlX2luZm9FAAAAAAAAANyPAAAGAgAABwIAAAgCAAAJAgAACgIAAPSQAADojwAAYI8AAE4xMF9fY3h4YWJpdjEyM19fZnVuZGFtZW50YWxfdHlwZV9pbmZvRQDIjwAAGJAAAHYAAADIjwAAJJAAAGIAAADIjwAAMJAAAGMAAADIjwAAPJAAAGgAAADIjwAASJAAAGEAAADIjwAAVJAAAHMAAADIjwAAYJAAAHQAAADIjwAAbJAAAGkAAADIjwAAeJAAAGoAAADIjwAAhJAAAGwAAADIjwAAkJAAAG0AAADIjwAAnJAAAHgAAADIjwAAqJAAAHkAAADIjwAAtJAAAGYAAADIjwAAwJAAAGQAAAAAAAAAkI8AAAYCAAALAgAACAIAAAkCAAAMAgAADQIAAA4CAAAPAgAAAAAAABSRAAAGAgAAEAIAAAgCAAAJAgAADAIAABECAAASAgAAEwIAAPSQAAAgkQAAkI8AAE4xMF9fY3h4YWJpdjEyMF9fc2lfY2xhc3NfdHlwZV9pbmZvRQAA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", imports);
}
//#endregion
//#region src/archive.ts
const MAGIC = "!<arch>\n";
const HEADER_SIZE = 60;
/** A member's name field, which holds its name and the `/` that ends it. */
const NAME_FIELD_SIZE = 16;
const MEMBER_NAME = /^[!-.0-~]{1,15}$/;
/** The mode `ar` gives a member in deterministic mode, which also zeroes its date, owner and group. */
const MEMBER_MODE = "644";
/**
* A GNU (System V) `ar` archive of ELF objects, with the symbol index `ld` needs before it takes
* anything from one, laid out byte for byte as `ar rcsD` lays it out: the index first, as the
* member named `/` (a big-endian count, the offset of each symbol's member header, then the names,
* each ending in a NUL, padded with a NUL that its size counts), then each member under its own
* name, its data padded to an even size with a newline its size does not count. Every date, owner
* and group is zero and every mode the same, so the same members always make the same bytes.
*
* `ld` searches the index in order and takes the first member that defines a symbol it still
* needs, so the order of `members` is the order of preference between two that define the same
* one.
*/
function writeArchive(members) {
	for (const member of members) if (!MEMBER_NAME.test(member.name)) throw new Error(`Invalid archive member name: ${member.name}`);
	const encoder = new TextEncoder();
	const symbols = members.flatMap((member, index) => indexedSymbols(member.data).map((name) => ({
		name: encoder.encode(name),
		member: index
	})));
	const indexSize = 4 + 4 * symbols.length + symbols.reduce((total, symbol) => total + symbol.name.length + 1, 0);
	const index = new Uint8Array(indexSize + indexSize % 2);
	let size = 8 + HEADER_SIZE + index.length;
	const offsets = members.map((member) => {
		const offset = size;
		size += HEADER_SIZE + member.data.length + member.data.length % 2;
		return offset;
	});
	const indexView = new DataView(index.buffer);
	indexView.setUint32(0, symbols.length, false);
	let nameOffset = 4 + 4 * symbols.length;
	symbols.forEach((symbol, position) => {
		indexView.setUint32(4 + 4 * position, offsets[symbol.member], false);
		index.set(symbol.name, nameOffset);
		nameOffset += symbol.name.length + 1;
	});
	const archive = new Uint8Array(size).fill(10);
	archive.set(encoder.encode(MAGIC), 0);
	archive.set(memberHeader("/", index.length, "0"), 8);
	archive.set(index, 8 + HEADER_SIZE);
	members.forEach((member, position) => {
		archive.set(memberHeader(`${member.name}/`, member.data.length, MEMBER_MODE), offsets[position]);
		archive.set(member.data, offsets[position] + HEADER_SIZE);
	});
	return archive;
}
/**
* The symbols an archive's index lists for an object, in its symbol table's order: the ones `ld`
* may take the object for, which are what GNU `ar` indexes. That is every global, weak and unique
* definition, common symbols included. An undefined symbol is something the object needs rather
* than offers, and a local, section or file symbol is invisible outside it.
*/
function indexedSymbols(object) {
	return readElfSymbolTable(object).symbols.filter(isIndexed).map((symbol) => symbol.name);
}
function isIndexed(symbol) {
	if (symbol.sectionIndex === 0 || symbol.type === "section" || symbol.type === "file") return false;
	return symbol.binding === "global" || symbol.binding === "weak" || symbol.binding === "unique" || symbol.sectionIndex === 65522 || symbol.sectionIndex === 65282;
}
/** A member's 60-byte header: its name, a zero date, owner and group, its mode and its size. */
function memberHeader(name, size, mode) {
	const text = field(name, NAME_FIELD_SIZE) + field("0", 12) + field("0", 6) + field("0", 6) + field(mode, 8) + field(String(size), 10) + "`\n";
	return new TextEncoder().encode(text);
}
/** `value` left-aligned in a field of `width` characters, padded with spaces as `ar` pads it. */
function field(value, width) {
	if (value.length > width) throw new Error(`An archive header field holds ${width} characters, not ${value}`);
	return value.padEnd(width, " ");
}
//#endregion
//#region src/syscall-names.ts
const LINUX_SYSCALL_NAMES = {
	0: "read",
	1: "write",
	2: "open",
	3: "close",
	4: "stat",
	5: "fstat",
	6: "lstat",
	7: "poll",
	8: "lseek",
	9: "mmap",
	10: "mprotect",
	11: "munmap",
	12: "brk",
	13: "rt_sigaction",
	14: "rt_sigprocmask",
	15: "rt_sigreturn",
	16: "ioctl",
	17: "pread64",
	18: "pwrite64",
	19: "readv",
	20: "writev",
	21: "access",
	22: "pipe",
	23: "select",
	24: "sched_yield",
	25: "mremap",
	26: "msync",
	27: "mincore",
	28: "madvise",
	29: "shmget",
	30: "shmat",
	31: "shmctl",
	32: "dup",
	33: "dup2",
	34: "pause",
	35: "nanosleep",
	36: "getitimer",
	37: "alarm",
	38: "setitimer",
	39: "getpid",
	40: "sendfile",
	41: "socket",
	42: "connect",
	43: "accept",
	44: "sendto",
	45: "recvfrom",
	46: "sendmsg",
	47: "recvmsg",
	48: "shutdown",
	49: "bind",
	50: "listen",
	51: "getsockname",
	52: "getpeername",
	53: "socketpair",
	54: "setsockopt",
	55: "getsockopt",
	56: "clone",
	57: "fork",
	58: "vfork",
	59: "execve",
	60: "exit",
	61: "wait4",
	62: "kill",
	63: "uname",
	64: "semget",
	65: "semop",
	66: "semctl",
	67: "shmdt",
	68: "msgget",
	69: "msgsnd",
	70: "msgrcv",
	71: "msgctl",
	72: "fcntl",
	73: "flock",
	74: "fsync",
	75: "fdatasync",
	76: "truncate",
	77: "ftruncate",
	78: "getdents",
	79: "getcwd",
	80: "chdir",
	81: "fchdir",
	82: "rename",
	83: "mkdir",
	84: "rmdir",
	85: "creat",
	86: "link",
	87: "unlink",
	88: "symlink",
	89: "readlink",
	90: "chmod",
	91: "fchmod",
	92: "chown",
	93: "fchown",
	94: "lchown",
	95: "umask",
	96: "gettimeofday",
	97: "getrlimit",
	98: "getrusage",
	99: "sysinfo",
	100: "times",
	101: "ptrace",
	102: "getuid",
	103: "syslog",
	104: "getgid",
	105: "setuid",
	106: "setgid",
	107: "geteuid",
	108: "getegid",
	109: "setpgid",
	110: "getppid",
	111: "getpgrp",
	112: "setsid",
	113: "setreuid",
	114: "setregid",
	115: "getgroups",
	116: "setgroups",
	117: "setresuid",
	118: "getresuid",
	119: "setresgid",
	120: "getresgid",
	121: "getpgid",
	122: "setfsuid",
	123: "setfsgid",
	124: "getsid",
	125: "capget",
	126: "capset",
	127: "rt_sigpending",
	128: "rt_sigtimedwait",
	129: "rt_sigqueueinfo",
	130: "rt_sigsuspend",
	131: "sigaltstack",
	132: "utime",
	133: "mknod",
	134: "uselib",
	135: "personality",
	136: "ustat",
	137: "statfs",
	138: "fstatfs",
	139: "sysfs",
	140: "getpriority",
	141: "setpriority",
	142: "sched_setparam",
	143: "sched_getparam",
	144: "sched_setscheduler",
	145: "sched_getscheduler",
	146: "sched_get_priority_max",
	147: "sched_get_priority_min",
	148: "sched_rr_get_interval",
	149: "mlock",
	150: "munlock",
	151: "mlockall",
	152: "munlockall",
	153: "vhangup",
	154: "modify_ldt",
	155: "pivot_root",
	156: "_sysctl",
	157: "prctl",
	158: "arch_prctl",
	159: "adjtimex",
	160: "setrlimit",
	161: "chroot",
	162: "sync",
	163: "acct",
	164: "settimeofday",
	165: "mount",
	166: "umount2",
	167: "swapon",
	168: "swapoff",
	169: "reboot",
	170: "sethostname",
	171: "setdomainname",
	172: "iopl",
	173: "ioperm",
	174: "create_module",
	175: "init_module",
	176: "delete_module",
	177: "get_kernel_syms",
	178: "query_module",
	179: "quotactl",
	180: "nfsservctl",
	181: "getpmsg",
	182: "putpmsg",
	183: "afs_syscall",
	184: "tuxcall",
	185: "security",
	186: "gettid",
	187: "readahead",
	188: "setxattr",
	189: "lsetxattr",
	190: "fsetxattr",
	191: "getxattr",
	192: "lgetxattr",
	193: "fgetxattr",
	194: "listxattr",
	195: "llistxattr",
	196: "flistxattr",
	197: "removexattr",
	198: "lremovexattr",
	199: "fremovexattr",
	200: "tkill",
	201: "time",
	202: "futex",
	203: "sched_setaffinity",
	204: "sched_getaffinity",
	205: "set_thread_area",
	206: "io_setup",
	207: "io_destroy",
	208: "io_getevents",
	209: "io_submit",
	210: "io_cancel",
	211: "get_thread_area",
	212: "lookup_dcookie",
	213: "epoll_create",
	214: "epoll_ctl_old",
	215: "epoll_wait_old",
	216: "remap_file_pages",
	217: "getdents64",
	218: "set_tid_address",
	219: "restart_syscall",
	220: "semtimedop",
	221: "fadvise64",
	222: "timer_create",
	223: "timer_settime",
	224: "timer_gettime",
	225: "timer_getoverrun",
	226: "timer_delete",
	227: "clock_settime",
	228: "clock_gettime",
	229: "clock_getres",
	230: "clock_nanosleep",
	231: "exit_group",
	232: "epoll_wait",
	233: "epoll_ctl",
	234: "tgkill",
	235: "utimes",
	236: "vserver",
	237: "mbind",
	238: "set_mempolicy",
	239: "get_mempolicy",
	240: "mq_open",
	241: "mq_unlink",
	242: "mq_timedsend",
	243: "mq_timedreceive",
	244: "mq_notify",
	245: "mq_getsetattr",
	246: "kexec_load",
	247: "waitid",
	248: "add_key",
	249: "request_key",
	250: "keyctl",
	251: "ioprio_set",
	252: "ioprio_get",
	253: "inotify_init",
	254: "inotify_add_watch",
	255: "inotify_rm_watch",
	256: "migrate_pages",
	257: "openat",
	258: "mkdirat",
	259: "mknodat",
	260: "fchownat",
	261: "futimesat",
	262: "newfstatat",
	263: "unlinkat",
	264: "renameat",
	265: "linkat",
	266: "symlinkat",
	267: "readlinkat",
	268: "fchmodat",
	269: "faccessat",
	270: "pselect6",
	271: "ppoll",
	272: "unshare",
	273: "set_robust_list",
	274: "get_robust_list",
	275: "splice",
	276: "tee",
	277: "sync_file_range",
	278: "vmsplice",
	279: "move_pages",
	280: "utimensat",
	281: "epoll_pwait",
	282: "signalfd",
	283: "timerfd_create",
	284: "eventfd",
	285: "fallocate",
	286: "timerfd_settime",
	287: "timerfd_gettime",
	288: "accept4",
	289: "signalfd4",
	290: "eventfd2",
	291: "epoll_create1",
	292: "dup3",
	293: "pipe2",
	294: "inotify_init1",
	295: "preadv",
	296: "pwritev",
	297: "rt_tgsigqueueinfo",
	298: "perf_event_open",
	299: "recvmmsg",
	300: "fanotify_init",
	301: "fanotify_mark",
	302: "prlimit64",
	303: "name_to_handle_at",
	304: "open_by_handle_at",
	305: "clock_adjtime",
	306: "syncfs",
	307: "sendmmsg",
	308: "setns",
	309: "getcpu",
	310: "process_vm_readv",
	311: "process_vm_writev",
	312: "kcmp",
	313: "finit_module",
	314: "sched_setattr",
	315: "sched_getattr",
	316: "renameat2",
	317: "seccomp",
	318: "getrandom",
	319: "memfd_create",
	320: "kexec_file_load",
	321: "bpf",
	322: "execveat",
	323: "userfaultfd",
	324: "membarrier",
	325: "mlock2",
	326: "copy_file_range",
	327: "preadv2",
	328: "pwritev2",
	329: "pkey_mprotect",
	330: "pkey_alloc",
	331: "pkey_free",
	332: "statx",
	333: "io_pgetevents",
	334: "rseq",
	335: "uretprobe",
	336: "uprobe",
	424: "pidfd_send_signal",
	425: "io_uring_setup",
	426: "io_uring_enter",
	427: "io_uring_register",
	428: "open_tree",
	429: "move_mount",
	430: "fsopen",
	431: "fsconfig",
	432: "fsmount",
	433: "fspick",
	434: "pidfd_open",
	435: "clone3",
	436: "close_range",
	437: "openat2",
	438: "pidfd_getfd",
	439: "faccessat2",
	440: "process_madvise",
	441: "epoll_pwait2",
	442: "mount_setattr",
	443: "quotactl_fd",
	444: "landlock_create_ruleset",
	445: "landlock_add_rule",
	446: "landlock_restrict_self",
	447: "memfd_secret",
	448: "process_mrelease",
	449: "futex_waitv",
	450: "set_mempolicy_home_node",
	451: "cachestat",
	452: "fchmodat2",
	453: "map_shadow_stack",
	454: "futex_wake",
	455: "futex_wait",
	456: "futex_requeue",
	457: "statmount",
	458: "listmount",
	459: "lsm_get_self_attr",
	460: "lsm_set_self_attr",
	461: "lsm_list_modules",
	462: "mseal",
	463: "setxattrat",
	464: "getxattrat",
	465: "listxattrat",
	466: "removexattrat",
	467: "open_tree_attr",
	468: "file_getattr",
	469: "file_setattr",
	470: "listns",
	471: "rseq_slice_yield"
};
//#endregion
//#region src/linux-runtime.ts
const libraries = [
	{
		soname: "ld-linux-x86-64.so.2",
		path: "/lib64/ld-linux-x86-64.so.2",
		url: new URL("./assets/linux/ld-linux-x86-64.so.2", import.meta.url)
	},
	{
		soname: "libc.so.6",
		path: "/lib/x86_64-linux-gnu/libc.so.6",
		url: new URL("./assets/linux/libc.so.6", import.meta.url)
	},
	{
		soname: "libm.so.6",
		path: "/lib/x86_64-linux-gnu/libm.so.6",
		url: new URL("./assets/linux/libm.so.6", import.meta.url)
	},
	{
		soname: "libstdc++.so.6",
		path: "/lib/x86_64-linux-gnu/libstdc++.so.6",
		url: new URL("./assets/linux/libstdc++.so.6", import.meta.url)
	},
	{
		soname: "libgcc_s.so.1",
		path: "/lib/x86_64-linux-gnu/libgcc_s.so.1",
		url: new URL("./assets/linux/libgcc_s.so.1", import.meta.url)
	}
];
/** Each runtime retains only the libraries it needs; network fetches are shared. */
const fetched = /* @__PURE__ */ new Map();
async function resolveLinuxLibraries(needed, interpreter) {
	const files = /* @__PURE__ */ new Map();
	const missing = /* @__PURE__ */ new Set();
	const visited = /* @__PURE__ */ new Set();
	const queue = [...needed];
	if (interpreter) {
		const linker = libraries.find((library) => library.path === interpreter);
		if (linker) queue.unshift(linker.soname);
		else missing.add(interpreter);
	}
	for (let i = 0; i < queue.length; ++i) {
		const soname = queue[i];
		if (visited.has(soname)) continue;
		visited.add(soname);
		const library = libraries.find((candidate) => candidate.soname === soname);
		if (!library) {
			missing.add(soname);
			continue;
		}
		let promise = fetched.get(soname);
		if (!promise) {
			promise = readResourceBytes(library.url);
			fetched.set(soname, promise);
			promise.catch(() => {
				if (fetched.get(soname) === promise) fetched.delete(soname);
			});
		}
		const bytes = await promise;
		files.set(library.path, bytes);
		queue.push(...analyze(bytes).needed);
	}
	return {
		files,
		missing: [...missing]
	};
}
const X86_PROGRAM_ENVIRONMENT = [
	"PATH=/usr/local/bin:/usr/bin:/bin",
	"HOME=/project",
	"PWD=/project",
	"LANG=C.UTF-8",
	"TERM=xterm-256color",
	"SHELL=/bin/sh",
	"USER=user",
	"LOGNAME=user"
];
function validateProgramArguments(argv0, args) {
	if (typeof argv0 !== "string" || !Array.isArray(args) || args.some((arg) => typeof arg !== "string")) throw new Error("Arguments must be UTF-8 strings");
	if (args.length > 1024) throw new Error("Arguments may contain at most 1,024 words");
	const words = [argv0, ...args];
	if (words.some((word) => word.includes("\0"))) throw new Error("Arguments cannot contain NUL");
	if (words.reduce((size, word) => size + new TextEncoder().encode(word).length + 1, 0) > 128 * 1024) throw new Error("Arguments may contain at most 128 KiB");
}
//#endregion
//#region src/process-start.ts
const AT_NULL = 0n;
const AT_RANDOM = 25n;
const AT_EXECFN = 31n;
/** More pointers than any start can have: 1,025 arguments, the environment and a margin. */
const MAX_POINTERS = 8192;
/** More auxiliary vector entries than Blink writes (fifteen with AT_NULL). */
const MAX_AUXV = 64;
/** The longest string read: the 128 KiB the arguments may take, and a margin. */
const MAX_STRING = 256 * 1024;
const PAGE = 4096n;
/**
* The block a Linux loader writes above the initial stack pointer, read back from memory right
* after the loader ran: `argc` at `rsp`, the NULL-terminated `argv[]` and `envp[]`, the auxiliary
* vector up to `AT_NULL`, then, above some alignment padding, the strings they point at. Blink's
* `LoadArgv` writes the program's path first, at the very top, then the 16 `AT_RANDOM` bytes, the
* `AT_EXECFN` path, the environment's strings and the arguments' strings, each below the one
* before; the path at the top is found as the string that starts where the highest named one ends.
* Throws when the memory does not read as such a block.
*/
function readProcessStart(rsp, read) {
	const pages = /* @__PURE__ */ new Map();
	const page = (address) => {
		const base = address - address % PAGE;
		let cached = pages.get(base);
		if (!cached) {
			const start = base < rsp ? rsp : base;
			cached = {
				start,
				bytes: read(start, Number(base + PAGE - start))
			};
			pages.set(base, cached);
		}
		return cached;
	};
	const byte = (address) => {
		if (address < rsp) throw new Error(`0x${address.toString(16)} is below the block`);
		const { start, bytes } = page(address);
		const value = bytes[Number(address - start)];
		if (value === void 0) throw new Error(`0x${address.toString(16)} could not be read`);
		return value;
	};
	const qword = (address) => {
		let value = 0n;
		for (let i = 7n; i >= 0n; i--) value = value << 8n | BigInt(byte(address + i));
		return value;
	};
	/** The string at `address`, its NUL included, searched for a page at a time. */
	const string = (address) => {
		if (address < rsp) throw new Error(`0x${address.toString(16)} is below the block`);
		for (let length = 0; length < MAX_STRING;) {
			const at = address + BigInt(length);
			const { start, bytes } = page(at);
			const offset = Number(at - start);
			if (offset >= bytes.length) break;
			const nul = bytes.indexOf(0, offset);
			if (nul >= 0) return {
				address,
				length: length + nul - offset + 1
			};
			length += bytes.length - offset;
		}
		throw new Error(`No NUL ends the string at 0x${address.toString(16)}`);
	};
	/** The pointers of a NULL-terminated array, and where the array ends, past its NULL. */
	const pointers = (address, limit) => {
		const found = [];
		for (let at = address;; at += 8n) {
			const pointer = qword(at);
			if (pointer === 0n) return {
				found,
				end: at + 8n
			};
			if (found.length >= limit) throw new Error(`The array at 0x${address.toString(16)} has no NULL`);
			found.push(pointer);
		}
	};
	const argc = qword(rsp);
	if (argc > BigInt(MAX_POINTERS)) throw new Error(`argc is ${argc}`);
	const argv = rsp + 8n;
	const args = pointers(argv, Number(argc));
	if (args.found.length !== Number(argc)) throw new Error(`argv holds ${args.found.length} pointers for argc ${argc}`);
	const envp = args.end;
	const environment = pointers(envp, MAX_POINTERS);
	const auxv = environment.end;
	let execfn;
	let random;
	let auxvEnd;
	for (let at = auxv, entries = 0; entries < MAX_AUXV; at += 16n, entries++) {
		const type = qword(at);
		const value = qword(at + 8n);
		if (type === AT_NULL) {
			auxvEnd = at + 16n;
			break;
		}
		if (type === AT_EXECFN && value) execfn = string(value);
		if (type === AT_RANDOM && value) random = {
			address: value,
			length: 16
		};
	}
	if (auxvEnd === void 0) throw new Error("The auxiliary vector has no AT_NULL");
	const result = {
		start: rsp,
		end: auxvEnd,
		argc: Number(argc),
		argv,
		envp,
		auxv,
		auxvEnd,
		arguments: args.found.map(string),
		environment: environment.found.map(string)
	};
	if (execfn) result.execfn = execfn;
	if (random) result.random = random;
	const named = [
		...result.arguments,
		...result.environment,
		execfn,
		random
	].filter((part) => !!part);
	let top = auxvEnd;
	for (const part of named) {
		const partEnd = part.address + BigInt(part.length);
		if (part.address < auxvEnd) throw new Error(`A string at 0x${part.address.toString(16)} lies inside the vectors`);
		if (partEnd > top) top = partEnd;
	}
	try {
		if (top > auxvEnd) {
			const path = string(top);
			if (path.length > 1) {
				result.path = path;
				top += BigInt(path.length);
			}
		}
	} catch {}
	result.end = top;
	return result;
}
//#endregion
//#region src/file-system.ts
/**
* The directory every program starts in, empty: what a run leaves there, or anywhere else, is
* gone when the next program starts.
*/
const X86_WORKING_DIRECTORY = "/project";
/** What a program finds besides the working directory, as the module started with them. */
const SKELETON_ROOTS = [
	"/dev",
	"/proc",
	"/tmp"
];
const S_IFMT = 61440;
const S_IFDIR$1 = 16384;
const S_IFCHR = 8192;
const S_IFLNK$1 = 40960;
function captureFileSystemSkeleton(fs) {
	const entries = [];
	const visit = (path) => {
		const node = entryNode(fs, path);
		const entry = {
			path,
			mode: node.mode,
			rdev: node.rdev ?? 0
		};
		if (isType(node.mode, S_IFLNK$1)) entry.link = fs.readlink(path);
		entries.push(entry);
		if (isType(node.mode, S_IFDIR$1) && !isMounted(fs, node)) for (const name of children(fs, path)) visit(`${path}/${name}`);
	};
	for (const root of SKELETON_ROOTS) visit(root);
	return {
		rootMode: fs.lookupPath("/").node.mode,
		entries
	};
}
/**
* Puts the file system back to the skeleton and makes the empty working directory the current
* one: everything a build staged and everything an earlier run made goes, wherever it is, and
* whatever an earlier run removed from `/dev`, `/proc` or `/tmp`, or whose permissions it
* changed, comes back as it was. A file system mounted at the working directory is left as it is,
* contents and all, since what it holds is not the Core's.
*
* The program's own descriptors are closed when it is replaced, by the Core; a file removed here
* while one of them is open goes once that happens.
*/
function resetFileSystem(fs, skeleton, mountPath = X86_WORKING_DIRECTORY, cwd = X86_WORKING_DIRECTORY) {
	const kept = new Map(skeleton.entries.map((entry) => [entry.path, entry]));
	fs.chmod("/", skeleton.rootMode & 4095);
	fs.chdir("/");
	if (mountPath === "/") {
		resetUnionRoot(fs, skeleton, cwd);
		return;
	}
	const prune = (path) => {
		for (const name of children(fs, path)) {
			const child = path === "/" ? `/${name}` : `${path}/${name}`;
			const node = entryNode(fs, child);
			const entry = kept.get(child);
			if (child === mountPath && isMounted(fs, node)) continue;
			if (!mountPath.startsWith(child + "/") && (!entry || (entry.mode & S_IFMT) !== (node.mode & S_IFMT) || entry.rdev !== (node.rdev ?? 0))) {
				removeTree(fs, child);
				continue;
			}
			if (isType(node.mode, S_IFLNK$1)) {
				if (!entry || fs.readlink(child) !== entry.link) removeTree(fs, child);
				continue;
			}
			if (entry && (node.mode & 4095) !== (entry.mode & 4095)) fs.chmod(child, entry.mode & 4095);
			if (isType(node.mode, S_IFDIR$1) && !isMounted(fs, node)) prune(child);
		}
	};
	prune("/");
	for (const entry of skeleton.entries) {
		if (exists(fs, entry.path)) continue;
		if (isType(entry.mode, S_IFDIR$1)) fs.mkdir(entry.path, entry.mode & 4095);
		else if (isType(entry.mode, S_IFCHR)) fs.mkdev(entry.path, entry.mode & 4095, entry.rdev);
		else if (entry.link !== void 0) fs.symlink(entry.link, entry.path);
	}
	if (!exists(fs, "/project")) fs.mkdir(X86_WORKING_DIRECTORY, 511);
	if (!exists(fs, cwd)) fs.mkdirTree(cwd);
	fs.chdir(cwd);
}
/**
* Reset with the capability unioned at `/` (see ProjectFileSystemMount):
* only the MEMFS side is pruned. Capability-backed root entries (nodes
* carrying a `projectPath`) and everything under them belong to the
* capability and are never removed here; the skeleton subtrees are
* restored as in the ordinary reset, and other MEMFS root entries a
* previous run left (system files, the staging program, `/home`,
* `/project`) go. No `/project` is created: the capability is the root.
*/
function resetUnionRoot(fs, skeleton, cwd) {
	const kept = new Map(skeleton.entries.map((entry) => [entry.path, entry]));
	const root = entryNode(fs, "/");
	const pruneSkeleton = (path) => {
		for (const name of children(fs, path)) {
			const child = `${path}/${name}`;
			const node = entryNode(fs, child);
			const entry = kept.get(child);
			if (!entry || (entry.mode & S_IFMT) !== (node.mode & S_IFMT) || entry.rdev !== (node.rdev ?? 0)) {
				removeTree(fs, child);
				continue;
			}
			if (isType(node.mode, S_IFLNK$1)) {
				if (fs.readlink(child) !== entry.link) removeTree(fs, child);
				continue;
			}
			if ((node.mode & 4095) !== (entry.mode & 4095)) fs.chmod(child, entry.mode & 4095);
			if (isType(node.mode, S_IFDIR$1) && !isMounted(fs, node)) pruneSkeleton(child);
		}
	};
	for (const [name, node] of Object.entries(root.contents ?? {})) {
		if (node.projectPath !== void 0) continue;
		const child = `/${name}`;
		if (SKELETON_ROOTS.includes(child) && isType(node.mode, S_IFDIR$1)) {
			pruneSkeleton(child);
			const entry = kept.get(child);
			if (entry && (node.mode & 4095) !== (entry.mode & 4095)) fs.chmod(child, entry.mode & 4095);
		} else removeTree(fs, child);
	}
	for (const entry of skeleton.entries) {
		if (exists(fs, entry.path)) continue;
		if (isType(entry.mode, S_IFDIR$1)) fs.mkdir(entry.path, entry.mode & 4095);
		else if (isType(entry.mode, S_IFCHR)) fs.mkdev(entry.path, entry.mode & 4095, entry.rdev);
		else if (entry.link !== void 0) fs.symlink(entry.link, entry.path);
	}
	if (!exists(fs, cwd)) fs.mkdirTree(cwd);
	fs.chdir(cwd);
}
/** The node of the entry at `path` itself: not the target of a link, not a file system mounted there. */
function entryNode(fs, path) {
	return fs.lookupPath(path, {
		follow: false,
		follow_mount: false
	}).node;
}
/**
* Whether another file system is mounted at a directory. Looking a path up finds either the mount
* point or, when the mounted file system's root took the mount point's name, as `/proc/self/fd`'s
* does, that root.
*/
function isMounted(fs, node) {
	return fs.isMountpoint(node) || node.mount?.root === node;
}
function children(fs, path) {
	return fs.readdir(path).filter((name) => name !== "." && name !== "..");
}
function exists(fs, path) {
	try {
		entryNode(fs, path);
		return true;
	} catch {
		return false;
	}
}
function isType(mode, type) {
	return (mode & S_IFMT) === type;
}
/** Removes an entry and, for a directory, what is in it, whatever permissions a program gave them. */
function removeTree(fs, path) {
	const node = entryNode(fs, path);
	if (!isType(node.mode, S_IFDIR$1)) {
		fs.unlink(path);
		return;
	}
	if (isMounted(fs, node)) return;
	fs.chmod(path, 511);
	for (const name of children(fs, path)) removeTree(fs, `${path}/${name}`);
	fs.rmdir(path);
}
//#endregion
//#region src/project-file-system.ts
const S_IFDIR = 16384;
const S_IFREG = 32768;
const S_IFLNK = 40960;
const O_ACCMODE = 3;
const O_WRONLY = 1;
const O_RDWR = 2;
const O_CREAT = 64;
const O_APPEND = 1024;
const ERRNO = {
	EACCES: 2,
	EBADF: 8,
	EEXIST: 20,
	EFBIG: 22,
	EINVAL: 28,
	EIO: 29,
	EISDIR: 31,
	EMFILE: 33,
	ENOENT: 44,
	ENOSPC: 51,
	ENOTDIR: 54,
	ENOTSUP: 138,
	EPERM: 63,
	ETXTBSY: 74,
	EBUSY: 10,
	EAGAIN: 6,
	EWOULDBLOCK: 6,
	EINTR: 27,
	ENOLCK: 46,
	ELOOP: 32,
	ENOTEMPTY: 55,
	EROFS: 69,
	EXDEV: 75
};
/**
* Emscripten owns the guest stream's shared offset (including dup). The capability sees only
* positional reads and writes; its own handle cursor never advances twice.
*/
var ProjectFileSystemMount = class {
	attached = true;
	opening = 0;
	pendingNodes = /* @__PURE__ */ new Set();
	root = null;
	/**
	* A `/` mount cannot replace the Emscripten root mount (unmounting
	* it is EINVAL), so it unions instead: the MEMFS root keeps the
	* skeleton (`/dev`, `/proc`, `/tmp`), system files and the loader
	* staging file, and every other root entry resolves into the
	* capability. Skeleton/system names shadow capability entries of
	* the same name.
	*/
	unionRoot;
	savedRootOps = null;
	shadowedRootNames = /* @__PURE__ */ new Set();
	hostOperationDepth = 0;
	/** Locks this mount holds, by capability fd, for F_GETLK probing
	* and release on close. */
	heldLocks = /* @__PURE__ */ new Map();
	oldOpen;
	wrappedOpen;
	oldWrite;
	wrappedWrite;
	oldRead;
	wrappedRead;
	constructor(module, capability, activeSerial, protectedPath = () => null, mountPath = X86_WORKING_DIRECTORY) {
		this.module = module;
		this.capability = capability;
		this.activeSerial = activeSerial;
		this.protectedPath = protectedPath;
		this.mountPath = mountPath;
		this.unionRoot = mountPath === "/";
		const fs = module.FS;
		this.oldOpen = fs.open;
		this.wrappedOpen = ((...args) => {
			this.opening++;
			try {
				return this.oldOpen.apply(fs, args);
			} finally {
				if (--this.opening === 0) {
					for (const node of this.pendingNodes) {
						if (node.pendingCreate) fs.destroyNode(node);
						node.pendingTruncate = false;
					}
					this.pendingNodes.clear();
				}
			}
		});
		fs.open = this.wrappedOpen;
		this.oldWrite = fs.write;
		this.wrappedWrite = ((stream, data, offset, length, position) => {
			const shared = stream.shared;
			const saved = shared?.position;
			let succeeded = false;
			try {
				const result = this.oldWrite.call(fs, stream, data, offset, length, position);
				succeeded = result > 0;
				return result;
			} finally {
				if ((!succeeded || position !== void 0) && saved !== void 0 && stream.node?.projectPath !== void 0) shared.position = saved;
			}
		});
		fs.write = this.wrappedWrite;
		this.oldRead = fs.read;
		this.wrappedRead = ((stream, data, offset, length, position) => {
			const count = this.oldRead.call(fs, stream, data, offset, length, position);
			if (position === void 0 && count > 0 && stream.node?.projectPath !== void 0) this.module._blinkenlib_history_mark_irreversible?.();
			return count;
		});
		fs.read = this.wrappedRead;
		if (this.unionRoot) this.attachUnionRoot();
		else fs.mount({ mount: () => this.makeNode(null, "/", "directory", "") }, {}, this.mountPath);
	}
	attachUnionRoot() {
		const root = this.module.FS.lookupPath("/").node;
		this.root = root;
		const saved = { ...root.node_ops };
		this.savedRootOps = saved;
		const contents = () => root.contents ??= {};
		const isProjectChild = (name) => contents()[name]?.projectPath !== void 0;
		root.node_ops = {
			...saved,
			getattr: (node) => {
				const stat = this.translate(() => this.capability.stat(""));
				return stat ? this.attributesFor(stat, node) : saved.getattr(node);
			},
			lookup: (parent, name) => {
				this.ensureAttached();
				const existing = contents()[name];
				if (existing) return existing;
				if (this.shadowedRootNames.has(name)) this.error("ENOENT");
				const stat = this.translate(() => this.capability.stat(name));
				if (!stat) this.error("ENOENT");
				return this.makeNode(parent, name, stat.kind, name);
			},
			readdir: (node) => {
				this.ensureAttached();
				const names = [...saved.readdir(node)];
				const seen = new Set(names);
				for (const entry of this.translate(() => this.capability.list(""))) if (!seen.has(entry.name) && !this.shadowedRootNames.has(entry.name)) {
					seen.add(entry.name);
					names.push(entry.name);
				}
				return names;
			},
			mknod: (parent, name, mode) => this.shadowedRootNames.has(name) ? saved.mknod(parent, name, mode) : this.directoryOps.mknod(parent, name, mode),
			symlink: (parent, name, target) => this.shadowedRootNames.has(name) ? saved.symlink(parent, name, target) : this.directoryOps.symlink(parent, name, target),
			link: (parent, name, oldPath) => {
				if (this.shadowedRootNames.has(name)) this.error("ENOTSUP");
				return this.directoryOps.link(parent, name, oldPath);
			},
			rename: (node, target, name) => {
				if (node.projectPath !== void 0) return this.directoryOps.rename(node, target, name);
				if (target !== root && target.projectPath !== void 0) this.error("EXDEV");
				return saved.rename(node, target, name);
			},
			unlink: (parent, name) => isProjectChild(name) ? this.directoryOps.unlink(parent, name) : saved.unlink(parent, name),
			rmdir: (parent, name) => isProjectChild(name) ? this.directoryOps.rmdir(parent, name) : saved.rmdir(parent, name)
		};
	}
	/**
	* Temporarily hide a capability root entry behind the MEMFS root,
	* for the loader's staging file (`/program`): a capability file of
	* that name is neither overwritten nor unlinked. Returns the
	* restore function. A no-op for non-`/` mounts.
	*/
	shadowRootEntry(name) {
		if (!this.unionRoot || !this.root) return () => void 0;
		const root = this.root;
		const contents = root.contents ??= {};
		const savedChild = contents[name]?.projectPath !== void 0 ? contents[name] : void 0;
		if (savedChild) delete contents[name];
		this.shadowedRootNames.add(name);
		let restored = false;
		return () => {
			if (restored) return;
			restored = true;
			this.shadowedRootNames.delete(name);
			if (savedChild && contents[name] === void 0) contents[name] = savedChild;
		};
	}
	detach() {
		if (!this.attached) return;
		this.attached = false;
		const fs = this.module.FS;
		fs.chdir("/");
		if (this.unionRoot && this.root) {
			const root = this.root;
			if (this.savedRootOps) root.node_ops = this.savedRootOps;
			this.savedRootOps = null;
			this.shadowedRootNames.clear();
			const contents = root.contents;
			if (contents) {
				for (const [name, child] of Object.entries(contents)) if (child.projectPath !== void 0) delete contents[name];
			}
		} else fs.unmount(this.mountPath);
		this.heldLocks.clear();
		if (fs.open === this.wrappedOpen) fs.open = this.oldOpen;
		if (fs.write === this.wrappedWrite) fs.write = this.oldWrite;
		if (fs.read === this.wrappedRead) fs.read = this.oldRead;
		this.root = null;
	}
	error(code) {
		throw new this.module.FS.ErrnoError(ERRNO[code] ?? ERRNO.EINVAL);
	}
	translate(action) {
		this.ensureAttached();
		if (this.module.blinkHostError !== void 0) this.error("EIO");
		try {
			return action();
		} catch (error) {
			if (error instanceof this.module.FS.ErrnoError) throw error;
			const code = error && typeof error === "object" && "code" in error ? String(error.code) : null;
			if (code && code in ERRNO) this.error(code);
			this.module.blinkHostError ??= error;
			this.error("EIO");
		}
	}
	ensureAttached() {
		if (!this.attached) this.error("EBADF");
	}
	/**
	* Run host-initiated file system work (reset, system-file
	* injection, loader staging) that happens before the first guest
	* instruction: capability effects then need no instruction serial
	* and mark no history. Guest operations are unaffected.
	*/
	withHostOperation(operation) {
		this.hostOperationDepth++;
		try {
			return operation();
		} finally {
			this.hostOperationDepth--;
		}
	}
	/**
	* Native lock bridge (see hostfs.c for the wire protocol). The
	* guest descriptor is the Emscripten stream number; resolving it
	* through the stream gives the capability handle for the file the
	* guest opened (its mount-relative path is `node.projectPath`),
	* which is what capability.flock is keyed by. Returns -1 when the
	* descriptor is not a capability file or the capability has no
	* flock, so the native side keeps its old host behaviour; 0 on
	* success; otherwise a small errno code the native side maps back
	* to a host errno. F_GETLK returns 100 + conflicting type.
	*/
	flockFromHost(hostFd, operation, nonblock) {
		const target = this.lockTarget(hostFd);
		if (!target) return -1;
		const op = operation === 0 ? "unlock" : operation === 1 ? "shared" : "exclusive";
		return this.applyLock(target.capFd, op, nonblock !== 0);
	}
	/** cmd: 0=F_SETLK 1=F_SETLKW 2=F_GETLK; type: 0=F_UNLCK 1=F_RDLCK 2=F_WRLCK. */
	fcntlLockFromHost(hostFd, cmd, type) {
		const target = this.lockTarget(hostFd);
		if (!target) return -1;
		if (cmd === 2) {
			if (type === 0) return 100;
			const want = type === 1 ? "shared" : "exclusive";
			const held = this.heldLocks.get(target.capFd);
			if (held === "exclusive" || held === "shared" && want === "shared") return 100;
			const probe = this.rawLock(target.capFd, want, true);
			if (probe === 0) {
				this.restoreAfterProbe(target.capFd, held);
				return 100;
			}
			if (probe !== 1) return probe;
			if (want === "shared") return 102;
			const sharedProbe = this.rawLock(target.capFd, "shared", true);
			if (sharedProbe === 0) {
				this.restoreAfterProbe(target.capFd, held);
				return 101;
			}
			return sharedProbe === 1 ? 102 : sharedProbe;
		}
		if (type === 0) return this.applyLock(target.capFd, "unlock", false);
		const access = target.flags & O_ACCMODE;
		if (type === 1 && access === O_WRONLY || type === 2 && access === 0) return 3;
		return this.applyLock(target.capFd, type === 1 ? "shared" : "exclusive", cmd === 0);
	}
	lockTarget(hostFd) {
		if (!this.attached || !this.capability.flock) return null;
		const stream = this.module.FS.getStream?.(hostFd);
		if (!stream?.node || stream.node.projectPath === void 0) return null;
		const handle = stream.shared?.projectHandle;
		if (!handle) return null;
		return {
			capFd: handle.fd,
			flags: stream.flags
		};
	}
	/** One capability lock call; 0 or an errno code, held state untouched. */
	rawLock(capFd, operation, nonblock) {
		try {
			this.effect(() => this.capability.flock(capFd, operation, nonblock));
			return 0;
		} catch (error) {
			return {
				6: 1,
				28: 2,
				8: 3,
				2: 4,
				63: 5,
				46: 6,
				138: 8,
				27: 9
			}[error && typeof error === "object" && "errno" in error ? Number(error.errno) : 0] ?? 7;
		}
	}
	applyLock(capFd, operation, nonblock) {
		const code = this.rawLock(capFd, operation, nonblock);
		if (code === 0) if (operation === "unlock") this.heldLocks.delete(capFd);
		else this.heldLocks.set(capFd, operation);
		return code;
	}
	/** Undo a successful F_GETLK probe, restoring any prior held lock. */
	restoreAfterProbe(capFd, held) {
		this.rawLock(capFd, "unlock", false);
		if (held && this.rawLock(capFd, held, true) !== 0) this.heldLocks.delete(capFd);
	}
	effect(action, changed = () => true) {
		this.ensureAttached();
		if (this.hostOperationDepth > 0) return this.translate(action);
		const serial = this.activeSerial();
		if (serial === null) throw new Error("x86 Project File operation has no active instruction serial");
		try {
			const result = this.translate(() => this.capability.performInstruction(serial, action));
			if (changed(result)) this.module._blinkenlib_history_mark_irreversible?.();
			return result;
		} catch (error) {
			if (this.module.blinkHostError !== void 0 || !(error && typeof error === "object" && "errno" in error)) this.module._blinkenlib_history_mark_irreversible?.();
			throw error;
		}
	}
	protect(path, errno) {
		const protectedPath = this.protectedPath();
		const prefix = this.mountPath === "/" ? "/" : this.mountPath + "/";
		if (protectedPath && protectedPath.startsWith(prefix) && (path === protectedPath.slice(prefix.length) || protectedPath.slice(prefix.length).startsWith(path + "/"))) this.error(errno);
	}
	path(node, name) {
		return node.projectPath ? `${node.projectPath}/${name}` : name;
	}
	makeNode(parent, name, kind, path) {
		const node = this.module.FS.createNode(parent, name, (kind === "directory" ? S_IFDIR : kind === "symlink" ? S_IFLNK : S_IFREG) | 511, 0);
		node.projectPath = path;
		node.projectKind = kind;
		const wrap = (ops) => Object.fromEntries(Object.entries(ops).map(([name, operation]) => [name, (...args) => name === "close" && !this.attached ? operation(...args) : this.translate(() => operation(...args))]));
		node.node_ops = wrap(kind === "directory" ? this.directoryOps : kind === "symlink" ? this.linkOps : this.fileOps);
		node.stream_ops = wrap(kind === "file" ? this.fileStreamOps : this.directoryStreamOps);
		if (!parent) this.root = node;
		else {
			const contents = parent.contents ??= {};
			contents[name] = node;
		}
		return node;
	}
	stat(node) {
		const result = node.pendingCreate ? {
			kind: "file",
			size: 0
		} : node.unlinked && node.openHandles?.size ? this.translate(() => this.capability.fstat(node.openHandles.values().next().value)) : this.translate(() => this.capability.stat(node.projectPath));
		if (!result) this.error("ENOENT");
		return result;
	}
	attributes(node) {
		return this.attributesFor(this.stat(node), node);
	}
	attributesFor(stat, node) {
		const typeBits = stat.kind === "directory" ? S_IFDIR : stat.kind === "symlink" ? S_IFLNK : S_IFREG;
		const mode = stat.mode === void 0 ? node.mode : (stat.mode & 61440) !== 0 ? stat.mode : typeBits | stat.mode & 4095;
		node.mode = mode;
		return {
			dev: 1,
			ino: stat.ino ?? node["id"] ?? 1,
			mode,
			nlink: node.unlinked ? 0 : stat.nlink ?? 1,
			uid: stat.uid ?? 0,
			gid: stat.gid ?? 0,
			rdev: 0,
			size: stat.kind === "directory" ? 0 : stat.size,
			atime: new Date(stat.atimeMs ?? stat.mtimeMs ?? 0),
			mtime: new Date(stat.mtimeMs ?? 0),
			ctime: new Date(stat.ctimeMs ?? stat.mtimeMs ?? 0),
			blksize: 4096,
			blocks: Math.ceil(stat.size / 4096)
		};
	}
	/** mode / times from a setattr, through the capability when it offers them. */
	applySetattr(node, attrs) {
		let handled = false;
		if (attrs.mode !== void 0) {
			if (this.capability.chmod) {
				this.effect(() => this.capability.chmod(node.projectPath, attrs.mode & 4095));
				node.mode = node.mode & 61440 | attrs.mode & 4095;
				handled = true;
			} else if (node.pendingCreate || node.freshlyCreated) {
				node.freshlyCreated = false;
				handled = true;
			}
		}
		const toMs = (value) => value === void 0 ? void 0 : value instanceof Date ? value.getTime() : value;
		const atimeMs = toMs(attrs.atime) ?? attrs.timestamp;
		const mtimeMs = toMs(attrs.mtime) ?? attrs.timestamp;
		if (atimeMs !== void 0 || mtimeMs !== void 0) {
			if (!this.capability.utimes) return false;
			const now = Date.now();
			this.effect(() => this.capability.utimes(node.projectPath, atimeMs ?? now, mtimeMs ?? now));
			handled = true;
		}
		return handled;
	}
	directoryOps = {
		getattr: (node) => this.attributes(node),
		lookup: (parent, name) => {
			this.ensureAttached();
			const path = this.path(parent, name);
			const stat = this.translate(() => this.capability.stat(path));
			if (!stat) this.error("ENOENT");
			return this.makeNode(parent, name, stat.kind, path);
		},
		mknod: (parent, name, mode) => {
			this.ensureAttached();
			if ((mode & 61440) === S_IFDIR) {
				if (!this.capability.mkdir) this.error("ENOTSUP");
				const path = this.path(parent, name);
				this.effect(() => this.capability.mkdir(path, mode & 4095));
				return this.makeNode(parent, name, "directory", path);
			}
			if ((mode & 61440) !== S_IFREG) this.error("ENOTSUP");
			const node = this.makeNode(parent, name, "file", this.path(parent, name));
			node.pendingCreate = true;
			this.pendingNodes.add(node);
			return node;
		},
		link: (parent, name, oldPath) => {
			this.ensureAttached();
			if (!this.capability.link) this.error("ENOTSUP");
			const prefix = this.mountPath === "/" ? "/" : this.mountPath + "/";
			if (!oldPath.startsWith(prefix)) this.error("EXDEV");
			const path = this.path(parent, name);
			this.effect(() => this.capability.link(oldPath.slice(prefix.length), path));
			const stat = this.translate(() => this.capability.stat(path));
			return this.makeNode(parent, name, stat?.kind ?? "file", path);
		},
		symlink: (parent, name, target) => {
			this.ensureAttached();
			if (!this.capability.symlink) this.error("ENOTSUP");
			const path = this.path(parent, name);
			this.effect(() => this.capability.symlink(target, path));
			return this.makeNode(parent, name, "symlink", path);
		},
		readdir: (node) => {
			this.ensureAttached();
			return [
				".",
				"..",
				...this.translate(() => this.capability.list(node.projectPath)).map((entry) => entry.name)
			];
		},
		rename: (node, target, name) => {
			const path = this.path(target, name);
			this.protect(node.projectPath, "EBUSY");
			this.protect(path, "EBUSY");
			this.effect(() => this.capability.rename(node.projectPath, path));
			const oldPath = node.projectPath;
			const repath = (current) => {
				if (current.projectPath === oldPath) current.projectPath = path;
				else if (current.projectPath.startsWith(oldPath + "/")) current.projectPath = path + current.projectPath.slice(oldPath.length);
				const contents = current.contents;
				if (contents) for (const child of Object.values(contents)) repath(child);
			};
			repath(node);
			const oldContents = node.parent.contents;
			if (oldContents && oldContents[node.name] === node) delete oldContents[node.name];
			const newContents = target.contents ??= {};
			newContents[name] = node;
			node.name = name;
			this.invalidateMissingAncestors(node.parent);
		},
		unlink: (parent, name) => {
			const node = this.module.FS.lookupPath(`${this.mountPath}/${this.path(parent, name)}`).node;
			this.protect(node.projectPath, "EBUSY");
			this.effect(() => this.capability.remove(node.projectPath));
			const contents = parent.contents;
			if (contents && contents[name] === node) delete contents[name];
			node.unlinked = true;
			this.invalidateMissingAncestors(parent);
		},
		rmdir: (parent, name) => {
			this.ensureAttached();
			const path = this.path(parent, name);
			this.protect(path, "EBUSY");
			if (this.capability.rmdir) this.effect(() => this.capability.rmdir(path));
			else if (this.capability.mkdir) this.effect(() => this.capability.remove(path));
			else this.error("ENOTSUP");
			const contents = parent.contents;
			if (contents) delete contents[name];
			this.invalidateMissingAncestors(parent);
		},
		setattr: (node, attrs) => {
			if (!this.applySetattr(node, attrs)) this.error("ENOTSUP");
		}
	};
	linkOps = {
		getattr: (node) => this.attributes(node),
		readlink: (node) => {
			this.ensureAttached();
			if (!this.capability.readlink) this.error("ENOTSUP");
			return this.translate(() => this.capability.readlink(node.projectPath));
		},
		setattr: (node, attrs) => {
			if (!this.applySetattr(node, attrs)) this.error("ENOTSUP");
		}
	};
	fileOps = {
		getattr: (node) => this.attributes(node),
		setattr: (node, attrs) => {
			let handled = false;
			if (attrs.size !== void 0) {
				this.protect(node.projectPath, "ETXTBSY");
				if (this.opening) {
					node.pendingTruncate = true;
					this.pendingNodes.add(node);
				} else this.effect(() => this.capability.truncate(node.projectPath, attrs.size));
				handled = true;
			}
			if (this.applySetattr(node, attrs)) handled = true;
			if (!handled) this.error("ENOTSUP");
		}
	};
	directoryStreamOps = { llseek: (stream, offset, whence) => {
		const next = (whence === 0 ? 0 : whence === 1 ? stream.position : 0) + offset;
		if (!Number.isSafeInteger(next) || next < 0) this.error("EINVAL");
		return next;
	} };
	fileStreamOps = {
		open: (stream) => {
			const node = stream.node;
			try {
				const access = (stream.flags & O_ACCMODE) === O_WRONLY ? "write" : (stream.flags & O_ACCMODE) === O_RDWR ? "read-write" : "read";
				if (access !== "read" || node.pendingTruncate || stream.flags & 512) this.protect(node.projectPath, "ETXTBSY");
				const fd = this.effect(() => this.capability.open(node.projectPath, {
					access,
					create: !!node.pendingCreate || !!(stream.flags & O_CREAT),
					truncate: !!node.pendingTruncate,
					append: !!(stream.flags & O_APPEND)
				}));
				stream.shared.projectHandle = {
					fd,
					references: 1
				};
				(node.openHandles ??= /* @__PURE__ */ new Set()).add(fd);
				node.freshlyCreated = !!node.pendingCreate;
				node.pendingCreate = false;
				node.pendingTruncate = false;
			} catch (error) {
				if (node.pendingCreate) this.module.FS.destroyNode(node);
				node.pendingTruncate = false;
				this.module.FS.closeStream(stream.fd);
				throw error;
			}
		},
		dup: (stream) => {
			const handle = stream.shared.projectHandle;
			if (!handle) this.error("EBADF");
			handle.references++;
		},
		close: (stream) => {
			const handle = stream.shared.projectHandle;
			if (!handle || --handle.references !== 0) return;
			stream.node.openHandles?.delete(handle.fd);
			if (this.attached && this.heldLocks.delete(handle.fd) && this.capability.flock) try {
				this.effect(() => this.capability.flock(handle.fd, "unlock"));
			} catch {}
			if (this.attached) this.effect(() => this.capability.close(handle.fd));
		},
		read: (stream, buffer, offset, length, position) => {
			const handle = stream.shared.projectHandle;
			if (!handle) this.error("EBADF");
			const bytes = this.translate(() => this.capability.pread(handle.fd, position, length));
			if (!(bytes instanceof Uint8Array) || bytes.length > length) throw new Error("x86 Project FileSystem pread returned invalid bytes");
			buffer.set(bytes, offset);
			return bytes.length;
		},
		write: (stream, buffer, offset, length, position) => {
			const handle = stream.shared.projectHandle;
			if (!handle) this.error("EBADF");
			const start = stream.flags & O_APPEND ? this.translate(() => this.capability.fstat(handle.fd)).size : position;
			const bytes = buffer.slice(offset, offset + length);
			const written = length ? this.effect(() => this.capability.pwrite(handle.fd, start, bytes), (count) => count !== 0) : 0;
			if (!Number.isSafeInteger(written) || written < 0 || written > length) throw new Error("x86 Project FileSystem pwrite returned an invalid count");
			return written;
		},
		llseek: (stream, offset, whence) => {
			const handle = stream.shared.projectHandle;
			if (!handle) this.error("EBADF");
			const next = (whence === 0 ? 0 : whence === 1 ? stream.position : this.translate(() => this.capability.fstat(handle.fd)).size) + offset;
			if (!Number.isSafeInteger(next) || next < 0) this.error("EINVAL");
			return next;
		},
		setattr: (stream, attrs) => {
			const handle = stream.shared.projectHandle;
			if (!handle) this.error("EBADF");
			let handled = false;
			if (attrs.size !== void 0) {
				this.effect(() => this.capability.ftruncate(handle.fd, attrs.size));
				handled = true;
			}
			if (this.applySetattr(stream.node, attrs)) handled = true;
			if (!handled) this.error("ENOTSUP");
		}
	};
	invalidateMissingAncestors(node) {
		while (node !== this.root && !this.capability.stat(node.projectPath)) {
			const parent = node.parent;
			this.module.FS.destroyNode(node);
			node = parent;
		}
	}
};
//#endregion
//#region src/types.ts
const X86_REGISTER_NAMES = [
	"rax",
	"rbx",
	"rcx",
	"rdx",
	"rsp",
	"rbp",
	"rsi",
	"rdi",
	"r8",
	"r9",
	"r10",
	"r11",
	"r12",
	"r13",
	"r14",
	"r15",
	"rip"
];
let BlinkState = /* @__PURE__ */ function(BlinkState) {
	BlinkState["NotReady"] = "NOT_READY";
	BlinkState["Ready"] = "READY";
	BlinkState["Assembling"] = "ASSEMBLING";
	BlinkState["Linking"] = "LINKING";
	BlinkState["ProgramLoaded"] = "PROGRAM_LOADED";
	BlinkState["ProgramRunning"] = "PROGRAM_RUNNING";
	BlinkState["ProgramPaused"] = "PROGRAM_PAUSED";
	BlinkState["ProgramReadlinePause"] = "PROGRAM_READLINE_PAUSE";
	BlinkState["ProgramWaitPause"] = "PROGRAM_WAIT_PAUSE";
	BlinkState["ProgramStopped"] = "PROGRAM_STOPPED";
	return BlinkState;
}({});
/**
* End of input, for `provideInput()`: what Ctrl+D on an empty line gives a terminal. The read it
* reaches returns 0, and only that read: the one after it waits for input again.
*/
const END_OF_INPUT = Symbol.for("@specy/x86/END_OF_INPUT");
/** A clock/random hook failed or returned invalid data. */
var X86EnvironmentError = class extends Error {
	constructor(cause) {
		super(cause instanceof Error ? cause.message : String(cause), { cause });
		this.name = "X86EnvironmentError";
	}
};
//#endregion
//#region src/callbacks.ts
function observeCallbackResult(result) {
	if (!isPromiseLike(result)) return;
	Promise.resolve(result).catch(reportAsyncCallbackError);
}
function isPromiseLike(value) {
	return value !== void 0 && value !== null && (typeof value === "object" || typeof value === "function") && typeof value.then === "function";
}
function reportAsyncCallbackError(error) {
	setTimeout(() => {
		throw error;
	}, 0);
}
//#endregion
//#region src/fpu-state.ts
/**
* Decoding and encoding of the packed FPU state block that
* `blinkenlib_get_fpu_state()` copies out of Blink's machine and
* `blinkenlib_set_fpu_state()` copies back.
*
* The layout is documented once, authoritatively, in
* `libblink/blink/blinkenlib.h`; the offsets below mirror it and the two must
* move together. Everything here is pure: it takes bytes and returns values,
* so it can be unit tested without a machine and used both by the register
* panel and by the undo snapshot.
*/
/** Byte offset of `xmm[16][16]` in the block. */
const X86_FPU_STATE_XMM_OFFSET = 0;
/** Byte offset of `mxcsr` in the block. */
const X86_FPU_STATE_MXCSR_OFFSET = 256;
/** Byte offset of the eight `st` doubles, in physical array order. */
const X86_FPU_STATE_ST_OFFSET = 260;
/** Byte offset of the x87 status word, which carries TOP in bits 11..13. */
const X86_FPU_STATE_SW_OFFSET = 324;
/** Byte offset of the x87 tag word. */
const X86_FPU_STATE_TW_OFFSET = 328;
/** Byte offset of the last x87 opcode, carried through untouched. */
const X86_FPU_STATE_OP_OFFSET = 332;
/** Byte offset of the x87 control word. */
const X86_FPU_STATE_CW_OFFSET = 336;
/** Byte offset of the last x87 instruction pointer, carried through untouched. */
const X86_FPU_STATE_IP_OFFSET = 340;
/** Byte offset of the last x87 data pointer, carried through untouched. */
const X86_FPU_STATE_DP_OFFSET = 348;
/** Total size in bytes of the block, matching `BLINKENLIB_FPU_STATE_SIZE`. */
const X86_FPU_STATE_SIZE = 356;
/**
* The SSE register file in the order `decodeFpuState` returns it: `xmm[0]`
* through `xmm[15]`, then `mxcsr`.
*/
const X86_SSE_REGISTERS = [
	"xmm0",
	"xmm1",
	"xmm2",
	"xmm3",
	"xmm4",
	"xmm5",
	"xmm6",
	"xmm7",
	"xmm8",
	"xmm9",
	"xmm10",
	"xmm11",
	"xmm12",
	"xmm13",
	"xmm14",
	"xmm15",
	"mxcsr"
];
/**
* The x87 register file in the order `decodeFpuState` returns it: the stack
* `st[0]` (the top) through `st[7]`, then the control, status and tag words.
*/
const X86_X87_REGISTERS = [
	"st0",
	"st1",
	"st2",
	"st3",
	"st4",
	"st5",
	"st6",
	"st7",
	"fctrl",
	"fstat",
	"ftag"
];
const XMM_COUNT = 16;
const ST_COUNT = 8;
const WORD_MASK = 65535;
const LOW_64 = (1n << 64n) - 1n;
/** The stack slot `st(i)` lives at physical `st[(i + TOP) & 7]`, as `FpuSt()` in blink/fpu.h computes. */
function topOfStack(statusWord) {
	return statusWord >> 11 & 7;
}
function viewOf(raw) {
	return new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
}
function assertBlockSize(raw, what) {
	if (raw.length !== 356) throw new Error(`${what} must be 356 bytes, got ${raw.length}`);
}
/**
* Reads the block into named values, rotating the x87 stack from the physical
* array order the machine holds into the logical `st(0)..st(7)` order a
* programmer reads.
*/
function decodeFpuState(raw) {
	assertBlockSize(raw, "an x86 FPU state block");
	const view = viewOf(raw);
	const xmm = new Array(XMM_COUNT);
	for (let index = 0; index < XMM_COUNT; index += 1) {
		const offset = 0 + index * 16;
		const low = view.getBigUint64(offset, true);
		xmm[index] = view.getBigUint64(offset + 8, true) << 64n | low;
	}
	const fstat = view.getUint32(324, true) & WORD_MASK;
	const top = topOfStack(fstat);
	const st = new Array(ST_COUNT);
	for (let logical = 0; logical < ST_COUNT; logical += 1) {
		const physical = logical + top & 7;
		st[logical] = view.getFloat64(260 + physical * 8, true);
	}
	return {
		xmm,
		mxcsr: view.getUint32(256, true) >>> 0,
		st,
		fctrl: view.getUint32(336, true) & WORD_MASK,
		fstat,
		ftag: view.getUint32(328, true) & WORD_MASK
	};
}
/**
* Writes `state` over a copy of `base`, inverting the rotation `decodeFpuState`
* applied: the logical stack goes back to physical slots under the TOP that
* `state.fstat` carries. `op`, `ip` and `dp` are not part of `X86FpuState` and
* are carried through from `base` untouched, as are the high halves of the
* control, status and tag words, so `encodeFpuState(decodeFpuState(raw), raw)`
* reproduces `raw` byte for byte.
*/
function encodeFpuState(state, base) {
	assertBlockSize(base, "an x86 FPU state block");
	const raw = new Uint8Array(base);
	const view = viewOf(raw);
	for (let index = 0; index < XMM_COUNT; index += 1) {
		const value = BigInt.asUintN(128, state.xmm[index] ?? 0n);
		const offset = 0 + index * 16;
		view.setBigUint64(offset, value & LOW_64, true);
		view.setBigUint64(offset + 8, value >> 64n, true);
	}
	view.setUint32(256, state.mxcsr >>> 0, true);
	const fstat = state.fstat & WORD_MASK;
	const top = topOfStack(fstat);
	for (let logical = 0; logical < ST_COUNT; logical += 1) {
		const physical = logical + top & 7;
		view.setFloat64(260 + physical * 8, state.st[logical] ?? 0, true);
	}
	writeWord(view, 324, fstat);
	writeWord(view, 328, state.ftag);
	writeWord(view, 336, state.fctrl);
	return raw;
}
/** Replaces the low 16 bits of a 32-bit field, leaving whatever the machine kept above them. */
function writeWord(view, offset, value) {
	const preserved = view.getUint32(offset, true) & ~WORD_MASK;
	view.setUint32(offset, (preserved | value & WORD_MASK) >>> 0, true);
}
/**
* The eight x87 stack slots as raw IEEE-754 binary64 bit patterns, in LOGICAL
* order. Undo diffing compares bit patterns rather than the decoded doubles so
* that a NaN compares equal to itself and never looks like a write.
*/
function readLogicalStBits(raw) {
	assertBlockSize(raw, "an x86 FPU state block");
	const view = viewOf(raw);
	const top = topOfStack(view.getUint32(324, true) & WORD_MASK);
	const bits = new Array(ST_COUNT);
	for (let logical = 0; logical < ST_COUNT; logical += 1) bits[logical] = view.getBigUint64(260 + (logical + top & 7) * 8, true);
	return bits;
}
/**
* The two-bit x87 tag of each stack slot, in LOGICAL order to match
* `X86FpuState.st`: `readLogicalStTags(raw)[0]` tags `st(0)`. `0b00` is a
* valid value, `0b01` zero, `0b10` a special (NaN or infinity) and `0b11` an
* empty slot whose `st` value must not be shown as a number.
*/
function readLogicalStTags(raw) {
	assertBlockSize(raw, "an x86 FPU state block");
	const view = viewOf(raw);
	const top = topOfStack(view.getUint32(324, true) & WORD_MASK);
	const tagWord = view.getUint32(328, true) & WORD_MASK;
	const tags = new Array(ST_COUNT);
	for (let logical = 0; logical < ST_COUNT; logical += 1) tags[logical] = tagWord >> 2 * (logical + top & 7) & 3;
	return tags;
}
/** True when two blocks hold the same bytes. The common step changes nothing, and this is all it costs. */
function fpuStateBlocksEqual(a, b) {
	if (a.length !== b.length) return false;
	for (let index = 0; index < a.length; index += 1) if (a[index] !== b[index]) return false;
	return true;
}
/**
* The block the panel shows before a program is built: zeros everywhere except
* the tag word, which reads `0xffff`, every slot empty. That is what a reset
* x87 holds - `FpuInit()` in blink/fpu.c sets `tw = -1` - and a zero tag word
* would instead claim all eight slots hold valid `0.0` values, so the panel
* would render a full stack for a machine that does not exist yet.
*/
function emptyFpuStateBlock() {
	const raw = new Uint8Array(356);
	viewOf(raw).setUint32(328, 4294967295, true);
	return raw;
}
//#endregion
//#region src/signals.ts
/**
* Every Linux signal below the real-time ones, by number, with what a shell prints when one ends a
* program (glibc's `strsignal()` texts, which bash uses).
*/
const SIGNALS = {
	1: ["SIGHUP", "Hangup"],
	2: ["SIGINT", "Interrupt"],
	3: ["SIGQUIT", "Quit"],
	4: ["SIGILL", "Illegal instruction"],
	5: ["SIGTRAP", "Trace/breakpoint trap"],
	6: ["SIGABRT", "Aborted"],
	7: ["SIGBUS", "Bus error"],
	8: ["SIGFPE", "Floating point exception"],
	9: ["SIGKILL", "Killed"],
	10: ["SIGUSR1", "User defined signal 1"],
	11: ["SIGSEGV", "Segmentation fault"],
	12: ["SIGUSR2", "User defined signal 2"],
	13: ["SIGPIPE", "Broken pipe"],
	14: ["SIGALRM", "Alarm clock"],
	15: ["SIGTERM", "Terminated"],
	16: ["SIGSTKFLT", "Stack fault"],
	17: ["SIGCHLD", "Child exited"],
	18: ["SIGCONT", "Continued"],
	19: ["SIGSTOP", "Stopped (signal)"],
	20: ["SIGTSTP", "Stopped"],
	21: ["SIGTTIN", "Stopped (tty input)"],
	22: ["SIGTTOU", "Stopped (tty output)"],
	23: ["SIGURG", "Urgent I/O condition"],
	24: ["SIGXCPU", "CPU time limit exceeded"],
	25: ["SIGXFSZ", "File size limit exceeded"],
	26: ["SIGVTALRM", "Virtual timer expired"],
	27: ["SIGPROF", "Profiling timer expired"],
	28: ["SIGWINCH", "Window changed"],
	29: ["SIGIO", "I/O possible"],
	30: ["SIGPWR", "Power failure"],
	31: ["SIGSYS", "Bad system call"]
};
/** The kernel's first real-time signal; C libraries keep the first two or three for themselves. */
const SIGRTMIN = 32;
const SIGRTMAX = 64;
/**
* Names and describes a signal by its Linux number. The real-time signals are named from the
* kernel's own `SIGRTMIN`, the lower half up from it and the upper half down from `SIGRTMAX`, as
* `kill -l` lays them out.
*/
function describeSignal(number, code) {
	const known = SIGNALS[number];
	if (known) return {
		number,
		code,
		name: known[0],
		description: known[1]
	};
	if (number >= SIGRTMIN && number <= SIGRTMAX) return {
		number,
		code,
		name: number - SIGRTMIN <= (SIGRTMAX - SIGRTMIN) / 2 ? number === SIGRTMIN ? "SIGRTMIN" : `SIGRTMIN+${number - SIGRTMIN}` : number === SIGRTMAX ? "SIGRTMAX" : `SIGRTMAX-${SIGRTMAX - number}`,
		description: `Real-time signal ${number - SIGRTMIN}`
	};
	return {
		number,
		code,
		name: `signal ${number}`,
		description: `Unknown signal ${number}`
	};
}
//#endregion
//#region src/blink-runtime.ts
/** The machine's page size: a page is contiguous in the host heap, the next page need not be. */
const BLINK_PAGE_SIZE = 4096;
/** Where the program is written to be loaded, and removed from once it is. */
const PROGRAM = "/program";
/** The terminal's output channels, as the wasm numbers them. */
const STDERR_CHANNEL = 2;
/** The Entry's object, which the link always takes whole. */
const ENTRY_OBJECT = "/program.o";
/** Every other unit's object, as a member `ld` takes only when the program needs it. */
const UNIT_ARCHIVE = "/program.a";
/** How `ld` names an archive member in its messages, `/program.a(u3.o)`, with the member's position. */
const ARCHIVE_MEMBER = /^\/(?:program|support)\.a\(u(\d+)\.o\)$/;
/** The name of the archive's member at `position`: short enough to need no long-name table. */
function archiveMemberName(position) {
	return `u${position}.o`;
}
/** The wasm Core uses guest page tables; no guest range is ASan host shadow. */
function isShadowAddress(_address) {
	return false;
}
const SIGTRAP = 5;
/**
* The events the wasm sends as SIGTRAP with a code of its own. Linux never sends SIGTRAP with
* these codes (its own are 1 to 6, `SI_KERNEL` and the negative `SI_*`), so a SIGTRAP with any other
* code is the signal itself, which ends the program when no handler takes it.
*/
const SIGTRAP_CODES = {
	BLINK_PREEMPT: 40,
	BLINK_STEP: 41,
	BLINK_FAKE_TTY: 42,
	BLINK_BREAKPOINT: 43,
	BLINK_RUN_LIMIT: 44,
	BLINK_WAIT: 45
};
const BLINK_EVENT_CODES = new Set(Object.values(SIGTRAP_CODES));
var BlinkRuntime = class BlinkRuntime {
	module;
	/** Cached view over the wasm heap, for `spyMemoryBytes`; growth invalidates it. */
	heapView = null;
	mode;
	state = "NOT_READY";
	stopReason = null;
	assemblerLogs = "";
	/** The subset of `assemblerDiagnostics` that stopped the build. */
	assemblerErrors = [];
	/** Everything the assembler said, warnings included. */
	assemblerDiagnostics = [];
	environment = {};
	waitController = null;
	waitTimer = null;
	waitRequest = null;
	waitResumeState = "PROGRAM_RUNNING";
	hostTerminalSize = null;
	spawnHandler = null;
	unixSocketHosts = /* @__PURE__ */ new Map();
	unixSocketConns = /* @__PURE__ */ new Map();
	programSources = false;
	generation = 0;
	/** Counts every replacement of the program: a load, a build or a cleared session. */
	programReplacements = 0;
	/** What Blink writes to stderr while it loads the program: why, when the load fails. */
	loaderOutput = null;
	callbacks;
	scheduler;
	/**
	* A preempted native loop is waiting for the scheduler to resume it: the
	* only time `ProgramRunning` means the program moves on its own. A step,
	* `starti()` or an undo also leaves it `ProgramRunning`, with nothing
	* executing it.
	*/
	resumeScheduled = false;
	stateWaiters = [];
	/** The file system every program starts with, captured before anything ran. */
	skeleton;
	projectMount = null;
	projectMountUsed = false;
	restoreProgramShadow = null;
	/** The executable the last build linked, or `loadElf()` was given, written out at each start. */
	programBytes = null;
	/** The assembler's and the linker's executables, by path, written out before each of their runs. */
	tools = /* @__PURE__ */ new Map();
	sourceMap = null;
	sourceProject = null;
	assembleOnly = false;
	assembledObjects = [];
	/** The path of the unit each member of the archive was assembled from, in member order. */
	archiveMembers = [];
	startObjectSources = /* @__PURE__ */ new Map();
	unitDiagnostics = [];
	/** What the linker said, kept apart from the assembler's log so `ld`'s own parser reads it. */
	linkerLogs = null;
	defaultArgc = "/program";
	defaultArgv = "";
	programArgv = ["/program"];
	/** Extra `NAME=value` environment strings, merged over the defaults at start. */
	programEnv = [];
	projectMountPath = X86_WORKING_DIRECTORY;
	projectCwd = X86_WORKING_DIRECTORY;
	/** The block the loader wrote above the stack at the last start; see `getProcessStart`. */
	processStart = null;
	/** Effective system files at the next start: bundled libraries merged under host files. */
	systemFiles = /* @__PURE__ */ new Map();
	systemFileModes = /* @__PURE__ */ new Map();
	bundledSystemFiles = /* @__PURE__ */ new Map();
	/** Host rootfs overlay / system files; persists across loads until replaced or cleared. */
	hostSystemFiles = /* @__PURE__ */ new Map();
	elfAnalyses = /* @__PURE__ */ new WeakMap();
	protectedPath = null;
	constructor(module, mode, callbacks, scheduler, disassembler) {
		this.disassembler = disassembler;
		this.module = module;
		this.mode = mode;
		this.callbacks = callbacks;
		this.scheduler = scheduler;
		this.skeleton = captureFileSystemSkeleton(module.FS);
	}
	static async create(options = {}) {
		const mode = resolveAssemblerMode(options.mode);
		const callbacks = withDefaultCallbacks(options.callbacks);
		const scheduler = options.scheduler ?? defaultScheduler;
		let runtime = null;
		let resolveWasmInit = null;
		const wasmInitStarted = new Promise((resolve) => {
			resolveWasmInit = resolve;
		});
		const modulePromise = blinkenlib({
			noInitialRun: true,
			instantiateWasm: (imports, receiveInstance) => {
				const wasmInit = __wasm_init(imports);
				resolveWasmInit?.(wasmInit);
				wasmInit.then((instance) => receiveInstance(instance), () => void 0);
			},
			preRun: (moduleInstance) => {
				moduleInstance.FS.init(() => null, (byte) => runtime?.deliverOutput(1, Uint8Array.of(byte)), (byte) => runtime?.deliverOutput(STDERR_CHANNEL, Uint8Array.of(byte)));
			}
		});
		const [module, disassembler] = await Promise.all([awaitBlinkenlibModule(modulePromise, wasmInitStarted), loadDisassembler()]);
		mirrorHostError(module);
		const signalPointer = module.addFunction((signal, code) => runtime?.handleSignal(signal, code), "vii");
		const exitPointer = module.addFunction((code) => runtime?.handleExit(code), "vi");
		const outputPointer = module.addFunction((channel, pointer, length) => runtime?.handleOutput(channel, pointer, length), "viii");
		module.blinkHostNow = (clock) => runtime?.hostNow(clock) ?? hostNow(clock);
		module.blinkHostRandom = (pointer, length) => {
			const serial = runtime?.getCurrentInstructionSerial() ?? null;
			const bytes = runtime?.programSources && runtime.environment.random ? runtime.environment.random(length, serial) : hostRandom(length);
			if (!(bytes instanceof Uint8Array) || bytes.length !== length) throw new Error("Random source must return exactly the requested bytes");
			runtime.heapBytes().set(bytes, pointer);
		};
		module.callMain([
			signalPointer.toString(),
			exitPointer.toString(),
			outputPointer.toString()
		]);
		runtime = new BlinkRuntime(module, mode, callbacks, scheduler, disassembler);
		module.onUnimplementedSyscall = (number) => {
			if (runtime?.programSources) observeCallbackResult(callbacks.unimplementedSyscall({
				number,
				name: LINUX_SYSCALL_NAMES[number] ?? `syscall_${number}`
			}));
		};
		module.blinkHostTermios = (state) => {
			observeCallbackResult(callbacks.termiosChange({
				...state,
				canonical: (state.lflag & 2) !== 0,
				echo: (state.lflag & 8) !== 0
			}));
		};
		module.blinkHostWinsize = (cols, rows) => {
			observeCallbackResult(callbacks.terminalResize({
				cols,
				rows
			}));
		};
		module.blinkHostUnixSock = (event) => {
			runtime.handleUnixSocketEvent(event);
		};
		module.blinkHostFlock = (fd, operation, nonblock) => runtime?.projectMount?.flockFromHost(fd, operation, nonblock) ?? -1;
		module.blinkHostFcntlLock = (fd, cmd, type) => runtime?.projectMount?.fcntlLockFromHost(fd, cmd, type) ?? -1;
		module.blinkHostSpawnCall = (op, a, b, c, inPtr, outPtr, outCap, errPtr, errCap) => runtime.hostSpawnCall(op, a, b, c, inPtr, outPtr, outCap, errPtr, errCap);
		runtime.spawnHandler = options.spawnHandler ?? null;
		runtime.environment = options.environment ?? {};
		await runtime.setMode(mode);
		return runtime;
	}
	async setMode(mode) {
		this.mode = resolveAssemblerMode(mode);
		this.assemblerLogs = "";
		this.assemblerErrors = [];
		this.setState("NOT_READY");
		this.tools.clear();
		if (this.mode.binaries.assembler) this.tools.set("/assembler", await readResourceBytes(this.mode.binaries.assembler.file));
		if (this.mode.binaries.linker) this.tools.set("/linker", await readResourceBytes(this.mode.binaries.linker.file));
		this.setState("READY");
	}
	async compileAssembly(code) {
		return this.compileProject({
			entry: "assembly.s",
			files: { "assembly.s": code }
		});
	}
	async compileProject(project) {
		return this.buildProject(project, { link: true });
	}
	/**
	* Assembles without linking, for diagnostics. The linked executable is only
	* needed to run or debug a program; a caller that just wants to know what is
	* wrong with the source pays ~450ms for a link it never looks at.
	*
	* A mode with a `wasmAssembler` never touches blink here, so checking also
	* leaves a loaded program - and anything paused in the debugger - alone.
	*/
	async checkProject(project) {
		if (this.mode.wasmAssembler) return this.checkProjectWithWasmAssembler(project);
		return this.buildProject(project, { link: false });
	}
	async checkProjectWithWasmAssembler(project) {
		validateX86Project(project);
		const sourceProject = copyX86Project(project);
		const assembled = await this.mode.wasmAssembler.assemble(sourceProject);
		const report = assembled.stdout + assembled.stderr;
		return toCompileResult([
			...this.parseAssemblerDiagnostics(report, sourceProject),
			...duplicateUserDefinitions(assembled.units, sourceProject),
			...this.entryPointDiagnostics(assembled.units.map((unit) => unit.object), sourceProject)
		], report);
	}
	async buildProject(project, options) {
		this.assertReadyForCompile();
		validateX86Project(project);
		const replacement = ++this.programReplacements;
		this.detachProjectFileSystem();
		const sourceProject = copyX86Project(project);
		this.layoutUnits = [];
		this.bundledSystemFiles.clear();
		this.refreshSystemFiles();
		this.protectedPath = null;
		this.sourceProject = sourceProject;
		resetFileSystem(this.module.FS, this.skeleton);
		this.module.blinkenlibClearInput();
		this.programBytes = null;
		this.processStart = null;
		this.stopReason = null;
		this.assemblerLogs = "";
		this.assemblerErrors = [];
		this.assemblerDiagnostics = [];
		this.assembledObjects = [];
		this.archiveMembers = [];
		this.startObjectSources.clear();
		this.unitDiagnostics = [];
		this.linkerLogs = null;
		this.sourceMap = null;
		this.assembleOnly = !options.link;
		try {
			if (this.mode.wasmAssembler) await this.assembleWithWasmAssembler(sourceProject, options, replacement);
			else await this.assembleInBlink(sourceProject, replacement);
		} finally {
			if (replacement === this.programReplacements) this.assembleOnly = false;
			this.module.FS.chdir("/");
		}
		const diagnostics = [
			...this.assemblerDiagnostics.map((diagnostic) => ({
				...diagnostic,
				file: x86ProjectSourcePath(diagnostic.file, sourceProject)
			})),
			...this.unitDiagnostics,
			...this.entryPointDiagnostics(this.takeAssembledObjects(), sourceProject),
			...this.linkDiagnostics(sourceProject)
		];
		if (this.state === "PROGRAM_LOADED") this.sourceMap = this.tryReadSourceMap();
		return toCompileResult(diagnostics, this.assemblerLogs);
	}
	layoutUnits = [];
	analyzeObject(bytes) {
		let info = this.elfAnalyses.get(bytes);
		if (!info) {
			info = analyze(bytes);
			this.elfAnalyses.set(bytes, info);
		}
		return info;
	}
	programLoadBias() {
		if (!this.programBytes) return 0n;
		const info = this.analyzeObject(this.programBytes);
		const first = info.programHeaders.filter((header) => header.type === 1).reduce((lowest, header) => header.address < lowest ? header.address : lowest, 9223372036854775807n) & -4096n;
		if (this.programSources && this.state !== "PROGRAM_LOADED") {
			const map = this.module.blinkenlibGetFileMaps().find((map) => map.path === PROGRAM && map.offset === 0n);
			if (map) return map.address - first;
		}
		return info.pie && first === 0n ? 93824992231424n : 0n;
	}
	getMemoryLayout() {
		if (!this.programBytes) return {
			sections: [],
			items: [],
			symbols: []
		};
		const layout = readMemoryLayout(this.programBytes, this.layoutUnits, this.sourceProject);
		const base = this.programLoadBias();
		if (base) {
			for (let i = 0; i < layout.items.length; i += 5) layout.items[i] += base;
			layout.symbols = layout.symbols.map((symbol) => ({
				...symbol,
				address: symbol.address + base
			}));
		}
		return layout;
	}
	resolveMemoryLabel(name) {
		const data = this.getMemoryLayout().symbols.find((symbol) => symbol.name === name);
		if (data) return data.address;
		const symbol = this.programBytes ? this.analyzeObject(this.programBytes).symbols.find((symbol) => symbol.name === name && symbol.sectionIndex !== 0) : void 0;
		return symbol ? symbol.value + this.programLoadBias() : void 0;
	}
	getHeapBreak() {
		return this.module._blinkenlib_get_brk();
	}
	getHeapStart() {
		return this.module._blinkenlib_get_brk_start();
	}
	getStackTop() {
		return this.module._blinkenlib_get_stack_top();
	}
	/**
	* What the loader wrote above the initial stack pointer at the program's last start: `argc`,
	* `argv[]`, `envp[]`, the auxiliary vector and their strings, read back once, before the first
	* instruction. Kept after the program ends, until the next start; null before the first start
	* of a program, after a build, a load or `clearExecution()`, and when the loader failed.
	*/
	getProcessStart() {
		return this.processStart;
	}
	/**
	* The objects this build's assembler wrote, for the checks that read them
	* rather than the assembler's own words. Empty when the assembly failed, and
	* when the assembler writes an executable directly and never produces one.
	* Read once per build, so a previous build's objects can never stand in for
	* ones that were never written.
	*/
	takeAssembledObjects() {
		const objects = this.assembledObjects;
		this.assembledObjects = [];
		return objects;
	}
	/**
	* What the link had to say. A link that failed leaves no program to run, so a build that
	* reported nothing would hand the caller a success it cannot act on - the state stays `Ready`
	* and the next step or run fails with a message about the emulator rather than the mistake.
	* The fallback covers a linker that fails in a way its parser does not recognise, so a failed
	* link is always visible as an error whatever `ld` chose to say about it.
	*/
	linkDiagnostics(sourceProject) {
		if (this.linkerLogs === null) return [];
		const projectPath = (path) => x86ProjectSourcePath(path, sourceProject);
		const objectSource = (object) => this.objectSource(object);
		const diagnostics = ldDiagnostics(this.linkerLogs, projectPath, objectSource).map((diagnostic) => ({
			...diagnostic,
			file: projectPath(diagnostic.file)
		}));
		if (this.state === "PROGRAM_LOADED" || diagnostics.some((diagnostic) => diagnostic.severity === "error")) return diagnostics;
		return [...diagnostics, {
			line: 1,
			file: sourceProject.entry,
			severity: "error",
			error: "linking failed, so there is no program to run."
		}];
	}
	/**
	* The source an object `ld` names was assembled from, written as the assembler wrote it into
	* the object, which is how `ld` writes the source paths it finds: `/assembly.s` for the
	* Entry's, the staged path for an archive member's. Undefined for an object this build did not
	* make.
	*/
	objectSource(object) {
		if (object === ENTRY_OBJECT) return "/assembly.s";
		if (this.startObjectSources.has(object)) return this.startObjectSources.get(object);
		const member = ARCHIVE_MEMBER.exec(object);
		const path = member ? this.archiveMembers[Number(member[1])] : void 0;
		return path === void 0 ? void 0 : `${X86_PROJECT_ROOT}/${path}`;
	}
	/**
	* Nothing in the toolchain treats a missing entry point as a failure: NASM
	* has no opinion on it and `ld` only warns, then starts the program at the
	* top of its text segment, where it runs whatever happens to be first. That
	* is the least explicable thing a program can do to someone learning, so it
	* is reported as an error here and the mistake is usually a misspelling.
	*/
	entryPointDiagnostics(objects, sourceProject) {
		if (!objects.length || !this.mode.binaries.linker) return [];
		const globals = objects.flatMap((object) => readDefinedGlobalSymbols(object));
		if (globals.includes("_start")) return [];
		const nearest = findNearestSymbol(DEFAULT_ENTRY_SYMBOL, globals);
		const nearestHint = nearest ? ` Did you mean \`${DEFAULT_ENTRY_SYMBOL}\` where you wrote \`${nearest}\`?` : "";
		const exportHint = globals.length ? "" : ` Defining the label is not enough on its own: \`global ${DEFAULT_ENTRY_SYMBOL}\` is what exports it.`;
		return [{
			line: 1,
			file: sourceProject.entry,
			severity: "error",
			warningClass: "entry-point",
			error: `no \`${DEFAULT_ENTRY_SYMBOL}\` to start from.${nearestHint}${exportHint}`
		}];
	}
	async assembleInBlink(sourceProject, replacement) {
		stageX86Project(this.module.FS, sourceProject);
		this.setState("ASSEMBLING");
		await defer();
		this.throwIfSuperseded(replacement);
		this.runTool("/assembler", this.mode.binaries.assembler.commands);
		await this.waitForState((state) => state !== "ASSEMBLING" && state !== "LINKING");
		this.throwIfSuperseded(replacement);
		if (this.assemblerErrors.length === 0) try {
			this.assembledObjects = [this.module.FS.readFile("/program.o")];
		} catch {}
	}
	/**
	* Assembles outside blink and hands the object file to the linker inside it,
	* which is where the state machine picks up again as if blink had produced
	* the object itself.
	*/
	async assembleWithWasmAssembler(sourceProject, options, replacement) {
		this.setState("ASSEMBLING");
		const assembled = await this.mode.wasmAssembler.assemble(sourceProject);
		this.throwIfSuperseded(replacement);
		this.assemblerLogs += assembled.stdout + assembled.stderr;
		this.collectAssemblerDiagnostics();
		if (!assembled.units.length) {
			this.setState("READY");
			return;
		}
		this.layoutUnits = assembled.units;
		this.assembledObjects = assembled.units.map((unit) => unit.object);
		if (!options.link) {
			this.setState("READY");
			return;
		}
		const [entry, ...others] = assembled.units;
		this.unitDiagnostics = duplicateUserDefinitions(assembled.units, sourceProject);
		if (this.unitDiagnostics.length) {
			this.setState("READY");
			return;
		}
		this.writeExecutableSync(ENTRY_OBJECT, entry.object);
		const inputs = [ENTRY_OBJECT];
		const starts = others.filter((unit) => Object.hasOwn(sourceProject.startUnits ?? {}, unit.path));
		for (const [i, unit] of starts.entries()) {
			const object = `/start${i}.o`;
			this.writeExecutableSync(object, unit.object);
			this.startObjectSources.set(object, `${X86_PROJECT_ROOT}/${unit.path}`);
			inputs.push(object);
		}
		const members = others.filter((unit) => !Object.hasOwn(sourceProject.startUnits ?? {}, unit.path));
		this.archiveMembers = members.map((unit) => unit.path);
		const userMembers = members.filter((unit) => Object.hasOwn(sourceProject.files, unit.path));
		const support = members.filter((unit) => Object.hasOwn(sourceProject.library ?? {}, unit.path));
		for (const [archivePath, units] of [[UNIT_ARCHIVE, userMembers], ["/support.a", support]]) {
			if (!units.length) continue;
			this.writeExecutableSync(archivePath, writeArchive(units.map((unit) => ({
				name: archiveMemberName(members.indexOf(unit)),
				data: unit.object
			}))));
			inputs.push(archivePath);
		}
		const mapped = userMembers.length > 0;
		this.beginLinking();
		await defer();
		this.throwIfSuperseded(replacement);
		this.runTool("/linker", this.mode.binaries.linker?.link(inputs).replace(inputs.join(" "), `--start-group ${inputs.join(" ")} --end-group`) + (mapped ? " -Map /program.map" : ""));
		await this.waitForState((state) => state !== "LINKING");
		this.throwIfSuperseded(replacement);
		if (mapped && this.state === "PROGRAM_LOADED") {
			const map = this.module.FS.readFile("/program.map", { encoding: "utf8" });
			for (const unit of userMembers) {
				const member = archiveMemberName(members.indexOf(unit));
				if (!map.includes(`${UNIT_ARCHIVE}(${member})`)) this.unitDiagnostics.push({
					file: unit.path,
					line: 1,
					severity: "hint",
					warningClass: "not-linked",
					error: "nothing refers to a symbol this File defines, so it is not part of the program"
				});
			}
		}
	}
	/** A build stops where it resumes once a later load or build has replaced its program. */
	throwIfSuperseded(replacement) {
		if (replacement !== this.programReplacements) throw new Error("This build was superseded: another program was loaded or built before it finished");
	}
	/**
	* Starts the link, and starts a log of its own for it. The assembler's parser cannot read
	* `ld`'s diagnostics and `ld`'s cannot read the assembler's, so what each of them said has to
	* stay separable even though both reach the caller as one report.
	*/
	beginLinking() {
		this.linkerLogs = "";
		this.setState("LINKING");
	}
	collectAssemblerDiagnostics() {
		this.assemblerDiagnostics = this.mode.diagnosticsParser?.(this.assemblerLogs) ?? [];
		this.assemblerErrors = this.assemblerDiagnostics.filter((diagnostic) => diagnostic.severity === "error");
	}
	parseAssemblerDiagnostics(report, sourceProject) {
		return (this.mode.diagnosticsParser?.(report) ?? []).map((error) => ({
			...error,
			file: x86ProjectSourcePath(error.file, sourceProject)
		}));
	}
	async loadExecutable(data, options = {}) {
		const bytes = copyBytes(data);
		const info = analyze(bytes);
		if (!info.supported) throw new Error(info.reason);
		if (options.argv0 !== void 0 || options.arguments !== void 0) validateProgramArguments(options.argv0 ?? "/program", options.arguments ?? []);
		const protectedPath = options.protectedPath === void 0 ? void 0 : normalizeProtectedPath(options.protectedPath);
		const hostSystemFiles = options.systemFiles === void 0 ? void 0 : normalizeSystemFiles(options.systemFiles);
		const replacement = ++this.programReplacements;
		const libraries = await resolveLinuxLibraries(info.needed, info.interpreter);
		if (replacement !== this.programReplacements) throw new Error("This load was superseded: another program was loaded or built while its libraries were fetched");
		this.loadElf(bytes);
		this.bundledSystemFiles = libraries.files;
		if (hostSystemFiles !== void 0) this.hostSystemFiles = hostSystemFiles;
		this.refreshSystemFiles();
		if (options.argv0 !== void 0 || options.arguments !== void 0) this.setProgramArguments(options.argv0 ?? "/program", options.arguments ?? []);
		if (protectedPath !== void 0) this.protectedPath = protectedPath;
		if (options.env !== void 0) this.setProgramEnvironment(options.env);
		const missing = libraries.missing.filter((name) => {
			if (this.hostSystemFiles.has(name)) return false;
			for (const path of this.hostSystemFiles.keys()) if (path.endsWith("/" + name)) return false;
			return true;
		});
		return {
			pie: info.pie,
			interpreter: info.interpreter,
			needed: info.needed,
			missing
		};
	}
	/**
	* Rootfs overlay / system files placed on the guest file system at
	* each program start (see {@link X86SystemFiles}). Replaces any set
	* given earlier; `null` or `{}` clears it. The set persists across
	* loads and builds until replaced, and takes effect at the next
	* program start.
	*/
	setSystemFiles(files) {
		this.hostSystemFiles = normalizeSystemFiles(files);
		this.refreshSystemFiles();
	}
	refreshSystemFiles() {
		this.systemFiles = new Map(this.bundledSystemFiles);
		this.systemFileModes = new Map([...this.bundledSystemFiles.keys()].map((path) => [path, 493]));
		for (const [path, file] of this.hostSystemFiles) {
			this.systemFiles.set(path, file.bytes);
			this.systemFileModes.set(path, file.mode);
		}
	}
	setProgramArguments(argv0, args) {
		validateProgramArguments(argv0, args);
		this.programArgv = [argv0, ...args];
	}
	setProtectedPath(path) {
		this.protectedPath = normalizeProtectedPath(path);
	}
	/**
	* Environment variables for the next program start, merged over the
	* defaults: a name given here replaces the default of the same name.
	* Accepts a record or `NAME=value` strings.
	*/
	setProgramEnvironment(env) {
		const entries = Array.isArray(env) ? [...env] : Object.entries(env).map(([name, value]) => `${name}=${value}`);
		for (const entry of entries) if (typeof entry !== "string" || !/^[^=\0]+=/u.test(entry)) throw new Error(`Environment entries must be NAME=value strings: ${String(entry)}`);
		this.programEnv = entries;
	}
	/**
	* The host terminal's size, which TIOCGWINSZ answers. A change while a
	* program runs raises SIGWINCH in it. The size persists across programs;
	* until first set it is 80x24.
	*/
	setTerminalSize(cols, rows) {
		if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols <= 0 || rows <= 0) throw new Error(`Terminal size must be positive integers: ${cols}x${rows}`);
		const changed = this.hostTerminalSize === null || this.hostTerminalSize.cols !== cols || this.hostTerminalSize.rows !== rows;
		this.hostTerminalSize = {
			cols,
			rows
		};
		this.module.blinkenlibSetTerminalSize?.(cols, rows);
		if (!changed) return;
		if (this.state === "PROGRAM_WAIT_PAUSE") this.resumeWait();
		else if (this.state === "PROGRAM_READLINE_PAUSE") {
			if (this.waitTimer !== null) clearTimeout(this.waitTimer);
			this.waitTimer = null;
			this.setState("PROGRAM_RUNNING");
			this.callNative(() => this.module._blinkenlib_faketty_resume());
		} else return;
		if (this.state === "PROGRAM_RUNNING") this.continue();
	}
	/**
	* Register a host AF_UNIX endpoint at `path`: a guest connect() to
	* that path reaches `onConnect` with an endpoint for the connection.
	* The registration persists across programs. Returns a handle whose
	* close() unregisters, or null when the path is taken or the native
	* module has no unix socket support.
	*/
	registerUnixSocketHost(path, onConnect) {
		const channel = this.module.blinkenlibUnixSockRegisterHost?.(path) ?? -1;
		if (channel < 0) return null;
		this.unixSocketHosts.set(channel, onConnect);
		return {
			channel,
			close: () => {
				this.unixSocketHosts.delete(channel);
				this.module.blinkenlibUnixSockUnregisterHost?.(channel);
			}
		};
	}
	/**
	* Connect from the host to a guest AF_UNIX listener at `path`.
	* Returns the endpoint, or null when nothing listens there.
	*/
	connectUnixSocketHost(path) {
		const connId = this.module.blinkenlibUnixSockHostConnect?.(path) ?? -1;
		if (connId < 0) return null;
		const endpoint = this.makeUnixSocketEndpoint(connId);
		this.resumeAfterUnixSocketActivity();
		return endpoint;
	}
	/**
	* A fresh view over a guest memfd's bytes in the wasm heap, or null
	* when `fd` is not a memfd. The view is invalidated by heap growth;
	* take a new one at each use.
	*/
	memfdView(fd) {
		const ptr = this.module.blinkenlibMemFdPtr?.(fd) ?? 0;
		const size = this.module.blinkenlibMemFdSize?.(fd) ?? -1;
		if (!ptr || size < 0) return null;
		return this.heapBytes().subarray(ptr, ptr + size);
	}
	/**
	* Set the host handler execve/posix_spawn/fork+exec delegate to, or null
	* to restore the old behaviour (execve/clone/fork answer ENOSYS, wait4
	* answers ECHILD). The handler persists across programs, like the unix
	* socket hosts. Removing it while host pipes are open makes those pipes
	* read as EOF, write as EPIPE and poll as hangup; children already
	* delegated can no longer be waited for. See X86SpawnHandler for the
	* synchronous, blocking contract.
	*/
	setSpawnHandler(handler) {
		this.spawnHandler = handler;
	}
	/**
	* The native side's one spawn bridge (protocol in hostspawn.c): op 0
	* available, 1 spawn, 2 wait, 3 kill, 4 pipeRead, 5 pipeWrite, 6
	* pipeClose, 7 pipePoll. Handler results and exceptions are normalized
	* here, where the handler lives: -1 is the contract's null, -2 is an
	* {error} with the errno name in errbuf.
	*/
	hostSpawnCall(op, a, b, c, inPtr, outPtr, outCap, errPtr, errCap) {
		const handler = this.spawnHandler;
		if (op === 0) return handler ? 1 : 0;
		const fail = (name) => {
			const bytes = new TextEncoder().encode(name);
			const heap = this.heapBytes();
			const take = Math.min(bytes.length, Math.max(0, errCap - 1));
			heap.set(bytes.subarray(0, take), errPtr);
			if (errCap > 0) heap[errPtr + take] = 0;
			return -2;
		};
		const writeJson = (value) => {
			const bytes = new TextEncoder().encode(JSON.stringify(value));
			if (bytes.length > outCap) return fail("ENOSPC");
			this.heapBytes().set(bytes, outPtr);
			return bytes.length;
		};
		if (!handler) {
			if (op === 4) return 0;
			if (op === 5) return fail("EPIPE");
			if (op === 6) return 0;
			if (op === 7) return 4;
			return fail("ENOSYS");
		}
		try {
			switch (op) {
				case 1: {
					const heap = this.heapBytes();
					let end = inPtr;
					while (heap[end] !== 0) ++end;
					const request = JSON.parse(new TextDecoder().decode(heap.subarray(inPtr, end)));
					const result = handler.spawn(request);
					const error = spawnErrorName(result);
					if (error) return fail(error);
					const pid = spawnInt(result.pid);
					if (pid === null || pid <= 0) return fail("EIO");
					return writeJson({
						pid,
						stdinPipe: spawnPipeIndex(result.stdinPipe),
						stdoutPipe: spawnPipeIndex(result.stdoutPipe),
						stderrPipe: spawnPipeIndex(result.stderrPipe)
					});
				}
				case 2: {
					const result = handler.wait(a, b !== 0);
					if (result === null || result === void 0) return -1;
					const error = spawnErrorName(result);
					if (error) return fail(error);
					return writeJson({
						pid: spawnInt(result.pid) ?? a,
						code: spawnInt(result.code) ?? 0,
						signal: spawnInt(result.signal) ?? 0
					});
				}
				case 3: {
					const error = spawnErrorName(handler.kill(a, b));
					if (error) return fail(error);
					return writeJson({ ok: true });
				}
				case 4: {
					const result = handler.pipeRead(a, b, c !== 0);
					if (result === null || result === void 0) return -1;
					const error = spawnErrorName(result);
					if (error) return fail(error);
					const bytes = spawnBytes(result);
					if (!bytes) return fail("EIO");
					const take = Math.min(bytes.length, b, outCap);
					this.heapBytes().set(bytes.subarray(0, take), outPtr);
					return take;
				}
				case 5: {
					const bytes = this.heapBytes().slice(inPtr, inPtr + b);
					const result = handler.pipeWrite(a, bytes, c !== 0);
					if (result === null || result === void 0) return -1;
					const error = spawnErrorName(result);
					if (error) return fail(error);
					const accepted = spawnInt(result);
					if (accepted === null || accepted < 0) return fail("EIO");
					return Math.min(accepted, b);
				}
				case 6:
					handler.pipeClose(a);
					return 0;
				case 7: {
					const result = handler.pipePoll(a, b !== 0);
					const error = spawnErrorName(result);
					if (error) return fail(error);
					const poll = result;
					return (poll.readable ? 1 : 0) | (poll.writable ? 2 : 0) | (poll.hangup ? 4 : 0);
				}
				default: return fail("ENOSYS");
			}
		} catch (thrown) {
			return fail(spawnThrownErrno(thrown));
		}
	}
	makeUnixSocketEndpoint(connId) {
		const handlers = {
			data: null,
			ancillary: null,
			close: null
		};
		this.unixSocketConns.set(connId, handlers);
		return {
			connId,
			send: (bytes) => {
				this.module.blinkenlibUnixSockHostSend?.(connId, bytes);
				this.resumeAfterUnixSocketActivity();
			},
			close: () => {
				this.module.blinkenlibUnixSockHostClose?.(connId);
				this.resumeAfterUnixSocketActivity();
			},
			onData: (handler) => {
				handlers.data = handler;
			},
			onAncillary: (handler) => {
				handlers.ancillary = handler;
			},
			onClose: (handler) => {
				handlers.close = handler;
			}
		};
	}
	handleUnixSocketEvent(event) {
		if (event.type === "connect") {
			const endpoint = this.makeUnixSocketEndpoint(event.connId);
			const connectEvent = {
				path: event.path ?? "",
				endpoint
			};
			const host = this.unixSocketHosts.get(event.channel);
			if (host) host(connectEvent);
			else observeCallbackResult(this.callbacks.unixSocketConnect(connectEvent));
			return;
		}
		const handlers = this.unixSocketConns.get(event.connId);
		if (!handlers) return;
		if (event.type === "data" && event.bytes) handlers.data?.(event.bytes);
		else if (event.type === "ancillary" && event.fds) handlers.ancillary?.(event.fds);
		else if (event.type === "close") {
			this.unixSocketConns.delete(event.connId);
			handlers.close?.();
		}
	}
	/** Resume a program halted in a wait/readline pause after socket activity. */
	resumeAfterUnixSocketActivity() {
		if (this.state === "PROGRAM_WAIT_PAUSE") this.resumeWait();
		else if (this.state === "PROGRAM_READLINE_PAUSE") {
			if (this.waitTimer !== null) clearTimeout(this.waitTimer);
			this.waitTimer = null;
			this.setState("PROGRAM_RUNNING");
			this.callNative(() => this.module._blinkenlib_faketty_resume());
		} else return;
		if (this.state === "PROGRAM_RUNNING") this.continue();
	}
	loadElf(data) {
		this.clearWaitTransport();
		++this.generation;
		++this.programReplacements;
		this.detachProjectFileSystem();
		this.module._blinkenlib_abandon_execution();
		if (this.state === "NOT_READY") throw new Error("Blink runtime is not ready");
		this.programBytes = copyBytes(data);
		this.processStart = null;
		this.module.blinkenlibClearInput();
		this.stopReason = null;
		this.sourceMap = null;
		this.sourceProject = null;
		this.layoutUnits = [];
		this.bundledSystemFiles.clear();
		this.refreshSystemFiles();
		this.protectedPath = null;
		this.setState("PROGRAM_LOADED");
	}
	/**
	* The executable the last build linked, or the one `loadElf()` was given: a copy, or null
	* before either. The program never sees it on the file system (see `startProgram`).
	*/
	getExecutable() {
		return this.programBytes ? new Uint8Array(this.programBytes) : null;
	}
	starti() {
		this.startProgram("_blinkenlib_starti");
	}
	pauseAtEntry() {
		this.starti();
		if (this.state === "PROGRAM_RUNNING") this.setState("PROGRAM_PAUSED");
	}
	run() {
		this.startProgram("_blinkenlib_run");
	}
	step() {
		if (this.state === "PROGRAM_LOADED") this.starti();
		if (this.state !== "PROGRAM_RUNNING") throw new Error(`Cannot step while emulator is ${this.state}`);
		this.callNative(() => this.module._blinkenlib_stepi());
	}
	continue() {
		if (this.state === "PROGRAM_PAUSED") this.setState("PROGRAM_RUNNING");
		if (this.state !== "PROGRAM_RUNNING") throw new Error(`Cannot continue while emulator is ${this.state}`);
		this.callNative(() => this.module._blinkenlib_continue());
	}
	async runUntilBlocked(options = {}) {
		this.configureRunControls(options);
		if (this.state === "PROGRAM_LOADED" || this.state === "PROGRAM_STOPPED") this.run();
		if (this.state === "PROGRAM_PAUSED" || this.state === "PROGRAM_RUNNING" && !this.resumeScheduled) this.continue();
		if (this.state === "PROGRAM_RUNNING") return this.waitUntilBlocked();
		return this.state;
	}
	/**
	* Resolves once no preempted loop is left to resume itself, with the state
	* it stopped in, and at once when there is none. Unlike `runUntilBlocked`
	* it never starts or continues the program.
	*/
	async settle() {
		if (this.state === "PROGRAM_RUNNING" && this.resumeScheduled) return this.waitUntilBlocked();
		return this.state;
	}
	/** Synchronous bounded execution; input and exit callbacks may stop it early. */
	runSlice(budget, breakpoints, skipAtPc) {
		this.configureRunControls({ breakpointAddresses: breakpoints });
		this.resumeAfterStateMutation();
		this.callNative(() => this.module._blinkenlib_run_slice(budget, skipAtPc));
		return Number(this.module.blinkenlibGetRunStop().executedInstructions);
	}
	/**
	* Gives the terminal input: bytes its line discipline released, a string as its UTF-8 bytes,
	* or `END_OF_INPUT`. It queues after what earlier calls gave and no read has taken, and reads
	* take it as on a Linux terminal (see the README's "Standard streams"). A read waiting for
	* input resumes and starts over: returns true for that. Otherwise the input waits for the
	* program's next read, of this run or, between runs, of the next one.
	*/
	setEnvironment(environment) {
		if (this.isWaiting()) throw new Error("Cannot replace sources while an instruction is waiting");
		this.environment = environment;
	}
	getInstructionsExecuted() {
		if (this.state === "PROGRAM_LOADED") return 0n;
		return this.module._blinkenlib_instructions_executed();
	}
	getCurrentInstructionSerial() {
		const serial = this.module._blinkenlib_active_instruction();
		return serial ? serial.toString() : null;
	}
	isWaiting() {
		return this.state === "PROGRAM_READLINE_PAUSE" || this.state === "PROGRAM_WAIT_PAUSE";
	}
	getWaitRequest() {
		return this.waitRequest;
	}
	hostNow(clock) {
		const value = this.programSources && this.environment.now ? this.environment.now(clock) : hostNow(clock);
		if (!Number.isFinite(value) || value < 0) throw new Error("Clock source must return finite nonnegative milliseconds");
		return value;
	}
	/**
	* Runs a native entry point that executes guest instructions, then reports a host callback's
	* error as `checkHostError` does. A native `exit()` inside the wasm, Blink ending the process
	* on a condition it cannot recover from, unwinds out of the call as Emscripten's
	* `ExitStatus`, past what the instruction would have released (and in Node it also sets
	* `process.exitCode`). That becomes a stopped program with a `host-error` stop: the native
	* state and the C stack are released, and the host process's exit code is left as it was.
	*/
	callNative(call) {
		const stack = this.module.stackSave?.();
		const exitCode = nodeExitCode();
		try {
			call();
		} catch (error) {
			const status = nativeExitStatus(error);
			if (status === null) throw error;
			restoreNodeExitCode(exitCode);
			if (stack !== void 0) this.module.stackRestore?.(stack);
			this.clearWaitTransport();
			this.module._blinkenlib_recover_native_exit?.();
			this.module.blinkHostError = void 0;
			this.stopReason = {
				loadFail: false,
				exitCode: status,
				kind: "host-error",
				details: `The emulator could not continue the program (native exit ${status})`
			};
			this.setState("PROGRAM_STOPPED");
			return;
		}
		this.checkHostError();
	}
	checkHostError() {
		if (this.module.blinkHostError === void 0) return;
		const error = new X86EnvironmentError(this.module.blinkHostError);
		this.module.blinkHostError = void 0;
		this.clearWaitTransport();
		this.module._blinkenlib_abandon_execution();
		this.stopReason = {
			loadFail: false,
			exitCode: 0,
			kind: "host-error",
			details: error.message
		};
		this.setState("PROGRAM_STOPPED");
		throw error;
	}
	clearWaitTransport() {
		this.waitController?.abort();
		this.waitController = null;
		if (this.waitTimer !== null) clearTimeout(this.waitTimer);
		this.waitTimer = null;
		this.waitRequest = null;
	}
	scheduleInputTimer() {
		let deadline = this.module._blinkenlib_timer_deadline();
		const terminalDeadline = this.module._blinkenlib_terminal_deadline?.() ?? -1n;
		const vtimeWake = terminalDeadline >= 0n && (deadline < 0n || terminalDeadline <= deadline);
		if (vtimeWake) deadline = terminalDeadline;
		if (deadline < 0n) return;
		const delay = Math.max(0, Number(deadline) / 1e6 - this.hostNow(1));
		const generation = this.generation;
		this.waitTimer = setTimeout(() => {
			this.waitTimer = null;
			if (generation !== this.generation || this.state !== "PROGRAM_READLINE_PAUSE") return;
			this.stopReason = null;
			this.setState("PROGRAM_RUNNING");
			this.callNative(() => this.module._blinkenlib_faketty_resume());
			if (vtimeWake && this.state === "PROGRAM_RUNNING") this.continue();
		}, Math.min(2147483647, Math.ceil(delay)));
	}
	resumeWait(cancel = false) {
		if (this.state !== "PROGRAM_WAIT_PAUSE" && !(this.waitRequest && !this.programSources)) return false;
		const resumeState = this.waitResumeState;
		this.clearWaitTransport();
		if (cancel) this.module._blinkenlib_wait_cancel();
		this.stopReason = null;
		this.setState(resumeState);
		this.callNative(() => this.module._blinkenlib_faketty_resume());
		return true;
	}
	cancelWait() {
		return this.resumeWait(true);
	}
	/** End a session while retaining the module, environment sources and callback registrations. */
	clearExecution() {
		if (this.state === "ASSEMBLING" || this.state === "LINKING" || this.getCurrentInstructionSerial() !== null && !this.isWaiting()) throw new Error("Cannot clear x86 execution from an active native instruction or build");
		this.clearWaitTransport();
		++this.generation;
		++this.programReplacements;
		this.resumeScheduled = false;
		this.detachProjectFileSystem();
		this.module._blinkenlib_clear_execution();
		this.module.blinkHostError = void 0;
		this.programSources = false;
		this.programBytes = null;
		this.processStart = null;
		this.sourceMap = null;
		this.sourceProject = null;
		this.stopReason = null;
		resetFileSystem(this.module.FS, this.skeleton);
		this.setState("READY");
	}
	dispose() {
		this.clearExecution();
		this.setState("PROGRAM_STOPPED");
	}
	provideInput(input) {
		if (input === END_OF_INPUT) this.module.blinkenlibProvideEndOfInput();
		else {
			const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
			if (!(bytes instanceof Uint8Array)) throw new TypeError("provideInput takes bytes, a string or END_OF_INPUT");
			this.module.blinkenlibProvideInput(bytes);
		}
		if (this.state === "PROGRAM_WAIT_PAUSE" && this.waitRequest?.acceptsInput) return this.resumeWait();
		if (this.state !== "PROGRAM_READLINE_PAUSE") return false;
		if (this.waitTimer !== null) clearTimeout(this.waitTimer);
		this.waitTimer = null;
		this.setState("PROGRAM_RUNNING");
		this.callNative(() => this.module._blinkenlib_faketty_resume());
		return true;
	}
	readMemoryBytes(address, length) {
		const size = Number(length);
		if (!Number.isSafeInteger(size) || size < 0) throw new Error(`Invalid memory read length: ${length}`);
		const result = this.module.blinkenlibReadMemoryBytes(address, size);
		if (!result.ok) throw new Error(`${result.error}: 0x${address.toString(16)}`);
		return Uint8Array.from(result.bytes);
	}
	/**
	* The bytes at `address` read straight out of the machine's own pages,
	* or null when the machine cannot answer for the whole range.
	*
	* `blinkenlibReadMemoryBytes` looks each byte up and then builds a
	* JavaScript array inside the bridge, which costs about four times as much
	* as this does; recording a step reads only addresses the step just wrote,
	* so it takes this path and falls back to the bridge whenever this one
	* declines. The two agree byte for byte because they do the same lookup:
	* `blinkenlib_spy_address` IS the lookup `blinkenlib_read_memory_byte`
	* makes. A page is contiguous in the host heap and the next page need not
	* be, so the read stops at every page boundary and looks the next one up.
	*/
	spyMemoryBytes(address, length) {
		const spy = this.module._blinkenlib_spy_address;
		if (!spy || !this.module.wasmExports?.memory) return null;
		if (!Number.isSafeInteger(length) || length <= 0) return null;
		if (this.state === "NOT_READY" || this.state === "READY") return null;
		const bytes = new Uint8Array(length);
		let offset = 0;
		while (offset < length) {
			const target = address + BigInt(offset);
			if (isShadowAddress(target)) return null;
			const pointer = spy.call(this.module, target) >>> 0;
			if (pointer === 0) return null;
			const take = Math.min(BLINK_PAGE_SIZE - Number(target & 4095n), length - offset);
			bytes.set(this.heapBytes().subarray(pointer, pointer + take), offset);
			offset += take;
		}
		return bytes;
	}
	/**
	* A view over the wasm heap, rebuilt only when growth has replaced the
	* buffer the last one was taken from.
	*/
	heapBytes() {
		const buffer = this.module.wasmExports.memory.buffer;
		if (!this.heapView || this.heapView.buffer !== buffer) this.heapView = new Uint8Array(buffer);
		return this.heapView;
	}
	writeMemoryBytes(address, data) {
		const result = this.module.blinkenlibWriteMemoryBytes(address, data);
		if (!result.ok) throw new Error(`${result.error}: 0x${address.toString(16)}`);
	}
	getRegisterSnapshot() {
		const read = this.module._blinkenlib_get_register_snapshot;
		if (read && this.module.wasmExports?.memory) {
			const pointer = read.call(this.module) >>> 0;
			const view = new DataView(this.heapBytes().buffer, pointer, 152);
			const registers = {};
			for (let index = 0; index < X86_REGISTER_NAMES.length; index++) registers[X86_REGISTER_NAMES[index]] = view.getBigUint64(index * 8, true);
			return {
				registers,
				rip: registers.rip,
				rsp: registers.rsp,
				pc: view.getBigUint64(136, true),
				flags: view.getUint32(144, true)
			};
		}
		return this.module.blinkenlibGetRegisterSnapshot();
	}
	getRegister(register) {
		return this.module.blinkenlibGetRegister(register);
	}
	setRegister(register, value) {
		if (!this.module.blinkenlibSetRegister(register, value)) throw new Error(`Unknown x86 register: ${register}`);
	}
	/**
	* A copy of the whole packed FPU state block: `xmm0..xmm15`, `mxcsr`, the
	* x87 stack and its control, status and tag words. One bridge call reads
	* the lot, so a per-step snapshot costs the same whatever the instruction
	* touched. Before a program is loaded there is no machine, the bridge
	* answers with an empty array, and the block reads as zeros.
	*
	* Any other length means the wasm and this package disagree about the
	* layout, which would silently degrade every read to zeros, every step to
	* "the FPU did not change" and every undo to writing a zeroed FPU file, so
	* it throws instead.
	*/
	getFpuStateRaw() {
		const read = this.module._blinkenlib_get_fpu_snapshot;
		if (read && this.module.wasmExports?.memory) {
			const pointer = read.call(this.module) >>> 0;
			if (!pointer) return emptyFpuStateBlock();
			return this.heapBytes().slice(pointer, pointer + 356);
		}
		const raw = this.module.blinkenlibGetFpuState();
		if (raw.length === 0) return emptyFpuStateBlock();
		if (raw.length !== 356) throw new Error(`The x86 FPU bridge returned ${raw.length} bytes, expected 356: the wasm and blink-js are out of step`);
		return raw;
	}
	/**
	* Restores a block read by `getFpuStateRaw()`. The write goes straight
	* into the machine, so it is never recorded as a step of its own. A block
	* of any other length is rejected here, before the bridge, so that a
	* layout mistake does not read as a missing machine.
	*/
	setFpuStateRaw(bytes) {
		if (bytes.length !== 356) throw new Error(`An x86 FPU state block must be 356 bytes, got ${bytes.length}`);
		if (!this.module.blinkenlibSetFpuState(bytes)) throw new Error("Cannot write the x86 FPU state: no machine is loaded");
	}
	setFlags(flags) {
		this.module.blinkenlibSetFlags(Number(flags) >>> 0);
	}
	setStepRecording(enabled) {
		this.module.blinkenlibSetStepRecording(enabled);
	}
	getPc() {
		if (this.module._blinkenlib_get_pc) return this.module._blinkenlib_get_pc();
		return this.getRegisterSnapshot().pc;
	}
	getSp() {
		return this.getRegister("rsp");
	}
	getFlags() {
		if (this.module._blinkenlib_get_flags) return BigInt(this.module._blinkenlib_get_flags());
		return BigInt(this.getRegisterSnapshot().flags);
	}
	getInputMaxBytes() {
		return this.module.blinkenlibGetInputMaxBytes();
	}
	/**
	* The system calls this Core implements, by number: the arms of the dispatch table the wasm
	* was compiled with, so a call its configuration leaves out is not listed. A number not listed
	* answers ENOSYS. The list is the same for every program and never changes while the module
	* lives.
	*/
	getImplementedSyscalls() {
		return this.module.blinkenlibGetSyscalls().map(({ number, name, arity }) => ({
			number,
			name,
			arity
		})).sort((a, b) => a.number - b.number);
	}
	getInstructionAt(address) {
		const whole = this.spyMemoryBytes(address, 15);
		const bytes = whole ? [...whole] : [];
		for (let i = 0; !whole && i < 15; ++i) {
			const part = this.spyMemoryBytes(address + BigInt(i), 1);
			if (!part) break;
			bytes.push(part[0]);
		}
		if (!bytes.length) return null;
		const instruction = this.disassembler.disassemble(Uint8Array.from(bytes), address)[0];
		if (!instruction || instruction.isTruncated) return null;
		return {
			address,
			size: instruction.length,
			code: instruction.text
		};
	}
	getLoadedObjects() {
		if (!this.programSources || this.state === "PROGRAM_LOADED") return [];
		return this.module.blinkenlibGetFileMaps().filter((map) => map.offset === 0n).flatMap((map) => {
			const bytes = map.path === PROGRAM ? this.programBytes : this.systemFiles.get(map.path);
			if (!bytes) return [];
			const info = this.analyzeObject(bytes);
			const loads = info.programHeaders.filter((header) => header.type === 1);
			if (!loads.length) return [];
			const first = loads.reduce((lowest, header) => header.address < lowest ? header.address : lowest, loads[0].address) & -4096n;
			const base = map.address - first;
			const end = loads.reduce((end, header) => header.address + header.memorySize > end ? header.address + header.memorySize : end, 0n);
			return [{
				path: map.path,
				soname: info.soname,
				base,
				end: base + (end + 4095n & -4096n),
				main: map.path === PROGRAM
			}];
		}).sort((a, b) => a.base < b.base ? -1 : a.base > b.base ? 1 : 0);
	}
	getLoadedObjectBytes(path) {
		const bytes = path === PROGRAM ? this.programBytes : this.systemFiles.get(path);
		return bytes ? new Uint8Array(bytes) : null;
	}
	getLastStepInfo() {
		return this.module.blinkenlibGetLastStepInfo();
	}
	resolveSymbol(address) {
		return this.module.blinkenlibResolveSymbol(address);
	}
	getSourceLineForAddress(address) {
		return this.getSourceLocationForAddress(address)?.line ?? null;
	}
	getSourceLocationForAddress(address) {
		const location = this.sourceMap?.getLocation(address);
		if (!location) return null;
		return {
			path: this.sourceProject ? x86ProjectSourcePath(location.file, this.sourceProject) : location.file ?? "assembly.s",
			line: location.lineIndex
		};
	}
	getAddressesForSourceLine(lineIndex) {
		return this.sourceMap?.getAddressesForLine(lineIndex) ?? [];
	}
	getAddressesForSourceLocation(location) {
		if (!this.sourceMap || !this.sourceProject) return [];
		return this.sourceMap.getAddressesMatching(location.line, (file) => x86ProjectSourcePath(file, this.sourceProject) === location.path);
	}
	getSourceMappedAddresses() {
		return this.sourceMap?.getAddresses() ?? [];
	}
	pauseForBreakpoint(address, location) {
		this.stopReason = {
			loadFail: false,
			exitCode: 0,
			kind: "breakpoint",
			details: `execution paused at breakpoint 0x${address.toString(16)}`,
			address,
			lineNumber: location?.line,
			file: location?.path
		};
		this.setState("PROGRAM_PAUSED");
	}
	pauseForLimit(address, executedInstructions) {
		const location = this.getSourceLocationForAddress(address);
		this.stopReason = {
			loadFail: false,
			exitCode: 0,
			kind: "limit",
			details: `execution paused after ${executedInstructions.toString()} instructions`,
			address,
			lineNumber: location?.line,
			file: location?.path,
			executedInstructions
		};
		this.setState("PROGRAM_PAUSED");
	}
	resumeAfterStateMutation() {
		if (this.isWaiting()) throw new Error("Cannot change state while an instruction is waiting");
		this.stopReason = null;
		if (this.state === "PROGRAM_STOPPED" || this.state === "PROGRAM_PAUSED" || this.state === "PROGRAM_READLINE_PAUSE") this.setState("PROGRAM_RUNNING");
	}
	/**
	* Starts the program afresh. It finds the file system every program starts with, the empty
	* working directory its current one, and descriptors 0 to 2 the terminal, whatever the run
	* before it did: the Core closes what that run left open. The executable is written out only
	* for the loader and removed before the first instruction, so the program sees none of the
	* toolchain's files. Input given for a run that never ended is forgotten; input given after
	* a run ended, or since the build, is the new run's.
	*/
	startProgram(method) {
		this.clearWaitTransport();
		++this.generation;
		this.programSources = true;
		const stack = this.module.stackSave?.();
		const exitCode = nodeExitCode();
		try {
			if (this.projectMountUsed) this.detachProjectFileSystem();
			if (this.state !== "PROGRAM_LOADED" && this.state !== "PROGRAM_STOPPED") this.module.blinkenlibClearInput();
			this.stopReason = null;
			this.processStart = null;
			this.setState("PROGRAM_RUNNING");
			const stage = () => {
				resetFileSystem(this.module.FS, this.skeleton, this.projectMountPath, this.projectCwd);
				this.projectMountUsed = this.projectMount !== null;
				for (const [path, bytes] of this.systemFiles) {
					if (this.isProjectBacked(path)) continue;
					const parent = path.slice(0, path.lastIndexOf("/"));
					if (parent) this.module.FS.mkdirTree(parent);
					this.writeExecutableSync(path, bytes);
					this.module.FS.chmod(path, this.systemFileModes.get(path) ?? 493);
				}
				this.restoreProgramShadow = this.projectMount?.shadowRootEntry(PROGRAM.slice(1)) ?? (() => void 0);
				if (this.programBytes) this.writeExecutableSync(PROGRAM, this.programBytes);
			};
			if (this.projectMount) this.projectMount.withHostOperation(stage);
			else stage();
			this.setEmulationArgs(PROGRAM, this.defaultArgc, this.defaultArgv);
			const envNames = new Set(this.programEnv.map((entry) => entry.slice(0, entry.indexOf("="))));
			const defaults = X86_PROGRAM_ENVIRONMENT.map((entry) => {
				if (this.projectMountPath === "/project") return entry;
				if (entry.startsWith("PWD=")) return `PWD=${this.projectCwd}`;
				if (entry.startsWith("HOME=")) return `HOME=${this.projectMountPath === "/" ? this.projectCwd : this.projectMountPath}`;
				return entry;
			}).filter((entry) => !envNames.has(entry.slice(0, entry.indexOf("="))));
			if (!this.module.blinkenlibSetProgramArguments(this.programArgv, [...defaults, ...this.programEnv])) throw new Error("Arguments exceed the native process limits");
			this.loaderOutput = [];
			this.module._blinkenlib_starti();
			this.loaderOutput = null;
			this.checkHostError();
			this.processStart = this.readProcessStart();
			this.module.FS.unlink(PROGRAM);
			this.restoreProgramShadow?.();
			this.restoreProgramShadow = null;
			if (method === "_blinkenlib_run") this.callNative(() => this.module._blinkenlib_continue());
		} catch (error) {
			this.restoreProgramShadow?.();
			this.restoreProgramShadow = null;
			const status = nativeExitStatus(error);
			const loaderOutput = new TextDecoder().decode(Uint8Array.from(this.loaderOutput ?? []));
			this.loaderOutput = null;
			if (status !== null) {
				restoreNodeExitCode(exitCode);
				if (stack !== void 0) this.module.stackRestore?.(stack);
				this.module._blinkenlib_recover_native_exit?.();
			}
			const hostError = this.module.blinkHostError;
			this.module.blinkHostError = void 0;
			const cause = hostError ?? error;
			this.stopReason = {
				loadFail: true,
				exitCode: status ?? 0,
				details: hostError === void 0 && status !== null ? loaderFailure(loaderOutput, status) : cause instanceof Error ? cause.message : String(cause),
				kind: "load-fail"
			};
			this.setState("PROGRAM_STOPPED");
		}
	}
	/**
	* The block the loader just wrote above the stack, read before the first instruction can
	* change it; null when it does not read as one, which no start of Blink's loader gives.
	*/
	readProcessStart() {
		try {
			return readProcessStart(this.getSp(), (address, length) => this.spyMemoryBytes(address, length) ?? this.readMemoryBytes(address, BigInt(length)));
		} catch {
			return null;
		}
	}
	/**
	* Mount a one-run capability after Build and before the first instruction
	* (or loader). By default it mounts at `/project` and the program starts
	* there; `options.mountPath` / `options.cwd` move both. Paths the
	* capability sees stay relative to the mount point.
	*/
	mountProjectFileSystem(capability, options = {}) {
		if (this.state === "ASSEMBLING" || this.state === "LINKING" || this.state === "NOT_READY" || this.isWaiting() || this.resumeScheduled || this.programSources && this.state !== "PROGRAM_LOADED") throw new Error("Cannot change the x86 Project FileSystem while a program is active");
		this.detachProjectFileSystem();
		this.projectMountPath = normalizeGuestPath(options.mountPath ?? "/project");
		this.projectCwd = normalizeGuestPath(options.cwd ?? this.projectMountPath);
		if (capability) {
			if (this.projectMountPath !== "/") this.module.FS.mkdirTree(this.projectMountPath);
			this.projectMount = new ProjectFileSystemMount(this.module, capability, () => this.getCurrentInstructionSerial(), () => this.protectedPath, this.projectMountPath);
		}
	}
	detachProjectFileSystem() {
		this.projectMount?.detach();
		this.projectMount = null;
		this.projectMountUsed = false;
	}
	/** Whether `path` already exists as a capability-backed node. */
	isProjectBacked(path) {
		try {
			return this.module.FS.lookupPath(path, {
				follow: false,
				follow_mount: false
			}).node.projectPath !== void 0;
		} catch {
			return false;
		}
	}
	writeExecutableSync(path, data) {
		const stream = this.module.FS.open(path, "w+");
		this.module.FS.write(stream, data, 0, data.length, 0);
		this.module.FS.close(stream);
		this.module.FS.chmod(path, 511);
	}
	setEmulationArgs(progname, argc, argv) {
		this.module.blinkenlibSetEmulationArgs(progname, argc, argv);
	}
	/**
	* Runs the assembler or the linker inside the wasm. The report gets the command first, the
	* way a shell echoes it, so it says which tool wrote what follows; neither reaches the
	* `stdout` and `stderr` callbacks, which are the program's.
	*/
	runTool(progname, command) {
		this.clearWaitTransport();
		++this.generation;
		this.programSources = false;
		this.assemblerLogs += `\n$ ${command}\n`;
		const tool = this.tools.get(progname);
		if (tool) this.writeExecutableSync(progname, tool);
		this.setEmulationArgs(progname, command, "");
		this.module._blinkenlib_run_fast();
	}
	configureRunControls(options) {
		const limit = options.limit ?? 0;
		this.module.blinkenlibSetRunControls(BigInt(limit), (options.breakpointAddresses ?? []).map((address) => address.toString()));
	}
	/**
	* What a program wrote to the terminal, `length` bytes at `pointer` in the wasm heap: one
	* write, which the host receives as one call. The assembler's and the linker's go to the
	* report instead.
	*/
	handleOutput(channel, pointer, length) {
		this.deliverOutput(channel, this.heapBytes().slice(pointer, pointer + length));
	}
	deliverOutput(channel, bytes) {
		if (this.state === "ASSEMBLING" || this.state === "LINKING") {
			this.collectToolOutput(bytes);
			return;
		}
		if (channel === STDERR_CHANNEL && this.loaderOutput && this.loaderOutput.length < 4096) this.loaderOutput.push(...bytes.subarray(0, 4096 - this.loaderOutput.length));
		const callback = channel === STDERR_CHANNEL ? this.callbacks.stderr : this.callbacks.stdout;
		try {
			observeCallbackResult(callback(bytes));
		} catch (error) {
			observeCallbackResult(Promise.reject(error));
		}
	}
	/** A tool's output, a character per byte, as the diagnostics parsers read it. */
	collectToolOutput(bytes) {
		let text = "";
		for (let index = 0; index < bytes.length; index += 8192) text += String.fromCharCode(...bytes.subarray(index, index + 8192));
		this.assemblerLogs += text;
		if (this.state === "LINKING" && this.linkerLogs !== null) this.linkerLogs += text;
	}
	handleSignal(signal, code) {
		if (signal !== SIGTRAP || !BLINK_EVENT_CODES.has(code)) {
			const exitCode = 128 + signal;
			const info = describeSignal(signal, code);
			this.stopReason = {
				loadFail: false,
				exitCode,
				kind: "signal",
				signal: info,
				address: this.getPc(),
				details: `Program terminated with Exit(${exitCode}) due to signal ${info.name}: ${info.description}`
			};
			this.module.blinkenlibClearInput();
			this.setState("PROGRAM_STOPPED");
			observeCallbackResult(this.callbacks.signal(signal, code));
			return;
		}
		if (code === SIGTRAP_CODES.BLINK_PREEMPT) {
			this.resumeScheduled = true;
			const generation = this.generation;
			this.scheduler(() => {
				if (generation !== this.generation) return;
				this.resumeScheduled = false;
				this.callNative(() => this.module._blinkenlib_preempt_resume());
			});
			return;
		}
		if (code === SIGTRAP_CODES.BLINK_WAIT) {
			if (this.module.blinkHostError !== void 0) return;
			this.clearWaitTransport();
			const deadline = this.module._blinkenlib_wait_deadline();
			const clock = this.module._blinkenlib_wait_clock();
			const request = {
				clock,
				deadlineNanoseconds: deadline < 0n ? null : deadline,
				remainingMilliseconds: deadline < 0n ? null : Math.max(0, Number(deadline) / 1e6 - this.hostNow(clock)),
				acceptsInput: Boolean(this.module._blinkenlib_wait_input()),
				instructionSerial: this.getCurrentInstructionSerial()
			};
			this.waitRequest = request;
			this.waitResumeState = this.programSources ? "PROGRAM_RUNNING" : this.state;
			if (this.programSources) this.stopReason = {
				loadFail: false,
				exitCode: 0,
				kind: "wait",
				details: "program is waiting"
			};
			if (this.programSources) {
				this.setState("PROGRAM_WAIT_PAUSE");
				observeCallbackResult(this.callbacks.waitRequest(request));
				if (this.state !== "PROGRAM_WAIT_PAUSE") return;
			}
			const controller = new AbortController();
			this.waitController = controller;
			if (this.programSources && this.environment.wait) {
				const timerDeadline = this.module._blinkenlib_timer_deadline();
				if (timerDeadline >= 0n) this.waitTimer = setTimeout(() => {
					if (!controller.signal.aborted) this.resumeWait();
				}, Math.min(2147483647, Math.ceil(Math.max(0, Number(timerDeadline) / 1e6 - this.hostNow(1)))));
				Promise.resolve().then(() => {
					if (!controller.signal.aborted) return this.environment.wait(request, controller.signal);
				}).then(() => {
					if (!controller.signal.aborted) this.resumeWait();
				}, () => {
					if (!controller.signal.aborted) this.cancelWait();
				});
			} else if (request.remainingMilliseconds !== null) this.waitTimer = setTimeout(() => {
				if (!controller.signal.aborted) this.resumeWait();
			}, Math.min(2147483647, Math.ceil(request.remainingMilliseconds)));
		}
		if (code === SIGTRAP_CODES.BLINK_FAKE_TTY) {
			this.stopReason = {
				loadFail: false,
				exitCode: 0,
				kind: "input",
				details: "program is waiting for input"
			};
			this.setState("PROGRAM_READLINE_PAUSE");
			this.scheduleInputTimer();
			observeCallbackResult(this.callbacks.inputRequest({ maxBytes: this.getInputMaxBytes() }));
		}
		if (code === SIGTRAP_CODES.BLINK_BREAKPOINT || code === SIGTRAP_CODES.BLINK_RUN_LIMIT) {
			const stop = this.module.blinkenlibGetRunStop();
			const location = this.getSourceLocationForAddress(stop.address);
			this.stopReason = {
				loadFail: false,
				exitCode: 0,
				kind: stop.kind === "limit" ? "limit" : "breakpoint",
				details: stop.kind === "limit" ? `execution paused after ${stop.executedInstructions.toString()} instructions` : `execution paused at breakpoint 0x${stop.address.toString(16)}`,
				address: stop.address,
				lineNumber: location?.line,
				file: location?.path,
				executedInstructions: stop.executedInstructions
			};
			this.setState("PROGRAM_PAUSED");
		}
		observeCallbackResult(this.callbacks.signal(signal, code));
	}
	handleExit(code) {
		if (this.state === "ASSEMBLING") {
			this.handleAssemblerExit(code);
			return;
		}
		if (this.state === "LINKING") {
			this.handleLinkerExit(code);
			return;
		}
		this.stopReason = {
			loadFail: false,
			exitCode: code,
			kind: "exit",
			details: `program terminated with Exit(${code})`
		};
		this.module.blinkenlibClearInput();
		this.setState("PROGRAM_STOPPED");
	}
	handleAssemblerExit(code) {
		this.collectAssemblerDiagnostics();
		if (code !== 0) {
			this.setState("READY");
			return;
		}
		if (this.assembleOnly) {
			this.setState("READY");
			return;
		}
		if (!this.mode.binaries.linker) {
			this.takeProgram();
			return;
		}
		this.beginLinking();
		const replacement = this.programReplacements;
		this.scheduler(() => {
			if (replacement === this.programReplacements) this.runTool("/linker", this.mode.binaries.linker?.link(["/program.o"]) ?? "");
		});
	}
	handleLinkerExit(code) {
		if (code !== 0) {
			this.setState("READY");
			return;
		}
		this.takeProgram();
	}
	/** Keeps the executable the build wrote, which every start of the program writes out again. */
	takeProgram() {
		this.module.FS.chmod(PROGRAM, 511);
		this.programBytes = Uint8Array.from(this.module.FS.readFile(PROGRAM));
		this.setState("PROGRAM_LOADED");
	}
	setState(state) {
		if (this.state === state) return;
		const oldState = this.state;
		this.state = state;
		observeCallbackResult(this.callbacks.stateChange(state, oldState));
		this.resolveStateWaiters(state);
	}
	waitUntilBlocked() {
		return this.waitForState((state) => state === "PROGRAM_STOPPED" || state === "PROGRAM_READLINE_PAUSE" || state === "PROGRAM_WAIT_PAUSE" || state === "PROGRAM_PAUSED");
	}
	waitForState(predicate) {
		if (predicate(this.state)) return Promise.resolve(this.state);
		return new Promise((resolve) => {
			this.stateWaiters.push({
				predicate,
				resolve
			});
		});
	}
	resolveStateWaiters(state) {
		for (let index = this.stateWaiters.length - 1; index >= 0; index -= 1) {
			const waiter = this.stateWaiters[index];
			if (waiter?.predicate(state)) {
				this.stateWaiters.splice(index, 1);
				waiter.resolve(state);
			}
		}
	}
	assertReadyForCompile() {
		if (this.state === "NOT_READY" || this.state === "ASSEMBLING" || this.state === "LINKING") throw new Error(`Cannot compile while emulator is ${this.state}`);
	}
	tryReadSourceMap() {
		if (!this.programBytes) return null;
		try {
			return parseSourceMap(this.programBytes);
		} catch {
			return null;
		}
	}
};
function resolveAssemblerMode(mode) {
	if (!mode) return assemblers[DEFAULT_ASSEMBLER_ID];
	if (typeof mode === "string") return assemblers[mode];
	return mode;
}
function withDefaultCallbacks(callbacks = {}) {
	return {
		stdout: callbacks.stdout ?? (() => void 0),
		stderr: callbacks.stderr ?? (() => void 0),
		signal: callbacks.signal ?? (() => void 0),
		stateChange: callbacks.stateChange ?? (() => void 0),
		inputRequest: callbacks.inputRequest ?? (() => void 0),
		unimplementedSyscall: callbacks.unimplementedSyscall ?? (() => void 0),
		waitRequest: callbacks.waitRequest ?? (() => void 0),
		termiosChange: callbacks.termiosChange ?? (() => void 0),
		terminalResize: callbacks.terminalResize ?? (() => void 0),
		unixSocketConnect: callbacks.unixSocketConnect ?? (() => void 0)
	};
}
async function awaitBlinkenlibModule(modulePromise, wasmInitStarted) {
	const wasmInit = await Promise.race([modulePromise.then(() => null), wasmInitStarted]);
	if (!wasmInit) return modulePromise;
	await wasmInit;
	return modulePromise;
}
/**
* Keeps blink's copy of `blinkHostError` in step with every write, whether from this package or
* from blink's own host calls, so the run loop can check it without calling out of wasm. Writers
* clear it by assigning `undefined`: deleting it would delete the accessor.
*/
function mirrorHostError(module) {
	let hostError;
	Object.defineProperty(module, "blinkHostError", {
		enumerable: true,
		get: () => hostError,
		set: (value) => {
			hostError = value;
			module._blinkenlib_set_host_error?.(value !== void 0);
		}
	});
}
/**
* Resumes a preempted loop as a task of its own. The browser still renders between tasks when a
* frame is due, but a loop no longer waits for one: waiting for an animation frame made a link,
* dozens of slices, take a frame per slice, and stopped it outright in a hidden tab, which runs no
* frames. A posted message is not throttled as a timer is.
*/
function defaultScheduler(callback) {
	if (typeof setImmediate === "function") {
		setImmediate(callback);
		return;
	}
	if (typeof MessageChannel === "function") {
		const channel = new MessageChannel();
		channel.port1.onmessage = () => {
			channel.port1.close();
			callback();
		};
		channel.port2.postMessage(null);
		return;
	}
	setTimeout(callback, 0);
}
function defer() {
	return new Promise((resolve) => defaultScheduler(resolve));
}
/**
* A build succeeded when nothing in it was an error. Warnings ride along on both
* outcomes, because a program that assembles is exactly where they matter.
*/
function toCompileResult(diagnostics, report) {
	const errors = diagnostics.filter((diagnostic) => diagnostic.severity === "error");
	if (errors.length === 0) return {
		ok: true,
		report,
		diagnostics
	};
	return {
		ok: false,
		errors,
		report,
		diagnostics
	};
}
/**
* Why Blink's loader ended the process: what it wrote to stderr, without the log prefix
* (`E2026-10-12T09:47:29.836000:blink/loader.c:143:42 `) its messages start with.
*/
function loaderFailure(output, status) {
	const message = output.replace(/^[EI][\d-]+T[\d:.]+:[^\s:]+:\d+:\d+ /gm, "").trim().replace(/\s*\n\s*/g, "; ");
	return `The emulator could not load the program${message ? `: ${message}` : ""} (native exit ${status})`;
}
/** The status of Emscripten's `ExitStatus`, which a native `exit()` throws; null for anything else. */
function nativeExitStatus(error) {
	if (typeof error !== "object" || error === null) return null;
	const { name, status } = error;
	return name === "ExitStatus" && typeof status === "number" ? status : null;
}
/** Emscripten's Node glue sets `process.exitCode` on a native `exit()`: what it was before. */
function nodeExitCode() {
	return typeof process === "object" && process !== null ? process.exitCode : void 0;
}
function restoreNodeExitCode(exitCode) {
	if (typeof process === "object" && process !== null) process.exitCode = exitCode;
}
/** A guest path, normalised; throws for a relative or unnormalised one. */
function normalizeGuestPath(path) {
	if (typeof path !== "string" || !path.startsWith("/") || path.includes("\0") || path.split("/").some((part) => part === "." || part === "..")) throw new Error(`Guest paths must be absolute and normalized: ${String(path)}`);
	const parts = path.split("/").filter(Boolean);
	return parts.length === 0 ? "/" : "/" + parts.join("/");
}
/**
* The protected Executable's path, normalised. Any absolute guest path
* is accepted, so the executable can live at a custom mount point or
* at the root of a `/` mount; protection applies when the path is
* inside the mounted capability.
*/
function normalizeProtectedPath(path) {
	if (path === null) return null;
	if (typeof path !== "string" || !path.startsWith("/") || path.includes("\0") || path.split("/").some((part) => part === "." || part === "..")) throw new Error("The protected Executable must have an absolute normalized guest path");
	const normalized = "/" + path.split("/").filter(Boolean).join("/");
	if (normalized === "/") throw new Error("The protected Executable must have an absolute normalized guest path");
	return normalized;
}
/** Host system files, validated and copied; `null` is the empty set. */
function normalizeSystemFiles(files) {
	const normalized = /* @__PURE__ */ new Map();
	if (files === null) return normalized;
	if (typeof files !== "object") throw new Error("System files must be a record of guest paths to contents");
	for (const [path, file] of Object.entries(files)) {
		const guestPath = normalizeGuestPath(path);
		if (guestPath === "/") throw new Error(`System file path must name a file: ${path}`);
		const data = file !== null && typeof file === "object" && !(file instanceof Uint8Array) ? file.data : file;
		const mode = file !== null && typeof file === "object" && !(file instanceof Uint8Array) ? file.mode ?? 420 : 420;
		if (!Number.isInteger(mode) || mode < 0 || mode > 4095) throw new Error(`System file mode must be permission bits: ${path}`);
		const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data instanceof Uint8Array ? new Uint8Array(data) : null;
		if (bytes === null) throw new Error(`System file contents must be bytes or a string: ${path}`);
		normalized.set(guestPath, {
			bytes,
			mode
		});
	}
	return normalized;
}
/**
* A copy of the caller's bytes that shares no memory with them. `Uint8Array#slice` is not enough:
* a Node `Buffer` is a Uint8Array whose `slice` returns a view of the same memory.
*/
function copyBytes(data) {
	return data instanceof Uint8Array ? new Uint8Array(data) : new Uint8Array(data.slice(0));
}
/** Detaches a Project from the caller, who is free to mutate its own copy afterwards. */
function copyX86Project(project) {
	const copy = (files) => Object.fromEntries(Object.entries(files).map(([path, contents]) => [path, contents instanceof Uint8Array ? new Uint8Array(contents) : contents]));
	return {
		entry: project.entry,
		files: copy(project.files),
		...project.library ? { library: copy(project.library) } : {},
		...project.startUnits ? { startUnits: copy(project.startUnits) } : {}
	};
}
/**
* The host's time for a Linux clock, in milliseconds. The real-time clocks count from the same
* high-resolution source as the monotonic ones: `Date.now()` drops the fraction of a millisecond,
* so a deadline taken on CLOCK_REALTIME could fall up to a millisecond early on CLOCK_MONOTONIC.
*/
function hostNow(clock) {
	return clock === 0 || clock === 5 ? performance.timeOrigin + performance.now() : performance.now();
}
function hostRandom(length) {
	const bytes = new Uint8Array(length);
	for (let i = 0; i < length; i += 65536) crypto.getRandomValues(bytes.subarray(i, Math.min(length, i + 65536)));
	return bytes;
}
function duplicateUserDefinitions(units, project) {
	const definitions = /* @__PURE__ */ new Map();
	for (const unit of units) {
		if (!Object.hasOwn(project.files, unit.path)) continue;
		for (const symbol of readElfSymbolTable(unit.object).symbols) {
			if (symbol.binding !== "global" || symbol.sectionIndex === 0 || !symbol.name) continue;
			const paths = definitions.get(symbol.name) ?? [];
			paths.push(unit.path);
			definitions.set(symbol.name, paths);
		}
	}
	return [...definitions].flatMap(([name, files]) => files.length < 2 ? [] : files.map((file) => ({
		file,
		line: 1,
		severity: "error",
		error: `multiple definition of '${name}'`
	})));
}
/** An errno name a spawn handler answer carries, or null when it carries none. */
function spawnErrorName(result) {
	if (!result || typeof result !== "object" || ArrayBuffer.isView(result)) return null;
	const error = result.error;
	return typeof error === "string" && /^[A-Z][A-Z0-9]*$/.test(error) ? error : null;
}
/** The errno a thrown spawn-handler exception names, EIO when it names none. */
function spawnThrownErrno(thrown) {
	if (thrown && typeof thrown === "object") for (const key of ["error", "code"]) {
		const value = thrown[key];
		if (typeof value === "string" && /^[A-Z][A-Z0-9]*$/.test(value)) return value;
	}
	return "EIO";
}
function spawnInt(value) {
	return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : null;
}
function spawnPipeIndex(value) {
	const index = spawnInt(value);
	return index !== null && index >= 0 ? index : null;
}
function spawnBytes(result) {
	if (result instanceof Uint8Array) return result;
	if (ArrayBuffer.isView(result)) return new Uint8Array(result.buffer, result.byteOffset, result.byteLength);
	if (result instanceof ArrayBuffer) return new Uint8Array(result);
	if (Array.isArray(result)) return Uint8Array.from(result);
	return null;
}
//#endregion
//#region src/interface.ts
let RegisterSize = /* @__PURE__ */ function(RegisterSize) {
	RegisterSize[RegisterSize["Byte"] = 1] = "Byte";
	RegisterSize[RegisterSize["Word"] = 2] = "Word";
	RegisterSize[RegisterSize["Long"] = 4] = "Long";
	RegisterSize[RegisterSize["Double"] = 8] = "Double";
	/** 16 bytes, the width of an SSE register. */
	RegisterSize[RegisterSize["Quad"] = 16] = "Quad";
	return RegisterSize;
}({});
let EmulatorStatus = /* @__PURE__ */ function(EmulatorStatus) {
	EmulatorStatus[EmulatorStatus["Terminated"] = 0] = "Terminated";
	EmulatorStatus[EmulatorStatus["Running"] = 1] = "Running";
	EmulatorStatus[EmulatorStatus["WaitingForInput"] = 2] = "WaitingForInput";
	EmulatorStatus[EmulatorStatus["NotReady"] = 3] = "NotReady";
	EmulatorStatus[EmulatorStatus["Waiting"] = 4] = "Waiting";
	return EmulatorStatus;
}({});
var BaseEmulator = class {
	_registerNames;
	_systemSize;
	_endianness;
	constructor(options) {
		this._registerNames = options.registerNames;
		this._systemSize = options.systemSize;
		this._endianness = options.endianness ?? "little";
	}
	getSystemSize() {
		return this._systemSize;
	}
	getEndianness() {
		return this._endianness;
	}
	getRegisterNames() {
		return this._registerNames;
	}
};
//#endregion
//#region src/x86-emulator-utils.ts
const X86_FLAGS = [
	{
		name: "CF",
		mask: 1
	},
	{
		name: "PF",
		mask: 4
	},
	{
		name: "AF",
		mask: 16
	},
	{
		name: "ZF",
		mask: 64
	},
	{
		name: "SF",
		mask: 128
	},
	{
		name: "TF",
		mask: 256
	},
	{
		name: "DF",
		mask: 1024
	},
	{
		name: "OF",
		mask: 2048
	}
];
function toHistoryPc(address) {
	return Number(address);
}
function makeFrameColor(index, address) {
	return `hsl(${index * 137 % 360}, 40%, 60%)`;
}
function maskForSize(size) {
	return (1n << BigInt(size * 8)) - 1n;
}
function maskRegisterValue(value, size) {
	return value & maskForSize(size);
}
function deferToHost() {
	return new Promise((resolve) => setTimeout(resolve, 0));
}
//#endregion
//#region src/native-history.ts
/** The version of debughistory.c's packets this reader decodes. */
const PACKET_VERSION = 1;
/** Reader for debughistory.c's v1 packets. Nothing here runs per instruction. */
var NativeHistory = class {
	/**
	* Decoded rows by serial, with the length of the packet each was decoded from: the history
	* hollows its oldest entries to their header once it holds too many bytes, and a hollowed
	* entry keeps its serial, so a row decoded before has to be decoded again.
	*/
	cache = /* @__PURE__ */ new Map();
	/**
	* Whether what the ring holds can be undone. Off, the ring records all the same, which keeps
	* the call stack it tracks right, but nothing recorded then can ever be undone.
	*/
	undoEnabled = true;
	/**
	* The serial of the newest entry when undo was last turned back on. Nothing at or below it is
	* undone, counted or listed; serials only grow, so 0 hides nothing.
	*/
	floor = 0n;
	/**
	* The undo history is recorded inside the wasm and nowhere else, and runs
	* go in the bounded slices it is recorded in. A blinkenlib.wasm built
	* without either, or with packets of another version, or one that does not
	* count what it records, is refused when the emulator is created instead
	* of failing at the first step.
	*/
	static assertSupported(module) {
		const version = module._blinkenlib_history_version?.();
		if (version === void 0) throw new Error("This blinkenlib.wasm records no undo history: @specy/x86 needs a build with debughistory.c");
		if (version !== PACKET_VERSION) throw new Error(`This blinkenlib.wasm records undo history version ${version}, and @specy/x86 reads version ${PACKET_VERSION}`);
		if (!module._blinkenlib_run_slice) throw new Error("This blinkenlib.wasm cannot run in bounded slices: it has no _blinkenlib_run_slice");
		if (typeof module.wasmExports?.blinkenlib_history_recorded !== "function") throw new Error("This blinkenlib.wasm does not count the entries it records: it has no blinkenlib_history_recorded");
	}
	constructor(runtime, fpuMutations) {
		this.runtime = runtime;
		this.fpuMutations = fpuMutations;
	}
	clear() {
		this.runtime.module._blinkenlib_history_clear();
		this.cache.clear();
	}
	initialize(capacity) {
		this.runtime.module._blinkenlib_history_capacity(capacity);
		this.cache.clear();
		this.undoEnabled = true;
		this.floor = 0n;
	}
	isUndoEnabled() {
		return this.undoEnabled;
	}
	/**
	* Turns undo off, or back on above everything recorded so far. The wasm cannot record without
	* keeping what it records, so the floor is what puts those entries out of reach.
	*/
	setUndoEnabled(enabled) {
		if (enabled && !this.undoEnabled) this.floor = this.serial(0) ?? this.floor;
		this.undoEnabled = enabled;
	}
	/**
	* How many entries the wasm has recorded since it loaded, independently of dynamic identities.
	* Undo, hollowing, a full ring and the undo floor never take it back, and nothing is recorded
	* while the capacity is 0.
	*/
	recorded() {
		return Number(this.runtime.module.wasmExports.blinkenlib_history_recorded());
	}
	/**
	* How many entries undo can reach: those above the floor, of the ones the ring still holds,
	* and none while undo is off. Every entry's serial is larger than any older one's, so these
	* are the newest entries, and bisection finds where they end. The newest serial alone cannot
	* say how many there are: an undone entry's serial is never handed out again, so the serials
	* the ring holds are not consecutive.
	*/
	depth() {
		if (!this.undoEnabled) return 0;
		let low = 0;
		let high = this.runtime.module._blinkenlib_history_count();
		while (low < high) {
			const middle = low + high >>> 1;
			if (this.serial(middle) > this.floor) low = middle + 1;
			else high = middle;
		}
		return low;
	}
	/** The serial of the entry `offset` places back from the newest, when the ring holds one. */
	serial(offset) {
		const pointer = this.runtime.module._blinkenlib_history_entry(offset);
		return pointer ? this.view(pointer, 16).getBigUint64(8, true) : void 0;
	}
	/** Whether undo may reach the newest entry at all, before asking whether it can be undone. */
	canReachNewest() {
		const newest = this.serial(0);
		return this.undoEnabled && newest !== void 0 && newest > this.floor;
	}
	view(pointer, length) {
		return new DataView(this.runtime.module.wasmExports.memory.buffer, pointer, length);
	}
	previousFlags() {
		const pointer = this.runtime.module._blinkenlib_history_entry(0);
		return pointer ? this.view(pointer, 88).getUint32(40, true) : void 0;
	}
	canUndo() {
		return this.canReachNewest() && Boolean(this.runtime.module._blinkenlib_history_can_undo());
	}
	/** Preflight an entire grouped Undo without changing CPU or peripheral state. */
	canUndoSteps(count) {
		if (!Number.isSafeInteger(count) || count < 0) throw new RangeError("Invalid Undo step count");
		return this.canUndoRange(0, count);
	}
	/** Inspect only reversibility headers in a requested window, without decoding mutations. */
	canUndoRange(skip, count) {
		if (!Number.isSafeInteger(skip) || skip < 0 || !Number.isSafeInteger(count) || count < 0) throw new RangeError("Invalid Undo history range");
		if (count === 0) return true;
		if (count > this.depth() - skip) return false;
		for (let offset = skip; offset < skip + count; offset++) {
			const pointer = this.runtime.module._blinkenlib_history_entry(offset);
			if (!pointer || !this.view(pointer, 24).getUint32(20, true)) return false;
		}
		return true;
	}
	undo() {
		if (!this.canReachNewest()) return false;
		const result = this.runtime.module._blinkenlib_history_undo();
		if (result < 0) throw new Error("The latest x86 step cannot be undone: it changed input, a File, process state, or memory that history cannot restore");
		return result > 0;
	}
	beginPoke() {
		if (!this.runtime.module._blinkenlib_history_begin_poke()) throw new Error("Cannot begin a poke before the program is started");
	}
	endPoke() {
		const result = this.runtime.module._blinkenlib_history_end_poke();
		if (result < 0) throw new Error("No poke is open: begin one before ending it");
		return Boolean(result);
	}
	callStack() {
		const frames = [];
		const count = this.runtime.module._blinkenlib_history_stack_depth();
		for (let index = 0; index < count; index++) {
			const pointer = this.runtime.module._blinkenlib_history_frame(index);
			const view = this.view(pointer, 24);
			frames.push(this.frame(view.getBigUint64(0, true), view.getBigUint64(8, true), view.getBigUint64(16, true), index));
		}
		return frames;
	}
	frame(target, destination, sp, index) {
		const symbol = this.runtime.resolveSymbol(target);
		const address = symbol?.address ?? target;
		const location = this.runtime.getSourceLocationForAddress(address);
		return {
			name: symbol?.name ?? "",
			address,
			target,
			destination,
			sp,
			line: location?.line ?? -1,
			file: location?.path,
			color: makeFrameColor(index, address)
		};
	}
	newestFirst(max) {
		return this.range(0, max);
	}
	/** Decode only the requested rows; skipped packets are never transferred or decoded. */
	range(skip, max) {
		const count = Math.min(max, Math.max(0, this.depth() - skip));
		const nextCache = /* @__PURE__ */ new Map();
		const steps = [];
		for (let index = 0; index < count; index++) {
			const pointer = this.runtime.module._blinkenlib_history_entry(skip + index);
			const header = this.view(pointer, 88);
			const serial = header.getBigUint64(8, true);
			const length = header.getUint32(4, true);
			const undoable = Boolean(header.getUint32(20, true));
			const cached = this.cache.get(serial);
			const step = cached?.length === length && cached.undoable === undoable ? cached.step : this.decode(pointer, length);
			nextCache.set(serial, {
				length,
				undoable,
				step
			});
			steps.push(step);
		}
		this.cache = nextCache;
		return steps;
	}
	decode(pointer, length) {
		const view = this.view(pointer, length);
		if (view.getUint32(0, true) !== PACKET_VERSION) throw new Error("Unsupported x86 history packet");
		const poke = Boolean(view.getUint32(16, true));
		const pcBefore = view.getBigUint64(24, true);
		const pcAfter = view.getBigUint64(32, true);
		const mutations = [];
		const writes = poke ? [] : void 0;
		const mask = view.getUint32(56, true);
		let offset = 88;
		for (let index = 0; index < X86_REGISTER_NAMES.length; index++) {
			if (!(mask & 1 << index)) continue;
			const old = view.getBigUint64(offset, true);
			const value = view.getBigUint64(offset + 8, true);
			offset += 16;
			const register = X86_REGISTER_NAMES[index];
			if (!poke && register === "rip") continue;
			mutations.push({
				type: "WriteRegister",
				value: {
					register,
					old,
					new: value,
					size: 8
				}
			});
			writes?.push({
				type: "register",
				name: register,
				old,
				new: value
			});
		}
		const bytes = (start, size) => new Uint8Array(view.buffer, view.byteOffset + start, size);
		if (view.getUint32(64, true)) {
			this.fpuMutations(bytes(offset, 356), bytes(offset + 356, 356), mutations, writes);
			offset += 356 * 2;
		}
		for (let index = 0; index < view.getUint32(60, true); index++) {
			const address = view.getBigUint64(offset, true);
			const size = view.getUint32(offset + 8, true);
			const oldSize = view.getUint32(offset + 12, true);
			const newSize = view.getUint32(offset + 16, true);
			if (view.getUint32(offset + 20, true) || oldSize !== size) mutations.push({
				type: "Other",
				value: `Wrote ${size} bytes to 0x${address.toString(16)}`
			});
			else {
				const old = Array.from(bytes(offset + 24, oldSize));
				const value = Array.from(bytes(offset + 24 + oldSize, newSize));
				mutations.push({
					type: "WriteMemoryBytes",
					value: {
						address,
						old,
						new: value
					}
				});
				writes?.push({
					type: "memory",
					address,
					old,
					new: value
				});
			}
			offset += 24 + oldSize + newSize;
		}
		const flow = view.getUint32(48, true);
		if (!poke && (flow === 1 || flow === 2 && view.getUint32(68, true) > 0)) mutations.push({
			type: flow === 1 ? "PushCallStack" : "PopCallStack",
			value: {
				from: pcBefore,
				to: pcAfter
			}
		});
		const pc = poke ? pcAfter : pcBefore;
		const location = this.runtime.getSourceLocationForAddress(pc);
		return {
			serial: view.getBigUint64(8, true).toString(),
			kind: poke ? "poke" : "instruction",
			undoable: Boolean(view.getUint32(20, true)),
			mutations,
			pc: toHistoryPc(pc),
			old_ccr: { bits: view.getUint32(40, true) },
			new_ccr: { bits: view.getUint32(44, true) },
			line: location?.line ?? -1,
			file: location?.path,
			...writes ? { writes } : {}
		};
	}
};
//#endregion
//#region src/x86-emulator.ts
var X86Emulator = class X86Emulator extends BaseEmulator {
	runtime;
	/**
	* How `compileProject` links a Project: the Entry's unit as an object, every other unit and
	* the library from an archive, which `ld` takes a member from only for a symbol still
	* undefined. Versions that linked every unit have no such property, so its presence alone
	* tells the two apart.
	*/
	projectLinking = "archive";
	eventHandlers = {
		stateChange: /* @__PURE__ */ new Set(),
		stdout: /* @__PURE__ */ new Set(),
		stderr: /* @__PURE__ */ new Set(),
		signal: /* @__PURE__ */ new Set(),
		inputRequest: /* @__PURE__ */ new Set(),
		waitRequest: /* @__PURE__ */ new Set(),
		unimplementedSyscall: /* @__PURE__ */ new Set(),
		termiosChange: /* @__PURE__ */ new Set(),
		terminalResize: /* @__PURE__ */ new Set(),
		unixSocketConnect: /* @__PURE__ */ new Set()
	};
	lastCompileResult = null;
	lastSourceCode = "";
	/** What `initialize()` was given: how many steps the history keeps, 0 recording none. */
	undoSize = 0;
	/** The undo history and call stack, both recorded inside the wasm. */
	history;
	pokeOpen = false;
	/** True while an instruction is running, so a Poke cannot open on top of one. */
	executing = false;
	executionGeneration = 0;
	/**
	* Input resumed the program and nothing has driven it since. A run left to
	* the runtime's own loop goes on inside `provideInput()`, and may end there
	* or still be going on, preempted, when the next call comes.
	*/
	resumedByInput = false;
	constructor(runtime) {
		super({
			systemSize: 8,
			registerNames: [...X86_REGISTER_NAMES],
			endianness: "little"
		});
		this.runtime = runtime;
		this.history = new NativeHistory(runtime, this.recordFpuMutations.bind(this));
	}
	static async create(options = {}) {
		let emulator = null;
		const runtime = await BlinkRuntime.create({
			...options,
			callbacks: {
				...options.callbacks,
				stdout: (bytes) => {
					const result = options.callbacks?.stdout?.(bytes);
					emulator?.emit("stdout", bytes);
					return result;
				},
				stderr: (bytes) => {
					const result = options.callbacks?.stderr?.(bytes);
					emulator?.emit("stderr", bytes);
					return result;
				},
				signal: (signal, code) => {
					const result = options.callbacks?.signal?.(signal, code);
					emulator?.emit("signal", {
						signal,
						code
					});
					return result;
				},
				stateChange: (state, oldState) => {
					const result = options.callbacks?.stateChange?.(state, oldState);
					emulator?.emit("stateChange", {
						state,
						oldState
					});
					return result;
				},
				waitRequest: (event) => {
					const result = options.callbacks?.waitRequest?.(event);
					emulator?.emit("waitRequest", event);
					return result;
				},
				unimplementedSyscall: (event) => {
					const result = options.callbacks?.unimplementedSyscall?.(event);
					emulator?.emit("unimplementedSyscall", event);
					return result;
				},
				inputRequest: (event) => {
					const result = options.callbacks?.inputRequest?.(event);
					emulator?.emit("inputRequest", event);
					return result;
				},
				termiosChange: (event) => {
					const result = options.callbacks?.termiosChange?.(event);
					emulator?.emit("termiosChange", event);
					return result;
				},
				terminalResize: (event) => {
					const result = options.callbacks?.terminalResize?.(event);
					emulator?.emit("terminalResize", event);
					return result;
				},
				unixSocketConnect: (event) => {
					const result = options.callbacks?.unixSocketConnect?.(event);
					emulator?.emit("unixSocketConnect", event);
					return result;
				}
			}
		});
		NativeHistory.assertSupported(runtime.module);
		emulator = new X86Emulator(runtime);
		return emulator;
	}
	get module() {
		return this.runtime.module;
	}
	get state() {
		return this.runtime.state;
	}
	get stopReason() {
		return this.runtime.stopReason;
	}
	/**
	* The Linux system calls this Core implements, sorted by number, read from the dispatch table
	* the wasm was compiled with. Any other number answers ENOSYS, as Linux does for a call it
	* lacks. It needs no program and never changes, so a documentation generator can read it once.
	*/
	getImplementedSyscalls() {
		return this.runtime.getImplementedSyscalls();
	}
	/**
	* The executable the last build linked, or the one `loadElf()` was given, as a copy; null
	* before either. A program never finds it on the file system: it is written out only for the
	* loader, at each start, and removed before the program's first instruction.
	*/
	getExecutable() {
		return this.runtime.getExecutable();
	}
	on(eventName, handler) {
		this.eventHandlers[eventName].add(handler);
		return () => this.eventHandlers[eventName].delete(handler);
	}
	async setMode(mode) {
		this.clearExecutionTrace();
		await this.runtime.setMode(mode);
	}
	async compile(code) {
		return this.compileProject({
			entry: "assembly.s",
			files: { "assembly.s": code }
		});
	}
	/**
	* Assembles a Project and links it into the program to run. With the default NASM assembler,
	* the Entry and every `.asm`, `.s` or `.nasm` File no other File `%include`s are assembled as
	* units of their own, with `project.library`'s units beside them, and linked as a C toolchain
	* links objects and a static library: the Entry's unit as an object, and every other unit,
	* the library's ahead of the rest, as a member of an archive from which `ld` takes a member
	* only for a symbol still undefined (see {@link X86Emulator.projectLinking}). A unit nothing
	* needs is assembled, and its mistakes reported, but left out of the program. Throws for a
	* Project it cannot take, such as one whose library path is also a File's.
	*/
	async compileProject(project) {
		this.clearExecutionTrace();
		this.lastSourceCode = x86ProjectText(project, project.entry);
		this.lastCompileResult = await this.runtime.compileProject(project);
		return this.lastCompileResult;
	}
	resolveMemoryLabel(name) {
		return this.runtime.resolveMemoryLabel(name);
	}
	getMemoryLayout() {
		return this.runtime.getMemoryLayout();
	}
	getLoadedObjects() {
		return this.runtime.getLoadedObjects();
	}
	getLoadedObjectBytes(path) {
		return this.runtime.getLoadedObjectBytes(path);
	}
	getHeapStart() {
		return this.runtime.getHeapStart();
	}
	getHeapBreak() {
		return this.runtime.getHeapBreak();
	}
	getStackTop() {
		return this.runtime.getStackTop();
	}
	/**
	* What the loader wrote above the initial stack pointer at the program's last start: `argc`,
	* `argv[]`, `envp[]`, the auxiliary vector and the strings they point at, as it wrote them.
	* Null before the program's first start, after a build or a load, and when the loader failed.
	*/
	getProcessStart() {
		return this.runtime.getProcessStart();
	}
	async loadExecutable(data, options) {
		const info = await this.runtime.loadExecutable(data, options);
		this.clearExecutionTrace();
		this.lastSourceCode = "";
		this.lastCompileResult = null;
		return info;
	}
	setProgramArguments(argv0, args) {
		this.runtime.setProgramArguments(argv0, args);
	}
	setProtectedPath(path) {
		this.runtime.setProtectedPath(path);
	}
	setProgramEnvironment(env) {
		this.runtime.setProgramEnvironment(env);
	}
	/**
	* Rootfs overlay / system files placed at each program start, by
	* absolute guest path (see X86SystemFiles). Replaces the previous
	* set; `null` clears it. Persists across loads until replaced.
	*/
	setSystemFiles(files) {
		this.runtime.setSystemFiles(files);
	}
	/** Host terminal size for TIOCGWINSZ; a change raises SIGWINCH in a running program. */
	setTerminalSize(cols, rows) {
		this.runtime.setTerminalSize(cols, rows);
	}
	/**
	* Set the host handler execve/posix_spawn/fork+exec delegate to, or null
	* for the old ENOSYS/ECHILD behaviour. Persists across programs. The
	* handler is synchronous and blocking; see X86SpawnHandler.
	*/
	setSpawnHandler(handler) {
		this.runtime.setSpawnHandler(handler);
	}
	/** Register a host AF_UNIX endpoint a guest connect() can reach. */
	registerUnixSocketHost(path, onConnect) {
		return this.runtime.registerUnixSocketHost(path, onConnect);
	}
	/** Connect from the host to a guest AF_UNIX listener. */
	connectUnixSocketHost(path) {
		return this.runtime.connectUnixSocketHost(path);
	}
	/** Fresh view over a guest memfd's bytes, or null. */
	memfdView(fd) {
		return this.runtime.memfdView(fd);
	}
	loadElf(data) {
		this.clearExecutionTrace();
		this.lastSourceCode = "";
		this.lastCompileResult = null;
		this.runtime.loadElf(data);
	}
	async runUntilBlocked() {
		this.assertNoOpenPoke("run");
		if (this.isTracingEnabled()) return this.run();
		const wasExecuting = this.executing;
		this.executing = true;
		try {
			if (!await this.endedAfterInput()) await this.runtime.runUntilBlocked();
		} finally {
			this.executing = wasExecuting;
		}
		return this.getStatus();
	}
	/**
	* Gives the program's terminal input: bytes, a string as its UTF-8 bytes, or `END_OF_INPUT`.
	* It queues behind what no read has taken yet, and a read takes from the queue as a read of a
	* Linux terminal does: at most what it asked for and never past a line feed, with
	* `END_OF_INPUT` ending one read with 0 bytes. A read waits for input, and `getStatus()` says
	* `WaitingForInput`, only when the queue is empty.
	*
	* Given to a read that waits, the input finishes it, as one instruction of the history, and a
	* run the runtime's own loop was driving goes on; given at any other time, it waits for the
	* program's next read. Input given during a run is forgotten when the program ends or starts
	* over; input given after it ended, or after a build, is for the next run.
	*/
	provideInput(input) {
		if (this.runtime.provideInput(input)) this.resumedByInput = true;
	}
	setEnvironment(environment) {
		this.runtime.setEnvironment(environment);
	}
	getInstructionsExecuted() {
		return this.runtime.getInstructionsExecuted();
	}
	getCurrentInstructionSerial() {
		return this.runtime.getCurrentInstructionSerial();
	}
	/**
	* Attach a FileSystemSession-compatible capability for the next run.
	* Mounts at `/project` by default; see X86ProjectMountOptions.
	*/
	mountProjectFileSystem(capability, options) {
		if (this.executing || this.pokeOpen) throw new Error("Cannot change the x86 Project FileSystem during execution or a Poke");
		this.runtime.mountProjectFileSystem(capability, options);
	}
	getWaitRequest() {
		return this.runtime.getWaitRequest();
	}
	resumeWait() {
		const resumed = this.runtime.resumeWait();
		if (resumed) this.resumedByInput = true;
		return resumed;
	}
	cancelWait() {
		const resumed = this.runtime.cancelWait();
		if (resumed) this.resumedByInput = true;
		return resumed;
	}
	initialize(undoSize) {
		if (this.runtime.isWaiting()) throw new Error("Cannot initialize while an instruction is waiting");
		this.undoSize = Number.isFinite(undoSize) ? Math.max(0, Math.floor(undoSize)) : 0;
		this.clearExecutionTrace();
		this.history.initialize(this.undoSize);
		this.runtime.setStepRecording(this.isTracingEnabled());
	}
	getCompiledCode() {
		return {
			decorations: [],
			code: this.lastSourceCode
		};
	}
	dispose() {
		++this.executionGeneration;
		this.runtime.dispose();
		this.runtime.setStepRecording(false);
		this.clearExecutionTrace();
		this.history.initialize(0);
		this.eventHandlers.stateChange.clear();
		this.eventHandlers.stdout.clear();
		this.eventHandlers.stderr.clear();
		this.eventHandlers.signal.clear();
		this.eventHandlers.inputRequest.clear();
		this.eventHandlers.waitRequest.clear();
	}
	/** End the debug session before stopping its FileSystem capability; callbacks remain usable. */
	clearExecution() {
		if (this.pokeOpen) throw new Error("Cannot clear x86 execution during a Poke");
		this.runtime.clearExecution();
		++this.executionGeneration;
		this.clearExecutionTrace();
		this.lastCompileResult = null;
		this.lastSourceCode = "";
		this.resumedByInput = false;
	}
	stringifyError(error) {
		if (error instanceof Error) return error.message;
		return String(error);
	}
	async checkCode(code) {
		return this.checkProject({
			entry: "assembly.s",
			files: { "assembly.s": code }
		});
	}
	/**
	* Diagnostics only: this assembles but does not link, and for an assembler
	* that runs as its own wasm module it does not touch blink at all, so a
	* loaded or paused program survives a check. The library is assembled too,
	* so a `_start` only it defines satisfies the check as it satisfies a build.
	*/
	async checkProject(project) {
		return (await this.runtime.checkProject(project)).diagnostics.map((diagnostic) => {
			const path = diagnostic.file ?? project.entry;
			const lineIndex = Math.max(0, diagnostic.line - 1);
			const line = x86ProjectText(project, path).split(/\r?\n/)[lineIndex] ?? "";
			const span = locateDiagnosticSpan(diagnostic.error, line, diagnostic.warningClass);
			return {
				file: path,
				lineIndex,
				column: span.column,
				...span.endColumn === void 0 ? {} : { endColumn: span.endColumn },
				line: {
					line,
					line_index: lineIndex
				},
				message: diagnostic.error,
				formatted: diagnostic.error,
				severity: diagnostic.severity,
				...diagnostic.warningClass ? { code: diagnostic.warningClass } : {}
			};
		});
	}
	undo() {
		if (this.runtime.isWaiting()) throw new Error("Cannot undo while an instruction is waiting");
		if (this.history.undo()) this.runtime.resumeAfterStateMutation();
	}
	canUndo() {
		return !this.runtime.isWaiting() && this.history.canUndo();
	}
	/** Preflight every native entry in one editor Undo group, including barriers below Pokes. */
	canUndoSteps(count) {
		return !this.runtime.isWaiting() && this.history.canUndoSteps(count);
	}
	/**
	* Turns undo off and back on, so that what runs in between can never be undone: start-up code
	* run on the program's behalf before it is handed over, for instance. What runs while undo is
	* off is still recorded, which keeps the call stack - a frame entered then still shows in
	* `getCallStack()` - but until undo is back on `canUndo()` answers false, `getUndoDepth()` 0
	* and `getUndoHistory()` nothing, and from then on they cover only what ran since. Nothing
	* recorded before that point can be undone either, since undo goes newest first, and a Poke
	* made while undo is off applies but is never undone. Entries recorded while it was off still
	* take slots of the history until newer ones push them out.
	*
	* Asking for the state it is already in changes nothing, and `initialize()` turns undo back
	* on. Throws when a change is asked for while a poke is open, an instruction is executing or
	* one is waiting for input: the entry each is recording would otherwise finish on the other
	* side of the change from the one it began on.
	*/
	setUndoEnabled(enabled) {
		if (enabled === this.history.isUndoEnabled()) return;
		const change = enabled ? "turn undo on" : "turn undo off";
		this.assertNoOpenPoke(change);
		if (this.executing) throw new Error(`Cannot ${change} while an instruction is executing`);
		if (this.runtime.isWaiting()) throw new Error(`Cannot ${change} while an instruction is waiting for input`);
		this.history.setUndoEnabled(enabled);
	}
	/**
	* How many entries the history holds within `undo()`'s reach now, one per instruction and one
	* per Poke. Only what ran since undo was last turned on counts, of what the history still
	* holds, so it never exceeds the size `initialize()` was given, and it is 0 while undo is off.
	* An entry `undo()` cannot take back counts too: one whose memory writes were too large to
	* capture or could not be read back, and an old one the history hollowed to keep its byte
	* budget. `undo()` stops at it, so fewer `undo()` calls in a row may succeed: `canUndo()` says
	* whether the next one will.
	*/
	getUndoDepth() {
		return this.history.depth();
	}
	/**
	* How many entries the history has recorded since this emulator was created: one per
	* instruction executed and one per Poke that changed something. It counts every entry it ever
	* recorded, whether since undone, hollowed or pushed out of a full history, and whether or not
	* undo was on, so it only grows: `initialize()` and a new build do not reset it, and it stands
	* still while `initialize(0)` records nothing. The difference across a `run()` or `step()` is
	* how many instructions that executed, a read that waited for input counting once, when
	* `provideInput()` finishes it.
	*/
	getRecordedEntryCount() {
		return this.history.recorded();
	}
	/**
	* Opens a Poke: a register or memory value the HOST changes between two
	* instructions, recorded as one step of this history and undone like an
	* instruction.
	*
	* Everything `setRegisterValue`, `setFpuState` and `writeMemoryBytes`
	* change until `endPoke()` becomes one entry, however many calls it took.
	* Outside a transaction those setters stay exactly as direct as they were:
	* a Testcase presetting its starting values records nothing.
	*
	* Throws when a poke is already open, and when an instruction is running -
	* a step inside a transaction would hand the program's own writes to the
	* poke, and undoing it would then revert the instruction too.
	*/
	beginPoke() {
		if (this.runtime.isWaiting()) throw new Error("Cannot begin a poke while an instruction is waiting");
		if (this.isPokeOpen()) throw new Error("A poke is already open: end it before beginning another");
		if (this.executing) throw new Error("Cannot begin a poke while an instruction is executing");
		this.history.beginPoke();
		this.pokeOpen = true;
	}
	/**
	* Closes the open Poke and records it, returning whether anything was
	* recorded: a transaction that changed no value - because it wrote
	* nothing, or wrote the value that was already there - records nothing and
	* answers false, so the caller never shows an Undo step that reverts
	* nothing.
	*
	* Nothing here resumes the machine: the poke changed state, not why the
	* program stopped, and the next step resumes a paused machine itself.
	*
	* A poke takes one slot of the history, exactly as an instruction does, so
	* with `initialize(0)` it applies and answers true while the zero-capacity
	* history keeps it no more than it keeps an instruction.
	*
	* Throws when no poke is open.
	*/
	endPoke() {
		if (!this.pokeOpen) throw new Error("No poke is open: begin one before ending it");
		this.pokeOpen = false;
		return this.history.endPoke();
	}
	/** True between `beginPoke()` and `endPoke()`. */
	isPokeOpen() {
		return this.pokeOpen;
	}
	async step() {
		this.assertNoOpenPoke("step");
		const wasExecuting = this.executing;
		this.executing = true;
		try {
			if (await this.endedAfterInput()) return { terminated: true };
			this.prepareOneInstructionRun();
			this.runtime.step();
		} finally {
			this.executing = wasExecuting;
		}
		return { terminated: this.hasTerminated() };
	}
	getStatus() {
		if (this.runtime.state === "NOT_READY") return 3;
		if (this.runtime.state === "PROGRAM_WAIT_PAUSE") return 4;
		if (this.runtime.state === "PROGRAM_READLINE_PAUSE") return 2;
		if (this.runtime.state === "PROGRAM_STOPPED") return 0;
		return 1;
	}
	/**
	* Inside an open Poke the bytes this overwrites are journaled first, so
	* the transaction can put them back; outside one the write goes straight
	* into the machine and records nothing, as it always has.
	*/
	writeMemoryBytes(address, data) {
		if (this.pokeOpen && data.length) this.runtime.readMemoryBytes(address, BigInt(data.length));
		this.runtime.writeMemoryBytes(address, data);
	}
	readMemoryBytes(address, length) {
		return this.runtime.readMemoryBytes(address, length);
	}
	getNextInstruction() {
		if (this.runtime.state === "PROGRAM_LOADED") this.runtime.pauseAtEntry();
		return this.getInstructionAt(this.getPc());
	}
	getUndoHistory(max) {
		return this.getUndoHistoryRange(0, max);
	}
	/** Whether every entry in a history window is reversible, without decoding its rows. */
	canUndoHistoryRange(skip, count) {
		return this.history.canUndoRange(skip, count);
	}
	/** The requested window, newest first, without decoding the skipped entries. */
	getUndoHistoryRange(skip, max) {
		const start = Math.max(0, Math.floor(skip));
		const count = Math.max(0, Math.floor(max));
		if (!Number.isFinite(start) || Number.isNaN(count) || count === 0) return [];
		return this.history.range(start, count);
	}
	getPc() {
		return this.runtime.getPc();
	}
	getSp() {
		return this.runtime.getSp();
	}
	getFlags() {
		const flags = this.runtime.getFlags();
		const previous = this.history.previousFlags();
		const previousFlags = previous === void 0 ? flags : BigInt(previous);
		return X86_FLAGS.map((flag) => ({
			name: flag.name,
			value: (flags & BigInt(flag.mask)) > 0n ? 1 : 0,
			prev: (previousFlags & BigInt(flag.mask)) > 0n ? 1 : 0
		}));
	}
	getCallStack() {
		return this.history.callStack();
	}
	/**
	* The instruction at a run-time address, as the disassembler's NASM text: a one-byte `db` for
	* bytes that are no instruction, and null where nothing is mapped or the instruction runs
	* into unmapped memory.
	*/
	getInstructionAt(address) {
		const instruction = this.runtime.getInstructionAt(address);
		if (!instruction) return null;
		const location = this.runtime.getSourceLocationForAddress(instruction.address);
		return {
			address: instruction.address,
			lineNumber: location?.line ?? -1,
			file: location?.path,
			size: instruction.size,
			bytes: this.runtime.readMemoryBytes(instruction.address, BigInt(instruction.size)),
			code: instruction.code
		};
	}
	/** Every instruction address represented in the linked program's DWARF source map. */
	getCompiledInstructions() {
		if (this.runtime.state === "PROGRAM_LOADED") this.runtime.pauseAtEntry();
		return this.runtime.getSourceMappedAddresses().flatMap((address) => {
			const instruction = this.getInstructionAt(address);
			return instruction ? [instruction] : [];
		});
	}
	getRegisterValues() {
		return X86_REGISTER_NAMES.map((register) => this.getRegisterValue(register));
	}
	getRegisterValuesRecord() {
		return Object.fromEntries(X86_REGISTER_NAMES.map((register) => [register, this.getRegisterValue(register)]));
	}
	getRegisterValue(register, size = 8) {
		return maskRegisterValue(this.runtime.getRegister(register), size);
	}
	setRegisterValue(register, value, size = 8) {
		const current = this.runtime.getRegister(register);
		const masked = maskRegisterValue(value, size);
		const preserved = size === 8 ? masked : current & ~maskForSize(size) | masked;
		this.runtime.setRegister(register, preserved);
	}
	/**
	* The SSE and x87 register files: `xmm0..xmm15` and `mxcsr`, and the x87
	* stack in logical order with its control, status and tag words. Read as
	* one block through a single bridge call. `X86_SSE_REGISTERS` and
	* `X86_X87_REGISTERS` name the values in order.
	*/
	getFpuState() {
		return decodeFpuState(this.runtime.getFpuStateRaw());
	}
	/**
	* Presets the SSE and x87 register files. The write goes straight into the
	* machine, like `setRegisterValue`, so it never becomes an undo entry; the
	* x87 op, instruction and data pointers are left as the machine had them.
	*
	* Like the other setters it does NOT resume the machine: presetting a
	* register on a terminated or paused program must not erase why it
	* stopped. The next step resumes a paused machine on its own.
	*
	* A preset made before the FIRST step does not survive it: the first step
	* starts the program, which builds the machine afresh, so the values are
	* wiped. This is exactly how `setRegisterValue` behaves; a caller that
	* wants to preset state must step once first.
	*/
	setFpuState(state) {
		this.runtime.setFpuStateRaw(encodeFpuState(state, this.runtime.getFpuStateRaw()));
	}
	hasTerminated() {
		return this.runtime.state === "PROGRAM_STOPPED";
	}
	/**
	* Runs until the program stops for input, hits one of `breakpoints`, runs
	* `limit` instructions or ends.
	*
	* `options.skipBreakpointAtPc` says what a breakpoint on the instruction
	* the program counter is *already* on does, and only that one. It defaults
	* to `true`, which runs it anyway: without that, a run resumed from a
	* breakpoint stops on the same breakpoint again having executed nothing,
	* and the program never moves. A caller that resumes mid-program some
	* other way - after feeding the program its input, or after its own budget
	* ran out - passes `false`, because the instruction it is about to run has
	* not run yet.
	*/
	async run(limit, breakpoints = [], options = {}) {
		this.assertNoOpenPoke("run");
		this.validateRunLimit(limit);
		const breakpointAddresses = this.resolveBreakpointAddresses(breakpoints);
		const wasExecuting = this.executing;
		this.executing = true;
		try {
			if (await this.endedAfterInput()) return this.getStatus();
			return await this.runNativeSlices(limit, breakpointAddresses, options);
		} finally {
			this.executing = wasExecuting;
		}
	}
	assertNoOpenPoke(what) {
		if (this.runtime.state === "PROGRAM_WAIT_PAUSE") throw new Error(`Cannot ${what} while an instruction is waiting`);
		if (this.isPokeOpen()) throw new Error(`Cannot ${what} while a poke is open: end it first`);
	}
	validateRunLimit(limit) {
		if (limit === void 0) return;
		if (!Number.isSafeInteger(limit) || limit < 0) throw new Error(`Invalid run instruction limit: ${limit}`);
	}
	resolveBreakpointAddresses(breakpoints) {
		const addresses = /* @__PURE__ */ new Map();
		for (const breakpoint of breakpoints) {
			if (typeof breakpoint === "object" && "address" in breakpoint) {
				if (typeof breakpoint.address !== "bigint" || breakpoint.address < 0n || breakpoint.address > 18446744073709551615n) throw new Error("Invalid breakpoint address");
				addresses.set(breakpoint.address.toString(), breakpoint.address);
				continue;
			}
			const lineIndex = typeof breakpoint === "number" ? breakpoint : breakpoint.line;
			if (!Number.isSafeInteger(lineIndex) || lineIndex < 0) throw new Error(`Invalid breakpoint line index: ${lineIndex}`);
			const resolved = typeof breakpoint === "number" ? this.runtime.getAddressesForSourceLine(lineIndex) : this.runtime.getAddressesForSourceLocation(breakpoint);
			for (const address of resolved) addresses.set(address.toString(), address);
		}
		return [...addresses.values()];
	}
	isTracingEnabled() {
		return this.undoSize > 0;
	}
	clearExecutionTrace() {
		this.history.clear();
		this.pokeOpen = false;
		this.resumedByInput = false;
	}
	/**
	* Whether the program ended after input resumed it and before this call:
	* an end the caller reports, not a reason to start the program over. A
	* loop the input resumed that is still going on, preempted, is waited for
	* first, so two loops never drive the machine at once.
	*/
	async endedAfterInput() {
		if (!this.resumedByInput) return false;
		this.resumedByInput = false;
		await this.runtime.settle();
		return this.hasTerminated();
	}
	async runNativeSlices(limit, breakpoints, options) {
		this.prepareOneInstructionRun();
		const generation = this.executionGeneration;
		const hasLimit = limit !== void 0 && limit > 0;
		let executed = 0;
		let skipAtPc = options.skipBreakpointAtPc ?? true;
		while (this.runtime.state === "PROGRAM_RUNNING") {
			const budget = hasLimit ? Math.min(5e4, limit - executed) : 5e4;
			executed += this.runtime.runSlice(budget, breakpoints, skipAtPc);
			skipAtPc = false;
			if (this.runtime.state !== "PROGRAM_PAUSED" || this.stopReason?.kind !== "limit") break;
			if (hasLimit && executed >= limit) {
				this.runtime.pauseForLimit(this.getPc(), BigInt(executed));
				break;
			}
			await deferToHost();
			if (generation !== this.executionGeneration) break;
			this.runtime.resumeAfterStateMutation();
		}
		const stop = this.runtime.stopReason;
		if (stop?.kind === "breakpoint" && stop.executedInstructions !== void 0) this.runtime.stopReason = {
			...stop,
			executedInstructions: BigInt(executed)
		};
		return this.getStatus();
	}
	prepareOneInstructionRun() {
		if (this.runtime.state === "PROGRAM_LOADED" || this.runtime.state === "PROGRAM_STOPPED") {
			this.runtime.starti();
			return;
		}
		if (this.runtime.state === "PROGRAM_PAUSED") this.runtime.resumeAfterStateMutation();
	}
	/**
	* Notes the SSE and x87 registers the step wrote. Most instructions touch
	* none of them, and that case costs one byte comparison: only a block that
	* actually differs is decoded and diffed register by register.
	*
	* The block carries three fields `X86FpuState` does not name - the last
	* x87 opcode and the instruction and data pointers - so a step that moves
	* only those decodes both blocks and then names no register. Undo stays
	* exact either way, because it restores the whole block rather than
	* replaying the mutations.
	*/
	recordFpuMutations(fpuBefore, fpuAfter, mutations, writes) {
		if (fpuStateBlocksEqual(fpuBefore, fpuAfter)) return;
		const stateBefore = decodeFpuState(fpuBefore);
		const stateAfter = decodeFpuState(fpuAfter);
		for (let index = 0; index < stateBefore.xmm.length; index += 1) {
			if (stateBefore.xmm[index] === stateAfter.xmm[index]) continue;
			mutations.push({
				type: "WriteRegister",
				value: {
					register: X86_SSE_REGISTERS[index],
					old: stateBefore.xmm[index],
					new: stateAfter.xmm[index],
					size: 16
				}
			});
			writes?.push({
				type: "register",
				name: X86_SSE_REGISTERS[index],
				old: stateBefore.xmm[index],
				new: stateAfter.xmm[index]
			});
		}
		if (stateBefore.mxcsr !== stateAfter.mxcsr) {
			mutations.push({
				type: "WriteRegister",
				value: {
					register: "mxcsr",
					old: BigInt(stateBefore.mxcsr),
					new: BigInt(stateAfter.mxcsr),
					size: 4
				}
			});
			writes?.push({
				type: "register",
				name: "mxcsr",
				old: BigInt(stateBefore.mxcsr),
				new: BigInt(stateAfter.mxcsr)
			});
		}
		const stBitsBefore = readLogicalStBits(fpuBefore);
		const stBitsAfter = readLogicalStBits(fpuAfter);
		for (let index = 0; index < stBitsBefore.length; index += 1) {
			if (stBitsBefore[index] === stBitsAfter[index]) continue;
			mutations.push({
				type: "WriteRegister",
				value: {
					register: X86_X87_REGISTERS[index],
					old: stBitsBefore[index],
					new: stBitsAfter[index],
					size: 8
				}
			});
			writes?.push({
				type: "register",
				name: X86_X87_REGISTERS[index],
				old: stBitsBefore[index],
				new: stBitsAfter[index]
			});
		}
		for (const word of [
			"fctrl",
			"fstat",
			"ftag"
		]) {
			if (stateBefore[word] === stateAfter[word]) continue;
			mutations.push({
				type: "WriteRegister",
				value: {
					register: word,
					old: BigInt(stateBefore[word]),
					new: BigInt(stateAfter[word]),
					size: 2
				}
			});
			writes?.push({
				type: "register",
				name: word,
				old: BigInt(stateBefore[word]),
				new: BigInt(stateAfter[word])
			});
		}
	}
	emit(eventName, event) {
		for (const handler of this.eventHandlers[eventName]) observeCallbackResult(handler(event));
	}
};
async function createX86Emulator(options = {}) {
	return X86Emulator.create(options);
}
//#endregion
export { BaseEmulator, BlinkRuntime, BlinkState, DEFAULT_ASSEMBLER_ID, END_OF_INPUT, EmulatorStatus, RegisterSize, X86Emulator, X86EnvironmentError, X86_FPU_STATE_CW_OFFSET, X86_FPU_STATE_DP_OFFSET, X86_FPU_STATE_IP_OFFSET, X86_FPU_STATE_MXCSR_OFFSET, X86_FPU_STATE_OP_OFFSET, X86_FPU_STATE_SIZE, X86_FPU_STATE_ST_OFFSET, X86_FPU_STATE_SW_OFFSET, X86_FPU_STATE_TW_OFFSET, X86_FPU_STATE_XMM_OFFSET, X86_PROJECT_ROOT, X86_REGISTER_NAMES, X86_SSE_REGISTERS, X86_WORKING_DIRECTORY, X86_X87_REGISTERS, assembleInstruction, assemblers, createX86Emulator, decodeFpuState, defaultResourceUrl, emptyFpuStateBlock, encodeFpuState, fasmDiagnostics, fpuStateBlocksEqual, gnuDiagnostics, isNodeRuntime, isShadowAddress, ldDiagnostics, locateDiagnosticColumn, locateDiagnosticSpan, nasmDiagnostics, observeCallbackResult, readLogicalStBits, readLogicalStTags, readResourceBytes, selectX86Source, stageX86Project, toResourceUrl, validateX86Project, x86ProjectSourcePath, x86ProjectText };

//# sourceMappingURL=index.mjs.map