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
	return loadWasmModule(false, null, "AGFzbQEAAAABrAVaYAR/fn5+AGABfwF/YAN/f38Bf2ADf35+AX5gAX8AYAJ/fwBgAn9/AX9gAABgAAF/YAN/f38AYAR/f39/AX9gA39+fgF/YAJ/fgF/YAJ/fgBgBn9/f39/fwF/YAJ+fwF+YAR/f39/AGAFf39/f38Bf2AAAX5gA39+fwBgBX9/f39/AGADf35/AX9gBH9/f34Bf2AGf39/f39/AGABfwF+YAN/fn8BfmABfAF8YAV/f39+fwF/YAJ/fgF+YAJ+fwF/YAN+f34AYAR/fn5/AGAEf35+fwF/YAR/fn9/AX9gBH9/fn8BfmAEf39+fgBgCH9/f39/f39/AGABfwF8YAl/f39/f39/f38Bf2AGf39/f39+AX9gAX4Bf2ADf39+AX9gAn5/AGAHf39/f39/fwF/YAR/fn9/AGAFf39/f34Bf2ADf39+AX5gBH9+f34Bf2ADf35+AGAFf39+f38Bf2AFf39+fn8Bf2AHf39+f39+fgF/YAN8fH8BfGABfAF/YAJ8fwF8YAV/f39/fwF8YAV/f39+fgBgAAF8YAd/f39/fn9/AX9gAn9/AX5gBH9+fn4BfmADf39/AX5gBn9+fn5+fwF/YAh/f39/fn9+fwF+YAJ/fABgBH9+fn4Bf2AFf35/fn8Bf2AEf39+fgF/YAZ/fn9/f38Bf2AFf35/f38Bf2AEfn9/fwBgBX9+f35+AX9gAn5+AX9gBX9+fn9+AX9gB39+fn5/fn8BfmAHf35+f39/fwBgBn9+fn5/fwBgA39/fgBgBX9/fn9+AX5gBn9/fn9+fwF+YAV/f35+fgF/YAd/f35+fn9/AX9gBX9+fn9/AGAHf35/fn9/fwF/YAJ+fgBgAnx8AXxgAnx/AX9gB39/f39/f38AYAd/fH9/f39/AX9gBn9+fn5+fwACkhVpA2VudhlfZW1iaW5kX3JlZ2lzdGVyX2Z1bmN0aW9uACQDZW52EV9lbXZhbF9uZXdfb2JqZWN0AAgDZW52El9lbXZhbF9uZXdfY3N0cmluZwABA2VudhNfZW12YWxfc2V0X3Byb3BlcnR5AAkDZW52DV9lbXZhbF9kZWNyZWYABANlbnYRX2VtdmFsX2dldF9nbG9iYWwAAQNlbnYVX2VtdmFsX2NyZWF0ZV9pbnZva2VyAAIDZW52DV9lbXZhbF9pbnZva2UANwNlbnYWX2VtdmFsX3J1bl9kZXN0cnVjdG9ycwAEA2VudhNfZW12YWxfZ2V0X3Byb3BlcnR5AAYDZW52EF9lbXZhbF9uZXdfYXJyYXkACANlbnYNX2VtdmFsX2luY3JlZgAEA2VudhVfZW1iaW5kX3JlZ2lzdGVyX3ZvaWQABQNlbnYVX2VtYmluZF9yZWdpc3Rlcl9ib29sABADZW52GF9lbWJpbmRfcmVnaXN0ZXJfaW50ZWdlcgAUA2VudhdfZW1iaW5kX3JlZ2lzdGVyX2JpZ2ludAA4A2VudhZfZW1iaW5kX3JlZ2lzdGVyX2Zsb2F0AAkDZW52G19lbWJpbmRfcmVnaXN0ZXJfc3RkX3N0cmluZwAFA2VudhxfZW1iaW5kX3JlZ2lzdGVyX3N0ZF93c3RyaW5nAAkDZW52Fl9lbWJpbmRfcmVnaXN0ZXJfZW12YWwABANlbnYcX2VtYmluZF9yZWdpc3Rlcl9tZW1vcnlfdmlldwAJA2VudhBIb3N0TWlsbGlzZWNvbmRzACUDZW52BGV4aXQABANlbnYLSG9zdE5ldENhbGwAJgNlbnYSZW1zY3JpcHRlbl9nZXRfbm93ADkDZW52DUhvc3RTcGF3bkNhbGwAJgNlbnYKSG9zdFJhbmRvbQAGA2VudhBlbXNjcmlwdGVuX3NsZWVwAAQDZW52FU5leHRCcm93c2VyRGVzY3JpcHRvcgAIA2VudhpOb3RpZnlVbmltcGxlbWVudGVkU3lzY2FsbAAEA2VudhNJc1Byb2plY3REZXNjcmlwdG9yAAEDZW52FEhvc3RQcm9qZWN0RmNudGxMb2NrAAIDZW52EEhvc3RQcm9qZWN0RmxvY2sAAgNlbnYRTm90aWZ5SG9zdFRlcm1pb3MAFwNlbnYRTm90aWZ5SG9zdFdpbnNpemUABQNlbnYSTm90aWZ5SG9zdFVuaXhTb2NrACQWd2FzaV9zbmFwc2hvdF9wcmV2aWV3MQlwcm9jX2V4aXQABANlbnYJX2Fib3J0X2pzAAcDZW52D19fc3lzY2FsbF9jaGRpcgABFndhc2lfc25hcHNob3RfcHJldmlldzEOY2xvY2tfdGltZV9nZXQAFRZ3YXNpX3NuYXBzaG90X3ByZXZpZXcxCGZkX2Nsb3NlAAEDZW52DV9fc3lzY2FsbF9kdXAAAQNlbnYOX19zeXNjYWxsX2R1cDMAAgNlbnYTX19zeXNjYWxsX2ZhY2Nlc3NhdAAKA2VudhBfX3N5c2NhbGxfZmNoZGlyAAEDZW52EF9fc3lzY2FsbF9mY2htb2QABgNlbnYPX19zeXNjYWxsX2NobW9kAAYDZW52E19fc3lzY2FsbF9mY2htb2RhdDIACgNlbnYQX19zeXNjYWxsX29wZW5hdAAKA2VudhJfX3N5c2NhbGxfZmNob3duMzIAAgNlbnYSX19zeXNjYWxsX2ZjaG93bmF0ABEDZW52EV9fc3lzY2FsbF9mY250bDY0AAIDZW52E19fc3lzY2FsbF9mZGF0YXN5bmMAAQNlbnYRX19zeXNjYWxsX2ZzdGF0NjQABgNlbnYQX19zeXNjYWxsX3N0YXQ2NAAGA2VudhRfX3N5c2NhbGxfbmV3ZnN0YXRhdAAKA2VudhFfX3N5c2NhbGxfbHN0YXQ2NAAGFndhc2lfc25hcHNob3RfcHJldmlldzEHZmRfc3luYwABA2VudhVfX3N5c2NhbGxfZnRydW5jYXRlNjQADANlbnYQX19zeXNjYWxsX2dldGN3ZAAGA2VudhNfX3N5c2NhbGxfZ2V0ZWdpZDMyAAgDZW52E19fc3lzY2FsbF9nZXRldWlkMzIACANlbnYSX19zeXNjYWxsX2dldGdpZDMyAAgDZW52El9fc3lzY2FsbF9nZXR1aWQzMgAIA2Vudg9fX3N5c2NhbGxfaW9jdGwAAgNlbnYQX19zeXNjYWxsX2xpbmthdAARFndhc2lfc25hcHNob3RfcHJldmlldzEHZmRfc2VlawAhA2VudhFfX3N5c2NhbGxfbWtkaXJhdAACA2VudglfdHpzZXRfanMAEANlbnYNX2xvY2FsdGltZV9qcwAdA2VudgpfbXVubWFwX2pzACcDZW52CV9tc3luY19qcwAnA2VudghfbW1hcF9qcwA6A2VudhpfX3N5c2NhbGxfcG9sbF9ub25ibG9ja2luZwAGA2Vudg5fX3N5c2NhbGxfcG9sbAACFndhc2lfc25hcHNob3RfcHJldmlldzEIZmRfcHJlYWQAGxZ3YXNpX3NuYXBzaG90X3ByZXZpZXcxCWZkX3B3cml0ZQAbA2VudiNfZW1zY3JpcHRlbl9ydW50aW1lX2tlZXBhbGl2ZV9jbGVhcgAHA2VudhFfX2NhbGxfc2lnaGFuZGxlcgAFFndhc2lfc25hcHNob3RfcHJldmlldzEHZmRfcmVhZAAKA2VudhRfX3N5c2NhbGxfZ2V0ZGVudHM2NAACA2VudhRfX3N5c2NhbGxfcmVhZGxpbmthdAAKA2VudhJfX3N5c2NhbGxfcmVuYW1lYXQACgNlbnYSX19zeXNjYWxsX3N0YXRmczY0AAIDZW52E19fc3lzY2FsbF9mc3RhdGZzNjQAAhZ3YXNpX3NuYXBzaG90X3ByZXZpZXcxCGZkX3dyaXRlAAoDZW52E19fc3lzY2FsbF9zeW1saW5rYXQAAgNlbnYXZW1zY3JpcHRlbl9nZXRfaGVhcF9tYXgACANlbnYPX19zeXNjYWxsX3VtYXNrAAEDZW52El9fc3lzY2FsbF91bmxpbmthdAACA2VudhNfX3N5c2NhbGxfdXRpbWVuc2F0AAoWd2FzaV9zbmFwc2hvdF9wcmV2aWV3MQ1mZF9mZHN0YXRfZ2V0AAYDZW52FmVtc2NyaXB0ZW5fcmVzaXplX2hlYXAAAQNlbnYRX19zeXNjYWxsX2FjY2VwdDQADgNlbnYOX19zeXNjYWxsX2JpbmQADgNlbnYRX19zeXNjYWxsX2Nvbm5lY3QADgNlbnYVX19zeXNjYWxsX2dldHBlZXJuYW1lAA4DZW52FV9fc3lzY2FsbF9nZXRzb2NrbmFtZQAOA2VudhRfX3N5c2NhbGxfZ2V0c29ja29wdAAOA2VudhBfX3N5c2NhbGxfbGlzdGVuAA4DZW52EV9fc3lzY2FsbF9yZWN2bXNnAA4DZW52EV9fc3lzY2FsbF9zZW5kbXNnAA4DZW52FF9fc3lzY2FsbF9zZXRzb2Nrb3B0AA4DZW52El9fc3lzY2FsbF9zaHV0ZG93bgAOA2VudhBfX3N5c2NhbGxfc29ja2V0AA4DwgjACAcSEgQHBwkEBwQHBwQHBwcHBQcHBxgMEhISEggICAEEEgcHBQEdHQgICAgoBgEHBzsYKQwFBAQBBAQGARUTFRMTKgQEBAwNEAkCBgQEGAUEBAkGAQIGBgEHBAkJBgUJCQkJCQkJBwUHBAQYHDwDHBwEKAcJDQ0PHh4eDx4PBgEFBwcHCAQHAQgSAQQEFwgICAEICAYBBgUFBT0CAgcEAQUGBQ0ECQcICBISBAgBAQQJCAQICAgICAgICAgICAgICAgIAQEBAQYGBQQbAQICAgYCAgoGBAENHAwNAQQEAQICAQQEBwYFAgoQCgICEQIRAgECAgIHCAEEBgYFAQICAgQKAgkKAQU+BgEKFCsCBQUFDQYCAQcOPxEiCRQQAAADAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwAAAAAAAAAAAAAALAAAAEAlAAANDQQNDRMEDQQAAAAAHwAAAAAfAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADw8PDwAPDw8PAAAAAC0TEyxBDBMVLgQcDAwMIEIjQy8vBCFEIUVGBkcVDBUMDAwEFQEBAQsFBBhISQxKS0wNCwMLICMDCwsLCwsLCyALCwsLCwsLCwsLCwsLCwsATQsGBAEJAgUJBQAAAAAfAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAUAAAAAAAAABQAFAAUABQAFAAUABQAFAAUABQAFAAUABQAFAAUABQAFAAUABQAFAAUABQAFAAUAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMAAZAAAAAAAAAAAAAAcAEwAAAAAAAAAxGxsCFhYVBAQyMQICBgYGAQYFBQApTk9QMiIiBjMGIyACUQoGBQlSAVMZBjMZBAcIDBIGAQICAgICBgYCAQICAgQFBAQEDQQAAAAGCQkBAQQEBQIKBgIrAhEKChEKAQICAjBUExYWAgICAQQCAQEBAQAAAAMDAwMAAAABAQEBAQEBAQEBAQEBARYAAAAAAQEBAQEGBgEBBgECAgUFBQUBAQQHGgEBBgYBBAEBVVY0GgEGGho1CgICEQIGCgwBAgE1AgIQERoZAgICCQYtBgIKAQIKBQQCFhYFFhAUBVcFAQkCBAQKNgUBBgIaCgUBAhkZBgYGBQEBAQIGAQYGAQYuBgIBATQGAgECCjYRCQEJHRRYBQoCAQEGAgIBBAYGBgYCBQEFAB9ZAQYGBQQFBgkEAQEEBQkHBwcHBAQCAgIJEBAQFBQXFwEBBAECEQICEQQBCAcBBAUBcACrBAUHAQGFAoCAAg0FAgAEAAQGEgN/AUGw0BMLfwFBAAt/AUEACweoDkUGbWVtb3J5AgARX193YXNtX2NhbGxfY3RvcnMAaQ1fX2dldFR5cGVOYW1lAJYBIGJsaW5rZW5saWJfaW5zdHJ1Y3Rpb25zX2V4ZWN1dGVkAGodYmxpbmtlbmxpYl9hY3RpdmVfaW5zdHJ1Y3Rpb24AaxlibGlua2VubGliX3NldF9ob3N0X2Vycm9yAGwcYmxpbmtlbmxpYl9hYmFuZG9uX2V4ZWN1dGlvbgBtHmJsaW5rZW5saWJfcmVjb3Zlcl9uYXRpdmVfZXhpdABuGV9faW5kaXJlY3RfZnVuY3Rpb25fdGFibGUBABpibGlua2VubGliX2NsZWFyX2V4ZWN1dGlvbgB0E2JsaW5rZW5saWJfcnVuX2Zhc3QAdg5ibGlua2VubGliX3J1bgB3EWJsaW5rZW5saWJfc3RhcnRpAHgQYmxpbmtlbmxpYl9zdGFydAB3EGJsaW5rZW5saWJfc3RlcGkAeRRibGlua2VubGliX3J1bl9zbGljZQB6E2JsaW5rZW5saWJfY29udGludWUAexlibGlua2VubGliX3ByZWVtcHRfcmVzdW1lAHwZYmxpbmtlbmxpYl9mYWtldHR5X3Jlc3VtZQB9EWJsaW5rZW5saWJfZ2V0X3BjAIABEmJsaW5rZW5saWJfZ2V0X2JyawCBARhibGlua2VubGliX2dldF9icmtfc3RhcnQAggEYYmxpbmtlbmxpYl9nZXRfc3RhY2tfdG9wAIMBFGJsaW5rZW5saWJfZ2V0X2ZsYWdzAIQBIGJsaW5rZW5saWJfZ2V0X3JlZ2lzdGVyX3NuYXBzaG90AIUBG2JsaW5rZW5saWJfZ2V0X2ZwdV9zbmFwc2hvdACGARdibGlua2VubGliX2dldF9jbHN0cnVjdACQARpibGlua2VubGliX2dldF9hcmdjX3N0cmluZwCRARpibGlua2VubGliX2dldF9hcmd2X3N0cmluZwCSAR5ibGlua2VubGliX2dldF9wcm9nbmFtZV9zdHJpbmcAkwEWYmxpbmtlbmxpYl9zcHlfYWRkcmVzcwCUARBfX21haW5fYXJnY19hcmd2AJUBI2JsaW5rZW5saWJfdW5peHNvY2tfdW5yZWdpc3Rlcl9ob3N0AMAHHmJsaW5rZW5saWJfdW5peHNvY2tfaG9zdF9jbG9zZQDCBxRibGlua2VubGliX21lbWZkX3B0cgDEBxVibGlua2VubGliX21lbWZkX3NpemUAxQchYmxpbmtlbmxpYl91bml4c29ja19yZWdpc3Rlcl9ob3N0AL8HHWJsaW5rZW5saWJfdW5peHNvY2tfaG9zdF9zZW5kAMEHIGJsaW5rZW5saWJfdW5peHNvY2tfaG9zdF9jb25uZWN0AMMHBm1hbGxvYwDvCCRibGlua2VubGliX2hpc3RvcnlfbWFya19pcnJldmVyc2libGUA6gEEZnJlZQDwCBpibGlua2VubGliX2hpc3RvcnlfdmVyc2lvbgDsARtibGlua2VubGliX2hpc3RvcnlfY2FwYWNpdHkA7QEYYmxpbmtlbmxpYl9oaXN0b3J5X2NsZWFyAO4BGWJsaW5rZW5saWJfaGlzdG9yeV9idWRnZXQA7wEYYmxpbmtlbmxpYl9oaXN0b3J5X2NvdW50APABG2JsaW5rZW5saWJfaGlzdG9yeV9yZWNvcmRlZADxARhibGlua2VubGliX2hpc3RvcnlfZW50cnkA8gEbYmxpbmtlbmxpYl9oaXN0b3J5X2Nhbl91bmRvAPYBF2JsaW5rZW5saWJfaGlzdG9yeV91bmRvAPcBHmJsaW5rZW5saWJfaGlzdG9yeV9zdGFja19kZXB0aAD4ARhibGlua2VubGliX2hpc3RvcnlfZnJhbWUA+QEdYmxpbmtlbmxpYl9oaXN0b3J5X2JlZ2luX3Bva2UA+gEbYmxpbmtlbmxpYl9oaXN0b3J5X2VuZF9wb2tlAPsBFmJsaW5rZW5saWJfd2FpdF9jYW5jZWwAjgIXYmxpbmtlbmxpYl93YWl0X3BlbmRpbmcAjwIVYmxpbmtlbmxpYl93YWl0X2lucHV0AJACGGJsaW5rZW5saWJfd2FpdF9kZWFkbGluZQCRAhlibGlua2VubGliX3RpbWVyX2RlYWRsaW5lAJICFWJsaW5rZW5saWJfd2FpdF9jbG9jawCUAhxibGlua2VubGliX3Rlcm1pbmFsX2RlYWRsaW5lAIcHBWh0b25zAKgJG2Vtc2NyaXB0ZW5fYnVpbHRpbl9tZW1hbGlnbgDzCAVudG9ocwCoCQZfX3RyYXAApwkZX2Vtc2NyaXB0ZW5fc3RhY2tfcmVzdG9yZQCkCRdfZW1zY3JpcHRlbl9zdGFja19hbGxvYwClCRxlbXNjcmlwdGVuX3N0YWNrX2dldF9jdXJyZW50AKYJCdgIAQBBAQuqBHKXAZkBmgGbAZwBnQGeAZ0BnwGgAaEBogGjAaQBpQGmAacBqAGpAaoBqwGsAa0BrgGvAbABsQGyAbMBtAG1AbYBiQG3AbgBuQGKAYsBugGMAbsBvAGdAcAHvQG+Ab8BwgfAAcQHxQecCZgB6AH8Af4BtAK1ArYCtwK4ArkCuAK4AsYCxwLHAsgCuAK5ArgCuALZAtoC2wLcArgCuQK4ArgC5ALlAuYC5wK4ArkCuAK4Av0ChwOIA4kDigOLA4wDjQOOA48DkAORA5IDkwOUA5UDlgOXA5gDmQOaA5sDnAOdA54DnwOgA6EDogPJB8oHywfMB6MDpAOlA6YDpwOoA6kDqgOrA6wDrQOuA68DsAOxA7IDswO0A7UDtgO3A7gDuQO6A7sDvAO9A74DvwPAA8EDwgPDA8QDxQPGA8cDyAPJA8oDkQaFA+AF4QWuBuIFhgOvBZ0HxQTGBMcEyATKBMsEzATNBMsDzAP6A/sD/AP9A/4DvwbBBv8DgATXA9IG0gaBBIIEgwTYA4QE4QfiB4UEhgSHBIgEiQTKBooEiwSMBI0E3AOOBI8EkASRBJIEkwSUBJUE0wbMBs4GlgTUBs8G0AbRBpcEmASZBJoEyAbHBpsExQbGBpwEnQSeBJ8EoAShBKIEowTdA6QEpQSmBKcEqATCBqkEqgSeB6sErAStBK4ErwSwBLEEsgSzBOkDtAShBbUE6Qa2BLYEtQavBrcGuAaTBpQGuQa6BrcErgbvA7YG8QPyA50Gnwe4BLkEugSZBpoGmwacBqUGpganBqgGngagBvMD9AOfBqIGoQajBrEFsgWzBbQF4wXlBbUFtgW3BbgFuQW6BbsFvAWwBrEGlwasBa0FrgXnBekFvQW7BKkGqgazBrQGvAS9BL4E9gP3A78EwATVA/gD+QPBBMIEwwTEBMkEzgTPBN8H4AekBq0GlgaVBpgG0ATRBKsGvgW/BcAFwQXrBbsGvAbCBcMF7QXvBcQF8QXzBfUF9wXFBcYF+QXHBfsF9QOyBsgF/QXJBf8FygWBBssFgwasBswFzQXOBc8F0AXRBb0GhQaHBtIF0wWJBosG1AXVBdYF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ayIBJAAgAkEQaigCBCEIAkBB6OQLLQAAQQFxBEBB5OQLKAIAIQQMAQtBAkGwlwFBAxAGIQRB6OQLQQE6AABB5OQLIAQ2AgALIAEgAygCADYCGCABQQA2AgQgASAEQQBBACABQQRqIAFBGGoQB/wDIgQ2AhAgASgCBCIDBEAGQCADEAgZIAEkABCNCQALCwZAAkBB4OQLLQAAQQFxBEBB3OQLKAIAIQMMAQtBAkGolwFBAxAGIQNB4OQLQQE6AABB3OQLIAM2AgALIAEgBSkDADcDGCABQQA2AhQgASADQQBBACABQRRqIAFBGGoQB/wDIgM2AgggASgCFCIFBEAGQCAFEAgZIAEkABCNCQALCwZAIAggBCADEAMZIAEkACABQQRqEMIBCQALGSABJAAgAUEMahDCAQkACyADQQlPBEAGQCADEAQZIAEkABCNCQALCyAEQQlPBEAGQCAEEAQZIAEkABCNCQALCyABQSBqJAAgAigCDEEBaiEBDAALABkgAiQAIAJBEGoQwgEJAAsAGSACJAAgABDCAQkACwALIAFBCU8EQAZAIAEQBBkgAiQAEI0JAAsLIAIoAhQiAUEJTwRABkAgARAEGSACJAAQjQkACwsgAkEgaiQAC4sBAQJ/IwBBEGsiASQAIAAQATYCBAZAIAFBshZBhRdB6ztB4OMLKAIAIgJBAkYbIAJBAUYbNgIIIABBlMAAIAFBCGoQzAEgAUHo4wspAwA3AwggAEGoHCABQQhqEMMBIAFBkJYLKQMANwMIIABBwB0gAUEIahDDARkgASQAIAAQwgEJAAsgAUEQaiQAC9QJAgl/AX4jAEGAAWsiASQAIAAQATYCBAJAAkACQAZAIAEQCjYCNAZAQfDjCy0AACABQThqIgJBAEdxIgUEQCACQajkCykDADcDOCACQaDkCykDADcDMCACQZjkCykDADcDKCACQZDkCykDADcDICACQYjkCykDADcDGCACQYDkCykDADcDECACQfjjCykDADcDCCACQfDjCykDADcDAAJAQYSVCygCACIDRQRAIAJBADYCKAwBCyADQZjkCzUCABDAAiEKQYSVCygCACEDIAIgCqdB///zB3E2AiggA0UNACADQZzkCzUCABDAAqdB///zB3EhBAsgAiAENgIsCyAFRQRAIAFBADoAeCAAQYTCACABQfgAahDHASAAKAIEIQMgAUGbIRACIgI2AnwGQCADIAIgASgCNBADDAUZIAEkACABQfgAahDCAQkACwALIAFBAToAeCAAQYTCACABQfgAahDHASAAQbE7IAFBQGsQwwEgAEH6KSABQcgAahDDASAAQag7IAFB0ABqEMMBIABB8ikgAUHYAGoQwwEgAEGcOyABQeAAahDEASAAQecpIAFB5ABqEMQBIAFBqjJBvC1B6zsgASgCaCICQQJGGyACQQFGGzYCeCAAQfIRIAFB+ABqEMwBIABBqCEgAUHwAGoQxwFBACECA0AgASACNgIsIAEoAmwgAk0EQCAAKAIEIQMgAUGbIRACIgI2AnwGQCADIAIgASgCNBADDAUZIAEkACABQfgAahDCAQkACwALIAFCADcDICABQQA2AhwgAUEANgIYIAFBADYCFCABQQA6ABMgAUEgaiEEIAFBHGohBSABQRhqIQYgAUEUaiEHIAFBE2ohCEEAIQMCQEGElQsoAgAiCUUNAEHw4wstAABBAXFFDQAgCEUNACAHRQ0AIAZFDQAgBUUNACAERQ0AIAJBpOQLKAIATw0AIAQgCSACQRhsaiIDKQPYAzcDACAFIAMoAuADNgIAIAYgCSADKALkA2pB2AZqNgIAIAcgAygC6AM2AgAgCCADLQDsAzoAAEEBIQMLAkAgA0UNACABEAE2AgwGQCABEAo2AgRBACECBkADQAJAIAEgAjYCeCABKAIUIAJNBEAgAUEIakGoHCABQSBqEMMBIAFBCGpBuzkgAUEcahDEASABKAIMIQMgAUHvwAAQAiICNgJ8BkAgAyACIAEoAgQQAwwCGSABJAAgAUH4AGoQwgEJAAsACyABIAFB+ABqIAEoAhggAmoQyAEgASgCeEEBaiECDAELCyACQQlPBEAGQCACEAQZIAEkABCNCQALCyABQQhqQanEACABQRNqEMcBIAFBMGogAUEsaiABQQhqEM0BGSABJAAgARDCAQkACxkgASQAIAFBCGoQwgEJAAsgASgCBCICQQlPBEAGQCACEAQZIAEkABCNCQALCyABKAIMIgJBCUkNAAZAIAIQBBkgASQAEI0JAAsLIAEoAixBAWohAgwACwAZIAEkACABQTBqEMIBCQALABkgASQAIAAQwgEJAAsACyACQQlJDQEGQCACEAQMAhkgASQAEI0JAAsACyACQQlJDQAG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AEEgIAEgAUEga0H/AXFB3wBPGzoA4M0CIANBAmohAwwACwALIABBICADIANBIGtB/wFxQd8ATxs6AIDRAiABQQJqIQEMAAsACwuDAQEBfyMAQRBrIgMkACADIAI2AgQgAyABNgIMBkAgA0EIaiADIAARBgAhAhkgAyQAIAMQwgEgA0EIahDCAQkACyADKAIEIgFBCU8EQAZAIAEQBBkgAyQAEI0JAAsLIAMoAgwiAUEJTwRABkAgARAEGSADJAAQjQkACwsgA0EQaiQAIAIL5AUBBn8jAEEwayICJAAgAkEANgIoIAJCADcDICACQQA2AhggAkIANwMQIAIgACgCBCIANgIMBkAgAEEJTwRABkAgABALGSACJAAgAkEIahDCAQkACwsGQCACQQhqIAJBIGoQzwEZIAIkACACQQhqEMIBCQALIAIoAgwiAEEJTwRABkAgABAEGSACJAAQjQkACwsgAiABKAIEIgA2AgQgAEEJTwRABkAgABALGSACJAAgAhDCAQkACwsGQCACIAJBEGoQzwEZIAIkACACEMIBCQALIAIoAgQiAEEJTwRABkAgABAEGSACJAAQjQkACwsCfyACKAIgIAJBIGogAiwAKyIAQQBIIgEbIQMgAigCJCAAIAEbIQQgAigCECACQRBqIAIsABsiAEEASCIBGyEFIAIoAhQgACABGyEBQQAhAEHI0gJBADoAAAJAAkAgBEUEQEHQ0gpBADYCAAwBCyAEQYCACEsNASADIARqQQFrLQAADQEgBARAQdDSAiADIAT8CgAAC0EAIQMCQANAIANBAnQgAEHQ0gJqIgY2AtDSCiADQQFqIQMgBhDMCCAAakEBaiIAIARPDQEgA0GBCEcNAAtBAAwDCyADQQJ0QQA2AtDSCgsCQCABRQRAQeCSC0EANgIADAELIAFBgCBLDQEgASAFakEBay0AAA0BIAEEQEHg8gogBSAB/AoAAAtBACEDQQAhAANAAkAgA0ECdCAAQeDyCmoiBDYC4JILIANBAWohAyAEEMwIIABqQQFqIgAgAU8NACADQcAARw0BDAMLCyADQQJ0QQA2AuCSCwtBASEHQcjSAkEBOgAACyAHCyEAGSACJAAgAiwAG0EASARAIAIoAhgaIAIoAhAQ8AgLIAIsACtBAEgEQCACKAIoGiACKAIgEPAICwkACyACLAAbQQBIBEAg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AToAAEHk5AsgADYCAAsgAyABKAIANgIYIANBADYCFCADIABBAEEAIANBFGogA0EYahAH/AMiADYCECADKAIUIgEEQAZAIAEQCBkgAyQAEI0JAAsLBkAgBCAAIAIoAgQQAxkgAyQAIANBDGoQwgEJAAsgAEEJTwRABkAgABAEGSADJAAQjQkACwsgA0EgaiQACwkAQfo2ENEBAAvrBwEIfyMAQSBrIgMkACAAKAIEIQUgA0HwNRACIgI2AgwGQCAFIAIQCSEFGSADJAAgA0EIahDCAQkACyADIAU2AhwgAkEJTwRABkAgAhAEGSADJAAQjQkACwsGQCAFIANBGGoQxQEhCRkgAyQAIANBGGoQwgEJAAsgAygCHCICQQlPBEAGQCACEAQZIAMkABCNCQALC0EAIQIDQCADIAI2AhQgAiAJTwRAIANBIGokAA8LIANBGGogACADQRRqEMkBBkAgA0EIaiADKAIcIANBGGoQywEGQAJAIAMoAgggA0EIaiADLAATIgJBAEgiBRshByADKAIMIAIgBRsiAiABKAIIQf////8HcUEBa0EKIAEsAAsiBkEASCIEGyIFIAEoAgQgBiAEGyIEa0sEQCMAQSBrIgYkACAGQRRqIAEgAiAEaiAFayAFahCCCRD/CCABKAIAIAEgASwAC0EASBshCAJAIARFDQAgBEUNACAGKAIUIAggBPwKAAALAkAgAkUNACACRQ0AIAYoAhQgBGogByAC/AoAAAtBACEFAkBBAQ0AIAVFDQAgBigCFCAEaiACaiAEIAhqIAX8CgAACyAGIAIgBGogBWoiBDYCGCAGKAIUIARqQQA6AAAgBiAGKAIcNgIQIAYgBikCFDcDCCABIAZBCGoQgQkgBkEgaiQADAELIAIEQCABKAIAIAEgBkEASBshBiACBEAgBCAGaiAHIAL8CgAACyACIARqIQICQCABLAALQQBIBEAgASACNgIEDAELIAEgAkH/AHE6AAsLIAIgBmpBADoAAAsLGSADJAAgAywAE0EASARAIAMoAhAaIAMoAggQ8AgLCQALGSADJAAgA0EYahDCAQkACyADLAATQQBIBEAgAygCEBogAygCCBDwCAsgAygCHCICQQlPBEAGQCACEAQZIAMkABCNCQALCwJAAkACQCABIgIsAAsiBUEATgRAQQohBCAFQQpGDQEgAiAFQQFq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IARBAToACyAEQf8AOgAIAkACQCACRQ0AIANFDQBBECADKAIAIgEgAUEQTxsiAUUNASACIARBBGogAfwKAAAMAQsgA0UNAgsgA0EQNgIADwsgBEIANwIYIARCADcCECAEQgA3AgggBCABOgAHIAQgBToABiAEQQo7AQQgBEEBOgAbAkACQCACRQ0AIANFDQBBHCADKAIAIgEgAUEcTxsiAUUNASACIARBBGogAfwKAAAMAQsgA0UNAQsgA0EcNgIACwuxBwEFfyMAQeABayIEJAACQAJAQbCKDigCACIFBEADQCAFKAIAIABGDQIgBSgCCCIFDQALCxCZAhpBfyEADAELQX8hACAFKAIEIgZFDQACQCADBEACQCAGKAIIQQJGBH9BEAUgBigCDEEDRg0BQSgLIAZqLQAADQBByLMPQTU2AgAMAwsgBigCICIFQQh2IQAgBigCBEECRgRAIARCADcCpAEgBEEANgKsASAEIAU6AKMBIAQgADoAogEgBEECOwGgASAEQQE6AKcBIARB/wA6AKQBAkACQCABRQ0AIAJFDQBBECACKAIAIgUgBUEQTxsiBUUNASABIARBoAFqIAX8CgAADAELIAJFDQMLIAJBEDYCAAwCCyAEQgA3ArQBIARCADcCrAEgBEIANwKkASAEIAU6AKMBIAQgADoAogEgBEEKOwGgASAEQQE6ALcBAkACQCABRQ0AIAJFDQBBHCACKAIAIgUgBUEcTxsiBUUNASABIARBoAFqIAX8CgAADAELIAJFDQILIAJBHDYCAAwBCyAGKAIcIQAgBigCACEDIARCADcD2AEgBEIANwPQASAEQgA3A8gBIARCADcDwAEgBEIANwO4ASAEQgA3A7ABIARCADcDqAEgBEIANwOgAUEAIQVBCyADQQBBAEEAIARBnwEgBEGgAWpBwAAQFyIHQX5GBEBBHSEIAkAgBC0AoAFFDQADQCAEQaABaiAFQQN0IgMoAoCbARDICARAIAVBAWoiBUEnRw0BDAILCyADQYCbAWooAgQhCAtByLMPIAg2AgALIAdBfU0EQCAEQZ8BIAcgB0GfAU4bakEAOgAAIARBvxUgBEGgAWoQzwIhBSAEKAKgASIDIAAgAxsgACAFGyEACyAAQQh2IQUgBigCBEECRgRAIARBADYCrAEgBEIANwKkASAEIAA6AKMBIAQgBToAogEgBEECOwGgASAABEAgBEEBOgCnASAEQf8AOgCkAQsCQAJAIAFFDQAgAkUNAEEQIAIoAgAiBSAFQRBPGyIFRQ0BIAEgBEGgAWogBfwKAAAMAQsgAkUNAgsgAkEQNgIADAELIARCADcCtAEgBEIANwKsASAEQgA3AqQBIAQgADoAowEgBCAFOgCiASAEQQo7AaABIAAEQCAEQQE6ALcBCwJAAkAgAUUNACACRQ0AQRwgAigCACIFIAVBHE8bIgVFDQEgASAEQaABaiAF/AoAAAwBCyACRQ0BCyACQRw2AgALQQAhAAsgBEHgAWokACAAC7YHAQt/IwBBEGsiCCQAAkACQEGwig4oAgAiAwRAA0AgAygCACAARg0CIAMoAggiAw0ACwsQmQIaQX8hAAwBC0F/IQAgAygCBCIERQ0AAkAgASgCEEUNACABKAIURQ0AEJsCIQAMAQsgAkEBcQRAQcizD0GKATYCAAwBCyAELQAqQQFGBEBByLMPQcAANgIADAELAkACfwJAIAQoAghBAUYEQCAEKAIMQQNGDQFByLMPIAQtAChBAUYEf0HAAEE1IAQoAiQbBUE1CzYCAAwECwJAIAEoAgAiA0UNACABKAIEIgZFDQAgBCADIAYgCEEIahDQAkF/Rg0EQQEgCC0ADUEBRw0CGhCbAiEADAQLIAQtABBFDQILQQALIQ0gASgCDCIJQQBMBEBBACEADAILIAEoAgghCiAJQQNxIQVBACEGQQAhA0EAIQACQCAJQQRPBEAgCUH8////B3EhBwNAIAogA0EDdGoiASgCHCABKAIUIAEoAgwgASgCBCAAampqaiEAIANBBGohAyALQQRqIgsgB0cNAAsgBUUNAQsDQCAKIANBA3RqKAIEIABqIQAgA0EBaiEDIAZBAWoiBiAFRw0ACwsgAEUEQEEAIQAMAgsgAEGAgBAgACAAQYCAEE8bIAQoAghBAkYbIgNB6P///wdPBEBByLMPQSM2AgBBfyEADAILQQEgA0EYaiIHEPEIIgVFBEAQnQIhAAwCC0EAIQEgDQRAIAUgCCgCCDsAACAFQcbjACkAADcABiAFQc7jAC8AADsADkECIQwLIAUgBCgCMDYAAiAFQRhqIQYDQCADIAogAUEDdGoiCygCBCIAIAAgA0sbIgAEQCAGIAsoAgAgAPwKAAALIAkgAUEBaiIBSgRAIAAgBmohBiADIABrIgMNAQsLIAQoAgAhAyAMIAQoAhhBgBBxIAJBwABxckEAR3IhAiMAQUBqIgEkACABQgA3AzggAUIANwMwIAFCADcDKCABQgA3AyAgAUIANwMYIAFCADcDECABQgA3AwggAUIANwMAQQYgAyAHIAIgBUEAQQAgAUHAABAXIgBBfkYEQEEdIQICQCABLQAARQ0AQQAhAwNAIAEgA0EDdCIHKAKAmwEQyAgEQCADQQFqIgNBJ0cNAQwCCwsgB0GAmwFqKAIEIQILQcizDyACNgIACyABQUBrJAAgACEDIAUQ8AhBfyEAAkACQCADQQJqDgIDAAELEJwCIQAMAgsQ6gEgAyEADAELQcizD0ERNgIACyAIQRBqJAAgAAviCAEMfyMAQdAAayIDJAACQAJAQbCKDigCACIEBEADQCAEKAIAIABGDQIgBCgCCCIEDQALCxCZAhpBfyEADAELQX8hACAEKAIEIghFDQAgAkEBcQRAQcizD0GKATYCAAwBCwJAIAgoAghBAUcNACAIKAIMQQNGDQBByLMPQTU2AgAMAQsgCC0AKUEBRgRAAkAgASgCACIARQ0AIAEoAgQiBEUNACAIKAIgIgVBCHYhBgJAIAgoAgRBAkYEQCADQgA3AhQgA0EANgIcIAMgBToAEyADIAY6ABIgA0ECOwEQIANBAToAFyADQf8AOgAUQRAhBUEQIAQgBEEQTxsiBEUNASAAIANBEGogBPwKAAAMAQsgA0IANwIkIANCADcCHCADQgA3AhQgAyAFOgATIAMgBjoAEiADQQo7ARAgA0EBOgAnQRwhBUEcIAQgBEEcTxsiBEUNACAAIANBEGogBPwKAAALIAEgBTYCBAtBACEAIAFBADYCFAwBCyABKAIMIgZBAEwEQEEAIQAMAQsgASgCCCEHIAZBA3EhC0EAIQQCQCAGQQRPBEAgBkH8////B3EhDANAIAcgBEEDdGoiBigCHCAGKAIUIAYoAgwgBigCBCAFampqaiEFIARBBGohBCAKQQRqIgogDEcNAAsgC0UNAQsDQCAHIARBA3RqKAIEIAVqIQUgBEEBaiEEIAlBAWoiCSALRw0ACwsgBUUEQEEAIQAMAQtBgIAQIAUgBUGAgBBPGyIFQRhqIgYQ7wgiB0UEQBCdAiEADAELIAMgCCgCLDYCDCAIKAIAIQkgCCgCGCEKIANCADcDSCADQgA3A0AgA0IANwM4IANCADcDMCADQgA3AyggA0IANwMgIANCADcDGCADQgA3AxBBACEEQQcgCSAFIAJBBnZBBHEgAkECcXIgCkGAEHEgAkHAAHFyQQBHciADQQxqIAcgBiADQRBqQcAAEBciBkF+RgRAQR0hCQJAIAMtABBFDQADQCADQRBqIARBA3QiBSgCgJsBEMgIBEAgBEEBaiIEQSdHDQEMAgsLIAVBgJsBaigCBCEJC0HIsw8gCTYCAAsCQAJAAkAgBkECag4CAQACCyAHEPAIEJwCIQAMAgsgBxDwCAwBCyAGQRdMBEAgBxDwCEHIsw9BHTYCAAwBCyAHLwAAIQ4gBygAAiEAAkAgBkEYayINRQ0AIAEoAgwiC0EATA0AIAEoAgghDCAHQRhqIQlBACEGIA0hBANAIAQgDCAGQQN0aiIKKAIEIgUgBCAFSRsiBQRAIAooAgAgCSAF/AoAAAsgBkEBaiIGIAtODQEgBSAJaiEJIAQgBWsiBA0ACwsgBxDwCAJAIAEoAgAiBEUNACABKAIEIgVFDQAgAyAFNgIQIAggDiAEIANBEGoQ0QIgASADKAIQNgIECyABQgA3AhQCQCAIKAIIQQJHDQAgACANTQ0AIAFBIDYCGCACQSBxDQELEOoBIA0hAAsgA0HQAGokACAAC44GAQF/AkBBsIoOKAIAIgUEQANAIAUoAgAgAEYNAiAFKAIIIgUNAAsLEJkCGkF/DwtBfyEAAkAgBSgCBCIFRQ0AAkACQAJAAkAgAQ4HAgADAwMDAQMLAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkAgAkECaw5CAwABBwYICQUPDw8MDwQPDw8PDw8PDw8PDw8PDwIPDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDwoLDwsgBCgCAEEDTQRAEJsCDwsgAyAFKAIINgAAIARBBDYCAEEADwsCQCAEKAIAQQRPBEAgAyAFKAIkNgAAIARBBDYCAAwBCxCbAiIADQ8LIAVBADoAKCAFQQA2AiRBAA8LIAQoAgBBA00EQBCbAg8LIAMgBSgCDEECRjYAACAEQQQ2AgBBAA8LIAQoAgBBA00EQBCbAg8LIAMgBSgCNDYAACAEQQQ2AgBBAA8LIAQoAgBBA00EQBCbAg8LIAMgBSgCODYAACAEQQQ2AgBBAA8LIAQoAgBBA00EQBCbAg8LIAMgBSgCPDYAACAEQQQ2AgBBAA8LIAQoAgBBA00EQBCbAg8LIAMgBSgCQDYAACAEQQQ2AgBBAA8LIAQoAgBBA00EQBCbAg8LIAMgBSgCRDYAACAEQQQ2AgBBAA8LIAQoAgBBA00EQBCbAg8LIAMgBSgCSDYAACAEQQQ2AgBBAA8LIAQoAgBBA00EQBCbAg8LIAMgBSgCTDYAACAEQQQ2AgBBAA8LIAUoAiwgAyAEENYCDwsgBSgCMCADIAQQ1gIPCyAEKAIAQQdNBEAQmwIPCyADIAUpAlQ3AAAgBEEINgIAQQAPCyACQQFHDQEgBSgCCEEBRw0BIAQoAgBBA00EQBCbAg8LIAMgBSgCUDYAACAEQQQ2AgBBAA8LAkACQCACQQFrDgIAAQILIAQoAgBBA00EQBCbAg8LIANBADYAACAEQQQ2AgBBAA8LIAQoAgBBA00EQBCbAg8LIANBwAA2AAAgBEEENgIAQQAPC0HIsw9BMjYCAAsgAAtSAgF+AX8gAigCAEEPTQRAEJsCDwsgAQJ+IABBAEgEQEIADAELIABB6AduIgStIQMgACAEQegHbGtB6AdsrQs3AAggASADNwAAIAJBEDYCAEEAC9kDAQF/AkACQAJAQbCKDigCACIFBEADQCAFKAIAIABGDQIgBSgCCCIFDQALCxCZAhoMAQtBfyEAIAUoAgQiBUUNAQJAAkACQAJAIAEOBwIAAwMDAwEDCwJAAkACQAJAIAJBAmsOQgMGBgMDAwMDBgYGAgYDBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYAAQYLIAVBLGogAyAEENgCDwsgBUEwaiADIAQQ2AIPCyAEQQdNBEAQmwIPCyAFIAMpAAA3AlRBAA8LIARBA00EQBCbAg8LIAMoAAAhAUEAIQACQAJAAkACQAJAAkACQCACQQJrDg4ACwsDAgQFAQsLCwsLBgsLIAUgAUEARzYCNEEADwsgBSABQQBHNgI8QQAPCyAFIAFBAEc2AkBBAA8LIAUgAUEARzYCREEADwsgBUGAAiABIAFBgAJMGzYCSEEADwsgBUGAAiABIAFBgAJMGzYCTEEADwsgBSABQQBHNgI4QQAPCyACQQFHDQEgBSgCCEEBRw0BIARBA00EQBCbAg8LIAUgAygAAEEARzYCUEEADwtBACEAIAJBAWtBAkkNAgtByLMPQTI2AgALQX8hAAsgAAtzAQJ+IAJBD00EQBCbAg8LAkAgASkAACIDQgBZBEAgASkACCIEQsCEPVQNAQsQmwIPC0F/IQIgACADIASEQgBSBH9BAUL/////ByAEp0HoB26tIANC6Ad+fCIDIANC/////wdaG6cgA1AbBSACCzYCAEEACwwAIAAQygIgABD/BwtLAQF/IwBBIGsiAyQAIANCADcDCCADQQA2AhggA0IANwMQIANCADcDACADIAI2AgwgAyABNgIIIAAgA0EAENQCIQIgA0EgaiQAIAILSwEBfyMAQSBrIgMkACADQgA3AwggA0EANgIYIANCADcDECADQgA3AwAgAyACNgIMIAMgATYCCCAAIANBABDTAiECIANBIGokACACC7MEAQh/IwBBQGoiBCQAIAEEQANAIAAgB0EDdGohAwJAAkBBsIoOKAIAIgIEQCADKAIAIQUDQCACKAIAIAVGDQIgAigCCCICDQALC0EgIQIgA0EgOwEGDAELIANBADsBBiACKAIEIgUtAChBAUYEQCADIAMvAQRBBHFBCEEAIAUoAiQbciICOwEGDAELAkAgBSgCACICQQBIBEAgAyADLwEEQQFxQRByOwEGDAELIARCADcDOCAEQgA3AzAgBEIANwMoIARCADcDICAEQgA3AxggBEIANwMQIARCADcDCCAEQgA3AwBBCiACQQBBAEEAQQBBACAEQcAAEBciBkF+RgRAQQAhAkEdIQgCQCAELQAARQ0AA0AgBCACQQN0IgooAoCbARDICARAIAJBAWoiAkEnRw0BDAILCyAKQYCbAWooAgQhCAtByLMPIAg2AgALIAZBAEgEQCADIAMvAQZBCHI7AQYMAQsgBS0AKSECAkACQAJAIAZBAXEEQCACQQFxDQEgAy8BBEEBcSECDAILIAJBAXFFDQILQQEhAiADLQAEQQFxRQ0BCyADIAMvAQYgAnI7AQYLAkAgBkECcUUNACAFLQAqDQAgAyADLwEGIAMvAQRBBHFyOwEGCyAGQQRxBEAgAyADLwEGQRByOwEGCyADLwEGIQIgBkEIcUUNASADIAJBCHI7AQYLQSAhAgsgCSACQf//A3FBAEdqIQkgB0EBaiIHIAFHDQALCyAEQUBrJAAgCQscAQF8EBhEAAAAAAAAAECgIQADQBAYIABjDQALC0sBAn8jAEEgayIAJAAgAEIANwMYIABCADcDECAAQgA3AwggAEIANwMAQQBBAEEAQQBBAEEAQQAgAEEgEBkhASAAQSBqJAAgAUEBRgstAQJ/AkBBuIoOKAIAIgFFDQADQCABKAIAIABGIgINASABKAIIIgENAAsLIAILogMBBn8jAEFAaiICJAACQEG4ig4oAgAiAUUNAEG4ig4hBCAAIAEoAgBHBEADQCABIgQoAggiAUUNAiABKAIAIABHDQALIARBCGohBAsgASgCBCEDIAQgASgCCDYCACABEPAIIAMgAygCEEEBayIBNgIQIAENAAJAIAMtAAxBAUcNACADKAIoIAMoAiRPDQAgA0EBEOECGgsgAygCCCIEQQBKBEAgA0EuaiEGQQAhAANAAkAgACAGaiIBLQAADQAgAUEBOgAAIAMgAEECdGooAgAiAUEASA0AIAJCADcDOCACQgA3AzAgAkIANwMoIAJCADcDICACQgA3AxggAkIANwMQIAJCADcDCCACQgA3AwBBBiABQQBBAEEAQQBBACACQcAAEBlBfkYEQEEAIQFBHSEFAkAgAi0AAEUNAANAIAIgAUEDdCIEKALgnQEQyAgEQCABQQFqIgFBM0cNAQwCCwsgBEHgnQFqKAIEIQULQcizDyAFNgIACyADKAIIIQQLIABBAWoiACAESA0ACwsgAygCIBDwCCADEPAICyACQUBrJAAL6gIBBn8jAEFAaiICJAACfyAAKAIoIgMgACgCJCIESQRAQcAAIQUDQCAAKAIgIQcgACgCACEGIAJCADcDOCACQgA3AzAgAkIANwMoIAJCADcDICACQgA3AxggAkIANwMQIAJCADcDCCACQgA3AwACQAJAIAZBAEgNAEEFIAZB/////wcgBCADayIEIARB/////wdPGyABIAMgB2pBAEEAIAJBwAAQGSIDQX5HDQFBHSEFIAItAABFDQBBACEAA0AgAiAAQQN0IgMoAuCdARDICARAIABBAWoiAEEzRw0BDAILCyADQeCdAWooAgQhBQtByLMPIAU2AgBBfwwDCwJAAkACQCADQQFqDgIAAQILQcizD0EGNgIAQX8MBAtByLMPQQY2AgBBfwwDCyAAIAAoAiggA2oiAzYCKCADIAAoAiQiBEkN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IARCADcDECAEQgA3AwggBEIANwMAQQIgCSAHQQBBACAEQYCAAWpB/wEgBEHAABAZIgZBfkYEQEEdIQYCQCAELQAARQ0AQQAhBQNAIAQgBUEDdCIDKALgnQEQyAgEQCAFQQFqIgVBM0cNAQwCCwsgA0HgnQFqKAIEIQYLQcizDyAGNgIAIARB/wA2AuCCAQwCCyAGQQBIBEAQGEQAAAAAAADwP6AhDgNAEBggDmMNAAsMAQsLIARBgIABakH/ASAGIAZB/wFPG2pBADoAACAEQQA2AuCCASAEQYCAAWpB9D8gBEHgggFqEOsCIARBgIABakGJMyAEQYyCAWoQ6wILIAJBAEgNAwNAIARCADcDuIABIARCADcDsIABIARCADcDqIABIARCADcDoIABIARCADcDmIABIARCADcDkIABIARCADcDiIABIARCADcDgIABQQQgAkGAgAFBAUEAIARBgIABIARBgIABakHAABAZIgVBfkYEQEEdIQYCQCAELQCAgAFFDQBBACEFA0AgBEGAgAFqIAVBA3QiAygC4J0BEMgIBEAgBUEBaiIFQTNHDQEMAgsLIANB4J0BaigCBCEGC0HIsw8gBjYCAAwECyAFQQBKDQALDAILQcizDygCACECIAQoAqSCARDwCCAEKAK4ggEQ8AggBCgCzIIBEPAIIAUQ8AhByLMPIAI2AgALIARBoIMBaiQAIAgPCyAEQgA3A7iAASAEQgA3A7CAASAEQgA3A6iAASAEQgA3A6CAASAEQgA3A5iAASAEQgA3A5CAASAEQgA3A4iAASAEQgA3A4CAAUEAIQVBBiACQQBBAEEAQQBBACAEQYCAAWpBwAAQGUF+Rw0AQR0hAgJAIAQtAICAAUUNAANAIARBgIABaiAFQQN0IgMoAuCdARDICARAIAVBAWoiBUEzRw0BDAILCyADQeCdAWooAgQhAgtByLMPIAI2AgALAkAgAUEASA0AAkADQAJAIARCADcDuIABIARCADcDsIABIARCADcDqIABIARCADcDoIABIARCADcDmIABIARCADcDkIABIARCADcDiIABIARCADcDgIABQQQgAUGAgAFBAUEAIARBgIABIARBgIABakHAABAZIgVBfkYNACAFQQBKDQEMAgsLQR0hAgJAIAQtAICAAUUNAEEAIQUDQCAEQYCAAWogBUEDdCIDKALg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AAAAAPj/DAELIAAgBEELdkEHcUEDdGorA9iHBAshDgJ8IAAgACkDuIgEQQQgCEEMahDpBCgAACIEQf////8HcUGBgID8B08EQCAEQR92rUI/hiAErUIdhoRCgICAgICAgPj/AIS/DAELIAS+uwshDyAAIAAoApiIBEH/e3EiBDYCmIgEAnwgDr0iAUL///////////8AgyITQoCAgICAgID4/wBWIgVFIA+9IgJC////////////AIMiEkKBgICAgICA+P8AVHFFBEAgBSABQoCAgICAgIAEgyIDUHEiBSACQoCAgICAgIAEg1AgEkKAgICAgICA+P8AVnEiBnIEQCAAIARBAXIiBDYCmIgECwJAIBNCgYCAgICAgPj/AFQNACAGIANCAFIgEkKBgICAgICA+P8AVHJyRQ0AIBJCgYCAgICAgPj/AFQEQCABIQIMAQsgBSAGRXJFBEAgASECDAELIBIgE1QEQCABIQIMAQsgDiAPIBIgE1EbIA8gASACVBu9IQILIAJCgICAgICAgASEvwwBCwJAIA6ZRAAAAAAAAPB/Yg0AIA+ZRAAAAAAAAPB/Yg0AIAEgAoVCAFkNACAAIARBAXIiBDYCmIgERAAAAAAAAPj/DAELIA4gD6ALIQ4gACAEQQh2QThxaiAOOQPYhwQgACAAKAKciARBAyAEQQp2QQ5xIgR0QX9zcUEBQQJBACAOvUIBhkKAgICAgICAcFobIA5EAAAAAAAAAABhGyAEdHI2ApyIBCAIQRBqJAAMagsjAEEQayIIJAACfCAAKAKciAQgACgCmIgEIgRBCnZBDnF2QQNxQQNGBEAgACAEQb57cUHBAHI2ApiIBEQAAAAAAAD4/wwBCyAAIARBC3ZBB3FBA3RqKwPYhwQLIQ4CfCAAIAApA7iIBEEEIAhBDGoQ6QQoAAAiBEH/////B3FBgYCA/AdPBEAgBEEfdq1CP4YgBK1CHYaEQoCAgICAgID4/wCEvwwBCyAEvrsLIQ8gACAAKAKYiARB/3txIgQ2ApiIBAJ8IA69IgFC////////////AIMiE0KAgICAgICA+P8AViIFRSAPvSICQv///////////wCDIhJCgYCAgICAgPj/AFRxRQRAIAUgAUKAgICAgICABIMiA1BxIgUgAkKAgICAgICABINQIBJCgICAgICAgPj/AFZxIgZyBEAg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BEELdkEHcUEDdGorA9iHBAshDgJ8IAAgACkDuIgEQQQgCEEMahDpBCgAACIEQf////8HcUGBgID8B08EQCAEQR92rUI/hiAErUIdhoRCgICAgICAgPj/AIS/DAELIAS+uwshDyAAIAAoApiIBEH/e3EiBDYCmIgEAnwgDr0iAUL///////////8AgyITQoCAgICAgID4/wBWIgVFIA+9IgJC////////////AIMiEkKBgICAgICA+P8AVHFFBEAgBSABQoCAgICAgIAEgyIDUHEiBSACQoCAgICAgIAEg1AgEkKAgICAgICA+P8AVnEiBnIEQCAAIARBAXIiBDYCmIgECwJAIBNCgYCAgICAgPj/AFQNACAGIANCAFIgEkKBgICAgICA+P8AVHJyRQ0AIBJCgYCAgICAgPj/AFQEQCABIQIMAQsgBSAGRXJFBEAgASECDAELIBIgE1QEQCABIQIMAQsgDiAPIBIgE1EbIA8gASACVBu9IQILIAJCgICAgICAgASEvwwBCwJAAkAgDkQAAAAAAAAAAGEgD0QAAAAAAAAAAGFxRQRAIA6ZRAAAAAAAAPB/Yg0BIA+ZRAAAAAAAAPB/Yg0CCyAAIARBAXIiBDYCmIgERAAAAAAAAPj/DAILIA9EAAAAAAAAAABiDQAgACAEQQRyIgQ2ApiIBAsgDiAPowshDiAAIARBCHZBOHFqIA45A9iHBCAAIAAoApyIBEEDIARBCnZBDnEiBHRBf3NxQQFBAkEAIA69QgGGQoCAgICAgIBwWhsgDkQAAAAAAAAAAGEbIAR0cjYCnIgEIAhBEGokAAxkCyMAQRBrIggkAAJ8IAAgACkDuIgEQQQgCEEMahDpBCgAACIHQf////8HcUGBgID8B08EQCAHQR92rUI/hiAHrUIdhoRCgICAgICAgPj/AIS/DAELIAe+uwshDiAAAn8gACgCnIgEIgYgACgCmIgEIgRBCnZBDnF2QQNxQQNGBEBEAAAAAAAA+P8hDyAEQb57cUHBAHIMAQsgACAEQQt2QQdxQQN0aisD2IcEIQ8gBEH/e3ELIgc2ApiIBAJ8IA69IgFC////////////AIMiE0KAgICAgICA+P8AViIERSAPvSICQv///////////wCDIhJCgYCAgICAgPj/AFRxRQRAIAQgAUKAgICAgICABIMiA1BxIgQgAkKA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dEF/c3FBAUECQQAgD71CAYZCgICAgICAgHBaGyAPRAAAAAAAAAAAYRsgBHRyNgKciAQLDFQLIwBBEGsiCCQAAnwgACgCnIgEIAAoApiIBCIEQQp2QQ5xdkEDcUEDRgRAIAAgBEG+e3FBwQByNgKYiAREAAAAAAAA+P8MAQsgACAEQQt2QQdxQQN0aisD2IcECyEOIAAgACkDuIgEQQQgCEEMahDpBCgAACEFIAAgACgCmIgEQf97cSIENgKYiAQgBbciD70iAkL///////////8AgyESAnwgDr0iAUL///////////8AgyITQoCAgICAgID4/wBWIgVFIBJCgYCAgICAgPj/AFRxRQRAIAUgAUKAgICAgICABIMiA1BxIgUgAkKAgICAgICABINQIBJCgICAgICAgPj/AFZxIgZyBEAgACAEQQFyIgQ2ApiIBAsCQCATQoGAgICAgID4/wBUDQAgBiADQgBSIBJCgYCAgICAgPj/AFRyckUNACASQoGAgICAgID4/wBUBEAgASECDAELIAUgBkVyRQRAIAEhAgwBCyASIBNUBEAgASECDAELIA4gDyASIBNRGyAPIAEgAlQbvSECCyACQoCAgICAgIAEhL8MAQsgDiAPoAshDiAAIARBCHZBOHFqIA45A9iHBCAAIAAoApyIBEEDIARBCnZBDnEiBHRBf3NxQQFBAkEAIA69QgGGQoCAgICAgIBwWhsgDkQAAAAAAAAAAGEbIAR0cjYCnIgEIAhBEGokAAxTCyMAQRBrIggkAAJ8IAAoApyIBCAAKAKYiAQiBEEKdkEOcXZBA3FBA0YEQCAAIARBvntxQcEAcjYCmIgERAAAAAAAAPj/DAELIAAgBEELdkEHcUEDdGorA9iHBAshDiAAIAApA7iIBEEEIAhBDGoQ6QQoAAAhBSAAIAAoApiIBEH/e3EiBDYCmIgEAnwgDr0iAUL///////////8AgyITQoCAgICAgID4/wBWIgZFIAW3Ig+9IgJC////////////AIMiEkKBgICAgICA+P8AVHFFBEAgBiABQoCAgICAgIAEgyIDUHEiBiACQoCAgICAgIAEg1AgEkKAgICAgICA+P8AVnEiBXIEQCAAIARBAXIiBDYCmIgECwJAIBNCgYCAgICAgPj/AFQNACADQgBSIBJCgYCAgICAgPj/AFRyIAVyQQFxRQ0AIBJCgYCAgICAgPj/AFQEQCABIQIMAQsgBiAFQQFzckUEQCABIQIMAQsgEiATVARAIAEhAgwBCyAOIA8gEiATURsgDyABIAJUG70hAgsgAkKAgICAgICABIS/DAELIA4gD6IgBUUgDplEAAAAAAAA8H9hcUUNABogACAEQQFyIgQ2ApiIBEQAAAAAAAD4/wshDiAAIARBCHZBOHFqIA45A9iHBCAAIAAoApyIBEEDIARBCnZBDnEiBHRBf3NxQQFBAkEAIA69QgGGQoCAgICAgIBwWhsgDkQAAAAAAAAAAGEbIAR0cjYCnIgEIAhBEGokAAxSCyMAQRBrIggkACAAIAApA7iIBEEEIAhBDGoQ6QQhBgJ8IAAoApyIBCAAKAKYiAQiBUEKdkEOcXZBA3FBA0YEQCAFQcEAciEFRAAAAAAAAPj/DAELIAAgBUELdkEHcUEDdGorA9iHBAshDiAGKAAAIQYgACAFQf/xfnEiBTYCmIgEAkAgAAJ/AkAgDr1C////////////AINCgICAgICAgPj/AFYNACAGtyIPvUL///////////8Ag0KAgICAgICA+P8AVg0AIA4gD2VFDQIgBUGAAnIgBSAOIA9jGyIFQYCAAXIgBSAOIA9hGwwBCyAFQYGKAXILNgKYiAQLIAhBEGokAAxRCyMAQRBrIggkACAAIAApA7iIBEEEIAhBDGoQ6QQhBQJ8IAAoApyIBCIGIAAoApiIBCIEQQp2QQ5xdkEDcUEDRgRAIARBwQByIQREAAAAAAAA+P8MAQsgACAEQQt2QQdxQQN0aisD2IcECyEOIARB//F+cSEEAkAgBgJ/AkAgDr1C////////////AINCgICAgICAgPj/AFYNACAFKAAAtyIPvUL///////////8Ag0KAgICAgICA+P8AVg0AIARBgAJyIAQgDiAPYxsiBUGAgAFyIAUgDiAPYRsgBCAOIA9lGwwBCyAEQYGKAXILIgRBCnZBDnEiBXZBA3FBA0cEQCAAQQMgBXQgBnI2ApyIBAwBCyAEQb57cUHBAHIhBAsgACAEQYAQakGA8ABxIARB/49/cXI2ApiIBCAIQRBqJAAMUAsjAEEQayIIJAACfCAAKAKciAQgACgCmIgEIgRBCnZBDnF2QQNxQQNGBEAgACAEQb57cUHBAHI2ApiIBEQAAAAAAAD4/wwBCyAAIARBC3ZBB3FBA3RqKwPYhwQLIQ4gACAAKQO4iARBBCAIQQxqEOkEKAAAIQUgACAAKAKYiARB/3txIgQ2ApiIBCAFtyIPvSICQv///////////wCDIRICfCAOvSIBQv///////////wCDIhNCgICAgICAgPj/AFYiBUUgEkKBgICAgICA+P8AVHFFBEAgBSABQoCAgICAgIAEgyIDUHEiBSACQoCAgICAgIAEg1AgEkKAgICAgICA+P8AVnEiBnIEQCAAIARBAXIiBDYCmIgECwJAIBNCgYCAgICAgPj/AFQNACAGIANCAFIgEkKBgICAgICA+P8AVHJyRQ0AIBJCgYCAgICAgPj/AFQEQCABIQIMAQsgBSAGRXJFBEAgASECDAELIBIgE1QEQCABIQIMAQsgDiAPIBIgE1EbIA8gASACVBu9IQILIAJCgICAgICAgASEvwwBCyAOIA+hCyEOIAAgBEEIdkE4cWogDjkD2IcEIAAgACgCnIgEQQMgBEEKdkEOcSIEdEF/c3FBAUECQQAgDr1CAYZCgICAgICAgHBaGyAORAAAAAAAAAAAYRsgBHRyNgKciAQgCEEQaiQADE8LIwBBEGsiCCQAIAAgACkDuIgEQQQgCEEMahDpBCgAALchDwJ8IAAoApyIBCIGIAAoApiIBCIEQQp2QQ5xdkEDcUEDRgRAIARBvntxQcEAciEHRAAAAAAAAPj/DAELIARB/3txIQcgACAEQQt2QQdxQQN0aisD2IcECyEOIAAgBzYCmIgEAnwgD70iAUL///////////8AgyITQoCAgICAgID4/wBWIgRFIA69IgJC////////////AIMiEkKBgICAgICA+P8AVHFFBEAgBCABQoCAgICAgIAEgyIDUHEiBCACQoCAgICAgIAEg1AgEkKAgICAgICA+P8AVnEiBXIEQCAAIAdBAXIiBzYCmIgECwJAIBNCgYCAgICAgPj/AFQNACAFIANCAFIgEkKBgICAgICA+P8AVHJyRQ0AIBJCgYCAgICAgPj/AFQEQCABIQIMAQsgBCAFRXJFBEAgASECDAELIBIgE1QEQCABIQIMAQsgDyAOIBIgE1EbIA4gASACVBu9IQILIAJCgICAgICAgASEvwwBCyAPIA6hCyEOIAAgB0EIdkE4cWogDjkD2IcEIAAgBkEDIAdBCnZBDnEiB3RBf3NxQQFBAkEAIA69QgGGQoCAgICAgIBwWhsgDkQAAAAAAAAAAGEbIAd0cjYCnIgEIAhBEGokAAxOCyMAQRBrIggkAAJ8IAAoApyIBCAAKAKYiAQiBEEKdkEOcXZBA3FBA0YEQCAAIARBvntxQcEAcjYCmIgERAAAAAAAAPj/DAELIAAgBEELdkEHcUEDdGorA9iHBAshDiAAIAApA7iIBEEEIAhBDGoQ6QQoAAAhBSAAIAAoApiIBEH/e3EiBDYCmIgEAnwgDr0iAUL///////////8AgyITQoCAgICAgID4/wBWIgZFIAW3Ig+9IgJC////////////AIMiEkKBgICAgICA+P8AVHFFBEAgBiABQoCAgICAgIAEgyIDUHEiBiACQoCAgICAgIAEg1AgEkKAgICAgICA+P8AVnEiBXIEQCAAIARBAXIiBDYCmIgECwJAIBNCgYCAgICAgPj/AFQNACADQgBSIBJCgYCAgICAgPj/AFRyIAVyQQFxRQ0AIBJCgYCAgICAgPj/AFQEQCABIQIMAQsgBiAFQQFzckUEQCABIQIMAQsgEiATVARAIAEhAgwBCyAOIA8gEiATURsgDyABIAJUG70hAgsgAkKAgICAgICABIS/DAELIAVFIA5EAAAAAAAAAABhcUUEQAJAIA6ZRAAAAAAAAPB/YQ0AIAUNACAAIARBBHIiBDYCmIgECyAOIA+jDAELIAAgBEEBciIENgKYiAREAAAAAAAA+P8LIQ4gACAEQQh2QThxaiAOOQPYhwQgACAAKAKciARBAyAEQQp2QQ5xIgR0QX9zcUEBQQJBACAOvUIBhkKAgICAgICAcFobIA5EAAAAAAAAAABhGyAEdHI2ApyIBCAIQRBqJAAMTQsjAEEQayIIJAAgACAAKQO4iARBBCAIQQxqEOkEKAAAIgW3IQ8CfCAAKAKciAQiBiAAKAKYiAQiBEEKdkEOcXZBA3FBA0YEQCAEQb57cUHBAHIhB0QAAAAAAAD4/wwBCyAEQf97cSEHIAAgBEELdkEHcUEDdGorA9iHBAshDiAAIAc2ApiIBAJ8IA+9IgFC////////////AIMiE0KAgICAgICA+P8AViIERSAOvSICQv///////////wCDIhJCgYCAgICAgPj/AFRxRQRAIAQgAUKAgICAgICABIMiA1BxIgQgAkKAgICAgICABINQIBJCgICAgICAgPj/AFZxIgVyBEAgACAHQQFyIgc2ApiIBAsCQCATQoGAgICAgID4/wBUDQAgA0IAUiASQoGAgICAgID4/wBUciAFckEBcUUNACASQoGAgICAgID4/wBUBEAgASECDAELIAQgBUEBc3JFBEAgASECDAELIBIgE1QEQCABIQIMAQsgDyAOIBIgE1EbIA4gASACVBu9IQILIAJCgICAgICAgASEvwwBCyAFRSAORAAAAAAAAAAAYXFFBEAgDkQAAAAAAAAAAGEEQCAAIAdBBHIiBzYCmIgECyAPIA6jDAELIAAgB0EBciIHNgKYiAREAAAAAAAA+P8LIQ4gACAHQQh2QThxaiAOOQPYhwQgACAGQQMgB0EKdkEOcSIHdEF/c3FBAUECQQAgDr1CAYZCgICAgICAgHBaGyAORAAAAAAAAAAAYRsgB3RyNgKciAQgCEEQaiQADEwLIAAoAgxBAXFFBEACfCAAKAKciAQiBSAAKAKYiAQiBkELdiIEIAGnQQd2QQdxaiIIQQF0QQ5xdkEDcUEDRgRAIAAgBkG+e3FBwQByNgKYiAREAAAAAAAA+P8MAQsgACAIQQdxQQN0aisD2IcECyEPIAAgBEEHcUEDdGogDzkD2IcEIAAgBUEDIARBAXRBDnEiBHRBf3NxQQFBAkEAIA+9QgGGQoCAgICAgIBwWhsgD0QAAAAAAAAAAGEbIAR0cjYCnIgECwxLCyAALQAMQcAAcUUEQAJ8IAAoApyIBCIFIAAoApiIBCIGQQt2IgQgAadBB3ZBB3FqIghBAXRBDnF2QQNxQQNGBEAgACAGQb57cUHBAHI2ApiIBEQAAAAAAAD4/wwBCyAAIAhBB3FBA3RqKwPYhwQLIQ8gACAEQQdxQQN0aiAPOQPYhwQgACAFQQMgBEEBdEEOcSIEdEF/c3FBAUECQQAgD71CAYZCgICAgICAgHBaGyAPRAAAAAAAAAAAYRsgBHRyNgKciAQLDEoLIAAtAAxBwQBxRQRAAnwgACgCnIgEIgUgACgCmIgEIgZBC3YiBCABp0EHdkEHcWoiCEEBdEEOcXZBA3FBA0YEQCAAIAZBvntxQcEAcjYCmIgERAAAAAAAAPj/DAELIAAgCEEHcUEDdGorA9iHBAshDyAAIARBB3FBA3RqIA85A9iHBCAAIAVBAyAEQQF0QQ5xIgR0QX9zcUEBQQJBACAPvUIBhkKAgICAgICAcFobIA9EAAAAAAAAAABhGyAEdHI2ApyIBAsMSQsgAC0ADxC+AkUEQAJ8IAAoApyIBCIFIAAoApiIBCIGQQt2IgQgAadBB3ZBB3FqIghBAXRBDnF2QQNxQQNGBEAgACAGQb57cUHBAHI2ApiIBEQAAAAAAAD4/wwBCyAAIAhBB3FBA3RqKwPYhwQLIQ8gACAEQQdxQQN0aiAPOQPYhwQgACAFQQMgBEEBdEEOcSIEdEF/c3FBAUECQQAgD71CAYZCgICAgICAgHBaGyAPRAAAAAAAAAAAYRsgBHRyNgKciAQLDEgLIAAgAUEBEOMDDEcLIAAgAUEAEOMDDEYLIwBBEGsiCCQAIAAgACkDuIgEQQQgCEEMahDpBCgAACEHIAAgACgCmIgEIgkgCUHBBHIgACgCnIgEIgQgCUEKdkEOakEOcXZBA3FBA0YbIglBgPAAaiIFQYDwAHEiBiAJQf+Pf3FyNgKYiAQgACAGQQh2aiAHtzkD2IcEIAAgBEEDIAVBCnZBDnEiCXRBf3NxIAdFIAl0cjYCnIgEIAhBEGokAAxFCyMAQRBrIgQkAAJAIAAoApyIBCIGIAAoApiIBCIFQQp2QQ5xIgh2QQNxQQNHBEAgACAFQQt2QQdxQQN0aisD2IcEIQ8gAEEDIAh0IAZyNgKciAQgD/wCIQYMAQsgBUG+e3FBwQByIQULIAAgBUGAEGpBgPAAcSAFQf+Pf3FyNgKYiAQgACAAKQO4iARBBCAEQQhqIARBBGoQ6gQgBjYAACAAKQO4iARBBCAEQQhqIARBBGoQ6wQgBEEQaiQADEQLIAAQ5AMMQwsgABDkAwJAIAAoApyIBCIGIAAoApiIBCIFQQp2QQ5xIgh2QQNxQQNHBEAgAEEDIAh0IAZyNgKciAQMAQsgBUG+e3FBwQByIQULIAAgBUGAEGpBgPAAcSAFQf+Pf3FyNgKYiAQMQgsjAEEQayIIJAAgACAAKQO4iARBCiAIQQZqEOkEENsDIQ8gACAAKAKYiAQiByAHQcEEciAAKAKciAQiBCAHQQp2QQ5qQQ5xdkEDcUEDRhsiB0GA8ABqIgVBgPAAcSIGIAdB/49/cXI2ApiIBCAAIAZBCHZqIA85A9iHBCAAIARBAyAFQQp2QQ5xIgd0QX9zcUEBQQJBACAPvUIBhkKAgICAgICAcFobIA9EAAAAAAAAAABhGyAHdHI2ApyIBCAIQRBqJAAMQQsjAEEgayIEJAACQCAAKAKciAQiBiAAKAKYiAQiBUEKdkEOcSIIdkEDcUEDRwRAIAAgBUELdkEHcUEDdGorA9iHBCEPIABBAyAIdCAGcjYCnIgEDAELIAVBvntxQcEAciEFRAAAAAAAAPj/IQ8LIAAgBUGAEGpBgPAAcSAFQf+Pf3FyNgKYiAQgBEEOaiAPENoDIAAgACkDuIgEQQogBEEYaiAEQQRqEOoEIgUgBC8AFjsACCAFIAQpAA43AAAgACkDuIgEQQogBEEYaiAEQQRqEOsEIARBIGokAAxACwJ8IAAoApyIBCIGIAAoApiIBCIHQQt2IgQgAadBB3ZBB3EiCGoiBUEBdEEOcXZBA3FBA0YEQCAHQb57cUHBAHIhB0QAAAAAAAD4/wwBCyAAIAVBB3FBA3RqKwPYhwQLIQ4gAAJ/IAYgBEEBdEEOcXZBA3FBA0YEQEQAAAAAAAD4/yEPIAdBvntxQcEAcgwBCyAAIARBB3FBA3RqKwPYhwQhDyAHQf97cQsiBzYCmIgEAnwgDr0iAUL///////////8AgyISQoCAgICAgID4/wBWIgRFIA+9IgJC////////////AIMiA0KBgICAgICA+P8AVHFFBEAgBCABQoCAgICAgIAEgyITUHEiBCACQoCAgICAgIAEg1AgA0KAgICAgICA+P8AVnEiBXIEQCAAIAdBAXIiBzYCmIgECwJAIBJCgYCAgICAgPj/AFQNACATQgBSIANCgYCAgICAgPj/AFRyIAVyQQFxRQ0AIANCgYCAgICAgPj/AFQEQCABIQIMAQsgBCAFQQFzckUEQCABIQIMAQsgAyASVARAIAEhAgwBCyAOIA8gAyASURsgDyABIAJUG70hAgsgAkKAgICAgICABIS/DAELAkAgDplEAAAAAAAA8H9iDQAgD5lEAAAAAAAA8H9iDQAgASAChUIAWQ0AIAAgB0EBciIHNgKYiAREAAAAAAAA+P8MAQsgDiAPoAshDiAAIAdBC3YgCGoiB0EHcUEDdGogDjkD2IcEIAAgBkEDIAdBAXRBDnEiB3RBf3NxQQFBAkEAIA69QgGGQoCAgICAgIBwWhsgDkQAAAAAAAAAAGEbIAd0cjYCnIgEDD8LAnwgACgCnIgEIgYgACgCmIgEIgdBC3YiBCABp0EHdkEHcSIIaiIFQQF0QQ5xdkEDcUEDRgRAIAdBvntxQcEAciEHRAAAAAAAAPj/DAELIAAgBUEHcUEDdGorA9iHBAshDiAAAn8gBiAEQQF0QQ5xdkEDcUEDRgRARAAAAAAAAPj/IQ8gB0G+e3FBwQByDAELIAAgBEEHcUEDdGorA9iHBCEPIAdB/3txCyIHNgKYiAQCfCAOvSIBQv///////////wCDIhJCgICAgICAgPj/AFYiBEUgD70iAkL///////////8AgyIDQoGAgICAgID4/wBUcUUEQCAEIAFCgICAgICAgASDIhNQcSIEIAJCgICAgICAgASDUCADQoCAgICAgID4/wBWcSIFcgRAIAAgB0EBciIHNgKYiAQLAkAgEkKBgICAgICA+P8AVA0AIBNCAFIgA0KBgICAgICA+P8AVHIgBXJBAXFFDQAgA0KBgICAgICA+P8AVARAIAEhAgwBCyAEIAVBAXNyRQRAIAEhAgwBCyADIBJUBEAgASECDAELIA4gDyADIBJRGyAPIAEgAlQbvSECCyACQoCAgICAgIAEhL8MAQsCQCAOmUQAAAAAAADwf2EgD0QAAAAAAAAAAGFxRQRAIA5EAAAAAAAAAABiDQEgD5lEAAAAAAAA8H9iDQELIAAgB0EBciIHNgKYiAREAAAAAAAA+P8MAQsgDiAPogshDiAAIAdBC3YgCGoiB0EHcUEDdGogDjkD2IcEIAAgBkEDIAdBAXRBDnEiB3RBf3NxQQFBAkEAIA69QgGGQoCAgICAgIBwWhsgDkQAAAAAAAAAAGEbIAd0cjYCnIgEDD4LIAAgARDeAww9CyAAIAEQ3wMMPAsgASEDIAAoApiIBCIHQQt2IQQCfCAAKAKciAQiCCAHQQp2QQ5xdkEDcUEDRgRAIAdBvntxQcEAciEHRAAAAAAAAPj/DAELIAAgBEEHcUEDdGorA9iHBAshDiAAAn8gCCAEIAOnQQd2QQdxIgZqIgRBAXRBDnF2QQNxQQNGBEBEAAAAAAAA+P8hDyAHQb57cUHBAHIMAQsgACAEQQdxQQN0aisD2IcEIQ8gB0H/e3ELIgc2ApiIBAJ8IA69IgFC////////////AIMiEkKAgICAgICA+P8AViIERSAPvSICQv///////////wCDIgNCgYCAgICAgPj/AFRxRQRAIAQgAUKAgICAgICABIMiE1BxIgQgAkKAgICAgICABINQIANCgICAgICAgPj/AFZxIgVyBEAgACAHQQFyIgc2ApiIBAsCQCASQoGAgICAgID4/wBUDQAgBSATQgBSIANCgYCAgICAgPj/AFRyckUNACADQoGAgICAgID4/wBUBEAgASECDAELIAQgBUVyRQRAIAEhAgwBCyADIBJUBEAgASECDAELIA4gDyADIBJRGyAPIAEgAlQbvSECCyACQoCAgICAgIAEhL8MAQsCQCAOmUQAAAAAAADwf2INACAPmUQAAAAAAADwf2INACABIAKFQgBTDQAgACAHQQFyIgc2ApiIBEQAAAAAAAD4/wwBCyAOIA+hCyEOIAAgB0ELdiAGaiIHQQdxQQN0aiAOOQPYhwQgACAIQQMgB0EBdEEOcSIHdEF/c3FBAUECQQAgDr1CAYZCgICAgICAgHBaGyAORAAAAAAAAAAAYRsgB3RyNgKciAQMOwsCfCAAKAKciAQiBiAAKAKYiAQiB0ELdiIEIAGnQQd2QQdxIghqIgVBAXRBDnF2QQNxQQNGBEAgB0G+e3FBwQByIQdEAAAAAAAA+P8MAQsgACAFQQdxQQN0aisD2IcECyEOIAACfyAGIARBAXRBDnF2QQNxQQNGBEBEAAAAAAAA+P8hDyAHQb57cUHBAHIMAQsgACAEQQdxQQN0aisD2IcEIQ8gB0H/e3ELIgc2ApiIBAJ8IA69IgFC////////////AIMiEkKAgICAgICA+P8AViIERSAPvSICQv///////////wCDIgNCgYCAgICAgPj/AFRxRQRAIAQgAUKAgICAgICABIMiE1BxIgQgAkKAgICAgICABINQIANCgICAgICAgPj/AFZxIgVyBEAgACAHQQFyIgc2ApiIBAsCQCASQoGAgICAgID4/wBUDQAgE0IAUiADQoGAgICAgID4/wBUciAFckEBcUUNACADQoGAgICAgID4/wBUBEAgASECDAELIAQgBUEBc3JFBEAgASECDAELIAMgElQEQCABIQIMAQsgDiAPIAMgElEbIA8gASACVBu9IQILIAJCgICAgICAgASEvwwBCwJAIA6ZRAAAAAAAAPB/Yg0AIA+ZRAAAAAAAAPB/Yg0AIAEgAoVCAFMNACAAIAdBAXIiBzYCmIgERAAAAAAAAPj/DAELIA4gD6ELIQ4gACAHQQt2IAhqIgdBB3FBA3RqIA45A9iHBCAAIAZBAyAHQQF0QQ5xIgd0QX9zcUEBQQJBACAOvUIBhkKAgICAgICAcFobIA5EAAAAAAAAAABhGyAHdHI2ApyIBAw6CyABIQMgACgCmIgEIgdBC3YhBAJ8IAAoApyIBCIIIAdBCnZBDnF2QQNxQQNGBEAgB0G+e3FBwQByIQdEAAAAAAAA+P8MAQsgACAEQQdxQQN0aisD2IcECyEOIAACfyAIIAQgA6dBB3ZBB3EiBmoiBEEBdEEOcXZBA3FBA0YEQEQAAAAAAAD4/yEPIAdBvntxQcEAcgwBCyAAIARBB3FBA3RqKwPYhwQhDyAHQf97cQsiBzYCmIgEAnwgDr0iAUL///////////8AgyISQoCAgICAgID4/wBWIgRFIA+9IgJC////////////AIMiA0KBgICAgICA+P8AVHFFBEAgBCABQoCAgICAgIAEgyITUHEiBCACQoCAgICAgIAEg1AgA0KAgICAgICA+P8AVnEiBXIEQCAAIAdBAXIiBzYCmIgECwJAIBJCgYCAgICAgPj/AFQNACAFIBNCAFIgA0KBgICAgICA+P8AVHJyRQ0AIANCgYCAgICAgPj/AFQEQCABIQIMAQsgBCAFRXJFBEAgASECDAELIAMgElQEQCABIQIMAQsgDiAPIAMgElEbIA8gASACVBu9IQILIAJCgICAgICAgASEvwwBCwJAAkAgDkQAAAAAAAAAAGEgD0QAAAAAAAAAAGFxRQRAIA6ZRAAAAAAAAPB/Yg0BIA+ZRAAAAAAAAPB/Yg0CCyAAIAdBAXIiBzYCmIgERAAAAAAAAPj/DAILIA9EAAAAAAAAAABiDQAgACAHQQRyIgc2ApiIBAsgDiAPowshDiAAIAdBC3YgBmoiB0EHcUEDdGogDjkD2IcEIAAgCEEDIAdBAXRBDnEiB3RBf3NxQQFBAkEAIA69QgGGQoCAgICAgIBwWhsgDkQAAAAAAAAAAGEbIAd0cjYCnIgEDDkLAnwgACgCnIgEIgYgACgCmIgEIgdBC3YiBCABp0EHdkEHcSIIaiIFQQF0QQ5xdkEDcUEDRgRAIAdBvntxQcEAciEHRAAAAAAAAPj/DAELIAAgBUEHcUEDdGorA9iHBAshDiAAAn8gBiAEQQF0QQ5xdkEDcUEDRgRARAAAAAAAAPj/IQ8gB0G+e3FBwQByDAELIAAgBEEHcUEDdGorA9iHBCEPIAdB/3txCyIHNgKYiAQCfCAOvSIBQv///////////wCDIhJCgICAgICAgPj/AFYiBEUgD70iAkL///////////8AgyIDQoGAgICAgID4/wBUcUUEQCAEIAFCgICAgICAgASDIhNQcSIEIAJCgICAgICAgASDUCADQoCAgICAgID4/wBWcSIFcgRAIAAgB0EBciIHNgKYiAQLAkAgEkKBgICAgICA+P8AVA0AIBNCAFIgA0KBgICAgICA+P8AVHIgBXJBAXFFDQAgA0KBgICAgICA+P8AVARAIAEhAgwBCyAEIAVBAXNyRQRAIAEhAgwBCyADIBJUBEAgASECDAELIA4gDyADIBJRGyAPIAEgAlQbvSECCyACQoCAgICAgIAEhL8MAQsCQAJAIA5EAAAAAAAAAABhIA9EAAAAAAAAAABhcUUEQCAOmUQAAAAAAADwf2INASAPmUQAAAAAAADwf2INAgsgACAHQQFyIgc2ApiIBEQAAAAAAAD4/wwCCyAPRAAAAAAAAAAAYg0AIAAgB0EEciIHNgKYiAQLIA4gD6MLIQ4gACAHQQt2IAhqIgdBB3FBA3RqIA45A9iHBCAAIAZBAyAHQQF0QQ5xIgd0QX9zcUEBQQJBACAOvUIBhkKAgICAgICAcFobIA5EAAAAAAAAAABhGyAHdHI2ApyIBAw4CyMAQRBrIggkAAJ8IAAoApyIBCAAKAKYiAQiBEEKdkEOcXZBA3FBA0YEQCAAIARBvntxQcEAcjYCmIgERAAAAAAAAPj/DAELIAAgBEELdkEHcUEDdGorA9iHBAshDiAAIAApA7iIBEEIIAhBCGoQ6QQrAAAhDyAAIAAoApiIBEH/e3EiBDYCmIgEAnwgDr0iAUL///////////8AgyITQoCAgICAgID4/wBWIgVFIA+9IgJC////////////AIMiEkKBgICAgICA+P8AVHFFBEAgBSABQoCAgICAgIAEgyIDUHEiBSACQoCAgICAgIAEg1AgEkKAgICAgICA+P8AVnEiBnIEQCAAIARBAXIiBDYCmIgECwJAIBNCgYCAgICAgPj/AFQNACAGIANCAFIgEkKBgICAgICA+P8AVHJyRQ0AIBJCgYCAgICAgPj/AFQEQCABIQIMAQsgBSAGRXJFBEAgASECDAELIBIgE1QEQCABIQIMAQsgDiAPIBIgE1EbIA8gASACVBu9IQILIAJCgICAgICAgASEvwwBCwJAIA6ZRAAAAAAAAPB/Yg0AIA+ZRAAAAAAAAPB/Yg0AIAEgAoVCAFkNACAAIARBAXIiBDYCmIgERAAAAAAAAPj/DAELIA4gD6ALIQ4gACAEQQh2QThxaiAOOQPYhwQgACAAKAKciARBAyAEQQp2QQ5xIgR0QX9zcUEBQQJBACAOvUIBhkKAgICAgICAcFobIA5EAAAAAAAAAABhGyAEdHI2ApyIBCAIQRBqJAAMNwsjAEEQayIIJAACfCAAKAKciAQgACgCmIgEIgRBCnZBDnF2QQNxQQNGBEAgACAEQb57cUHBAHI2ApiIBEQAAAAAAAD4/wwBCyAAIARBC3ZBB3FBA3RqKwPYhwQLIQ4gACAAKQO4iARBCCAIQQhqEOkEKwAAIQ8gACAAKAKYiARB/3txIgQ2ApiIBAJ8IA69IgFC////////////AIMiE0KAgICAgICA+P8AViIFRSAPvSICQv///////////wCDIhJCgYCAgICAgPj/AFRxRQRAIAUgAUKAgICAgICABIMiA1BxIgUgAkKAgICAgICABINQIBJCgICAgICAgPj/AFZxIgZyBEAgACAEQQFyIgQ2ApiIBAsCQCATQoGAgICAgID4/wBUDQAgBiADQgBSIBJCgYCAgICAgPj/AFRyckUNACASQoGAgICAgID4/wBUBEAgASECDAELIAUgBkVyRQRAIAEhAgwBCyASIBNUBEAgASECDAELIA4gDyASIBNRGyAPIAEgAlQbvSECCyACQoCAgICAgIAEhL8MAQsCQCAOmUQAAAAAAADwf2EgD0QAAAAAAAAAAGFxRQRAIA5EAAAAAAAAAABiDQEgD5lEAAAAAAAA8H9iDQELIAAgBEEBciIENgKYiAREAAAAAAAA+P8MAQsgDiAPogshDiAAIARBCHZBOHFqIA45A9iHBCAAIAAoApyIBEEDIARBCnZBDnEiBHRBf3NxQQFBAkEAIA69QgGGQoCAgICAgIBwWhsgDkQAAAAAAAAAAGEbIAR0cjYCnIgEIAhBEGokAAw2CyMAQRBrIggkACAAIAApA7iIBEEIIAhBCGoQ6QQhBgJ8IAAoApyIBCAAKAKYiAQiBUEKdkEOcXZBA3FBA0YEQCAFQcEAciEFRAAAAAAAAPj/DAELIAAgBUELdkEHcUEDdGorA9iHBAshDiAGKwAAIQ8gACAFQf/xfnEiBTYCmIgEAkAgAAJ/AkAgDr1C////////////AINCgICAgICAgPj/AFYNACAPvUL///////////8Ag0KAgICAgICA+P8AVg0AIA4gD2VFDQIgBUGAAnIgBSAOIA9jGyIFQYCAAXIgBSAOIA9hGwwBCyAFQYGKAXILNgKYiAQLIAhBEGokAAw1CyMAQRBrIggkACAAIAApA7iIBEEIIAhBCGoQ6QQhBQJ8IAAoApyIBCIGIAAoApiIBCIEQQp2QQ5xdkEDcUEDRgRAIARBwQByIQREAAAAAAAA+P8MAQsgACAEQQt2QQdxQQN0aisD2IcECyEOIARB//F+cSEEAkAgBgJ/AkAgDr1C////////////AINCgICAgICAgPj/AFYNACAFKwAAIg+9Qv///////////wCDQoCAgICAgID4/wBWDQAgBEGAAnIgBCAOIA9jGyIFQYCAAXIgBSAOIA9hGyAEIA4gD2UbDAELIARBgYoBcgsiBEEKdkEOcSIFdkEDcUEDRwRAIABBAyAFdCAGcjYCnIgEDAELIARBvntxQcEAciEECyAAIARBgBBqQYDwAHEgBEH/j39xcjYCmIgEIAhBEGokAAw0CyMAQRBrIggkAAJ8IAAoApyIBCAAKAKYiAQiBEEKdkEOcXZBA3FBA0YEQCAAIARBvntxQcEAcjYCmIgERAAAAAAAAPj/DAELIAAgBEELdkEHcUEDdGorA9iHBAshDiAAIAApA7iIBEEIIAhBCGoQ6QQrAAAhDyAAIAAoApiIBEH/e3EiBDYCmIgEAnwgDr0iAUL///////////8AgyITQoCAgICAgID4/wBWIgVFIA+9IgJC////////////AIMiEkKBgICAgICA+P8AVHFFBEAgBSABQoCAgICAgIAEgyIDUHEiBSACQoCAgICAgIAEg1AgEkKAgICAgICA+P8AVnEiBnIEQCAAIARBAXIiBDYCmIgECwJAIBNCgYCAgICAgPj/AFQNACAGIANCAFIgEkKBgICAgICA+P8AVHJyRQ0AIBJCgYCAgICAgPj/AFQEQCABIQIMAQsgBSAGRXJFBEAgASECDAELIBIgE1QEQCABIQIMAQsgDiAPIBIgE1EbIA8gASACVBu9IQILIAJCgICAgICAgASEvwwBCwJAIA6ZRAAAAAAAAPB/Yg0AIA+ZRAAAAAAAAPB/Yg0AIAEgAoVCAFMNACAAIARBAXIiBDYCmIgERAAAAAAAAPj/DAELIA4gD6ELIQ4gACAEQQh2QThxaiAOOQPYhwQgACAAKAKciARBAyAEQQp2QQ5xIgR0QX9zcUEBQQJBACAOvUIBhkKAgICAgICAcFobIA5EAAAAAAAAAABhGyAEdHI2ApyIBCAIQRBqJAAMMwsjAEEQayIIJAAgACAAKQO4iARBCCAIQQhqEOkEKwAAIQ4gAAJ/IAAoApyIBCIGIAAoApiIBCIEQQp2QQ5xdkEDcUEDRgRARAAAAAAAAPj/IQ8gBEG+e3FBwQByDAELIAAgBEELdkEHcUEDdGorA9iHBCEPIARB/3txCyIHNgKYiAQCfCAOvSIBQv///////////wCDIhNCgICAgICAgPj/AFYiBEUgD70iAkL///////////8AgyISQoGAgICAgID4/wBUcUUEQCAEIAFCgICAgICAgASDIgNQcSIEIAJCgICAgICAgASDUCASQoCAgICAgID4/wBWcSIFcgRAIAAgB0EBciIHNgKYiAQLAkAgE0KBgICAgICA+P8AVA0AIAUgA0IAUiASQoGAgICAgID4/wBUcnJFDQAgEkKBgICAgICA+P8AVARAIAEhAgwBCyAEIAVFckUEQCABIQIMAQsgEiATVARAIAEhAgwBCyAOIA8gEiATURsgDyABIAJUG70hAgsgAkKAgICAgICABIS/DAELAkAgDplEAAAAAAAA8H9iDQAgD5lEAAAAAAAA8H9iDQAgASAChUIAUw0AIAAgB0EBciIHNgKYiAREAAAAAAAA+P8MAQsgDiAPoQshDiAAIAdBCHZBOHFqIA45A9iHBCAAIAZBAyAHQQp2QQ5xIgd0QX9zcUEBQQJBACAOvUIBhkKAgICAgICAcFobIA5EAAAAAAAAAABhGyAHdHI2ApyIBCAIQRBqJAAMMgsjAEEQayIIJAACfCAAKAKciAQgACgCmIgEIgRBCnZBDnF2QQNxQQNGBEAgACAEQb57cUHBAHI2ApiIBEQAAAAAAAD4/wwBCyAAIARBC3ZBB3FBA3RqKwPYhwQLIQ4gACAAKQO4iARBCCAIQQhqEOkEKwAAIQ8gACAAKAKYiARB/3txIgQ2ApiIBAJ8IA69IgFC////////////AIMiE0KAgICAgICA+P8AViIFRSAPvSICQv///////////wCDIhJCgYCAgICAgPj/AFRxRQRAIAUgAUKAgICAgICABIMiA1BxIgUgAkKAgICAgICABINQIBJCgICAgICAgPj/AFZxIgZyBEAgACAEQQFyIgQ2ApiIBAsCQCATQoGAgICAgID4/wBUDQAgBiADQgBSIBJCgYCAgICAgPj/AFRyckUNACASQoGAgICAgID4/wBUBEAgASECDAELIAUgBkVyRQRAIAEhAgwBCyASIBNUBEAgASECDAELIA4gDyASIBNRGyAPIAEgAlQbvSECCyACQoCAgICAgIAEhL8MAQsCQAJAIA5EAAAAAAAAAABhIA9EAAAAAAAAAABhcUUEQCAOmUQAAAAAAADwf2INASAPmUQAAAAAAADwf2INAgsgACAEQQFyIgQ2ApiIBEQAAAAAAAD4/wwCCyAPRAAAAAAAAAAAYg0AIAAgBEEEciIENgKYiAQLIA4gD6MLIQ4gACAEQQh2QThxaiAOOQPYhwQgACAAKAKciARBAyAEQQp2QQ5xIgR0QX9zcUEBQQJBACAOvUIBhkKAgICAgICAcFobIA5EAAAAAAAAAABhGyAEdHI2ApyIBCAIQRBqJAAMMQsjAEEQayIIJAAgACAAKQO4iARBCCAIQQhqEOkEKwAAIQ4gAAJ/IAAoApyIBCIGIAAoApiIBCIEQQp2QQ5xdkEDcUEDRgRARAAAAAAAAPj/IQ8gBEG+e3FBwQByDAELIAAgBEELdkEHcUEDdGorA9iHBCEPIARB/3txCyIHNgKYiAQCfCAOvSIBQv///////////wCDIhNCgICAgICAgPj/AFYiBEUgD70iAkL///////////8AgyISQoGAgICAgID4/wBUcUUEQCAEIAFCgICAgICAgASDIgNQcSIEIAJCgICAgICAgASDUCASQoCAgICAgID4/wBWcSIFcgRAIAAgB0EBciIHNgKYiAQLAkAgE0KBgICAgICA+P8AVA0AIAUgA0IAUiASQoGAgICAgID4/wBUcnJFDQAgEkKBgICAgICA+P8AVARAIAEhAgwBCyAEIAVFckUEQCABIQIMAQsgEiATVARAIAEhAgwBCyAOIA8gEiAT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A3RqKwPYhwQhDyAJQf97cQshCQJ8IA69IgFC////////////AIMiEkKAgICAgICA+P8AViIHRSAPvSICQv///////////wCDIgNCgYCAgICAgPj/AFRxRQRAIAcgAUKAgICAgICABIMiE1BxIgYgAkKAgICAgICABINQIANCgICAgICAgPj/AFZxIgVyIQcCQCASQoGAgICAgID4/wBUDQAgE0IAUiADQoGAgICAgID4/wBUciAFckEBcUUNACADQoGAgICAgID4/wBUBEAgASECDAELIAYgBUEBc3JFBEAgASECDAELIAMgElQEQCABIQIMAQsgDiAPIAMgElEbIA8gASACVBu9IQILIAcgCXIhCSACQoCAgICAgIAEhL8MAQsCQAJAIA5EAAAAAAAAAABhIA9EAAAAAAAAAABhcUUEQCAOmUQAAAAAAADwf2INASAPmUQAAAAAAADwf2INAgsgCUEBciEJRAAAAAAAAPj/DAILIAkgCUEEciAPRAAAAAAAAAAAYhshCQsgDiAPowshDiAAIAlBC3YgCGoiB0EHcUEDdGogDjkD2IcEIAAgBEEDIAdBAXRBDnEiB3RBf3NxQQFBAkEAIA69QgGGQoCAgICAgIBwWhsgDkQAAAAAAAAAAGEbIAd0ciIENgKciAQCQCAEIAlBCnZBDnEiB3ZBA3FBA0cEQCAAIARBAyAHdHI2ApyIBAwBCyAJQb57cUHBAHIhCQsgACAJQYAQakGA8ABxIAlB/49/cXI2ApiIBAwcCyMAQRBrIggkAAJ8IAAoApyIBCAAKAKYiAQiBEEKdkEOcXZBA3FBA0YEQCAAIARBvntxQcEAcjYCmIgERAAAAAAAAPj/DAELIAAgBEELdkEHcUEDdGorA9iHBAshDiAAIAApA7iIBEECIAhBDmoQ6QQuAAAhBSAAIAAoApiIBEH/e3EiBDYCmIgEIAW3Ig+9IgJC////////////AIMhEgJ8IA69IgFC////////////AIMiE0KAgICAgICA+P8AViIFRSASQoGAgICAgID4/wBUcUUEQCAFIAFCgICAgICAgASDIgNQcSIFIAJCgICAgICAgASDUCASQoCAgICAgID4/wBWcSIGcgRAIAAgBEEBciIENgKYiAQLAkAgE0KBgICAgICA+P8AVA0AIAYgA0IAUiASQoGAgICAgID4/wBUcnJFDQAgEkKBgICAgICA+P8AVARAIAEhAgwBCyAFIAZFckUEQCABIQIMAQsgEiATVARAIAEhAgwBCyAOIA8gEiATURsgDyABIAJUG70hAgsgAkKAgICAgICABIS/DAELIA4gD6ALIQ4gACAEQQh2QThxaiAOOQPYhwQgACAAKAKciARBAyAEQQp2QQ5xIgR0QX9zcUEBQQJBACAOvUIBhkKAgICAgICAcFobIA5EAAAAAAAAAABhGyAEdHI2ApyIBCAIQRBqJAAMGwsjAEEQayIIJAACfCAAKAKciAQgACgCmIgEIgRBCnZBDnF2QQNxQQNGBEAgACAEQb57cUHBAHI2ApiIBEQAAAAAAAD4/wwBCyAAIARBC3ZBB3FBA3RqKwPYhwQLIQ4gACAAKQO4iARBAiAIQQ5qEOkELgAAIQUgACAAKAKYiARB/3txIgQ2ApiIBAJ8IA69IgFC////////////AIMiE0KAgICAgICA+P8AViIGRSAFtyIPvSICQv///////////wCDIhJCgYCAgICAgPj/AFRxRQRAIAYgAUKAgICAgICABIMiA1BxIgYgAkKAgICAgICABINQIBJCgICAgICAgPj/AFZxIgVyBEAgACAEQQFyIgQ2ApiIBAsCQCATQoGAgICAgID4/wBUDQAgA0IAUiASQoGAgICAgID4/wBUciAFckEBcUUNACASQoGAgICAgID4/wBUBEAgASECDAELIAYgBUEBc3JFBEAgASECDAELIBIgE1QEQCABIQIMAQsgDiAPIBIgE1EbIA8gASACVBu9IQILIAJCgICAgICAgASEvwwBCyAOIA+iIAVFIA6ZRAAAAAAAAPB/YXFFDQAaIAAgBEEBciIENgKYiAREAAAAAAAA+P8LIQ4gACAEQQh2QThxaiAOOQPYhwQgACAAKAKciARBAyAEQQp2QQ5xIgR0QX9zcUEBQQJBACAOvUIBhkKAgICAgICAcFobIA5EAAAAAAAAAABhGyAEdHI2ApyIBCAIQRBqJAAMGgsjAEEQayIIJAAgACAAKQO4iARBAiAIQQ5qEOkEIQYCfCAAKAKciAQgACgCmIgEIgVBCnZBDnF2QQNxQQNGBEAgBUHBAHIhBUQAAAAAAAD4/wwBCyAAIAVBC3ZBB3FBA3RqKwPYhwQLIQ4gBi4AACEGIAAgBUH/8X5xIgU2ApiIBAJAIAACfwJAIA69Qv///////////wCDQoCAgICAgID4/wBWDQAgBrciD71C////////////AINCgICAgICAgPj/AFYNACAOIA9lRQ0CIAVBgAJyIAUgDiAPYxsiBUGAgAFyIAUgDiAPYRsMAQsgBUGBigFyCzYCmIgECyAIQRBqJAAMGQsjAEEQayIIJAAgACAAKQO4iARBAiAIQQ5qEOkEIQUCfCAAKAKciAQiBiAAKAKYiAQiBEEKdkEOcXZBA3FBA0YEQCAEQcEAciEERAAAAAAAAPj/DAELIAAgBEELdkEHcUEDdGorA9iHBAshDiAEQf/xfnEhBAJAIAYCfwJAIA69Qv///////////wCDQoCAgICAgID4/wBWDQAgBS4AALciD71C////////////AINCgICAgICAgPj/AFYNACAEQYACciAEIA4gD2MbIgVBgIABciAFIA4gD2EbIAQgDiAPZRsMAQsgBEGBigFyCyIEQQp2QQ5xIgV2QQNxQQNHBEAgAEEDIAV0IAZyNgKciAQMAQsgBEG+e3FBwQByIQQLIAAgBEGAEGpBgPAAcSAEQf+Pf3FyNgKYiAQgCEEQaiQADBgLIwBBEGsiCCQAAnwgACgCnIgEIAAoApiIBCIEQQp2QQ5xdkEDcUEDRgRAIAAgBEG+e3FBwQByNgKYiAREAAAAAAAA+P8MAQsgACAEQQt2QQdxQQN0aisD2IcECyEOIAAgACkDuIgEQQIgCEEOahDpBC4AACEFIAAgACgCmIgEQf97cSIENgKYiAQgBbciD70iAkL///////////8AgyESAnwgDr0iAUL///////////8AgyITQoCAgICAgID4/wBWIgVFIBJCgYCAgICAgPj/AFRxRQRAIAUgAUKAgICAgICABIMiA1BxIgUgAkKAgICAgICABINQIBJCgICAgICAgPj/AFZxIgZyBEAgACAEQQFyIgQ2ApiIBAsCQCATQoGAgICAgID4/wBUDQAgBiADQgBSIBJCgYCAgICAgPj/AFRyckUNACASQoGAgICAgID4/wBUBEAgASECDAELIAUgBkVyRQRAIAEhAgwBCyASIBNUBEAgASECDAELIA4gDyASIBNRGyAPIAEgAlQbvSECCyACQoCAgICAgIAEhL8MAQsgDiAPoQshDiAAIARBCHZBOHFqIA45A9iHBCAAIAAoApyIBEEDIARBCnZBDnEiBHRBf3NxQQFBAkEAIA69QgGGQoCAgICAgIBwWhsgDkQAAAAAAAAAAGEbIAR0cjYCnIgEIAhBEGokAAwXCyMAQRBrIggkACAAIAApA7iIBEECIAhBDmoQ6QQuAAC3IQ8CfCAAKAKciAQiBiAAKAKYiAQiBEEKdkEOcXZBA3FBA0YEQCAEQb57cUHBAHIhB0QAAAAAAAD4/wwBCyAEQf97cSEHIAAgBEELdkEHcUEDdGorA9iHBAshDiAAIAc2ApiIBAJ8IA+9IgFC////////////AIMiE0KAgICAgICA+P8AViIERSAOvSICQv///////////wCDIhJCgYCAgICAgPj/AFRxRQRAIAQgAUKAgICAgICABIMiA1BxIgQgAkKAgICAgICABINQIBJCgICAgICAgPj/AFZxIgVyBEAgACAHQQFyIgc2ApiIBAsCQCATQoGAgICAgID4/wBUDQAgBSADQgBSIBJCgYCAgICAgPj/AFRyckUNACASQoGAgICAgID4/wBUBEAgASECDAELIAQgBUVyRQRAIAEhAgwBCyASIBNUBEAgASECDAELIA8gDiASIBNRGyAOIAEgAlQbvSECCyACQoCAgICAgIAEhL8MAQsgDyAOoQshDiAAIAdBCHZBOHFqIA45A9iHBCAAIAZBAyAHQQp2QQ5xIgd0QX9zcUEBQQJBACAOvUIBhkKAgICAgICAcFobIA5EAAAAAAAAAABhGyAHdHI2ApyIBCAIQRBqJAAMFgsjAEEQayIIJAACfCAAKAKciAQgACgCmIgEIgRBCnZBDnF2QQNxQQNGBEAgACAEQb57cUHBAHI2ApiIBEQAAAAAAAD4/wwBCyAAIARBC3ZBB3FBA3RqKwPYhwQLIQ4gACAAKQO4iARBAiAIQQ5qEOkELgAAIQUgACAAKAKYiARB/3txIgQ2ApiIBAJ8IA69IgFC////////////AIMiE0KAgICAgICA+P8AViIGRSAFtyIPvSICQv///////////wCDIhJCgYCAgICAgPj/AFRxRQRAIAYgAUKAgICAgICABIMiA1BxIgYgAkKAgICAgICABINQIBJCgICAgICAgPj/AFZxIgVyBEAgACAEQQFyIgQ2ApiIBAsCQCATQoGAgICAgID4/wBUDQAgA0IAUiASQoGAgICAgID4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AwAgAykDCBDVASECIANBEGokACACCz0BAX8jAEEQayIDJAAgAyAAIAEgAhCIBSAAIAAgASADKQMAIAMpAwgQ1QFBBEEAEOcEIQAgA0EQaiQAIAALPQEBfyMAQRBrIgMkACADIAAgASACEIgFIAAgACABIAMpAwAgAykDCBDVAUEIQQAQ5wQhACADQRBqJAAgAAs9AQF/IwBBEGsiAyQAIAMgACABIAIQiAUgACAAIAEgAykDACADKQMIENUBQQRBARDnBCEAIANBEGokACAACz0BAX8jAEEQayIDJAAgAyAAIAEgAhCIBSAAIAAgASADKQMAIAMpAwgQ1QFBCEEBEOcEIQAgA0EQaiQAIAALYAEBfyMAQRBrIgMkACABQoCAgAaDQoCAgAZRBH8gACABp0EDdkHwAHFqQaABagUgAyAAIAEgAhCIBSAAIAAgASADKQMAIAMpAwgQ1QFBCEEAEOcECyEAIANBEGokACAAC2cBAX8jAEEQayIDJAACfyABQoCAgAaDQoCAgAZRBEAgACABp0EHdkEfcS0A8KQBakEYagwBCyADIAAgASACEIgFIAAgACABIAMpAwAgAykDCBDVAUEBQQAQ5wQLIQAgA0EQaiQAIAALZwEBfyMAQRBrIgMkAAJ/IAFCgICABoNCgICABlEEQCAAIAGnQQd2QR9xLQDwpAFqQRhqDAELIAMgACABIAIQiAUgACAAIAEgAykDACADKQMIENUBQQFBARDnBAshACADQRBqJAAgAAtfAQF/IwBBEGsiBCQAIAFCgICABoNCgICABlEEfyAAIAGnQQR2QfgAcWpBGGoFIAQgACABIAIQiAUgACAAIAEgBCkDACAEKQMIENUBIANBABDnBAshACAEQRBqJAAgAAtfAQF/IwBBEGsiAyQAIAFCgICABoNCgICABlEEfyAAIAGnQQR2QfgAcWpBGGoFIAMgACABIAIQiAUgACAAIAEgAykDACADKQMIENUBQQJBABDnBAshACADQRBqJAAgAAtfAQF/IwBBEGsiAyQAIAFCgICABoNCgICABlEEfyAAIAGnQQR2QfgAcWpBGGoFIAMgACABIAIQiAUgACAAIAEgAykDACADKQMIENUBQQRBABDnBAshACADQRBqJAAgAAtfAQF/IwBBEGsiAyQAIAFCgICABoNCgICABlEEfyAAIAGnQQR2QfgAcWpBGGoFIAMgACABIAIQiAUgACAAIAEgAykDACADKQMIENUBQQhBABDnBAshACADQRBqJAAgAAuGAgIBfwF+IwBBEGsiAyQAAn8gAULAAINCAFIEQCAAIAGnQQR2QfgAcWpBGGogAUKAgIAGg0KAgIAGUQ0BGiADIAAgASACEIgFIAAgACABIAMpAwAgAykDCBDVAUEIQQAQ5wQMAQsgAUKAgIAGgyEEIAFCIINQBEAgACABp0EEdkH4AHFqQRhqIARCgICABlENARogAyAAIAEgAhCIBSAAIAAgASADKQMAIAMpAwgQ1QFBBEEAEOcEDAELIAAgAadBBHZB+ABxakEYaiAEQoCAgAZRDQAaIAMgACABIAIQiAUgACAAIAEgAykDACADKQMIENUBQQJBABDnBAshACADQRBqJAAgAAtfAQF/IwBBEGsiAyQAIAFCgICABoNCgICABlEEfyAAIAGnQQR2QfgAcWpBGGoFIAMgACABIAIQiAUgACAAIAEgAykDACADKQMIENUBQQJBARDnBAshACADQRBqJAAgAAtfAQF/IwBBEGsiAyQAIAFCgICABoNCgICABlEEfyAAIAGnQQR2QfgAcWpBGGoFIAMgACABIAIQiAUgACAAIAEgAykDACADKQMIENUBQQRBARDnBAshACADQRBqJAAgAAtfAQF/IwBBEGsiAyQAIAFCgICABoNCgICABlEEfyAAIAGnQQR2QfgAcWpBGGoFIAMgACABIAIQiAUgACAAIAEgAykDACADKQMIENUBQQhBARDnBAshACADQRBqJAAgAAuGAgIBfwF+IwBBEGsiAyQAAn8gAULAAINCAFIEQCAAIAGnQQR2QfgAcWpBGGogAUKAgIAGg0KAgIAGUQ0BGiADIAAgASACEIgFIAAgACABIAMpAwAgAykDCBDVAUEIQQEQ5wQMAQsgAUKAgIAGgyEEIAFCIINQBEAgACABp0EEdkH4AHFqQRhqIARCgICABlENARogAyAAIAEgAhCIBSAAIAAgASADKQMAIAMpAwgQ1QFBBEEBEOcEDAELIAAgAadBBHZB+ABxakEYaiAEQoCAgAZRDQAaIAMgACABIAIQiAUgACAAIAEgAykDACADKQMIENUBQQJBARDnBAshACADQRBqJAAgAAtgAQF/IwBBEGsiAyQAIAFCgICABoNCgICABlEEfyAAIAGnQQN2QfABcWpBoAFqBSADIAAgASACEIgFIAAgACABIAMpAwAgAykDCBDVAUEEQQAQ5wQLIQAgA0EQaiQAIAALYAEBfyMAQRBrIgMkACABQoCAgAaDQoCAgAZRBH8gACABp0EDdkHwAXFqQaABagUgAyAAIAEgAhCIBSAAIAAgASADKQMAIAMpAwgQ1QFBCEEAEOcECyEAIANBEGokACAAC2ABAX8jAEEQayIDJAAgAUKAgIAGg0KAgIAGUQR/IAAgAadBA3ZB8AFxakGgAWoFIAMgACABIAIQiAUgACAAIAEgAykDACADKQMIENUBQRBBABDnBAshACADQRBqJAAgAAtgAQF/IwBBEGsiAyQAIAFCgICABoNCgICABlEEfyAAIAGnQQN2QfABcWpBoAFqBSADIAAgASACEIgFIAAgACABIAMpAwAgAykDCBDVAUEQQQEQ5wQLIQAgA0EQaiQAIAALgAEBAn8jAEEQayIDJAACQCABQoCAgAaDQoCAgAZRBEAgACABp0EDdkHwAXFqQaABaiEEDAELIAMgACABIAIQiAUgACAAIAEgAykDACADKQMIENUBIgFBEBDTBCABQg+DUARAIAAgARDdBCIEDQELIAAgARCbBwALIANBEGokACAEC5EBAQN/IwBBEGsiAyQAIAGnIgRBHHZBA3EhBQJ/IAFCgICABoNCgICABlEEQCAEQQd2IQQgAEEYaiEAIAVFBEAgACAEQR9xLQDwpAFqDAILIAAgBEEPcUEDdGoMAQsgAyAAIAEgAhCIBSAAIAAgASADKQMAIAMpAwgQ1QFBASAFdEEAEOcECyEAIANBEGokACAAC5EBAQN/IwBBEGsiAyQAIAGnIgRBHHZBA3EhBQJ/IAFCgICABoNCgICABlEEQCAEQQd2IQQgAEEYaiEAIAVFBEAgACAEQR9xLQDwpAFqDAILIAAgBEEPcUEDdGoMAQsgAyAAIAEgAhCIBSAAIAAgASADKQMAIAMpAwgQ1QFBASAFdEEBEOcECyEAIANBEGokACAAC7cBAQF/AkAgAUIHg0IHUg0AIAFCgICABoNCgICABlINACABQgeIQgeDIgFCAVYNACABp0EBRgRAAkAjAEEQayIEJAACQCAALQDAiwRBAUcEQEEBIAQQiQINASAAIAQ0AgggBCkDAEKAlOvcA358QgN+IgFCIIg3AyggACABQv////8PgzcDGCAAQgA3AyAgBEEQaiQADAILIAAQmQcAC0HnywBBwABB8ukAENwBAAsLDwsgABCcBwALuQ8CA34GfyMAQdAAayIHJAAgAUEAOgAAIAEgASgCECIGQQFqNgIQIAYEQCABIAEoAgQiBiABKAIUakGAgAFBgIABIAYgBkGAgAFOG2tBrY0BQQAQwAggASgCBGo2AgQLAn8gACgCoAMiBkUEQCABKQMYIQRBAAwBCyAAKQMAIgMgASkDGCIEIAMgBFYbIAIgBikDEEI1iEIPgyADfCIDIAIgA1QbVAshCyAAKQOoAyIDIAQgAyAEVRsiBSACIAApA7gDIAN8IgMgAiADUxsiA1MhCAJAIAZFDQAgAyAFVQ0AQQAhCAJAAkAgBikDEEIoiKdB/w9xIgpBB2sOxQEBAgICAgICAgECAgICAgICAQICAgICAgIBAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIBAQEBAQEBAQIBAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAQICAgICAgICAgICAgIBAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAQECAgICAgEBAQALIApBoQNrDgkAAQEBAQEBAQABCyAAKQM4IgMgBCADIARWGyACIANCCH0iAyACIANUG1QhCAsgACkDsAMiAyAEIAMgBFUbIgUgAiAAKQPAAyADfCIDIAIgA1MbIgNTIQoCQCAGRQ0AIAMgBVUNAEEAIQoCQCAGKQMQQiiIp0H/D3EiBkHIAU0EQCAGQQZrDpcBAQICAgICAgIBAgICAgICAgECAgICAgICAQICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIBAQEBAQEBAQICAgICAgICAQICAgICAgIBAgECAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgECAQILAkAgBkGgA2sOCQECAgICAgICAQALIAZB6AFGDQAgBkHJAUcNAQsgACkDOCIDIAQgAyAEVhsgAiADQgh8IgMgAiADVBtUIQoLIAIgACkDoIsEIgNCAXwiBVMhACADIARVIQYCQEGUqgItAABBAUcNACALBEAgASABKAIEIgkgASgCFGpBgIABQYCAASAJIAlBgIABThtrQYoxQQAQwAggASgCBGo2AgQLIAgEQCABIAEoAgQiCSABKAIUakGAgAFBgIABIAkgCUGAgAFOG2tBjzFBABDACCABKAIEajYCBAsgCkUNACABIAEoAgQiCSABKAIUakGAgAFBgIABIAkgCUGAgAFOG2tBlDFBABDACCABKAIEajYCBAsgAiAFIAAbIQUgAyAEIAYbIQQgASgCBCEAIAEoAhQhBiABKQMYIQMgByACQgF9NwM4IAcgAzcDMCABIAAgBmpBgIABQYCAASAAIABBgIABThtrQbAMIAdBMGoQwAggASgCBGoiADYCBAJAQZSqAi0AAEEBRw0AIAsgCCAKcnJBAXFFDQAgASABKAIUIABqQYCAAUGAgAEgACAAQYCAAU4ba0GaMUEAEMAIIAEoAgRqNgIECyAHQUBrIQACfwJAAn9CgICAgICAgIAQIQNB5QAgAiABKQMYfSICQoCAgICAgICAkH9aDQAaIAJCgICAgICAgBJaBEBCgICAgICAgAIhA0HwAAwBCyACQoCAgICAoAJaBEBCgICAgIAgIQNB9AAMAQsgAkKAgICAJFoEQEKAgICABCEDQecADAELIAJCgIDABFoEQEKAgMAAIQNB7QAMAQsgAkKAyABUDQFCgAghA0HrAAshBiAAIANCAYggAnwgA4AQwQIiACAGOgAAIABBAWoMAQsgACACEMECC0EAOgAAIAEoAgQhACABKAIUIQYgB0EqQSAgBCAFUxs2AiAgByAHQUBrNgIkIAEgACAGakGAgAFBgIABIAAgAEGAgAFOG2tB/4UBIAdBIGoQwAggASgCBGoiADYCBEEAIQZB3IkOLQAAQQFGBEAgASgCFCEIIAcgASgCDLcgASgCCLejRAAAAAAAAFlAopv8AjYCECABIAAgCGpBgIABQYCAASAAIABBgIABThtrQYaHASAHQRBqEMAIIAEoAgRqIgA2AgQLIAEpAyAiAkIEg0IAUgRAIAEgASgCFCAAakGAgAFBgIABIAAgAEGAgAFOG2tB8ypBABDACCABKAIEaiIANgIEQQEhBiABKQMgIQILIAJCAoNCAFIEfiABIAEoAhQgAGpBgIABQYCAASAAIABBgIABThtrQYESQQAQwAggASgCBGoiADYCBCAGQQFqIQYgASkDIAUgAgtCAFkEQCABIAEoAhQgAGpBgIABQYCAASAAIABBgIABThtrQfARQQAQwAggASgCBGoiADYCBCAGQQFqIQYLA0AgASABKAIUIABqQYCAAUGAgAEgACAAQYCAAU4ba0GLhwFBABDACCABKAIEaiIANgIEIAZBAWoiBkEERw0ACyABKAIoIgYEQCABKAIUIQggByAGKAIgNgIAIAEgACAIakGAgAFBgIABIAAgAEGAgAFOG2tB9icgBxDACCABKAIEajYCBAsgB0HQAGokAAsdAQF+IAEgACkAACIDUQRAIAAgAjcAAAsgASADUQsbACAAIAEQGiIBQQBIBEBByLMPQR02AgALIAELrAIAIABBADYC3JMEIABCADcDoIsEIABCADcDqAMgAEIANwMQIABCADcDsAMgAEIANwO4AyAAQgA3A8ADIABCADcCzAMgAEEAOgDUAyAAQYKggAg2AgwgAEEYakEAQYAB/AsAIABCADcDmIsEIABCADcDkIsEIABCADcDyIgEIABBgD82AsCIBCAAQaABakEAQYAC/AsAIABB/wQ2ArCIBCAAQoCAgIBwNwOYiAQgAEKAgICAgICAfDcDkIgEIABCgICAgICAgHw3A4iIBCAAQoCAgICAgIB8NwOAiAQgAEKAgICAgICAfDcD+IcEIABCgICAgICAgHw3A/CHBCAAQoCAgICAgIB8NwPohwQgAEKAgICAgICAfDcD4IcEIABCgICAgICAgHw3A9iHBAt6AQF/AkAgAEEBayIBQT9PDQBC/////4eAgIDAACABrYinQQFxRQ0AIAFBAnQoArC3AQ8LIABBIGsiAUEgTQRAQYiuD0Ga6AAvAAA7AQBBgK4PQZLoACkAADcDAEGJrg8gAa0QwgJBgK4PDwtBgK4PIACsEMICQYCuDwvnBwIDfwJ+IwBB4AdrIgMkABDqASADQShqQQBBuAf8CwAgAyACNgI4IAMgATYCMAJAAkAgAUELSw0AQQEgAXRBsBNxRQ0AIAMgACkDoIsENwNAQeCJDigCAEUNASABEKYFIQQgAyAAKQOgiwQ3AxggAyACNgIUIAMgBDYCEEH+ygBB1wBBgAggA0EQahCEAwwBC0HgiQ4oAgBFDQAgARCmBSEEIAMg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LAAKIAQtAKoBbGoiBSAFQYCAAk4bIAVBgIB+SBs7AKoBIARBgIB+Qf//ASAALAANIAQtAK0BbCAALAAMIAQtAKwBbGoiBSAFQYCAAk4bIAVBgIB+SBs7AKwBIARBgIB+Qf//ASAALAAPIAQtAK8BbCAALAAOIAQtAK4BbGoiACAAQYCAAk4bIABBgIB+SBs7AK4BC+wBAQh/IAFCIINQBEAgABCcBwALIAAgASACEJ4FIgQvAQIhBSAELwEAIQYgBC8BBiEHIAQvAQQhCSAELwEKIQggBC8BCCEKIAAgAadBD3FBBHRqIgAvAK4BIQsgACAELwEMIAQvAQ5rOwCuASAALwCsASEEIAAgCiAIazsArAEgAC8AqgEhCCAAIAkgB2s7AKoBIAAvAKgBIQcgACAGIAVrOwCoASAALwCmASEFIAAgBCALazsApgEgAC8ApAEhBCAAIAcgCGs7AKQBIAAvAKIBIQYgACAEIAVrOwCiASAAIAAvAKABIAZrOwCgAQuEAQEEfyABQiCDUARAIAAQnAcACyAAIAEgAhCeBSIEKAIEIQUgBCgCACEGIAAgAadBD3FBBHRqIgAoAKwBIQcgACAEKAIIIAQoAgxrNgCsASAAKACoASEEIAAgBiAFazYAqAEgACgApAEhBSAAIAQgB2s2AKQBIAAgACgAoAEgBWs2AKABC0EBAX8gAUIgg1AEQCAAEJwHAAsgACABp0EPcUEEdGoiBEGgAWogACABIAIQngUiABDcBSAEQagBaiAAQQhqENwFC80CAQF/AkAgACABLAAAIgIEfyACQQBODQFBACAALQAAawVBAAs6AAALAkAgASwAASICBEAgAkEATg0BIABBACAALQABazoAAQwBCyAAQQA6AAELAkAgASwAAiICBEAgAkEATg0BIABBACAALQACazoAAgwBCyAAQQA6AAILAkAgASwAAyICBEAgAkEATg0BIABBACAALQADazoAAwwBCyAAQQA6AAMLAkAgASwABCICBEAgAkEATg0BIABBACAALQAEazoABAwBCyAAQQA6AAQLAkAgASwABSICBEAgAkEATg0BIABBACAALQAFazoABQwBCyAAQQA6AAULAkAgASwABiICBEAgAkEATg0BIABBACAALQAGazoABgwBCyAAQQA6AAYLAkAgASwAByIBBEAgAUEATg0BIABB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B0gbOgACIABBf0EAIAQgBUgbOgABIABBf0EAIAIgA0gbOgAACw4AIAAgASACQbcDELAFC8gBAQd/IAEuAAAhAiABLgACIQMgAS4ABCEEIAEuAAYhBSABLgAIIQYgAS4ACiEHIAEuAAwhCCAAQX9BACAALgAOIAEuAA5KGzsADiAAQX9BACAALgAMIAhKGzsADCAAQX9BACAALgAKIAdKGzsACiAAQX9BACAALgAIIAZKGzsACCAAQX9BACAALgAGIAVKGzsABiAAQX9BACAALgAEIARKGzsABCAAQX9BACAALgACIANKGzsAAiAAQX9BACAALgAAIAJKGzsAAAsOACAAIAEgAkG4AxCwBQvMAwEefyABLQAAIQIgAC0AACEDIAEtAAEhBCAALQABIQUgAS0AAiEGIAAtAAIhByABLQADIQggAC0AAyEJIAEtAAQhCiAALQAEIQsgAS0ABSEMIAAtAAUhDSABLQAGIQ4gAC0ABiEPIAEtAAchECAALQAHIREgAS0ACCESIAAtAAghEyABLQAJIRQgAC0ACSEVIAEtAAohFiAALQAKIRcgAS0ACyEYIAAtAAshGSABLQAMIRogAC0ADCEbIAEtAA0hHCAALQANIR0gAS0ADiEeIAAtAA4hHyAAQX9BACAALQAPIAEtAA9GGzoADyAAQX9BACAeIB9GGzoADiAAQX9BACAcIB1GGzoADSAAQX9BACAaIBtGGzoADCAAQX9BACAYIBlGGzoACyAAQX9BACAWIBdGGzoACiAAQX9BACAUIBVGGzoACSAAQX9BACASIBNGGzoACCAAQX9BACAQIBFGGzoAByAAQX9BACAOIA9GGzoABiAAQX9BACAMIA1GGzoABSAAQX9BACAKIAtGGzoABCAAQX9BACAIIAlGGzoAAyAAQX9BACAGIAdGGzoAAiAAQX9BACAEIAVGGzoAASAAQX9BACACIANGGzoAAAsOACAAIAEgAkG5AxCwBQvIAQEHfyABLwAAIQIgAS8AAiEDIAEvAAQhBCABLwAGIQUgAS8ACCEGIAEvAAohByABLwAMIQggAEF/QQAgAC8ADiABLwAORhs7AA4gAEF/QQAgCCAALwAMRhs7AAwgAEF/QQAgByAALwAKRhs7AAogAEF/QQAgBiAALwAIRhs7AAggAEF/QQAgBSAALwAGRhs7AAYgAEF/QQAgBCAALwAERhs7AAQgAEF/QQAgAyAALwACRhs7AAIgAEF/QQAgAiAALwAARhs7AAALDgAgACABIAJBugMQsAULoAEBB38gAS8AACECIAEvAAIhAyABLwAEIQQgAS8ABiEFIAEvAAghBiABLwAKIQcgAS8ADCEIIAAgAC8ADiABLwAObDsADiAAIAggAC8ADGw7AAwgACAHIAAvAApsOwAKIAAgBiAALwAIbDsACCAAIAUgAC8ABmw7AAYgACAEIAAvAARsOwAEIAAgAyAALwACbDsAAiAAIAIgAC8AAGw7AAALDgAgACABIAJBuwMQsAUL0AMBH38gAS0AACECIAAtAAAhAyABLQABIQQgAC0AASEFIAEtAAIhBiAALQACIQcgAS0AAyEIIAAtAAMhCSABLQAEIQogAC0ABCELIAEtAAUhDCAALQAFIQ0gAS0ABiEOIAAtAAYhDyABLQAHIRAgAC0AByERIAEtAAghEiAALQAIIRMgAS0ACSEUIAAtAAkhFSABLQAKIRYgAC0ACiEXIAEtAAshGCAALQALIRkgAS0ADCEaIAAtAAwhGyABLQANIRwgAC0ADSEdIAEtAA4hHiAALQAOIR8gACABLQAPIgEgAC0ADyIgIAEgIEkbOgAPIAAgHiAfIB4gH0kbOgAOIAAgHCAdIBwgHUkbOgANIAAgGiAbIBogG0kbOgAMIAAgGCAZIBggGUkbOgALIAAgFiAXIBYgF0kbOgAKIAAgFCAVIBQgFUkbOgAJIAAgEiATIBIgE0kbOgAIIAAgECARIBAgEUkbOgAHIAAgDiAPIA4gD0kbOgAGIAAgDCANIAwgDUkbOgAFIAAgCiALIAogC0kbOgAEIAAgCCAJIAggCUkbOgADIAAgBiAHIAYgB0kbOgACIAAgBCAFIAQgBUkbOgABIAAgAiADIAIgA0kbOgAACw4AIAAgASACQbwDELAFC/wCAR5/IAEtAAAhAiAALQAAIQMgAS0AASEEIAAtAAEhBSABLQACIQYgAC0AAiEHIAEtAAMhCCAALQADIQkgAS0ABCEKIAAtAAQhCyABLQAFIQwgAC0ABSENIAEtAAYhDiAALQAGIQ8gAS0AByEQIAAtAAchESABLQAIIRIgAC0ACCETIAEtAAkhFCAALQAJIRUgAS0ACiEWIAAtAAohFyABLQALIRggAC0ACyEZIAEtAAwhGiAALQAMIRsgAS0ADSEcIAAtAA0hHSABLQAOIR4gAC0ADiEfIAAgAC0ADyABLQAPcToADyAAIB4gH3E6AA4gACAcIB1xOgANIAAgGiAbcToADCAAIBggGXE6AAsgACAWIBdxOgAKIAAgFCAVcToACSAAIBIgE3E6AAggACAQIBFxOgAHIAAgDiAPcToABiAAIAwgDXE6AAUgACAKIAtxOgAEIAAgCCAJcToAAyAAIAYgB3E6AAIgACAEIAVxOgABIAAgAiADcToAAAsOACAAIAEgAkG9AxCwBQuQAgEHfyABLwAAIQIgAS8AAiEDIAEvAAQhBCABLwAGIQUgAS8ACCEGIAEvAAohByABLwAMIQggAEH//wMgAC8ADiABLwAOaiIBIAFB//8DTxs7AA4gAEH//wMgCCAALwAMaiIBIAFB//8DTxs7AAwgAEH//wMgByAALwAKaiIBIAFB//8DTxs7AAogAEH//wMgBiAALwAIaiIBIAFB//8DTxs7AAggAEH//wMgBSAALwAGaiIBIAFB//8DTxs7AAYgAEH//wMgBCAALwAEaiIBIAFB//8DTxs7AAQgAEH//wMgAyAALwACaiIBIAFB//8DTxs7AAIgAEH//wMgAiAALwAAaiIBIAFB//8DTxs7AAALDgAgACABIAJBvgMQsAUL0AMBH38gAS0AACECIAAtAAAhAyABLQABIQQgAC0AASEFIAEtAAIhBiAALQACIQcgAS0AAyEIIAAtAAMhCSABLQAEIQogAC0ABCELIAEtAAUhDCAALQAFIQ0gAS0ABiEOIAAtAAYhDyABLQAHIRAgAC0AByERIAEtAAghEiAALQAIIRMgAS0ACSEUIAAtAAkhFSABLQAKIRYgAC0ACiEXIAEtAAshGCAALQALIRkgAS0ADCEaIAAtAAwhGyABLQANIRwgAC0ADSEdIAEtAA4hHiAALQAOIR8gACABLQAPIgEgAC0ADyIgIAEgIEsbOgAPIAAgHiAfIB4gH0sbOgAOIAAgHCAdIBwgHUsbOgANIAAgGiAbIBogG0sbOgAMIAAgGCAZIBggGUsbOgALIAAgFiAXIBYgF0sbOgAKIAAgFCAVIBQgFUsbOgAJIAAgEiATIBIgE0sbOgAIIAAgECARIBAgEUsbOgAHIAAgDiAPIA4gD0sbOgAGIAAgDCANIAwgDUsbOgAFIAAgCiALIAogC0sbOgAEIAAgCCAJIAggCUsbOgADIAAgBiAHIAYgB0sbOgACIAAgBCAFIAQgBUsbOgABIAAgAiADIAIgA0sbOgAACw4AIAAgASACQb8DELAFC6wDAR5/IAEtAAAhAiAALQAAIQMgAS0AASEEIAAtAAEhBSABLQACIQYgAC0AAiEHIAEtAAMhCCAALQADIQkgAS0ABCEKIAAtAAQhCyABLQAFIQwgAC0ABSENIAEtAAYhDiAALQAGIQ8gAS0AByEQIAAtAAchESABLQAIIRIgAC0ACCETIAEtAAkhFCAALQAJIRUgAS0ACiEWIAAtAAohFyABLQALIRggAC0ACyEZIAEtAAwhGiAALQAMIRsgAS0ADSEcIAAtAA0hHSABLQAOIR4gAC0ADiEfIAAgAS0ADyAALQAPQX9zcToADyAAIB4gH0F/c3E6AA4gACAcIB1Bf3NxOgANIAAgGiAbQX9zcToADCAAIBggGUF/c3E6AAsgACAWIBdBf3NxOgAKIAAgFCAVQX9zcToACSAAIBIgE0F/c3E6AAggACAQIBFBf3NxOgAHIAAgDiAPQX9zcToABiAAIAwgDUF/c3E6AAUgACAKIAtBf3NxOgAEIAAgCCAJQX9zcToAAyAAIAYgB0F/c3E6AAIgACAEIAVBf3NxOgABIAAgAiADQX9zcToAAAsOACAAIAEgAkHAAxCwBQvcAwEefyABLQAAIQIgAC0AACEDIAEtAAEhBCAALQABIQUgAS0AAiEGIAAtAAIhByABLQADIQggAC0AAyEJIAEtAAQhCiAALQAEIQsgAS0ABSEMIAAtAAUhDSABLQAGIQ4gAC0ABiEPIAEtAAchECAALQAHIREgAS0ACCESIAAtAAghEyABLQAJIRQgAC0ACSEVIAEtAAohFiAALQAKIRcgAS0ACyEYIAAtAAshGSABLQAMIRogAC0ADCEbIAEtAA0hHCAALQANIR0gAS0ADiEeIAAtAA4hHyAAIAAtAA8gAS0AD2pBAWpBAXY6AA8gACAeIB9qQQFqQQF2OgAOIAAgHCAdakEBakEBdjoADSAAIBogG2pBAWpBAXY6AAwgACAYIBlqQQFqQQF2OgALIAAgFiAXakEBakEBdjoACiAAIBQgFWpBAWpBAXY6AAkgACASIBNqQQFqQQF2OgAIIAAgECARakEBakEBdjoAByAAIA4gD2pBAWpBAXY6AAYgACAMIA1qQQFqQQF2OgAFIAAgCiALakEBakEBdjoABCAAIAggCWpBAWpBAXY6AAMgACAGIAdqQQFqQQF2OgACIAAgBCAFakEBakEBdjoAASAAIAIgA2pBAWpBAXY6AAALDgAgACABIAJBwQMQsAUL0AEBB38gAS8AACECIAEvAAIhAyABLwAEIQQgAS8ABiEFIAEvAAghBiABLwAKIQcgAS8ADCEIIAAgAC8ADiABLwAOakEBakEBdjsADiAAIAggAC8ADGpBAWpBAXY7AAwgACAHIAAvAApqQQFqQQF2OwAKIAAgBiAALwAIakEBakEBdjsACCAAIAUgAC8ABmpBAWpBAXY7AAYgACAEIAAvAARqQQFqQQF2OwAEIAAgAyAALwACakEBakEBdjsAAiAAIAIgAC8AAGpBAWpBAXY7AAALDgAgACABIAJBwgMQsAULuAEBB38gAS4AACECIAEuAAIhAyABLgAEIQQgAS4ABiEFIAEuAAghBiABLgAKIQcgAS4ADCEIIAAgAS4ADiAALgAObEEQdjsADiAAIAggAC4ADGxBEHY7AAwgACAHIAAuAApsQRB2OwAKIAAgBiAALgAIbEEQdjsACCAAIAUgAC4ABmxBEHY7AAYgACAEIAAuAARsQRB2OwAEIAAgAyAALgACbEEQdjsAAiAAIAIgAC4AAGxBEHY7AAALDgAgACABIAJBwwMQsAUL8AIBB38gAS4AACECIAEuAAIhAyABLgAEIQQgAS4ABiEFIAEuAAghBiABLgAKIQcgAS4ADCEIIABBgIB+Qf//ASAALgAOIAEuAA5rIgEgAUGAgAJOGyABQYCAfkgbOwAOIABBgIB+Qf//ASAALgAMIAhrIgEgAUGAgAJOGyABQYCAfkgbOwAMIABBgIB+Qf//ASAALgAKIAdrIgEgAUGAgAJOGyABQYCAfkgbOwAKIABBgIB+Qf//ASAALgAIIAZrIgEgAUGAgAJOGyABQYCAfkgbOwAIIABBgIB+Qf//ASAALgAGIAVrIgEgAUGAgAJOGyABQYCAfkgbOwAGIABBgIB+Qf//ASAALgAEIARrIgEgAUGAgAJOGyABQYCAfkgbOwAEIABBgIB+Qf//ASAALgACIANrIgEgAUGAgAJOGyABQYCAfkgbOwACIABBgIB+Qf//ASAALgAAIAJrIgEgAUGAgAJOGyABQYCAfkgbOwAACw4AIAAgASACQcQDELAFC/wCAR5/IAEtAAAhAiAALQAAIQMgAS0AASEEIAAtAAEhBSABLQACIQYgAC0AAiEHIAEtAAMhCCAALQADIQkgAS0ABCEKIAAtAAQhCyABLQAFIQwgAC0ABSENIAEtAAYhDiAALQAGIQ8gAS0AByEQIAAtAAchESABLQAIIRIgAC0ACCETIAEtAAkhFCAALQAJIRUgAS0ACiEWIAAtAAohFyABLQALIRggAC0ACyEZIAEtAAwhGiAALQAMIRsgAS0ADSEcIAAtAA0hHSABLQAOIR4gAC0ADiEfIAAgAC0ADyABLQAPcjoADyAAIB4gH3I6AA4gACAcIB1yOgANIAAgGiAbcjoADCAAIBggGXI6AAsgACAWIBdyOgAKIAAgFCAVcjoACSAAIBIgE3I6AAggACAQIBFyOgAHIAAgDiAPcjoABiAAIAwgDXI6AAUgACAKIAtyOgAEIAAgCCAJcjoAAyAAIAYgB3I6AAIgACAEIAVyOgABIAAgAiADcjoAAAsOACAAIAEgAkHFAxCwBQvwAgEHfyABLgAAIQIgAS4AAiEDIAEuAAQhBCABLgAGIQUgAS4ACCEGIAEuAAohByABLgAMIQggAEGAgH5B//8BIAEuAA4gAC4ADmoiASABQYCAAk4bIAFBgIB+SBs7AA4gAEGAgH5B//8BIAggAC4ADGoiASABQYCAAk4bIAFBgIB+SBs7AAwgAEGAgH5B//8BIAcgAC4ACmoiASABQYCAAk4bIAFBgIB+SBs7AAogAEGAgH5B//8BIAYgAC4ACGoiASABQYCAAk4bIAFBgIB+SBs7AAggAEGAgH5B//8BIAUgAC4ABmoiASABQYCAAk4bIAFBgIB+SBs7AAYgAEGAgH5B//8BIAQgAC4ABGoiASABQYCAAk4bIAFBgIB+SBs7AAQgAEGAgH5B//8BIAMgAC4AAmoiASABQYCAAk4bIAFBgIB+SBs7AAIgAEGAgH5B//8BIAIgAC4AAGoiASABQYCAAk4bIAFBgIB+SBs7AAALDgAgACABIAJBxgMQsAUL/AIBHn8gAS0AACECIAAtAAAhAyABLQABIQQgAC0AASEFIAEtAAIhBiAALQACIQcgAS0AAyEIIAAtAAMhCSABLQAEIQogAC0ABCELIAEtAAUhDCAALQAFIQ0gAS0ABiEOIAAtAAYhDyABLQAHIRAgAC0AByERIAEtAAghEiAALQAIIRMgAS0ACSEUIAAtAAkhFSABLQAKIRYgAC0ACiEXIAEtAAshGCAALQALIRkgAS0ADCEaIAAtAAwhGyABLQANIRwgAC0ADSEdIAEtAA4hHiAALQAOIR8gACAALQAPIAEtAA9zOgAPIAAgHiAfczoADiAAIBwgHXM6AA0gACAaIBtzOgAMIAAgGCAZczoACyAAIBYgF3M6AAogACAUIBVzOgAJIAAgEiATczoACCAAIBAgEXM6AAcgACAOIA9zOgAGIAAgDCANczoABSAAIAogC3M6AAQgACAIIAlzOgADIAAgBiAHczoAAiAAIAQgBXM6AAEgACACIANzOgAACw4AIAAgASACQccDELAFC/wCAR5/IAEtAAAhAiAALQAAIQMgAS0AASEEIAAtAAEhBSABLQACIQYgAC0AAiEHIAEtAAMhCCAALQADIQkgAS0ABCEKIAAtAAQhCyABLQAFIQwgAC0ABSENIAEtAAYhDiAALQAGIQ8gAS0AByEQIAAtAAchESABLQAIIRIgAC0ACCETIAEtAAkhFCAALQAJIRUgAS0ACiEWIAAtAAohFyABLQALIRggAC0ACyEZIAEtAAwhGiAALQAMIRsgAS0ADSEcIAAtAA0hHSABLQAOIR4gAC0ADiEfIAAgAC0ADyABLQAPazoADyAAIB8gHms6AA4gACAdIBxrOgANIAAgGyAaazoADCAAIBkgGGs6AAsgACAXIBZrOgAKIAAgFSAUazoACSAAIBMgEms6AAggACARIBBrOgAHIAAgDyAOazoABiAAIA0gDGs6AAUgACALIAprOgAEIAAgCSAIazoAAyAAIAcgBms6AAIgACAFIARrOgABIAAgAyACazoAAAsOACAAIAEgAkHIAxCwBQugAQEHfyABLwAAIQIgAS8AAiEDIAEvAAQhBCABLwAGIQUgAS8ACCEGIAEvAAohByABLwAMIQggACAALwAOIAEvAA5rOwAOIAAgAC8ADCAIazsADCAAIAAvAAogB2s7AAogACAALwAIIAZrOwAIIAAgAC8ABiAFazsABiAAIAAvAAQgBGs7AAQgACAALwACIANrOwACIAAgAC8AACACazsAAAsOACAAIAEgAkHJAxCwBQv8AgEefyABLQAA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oAEPCyAAIAGnQQ9xQQR0akMAAIA/IAAgASACEJoFKgAAkZU4AKABC6cBAgF/A30gAUKAgICAgICADINCgICAgICAgAxSBEAgACABIAIQnAUiBCoAACEFIAQqAAQhBiAEKgAIIQcgACABp0EPcUEEdGoiAEMAAIA/IAQqAAyVOACsASAAQwAAgD8gB5U4AKgBIABDAACAPyAGlTgApAEgAEMAAIA/IAWVOACgAQ8LIAAgAadBD3FBBHRqQwAAgD8gACABIAIQmgUqAACVOACgAQvNAwQEfwJ+An0CfCABQoCAgICAIIMhCSAAIAGnQQ9xQQR0akGgAWohBAJAIAACfwJAAkACQAJAAn8gAUIgg1AEQCAEKAAAIQQgACABIAIQmgUoAAAiBkH/////B3EhBQJAIARB/////wdxIgdBgICA/AdLDQAgBUGAgID8B0sNACAEviIKIAa+IgtdIQQgCiALWwwCCyAJQgBSDQQgBEGAgIACcUUgB0GAgID8B0txIgQNAyAFQYGAgPwHSQ0DIAZBgICAAnFFDQQMBQsgBCkAACEIIAAgASACEJsFKQAAIgNC////////////AIMhASAIQv///////////wCDIgJCgICAgICAgPj/AFYNASABQoCAgICAgID4/wBWDQEgCL8iDCADvyINYyEEIAwgDWELIQVBwICACEGAgIAIIAUbIARyDAQLIAlCAFINASAIQoCAgICAgIAEg1AgAkKAgICAgICA+P8AVnEiBA0AIAFCgYCAgICAgPj/AFQNACADQoCAgICAgIAEg1ANAQwCCyAERQ0BCyAAIAAoAsCIBCIEQQFyNgLAiAQgBEGAAXFFDQILQcEACyAAKAIMQa7u/wdxcjYCDA8LIABBdxCXBwALoQIDAX8BfAN9IAFCM4hCA4NCAn0iA0IBWARAIAOnQQFHBEAgACABIAIQmwUhBCAAIAGnQQ9xQQR0akGgAWoiACAEKwAAIAArAACgOQAADwsgACABp0EPcUEEdGoiBCAAIAEgAhCaBSoAACAEKgCgAZI4AKABDwsgACABIAIQnAUhBCABQiCDQgBSBEAgBCsAACEFIAAgAadBD3FBBHRqIgAgBCsACCAAKwCoAaA5AKgBIAAgBSAAKwCgAaA5AKABDwsgBCoAACEGIAQqAAQhByAEKgAIIQggACABp0EPcUEEdGoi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AEJ/QgAgCSAKZBs3AAAPCyAAQn9CACAJIApmGzcAAA8LQn8hASAKvUL///////////8Ag0KAgICAgICA+P8AVg0EIABCf0IAIAm9Qv///////////wCDQoCAgICAgID4/wBWGzcAAA8LIABCf0IAIAkgCmIbNwAADwsgAEIAQn8gCSAKZBs3AAAPCyAAQgBCfyAJIApmGzcAAA8LIAq9Qv///////////wCDQoCAgICAgID4/wBWDQBCf0IAIAm9Qv///////////wCDQoGAgICAgID4/wBUGyEBCyAAIAE3AAAPCyAAIAEgAhCaBSoAACENIAAgAadBD3FBBHRqIgRBoAFqIQAgBCoAoAEhDkEAIQQCQAJAAkACQAJAAkACQAJAAkAgCA4IAAECAwQFBgcICyAAQX9BACANIA5bGzYAAA8LIABBf0EAIA0gDl4bNgAADwsgAEF/QQAgDSAOYBs2AAAPC0F/IQQgDrxB/////wdxQYCAgPwHSw0EIABBf0EAIA28Qf////8HcUGAgID8B0sbNgAADwsgAEF/QQAgDSAOXBs2AAAPCyAAQQBBfyANIA5eGzYAAA8LIABBAEF/IA0gDmAbNgAADwsgDrxB/////wdxQYCAgPwHSw0AQX9BACANvEH/////B3FBgYCA/AdJGyEECyAAIAQ2AAAPCyAAIAEgAhCcBSEEAkACQAJAAkAgAUIgg0IAUgRAIAAgAadBD3FBBHRqIgBBoAFqIQcgACsAqAEhCiAAKwCgASEJIAQrAAghCyAEKwAAIQxCACEDQgAhAQJAAkACQAJAAkACQAJAAkAgCA4IAAECAwQFBgcMC0J/QgAgCiALYRshAUJ/QgAgCSAMYRshAwwLC0J/QgAgCiALYxshAUJ/QgAgCSAMYxshAwwKC0J/QgAgCiALZRshAUJ/QgAgCSAMZRshAwwJC0IAIAm9Qv///////////wCDQoCAgICAgID4/wBWIAy9Qv///////////wCDQoCAgICAgID4/wBWcq19IQMgCr1C////////////AINCgICAgICAgPj/AFgNBUJ/IQEMCAtCf0IAIAogC2IbIQFCf0IAIAkgDGIbIQMMBwtCAEJ/IAogC2MbIQFCAEJ/IAkgDGMbIQMMBgtCAEJ/IAogC2UbIQFCAEJ/IAkgDGUbIQMMBQtCACAJvUL///////////8Ag0KBgICAgICA+P8AVCAMvUL///////////8Ag0KBgICAgICA+P8AVHGtfSEDIAq9Qv///////////wCDQoCAgICAgID4/wBWDQRCf0IAIAu9Qv///////////wCDQoGAgICAgID4/wBUGyEBDAQLIAAgAadBD3FBBHRqIgBBoAFqIQcgACoArAEhDiAAKgCoASENIAAqAKQBIQ8gACoAoAEhECAEKgAMIREgBCoACCESIAQqAAQhEyAEKgAAIRRBACEEQQAhAAJAAkACQAJAAkACQAJAAkAgCA4IAAECAwQFBgcKC0F/QQAgDiARWxshAEF/QQAgDSASWxshBEF/QQAgDyATWxshBkF/QQAgECAUWxshBQwJC0F/QQAgDiARXRshAEF/QQAgDSASXRshBEF/QQAgDyATXRshBkF/QQAgECAUXRshBQwIC0F/QQAgDiARXxshAEF/QQAgDSASXxshBEF/QQAgDyATXxshBkF/QQAgECAUXxshBQwHC0EAIA28Qf////8HcUGAgID8B0sgErxB/////wdxQYCAgPwHS3JrIQRBACAPvEH/////B3FBgICA/AdLIBO8Qf////8HcUGAgID8B0tyayEGQQAgELxB/////wdxQYCAgPwHSyAUvEH/////B3FBgICA/AdLcmshBSAOvEH/////B3FBgICA/AdNDQVBfyEADAYLQX9BACAOIBFcGyEAQX9BACANIBJcGyEEQX9BACAPIBNcGyEGQX9BACAQIBRcGyEFDAULQQBBfyAOIBFdGyEAQQBBfyANIBJdGyEEQQBBfyAPIBNdGyEGQQBBfyAQIBRdGyEFDAQLQQBBfyAOIBFfGyEAQQBBfyANIBJfGyEEQQBBfyAPIBNfGyEGQQBBfyAQIBRfGyEFDAMLQQAgDbxB/////wdxQYGAgPwHSSASvEH/////B3FBgYCA/AdJcWshBEEAIA+8Qf////8HcUGBgID8B0kgE7xB/////wdxQYGAgPwHSXFrIQZBACAQvEH/////B3FBgYCA/AdJIBS8Qf////8HcUGBgID8B0lxayEFIA68Qf////8HcUGAgID8B0sNAkF/QQAgEbxB/////wdxQYGAgPwHSRshAAwCC0J/QgAgC71C////////////AINCgICAgICAgPj/AFYbIQEMAgtBf0EAIBG8Qf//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IE4ba0GzigEgAUHwCGoQwAggAGohAAtB5K4PKAIAIgIEQCABIAI2AuQIIAFBscUANgLgCCABQYALaiAAakGAIEGAICAAIABBgCBOG2tBs4oBIAFB4AhqEMAIIABqIQALQeiuDygCACICBEAgASACNgLUCCABQdwfNgLQCCABQYALaiAAakGAIEGAICAAIABBgCBOG2tBs4oBIAFB0AhqEMAIIABqIQALQfCuDysDACIDRAAAAAAAAAAAYgRAIAEgAzkDyAggAUHvHzYCwAggAUGAC2ogAGpBgCBBgCAgACAAQYAgThtrQaWKASABQcAIahDACCAAaiEAC0GArw8rAwAiA0QAAAAAAAAAAGIEQCABIAM5A7gIIAFBgRs2ArAIIAFBgAtqIABqQYAgQYAgIAAgAEGAIE4ba0GligEgAUGwCGoQwAggAGohAAtBkK8PKAIAIgIEQCABIAI2AqQIIAFBgyI2AqAIIAFBgAtqIABqQYAgQYAgIAAgAEGAIE4ba0GzigEgAUGgCGoQwAggAGohAAtBlK8PKAIAIgIEQCABIAI2ApQIIAFBncQANgKQCCABQYALaiAAakGAIEGAICAAIABBgCBOG2tBs4oBIAFBkAhqEMAIIABqIQALQZivDygCACICBEAgASACNgKECCABQfUhNgKACCABQYALaiAAakGAIEGAICAAIABBgCBOG2tBs4oBIAFBgAhqEMAIIABqIQALQZyvDygCACICBEAgASACNgL0ByABQdMaNgLwByABQYALaiAAakGAIEGAICAAIABBgCBOG2tBs4oBIAFB8AdqEMAIIABqIQALQaCvDygCACICBEAgASACNgLkByABQcwjNgLgByABQYALaiAAakGAIEGAICAAIABBgCBOG2tBs4oBIAFB4AdqEMAIIABqIQALQaSvDygCACICBEAgASACNgLUByABQeIbNgLQByABQYALaiAAakGAIEGAICAAIABBgCBOG2tBs4oBIAFB0AdqEMAIIABqIQALQaivDygCACICBEAgASACNgLEByABQaUeNgLAByABQYALaiAAakGAIEGAICAAIABBgCBOG2tBs4oBIAFBwAdqEMAIIABqIQALQayvDygCACICBEAgASACNgK0ByABQZnHADYCsAcgAUGAC2ogAGpBgCBBgCAgACAAQYAgThtrQbOKASABQbAHahDACCAAaiEAC0Gwrw8oAgAiAgRAIAEgAjYCpAcgAUGxxgA2AqAHIAFBgAtqIABqQYAgQYAgIAAgAEGAIE4ba0GzigEgAUGgB2oQwAggAGohAAtBtK8PKAIAIgIEQCABIAI2ApQHIAFB6R02ApAHIAFBgAtqIABqQYAgQYAgIAAgAEGAIE4ba0GzigEgAUGQB2oQwAggAGohAAtBuK8PKAIAIgIEQCABIAI2AoQHIAFBlB02AoAHIAFBgAtqIABqQYAgQYAgIAAgAEGAIE4ba0GzigEgAUGAB2oQwAggAGohAAtBvK8PKAIAIgIEQCABIAI2AvQGIAFB7sIANgLwBiABQYALaiAAakGAIEGAICAAIABBgCBOG2tBs4oBIAFB8AZqEMAIIABqIQALQcCvDygCACICBEAgASACNgLkBiABQfrGADYC4AYgAUGAC2ogAGpBgCBBgCAgACAAQYAgThtrQbOKASABQeAGahDACCAAaiEAC0HErw8oAgAiAgRAIAEgAjYC1AYgAUG/xgA2AtAGIAFBgAtqIABqQYAgQYAgIAAgAEGAIE4ba0GzigEgAUHQBmoQwAggAGohAAtByK8PKAIAIgIEQCABIAI2AsQGIAFBkCI2AsAGIAFBgAtqIABqQYAgQYAgIAAgAEGAIE4ba0GzigEgAUHABmoQwAggAGohAAtBzK8PKAIAIgIEQCABIAI2ArQGIAFBpRs2ArAGIAFBgAtqIABqQYAgQYAgIAAgAEGAIE4ba0GzigEgAUGwBmoQwAggAGohAAtB0K8PKAIAIgIEQCABIAI2AqQGIAFBviE2AqAGIAFBgAtqIABqQYAgQYAgIAAgAEGAIE4ba0GzigEgAUGgBmoQwAggAGohAAtB1K8PKAIAIgIEQCABIAI2ApQGIAFB7Rs2ApAGIAFBgAtqIABqQYAgQYAgIAAgAEGAIE4ba0GzigEgAUGQBmoQwAggAGohAAtB2K8PKAIAIgIEQCABIAI2AoQGIAFBxBs2AoAGIAFBgAtqIABqQYAgQYAgIAAgAEGAIE4ba0GzigEgAUGABmoQwAggAGohAAtB4K8PKwMAIgNEAAAAAAAAAABiBEAgASADOQP4BSABQao0NgLwBSABQYALaiAAakGAIEGAICAAIABBgCBOG2tBpYoBIAFB8AVqEMAIIABqIQALQfCvDygCACICBEAgASACNgLkBSABQcTEADYC4AUgAUGAC2ogAGpBgCBBgCAgACAAQYAgThtrQbOKASABQeAFahDACCAAaiEAC0H0rw8oAgAiAgRAIAEgAjYC1AUgAUGzxAA2AtAFIAFBgAtqIABqQYAgQYAgIAAgAEGAIE4ba0GzigEgAUHQBWoQwAggAGohAAtB+K8PKAIAIgIEQCABIAI2AsQFIAFB8MUANgLABSABQYALaiAAakGAIEGAICAAIABBgCBOG2tBs4oBIAFBwAVqEMAIIABqIQALQfyvDygCACICBEAgASACNgK0BSABQZI0NgKwBSABQYALaiAAakGAIEGAICAAIABBgCBOG2tBs4oBIAFBsAVqEMAIIABqIQALQYCwDygCACICBEAgASACNgKkBSABQc4/NgKgBSABQYALaiAAakGAIEGAICAAIABBgCBOG2tBs4oBIAFBoAVqEMAIIABqIQALQYSwDygCACICBEAgASACNgKUBSABQb3HADYCkAUgAUGAC2ogAGpBgCBBgCAgACAAQYAgThtrQbOKASABQZAFahDACCAAaiEAC0GIsA8oAgAiAgRAIAEgAjYChAUgAUGp4wA2AoAFIAFBgAtqIABqQYAgQYAgIAAgAEGAIE4ba0GzigEgAUGABWoQwAggAGohAAtBjLAPKAIAIgIEQCABIAI2AvQEIAFB9OIANgLwBCABQYALaiAAakGAIEGAICAAIABBgCBOG2tBs4oBIAFB8ARqEMAIIABqIQALQZCwDygCACICBEAgASACNgLkBCABQYjHADYC4AQgAUGAC2ogAGpBgCBBgCAgACAAQYAgThtrQbOKASABQeAEahDACCAAaiEAC0GUsA8oAgAiAgRAIAEgAjYC1AQgAUGCxgA2AtAEIAFBgAtqIABqQYAgQYAgIAAgAEGAIE4ba0GzigEgAUHQBGoQwAggAGohAAtBmLAPKAIAIgIEQCABIAI2AsQEIAFB18QANgLABCABQYALaiAAakGAIEGAICAAIABBgCBOG2tBs4oBIAFBwARqEMAIIABqIQALQZywDygCACICBEAgASACNgK0BCABQYDEADYCsAQgAUGAC2ogAGpBgCBBgCAgACAAQYAgThtrQbOKASABQbAEahDACCAAaiEAC0GgsA8oAgAiAgRAIAEgAjYCpAQgAUH7HDYCoAQgAUGAC2ogAGpBgCBBgCAgACAAQYAgThtrQbOKASABQaAEahDACCAAaiEAC0GksA8oAgAiAgRAIAEgAjYClAQgAUHVHTYCkAQgAUGAC2ogAGpBgCBBgCAgACAAQYAgThtrQbOKASABQZAEahDACCAAaiEAC0GosA8oAgAiAgRAIAEgAjYChAQgAUHvGjYCgAQgAUGAC2ogAGpBgCBBgCAgACAAQYAgThtrQbOKASABQYAEahDACCAAaiEAC0GssA8oAgAiAgRAIAEgAjYC9AMgAUHSGzYC8AMgAUGAC2ogAGpBgCBBgCAgACAAQYAgThtrQbOKASABQfADahDACCAAaiEAC0GwsA8rAwAiA0QAAAAAAAAAAGIEQCABIAM5A+gDIAFBxB42AuADIAFBgAtqIABqQYAgQYAgIAAgAEGAIE4ba0GligEgAUHgA2oQwAggAGohAAtBwLAPKwMAIgNEAAAAAAAAAABiBEAgASADOQPYAyABQa4bNgLQAyABQYALaiAAakGAIEGAICAAIABBgCBOG2tBpYoBIAFB0ANqEMAIIABqIQALQdCwDygCACICBEAgASACNgLEAyABQdkjNgLAAyABQYALaiAAakGAIEGAICAAIABBgCBOG2tBs4oBIAFBwANqEMAIIABqIQALQdSwDygCACICBEAgASACNgK0AyABQeYjNgKwAyABQYALaiAAakGAIEGAICAAIABBgCBOG2tBs4oBIAFBsANqEMAIIABqIQALQdiwDygCACICBEAgASACNgKkAyABQdwiNgKgAyABQYALaiAAakGAIEGAICAAIABBgCBOG2tBs4oBIAFBoANqEMAIIABqIQALQdywDygCACICBEAgASACNgKUAyABQdcUNgKQAyABQYALaiAAakGAIEGAICAAIABBgCBOG2tBs4oBIAFBkANqEMAIIABqIQALQeCwDygCACICBEAgASACNgKEAyABQcLMADYCgAMgAUGAC2ogAGpBgCBBgCAgACAAQYAgThtrQbOKASABQYADahDACCAAaiEAC0HksA8oAgAiAgRAIAEgAjYC9AIgAUG6MDYC8AIgAUGAC2ogAGpBgCBBgCAgACAAQYAgThtrQbOKASABQfACahDACCAAaiEAC0HosA8oAgAiAgRAIAEgAjYC5AIgAUHvFDYC4AIgAUGAC2ogAGpBgCBBgCAgACAAQYAgThtrQbOKASABQeACahDACCAAaiEAC0HssA8oAgAiAgRAIAEgAjYC1AIgAUHQMDYC0AIgAUGAC2ogAGpBgCBBgCAgACAAQYAgThtrQbOKASABQdACahDACCAAaiEAC0HwsA8oAgAiAgRAIAEgAjYCxAIgAUGpLDYCwAIgAUGAC2ogAGpBgCBBgCAgACAAQYAgThtrQbOKASABQcACahDACCAAaiEAC0H0sA8oAgAiAgRAIAEgAjYCtAIgAUHlPzYCsAIgAUGAC2ogAGpBgCBBgCAgACAAQYAgThtrQbOKASABQbACahDACCAAaiEAC0H4sA8oAgAiAgRAIAEgAjYCpAIgAUG8NDYCoAIgAUGAC2ogAGpBgCBBgCAgACAAQYAgThtrQbOKASABQaACahDACCAAaiEAC0H8sA8oAgAiAgRAIAEgAjYClAIgAUG0PzYCkAIgAUGAC2ogAGpBgCBBgCAgACAAQYAgThtrQbOKASABQZACahDACCAAaiEAC0GAsQ8oAgAiAgRAIAEgAjYChAIgAUHtHjYCgAIgAUGAC2ogAGpBgCBBgCAgACAAQYAgThtrQbOKASABQYACahDACCAAaiEAC0GEsQ8oAgAiAgRAIAEgAjYC9AEgAUHpITYC8AEgAUGAC2ogAGpBgCBBgCAgACAAQYAgThtrQbOKASABQfABahDACCAAaiEAC0GIsQ8oAgAiAgRAIAEgAjYC5AEgAUHNwgA2AuABIAFBgAtqIABqQYAgQYAgIAAgAEGAIE4ba0GzigEgAUHgAWoQwAggAGohAAtBjLEPKAIAIgIEQCABIAI2AtQBIAFBlxs2AtABIAFBgAtqIABqQYAgQYAgIAAgAEGAIE4ba0GzigEgAUHQAWoQwAggAGohAAtBkLEPKwMAIgNEAAAAAAAAAABiBEAgASADOQPIASABQesZNgLAASABQYALaiAAakGAIEGAICAAIABBgCBOG2tBpYoBIAFBwAFqEMAIIABqIQALQaCxDysDACIDRAAAAAAAAAAAYgRAIAEgAzkDuAEgAUGcIDYCsAEgAUGAC2ogAGpBgCBBgCAgACAAQYAgThtrQaWKASABQbABahDACCAAaiEAC0GwsQ8rAwAiA0QAAAAAAAAAAGIEQCABIAM5A6gBIAFBgiA2AqABIAFBgAtqIABqQYAgQYAgIAAgAEGAIE4ba0GligEgAUGgAWoQwAggAGohAAtBwLEPKAIAIgIEQCABIAI2ApQBIAFBmOMANgKQASABQYALaiAAakGAIEGAICAAIABBgCBOG2tBs4oBIAFBkAFqEMAIIABqIQALQcSxDygCACICBEAgASACNgKEASABQbPiADYCgAEgAUGAC2ogAGpBgCBBgCAgACAAQYAgThtrQbOKASABQYABahDACCAAaiEAC0HIsQ8oAgAiAgRAIAEgAjYCdCABQZHiADYCcCABQYALaiAAakGAIEGAICAAIABBgCBOG2tBs4oBIAFB8ABqEMAIIABqIQALQcyxDygCACICBEAgASACNgJkIAFBtOEANgJgIAFBgAtqIABqQYAgQYAgIAAgAEGAIE4ba0GzigEgAUHgAGoQwAggAGohAAtB0LEPKAIAIgIEQCABIAI2AlQgAUGl4QA2AlAgAUGAC2ogAGpBgCBBgCAgACAAQYAgThtrQbOKASABQdAAahDACCAAaiEAC0HUsQ8oAgAiAgRAIAEgAjYCRCABQdXgADYCQCABQYALaiAAakGAIEGAICAAIABBgCBOG2tBs4oBIAFBQGsQwAggAGohAAtB2LEPKAIAIgIEQCABIAI2AjQgAUHS4AA2AjAgAUGAC2ogAGpBgCBBgCAgACAAQYAgThtrQbOKASABQTBqEMAIIABqIQALQdyxDygCACICBEAgASACNgIkIAFBmOAANgIgIAFBgAtqIABqQYAgQYAgIAAgAEGAIE4ba0GzigEgAUEgahDACCAAaiEAC0HgsQ8oAgAiAgRAIAEgAjYCFCABQYzgADYCECABQYALaiAAakGAIEGAICAAIABBgCBOG2tBs4oBIAFBEGoQwAggAGohAAtB5LEPKAIAIgIEQCABIAI2AgQgAUGR5wA2AgAgAUGAC2ogAGpBgCBBgCAgACAAQYAgThtrQbOKASABEMAIGgsgAUGAC2oQlwIgAUGAK2okAAsLACAAIAFBARDNBgvZCAIMfwV+IwBBIGsiBSQAQn9CASAALQANQQRxGyABpyIHQRx2QQNxIguthiIRpyEIIABBGGohCiAHQRh2QQNxIQdBASALdCEDIAtBAnRBgKMBaiENIAVBEGohDiAFQQhyIQkgAUIziEIDgyITQgJ9IRIDQAJAIBNQIgxFBEACfiAHQQJGBEAgACkCIAwBCyAANQIgC1ANAQsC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ACAANQIMEMACNwNwAkAgACkDGELkAVEEQCAAKQNIIQECQAJAAn8gACgCUCISRQRAIBBBADYCXEEADAELIBIgEEHcAGoQ7AdBf0YNASAQKAJcCyAQQcgAahCJAiESAkAgAVANACASQX9GDQAgECAQKQNINwM4IBAgEDQCUDcDQCAAIAEgEEE4akIQEOUEGgwCCyASQX9HDQELQQBByLMPKAIAEOMHQf8fcWshEgsgACASrDcDGAwBC0Gorw9BqK8PKAIAQQFqNgIAAkAgACgCqIsEIhIoArwYIhlFDQAgACgCqJEEIBIoAhhHDQBBASAZEQQACyAAQQE6ALmLBCAAIAAoArCLBCISQQFqNgKwiwQgEkUEQCAAQQE6ALWLBAsgAEEAOgC+iwQgACkDGCICQv8fgyImpyESIAApA2ghISAAKQMoIR8gACkDSCEeIAApA1AhAyAAKALIiAQhGSAAKAKoiwQiBCkDWCEvAkACQCAmQoAKVg0AIAApA2AhIiAAKQNYISBCACEBAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAIBJBAWsOgAoBAgMEBQYHCAkQEY0BEhOoARQKCxUWF4gBDKwBDQ+rAawBqwGrAasBGhscHR4fICGLAWdoaWtsbW5xcnN0dYoBdnd6eHl8pgF/gAEjqwGrAasBqwGrAasBqwGrASQlJicoKasBKissLS4vMDEyMzQ1Njc4OTs8PT6OAT+GAUmrAUpLTE1OSE9AQVBRQo8BkAGRAZIBkwFDqwGrAUSrAasBRasBqwFSU1qrAasBqwGrAUZHqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBlAFUqwFVqwGsAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwEiqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGBAaoBhwGrAYwBqwGrAasBqwGrAasBqwGrAaABqwGrAasBVlerAasBrAGrAasBqwGrAasBqwGrAVhZpwGjAaIBggFbqwGrAasBqwGrAasBqwGrAasBqwGrAX6rAasBqwGrAasBqwGrAasBqwFeX6sBOlxgYWJjZGVmGA6ZAasBgwGEAasBqwGrAasBqwFdpAGrAasBqwGrAasBqwFqqwGrAaEBlQGJAasBlgGXAasBqwFwqwGrAZgBqwGrAasBqwFvqwGrAasBqwGrAasBqwGrAZoBqwGbAZwBqwGrAX2rAasBqwGpAZ0BngGrAasBqwGrAasBhQGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAXufAasBqwEZqwGlAasBqwGpAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasBqwGrAasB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Vg0BAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQCASQQJrDrMDDQ0PDw8PCg0NDQUPDw8GDwIAAA8NDw8NDQ8PDw8PDQkPDw8PDw8DDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDwcPDw8NDQ8PDQ0NDQ0NDQ0NDw0NDQ0NDQ8PDw8PDQ8PDw0NDw8NDw8NDQ0PDQ0PDQ8PDw8PDw8PDw8PDA0PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8IBA8NDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8CDQ8PDw8PDw8PDw8PDw8PDw8NDw8PDw8PDw8PDw8PDw8PDw8PDw8PDQ0PDQ0PDQ0NDQ8NDw8PDw0PDw8PDw8NDw8PDw8PDw8PDw8NDQ8PAg8PDw8PCw8PDw8PDw8PDw8PDw8NDw8PDw8PDw8PDwECDw8PDw8NDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8NAAsgAUIAVw0OIAAoAqiLBEGABWogA6cQvAIiEkUNDiASEJIHRQ0MDA4LICFCf1INDSABQgBXDQ0gACADpxDzBkUNCwwNCyABQgBVDQoMDAsgAUIAVw0LIB9QDQkgACADpxDzBkUNCQwLCyADQoEgfSImQhFWDQpCASAmhkKDgAiDQgBSDQgMCgsgACgCqIsEKQNYIC9SDQcMCQsgHkKCqAF9IiZCzwBWBEAgHkKrqLGBBH1CA1QNBwwJCyAmp0EDaw5LCAgICAgICAgICAgGCAgIBggICAgICAgICAgICAYICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIBgsgHkImVgRAIB5ChghRDQYMCAsgHqdBAWsOJAcFBwUHBQUFBwcHBwcHBQcHBwcHBwcHBwcHBwcHBwcHBwcHBwULIANCAX0iJkIlVg0GICanQQFrDiQGBgQGBgYGBgYGBgYGBAYGBgYGBgYGBgYEBgYGBgYGBgYGBgYECyADIB5SDQMMBQsgHkIAUg0CIB9CAVINAgwECyAfQgBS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BkICWgRAIABBBUECEKcFIABBAEEAEKgFIgJFDQQLIAAgAkECEG8MAwsgAEIANwOgiwQgAC0AiYsEQQRxBEAgAEELQYABEG8LQQshAiAAKAKoiwQpAKgIQgJaBEAgAEELQYABEKcFIABBAEEAEKgFIgJFDQMLIAAgAkGAARBvDAILIAFBAE4EQCAALQC9iwQNAiAAQgA3A6CLBCAAMQAIIQQgAEEAOgAIIAAgACkDACAEfTcDAEELIQIgACkDiIsEQgqIQgGDpwRAIABBC0GAARBvCwJAIAAoAqiLBEHAAmopAOgFQgJaBEAgAEELQYABEKcFIABBAEEAEKgFIgJFDQELIAAgAkGAARBvCwwCC0GuyQBBgAFB2oUBENwBAAsgADEACCEEIABBADoACCAAIAApAwAgBH03AwALIAAtALuLBEUEQEGuyQBBgwFB5xYQ3AEACyAAQciPBGogARD4CAALCgAgAEF6EJcHAAsKACAAQXgQlwcACxEAIABBADoACCAAQXMQlwcACxgAIAAQlgcgACABNwOgiwQgAEF8EJcHAAsPACAAEJYHIABBfRCXBwALCAAgABCcBwALVQACQAJAIAAtAL2LBEEBRw0AAkAgAC0ACUEETwRAIAAtAOiGBEEDcQ0CIAAtAOiGBEEDcQ0BCyAALQANQQJxDQILIABBfxCXBwALIAAQmQcACxAYGgtwAQF/IwBBEGsiBCQAAkAgAC0AwIsEQQFHBEBBASAEEIkCDQEgACAENAIIIAQpAwBCgJTr3AN+fEIDfiIBQiCINwMoIAAgAUL/////D4M3AxggBEEQaiQADwsgABCZBwALQefLAEHAAEHy6QAQ3AEACzcBAn4gACkDACICIAEpAwAiA1IEQCACIANVIAIgA1NrDwsgACgCCCIAIAEoAggiAUogACABSGsLYAEBfiABIAEpAwAgAikDAHwiAzcDACABIAEoAgggAigCCGoiAjYCCCACQYCU69wDTgRAIAEgA0IBfDcDACABIAJBgJTr3ANrNgIICyAAIAEpAwg3AwggACABKQMANwMAC1wCAX8BfiABIAEpAwAgAikDAH0iBDcDACABIAEoAggiAyACKAIIIgJIBH8gASAEQgF9NwMAIANBgJTr3ANqBSADCyACazYCCCAAIAEpAwA3AwAgACABKQMINwMICzgBAn8CQEG4sw8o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QAJAQbizDygCACIFRQ0AA0AgACAFKAIARwRAIAUoAhwiBQ0BDAILCyAFKAIEIgUNAQsQmQIPCyABQQFHBEBByLMPQTI2AgBBfw8LQQAhAAJAAkACQAJAAkAgAkEDaw4cAwQCAgAAAgICAgICAgICAgICAgICAgICAgICAQILQYCAECEADAMLIAUoAgRBAkYhAAwCC0HIsw9BMjYCAEF/DwsgBSgCACEACyAEKAIAQQNNBEAQmwIPCyADIAA2AAAgBEEENgIAQQAL+AEBA38jAEEgayIFJAACQAJAQbizDygCACIERQ0AA0AgASAEKAIARwRAIAQoAhwiBA0BDAILCyACQYAQcQ0AIAQoAgQiAUUNACAELQAZQQhxDQAgASgCBCEEAkAgAwRAIARBAkcNAiABKAJARQ0BDAILIARBA0cEQCAEQQJGDQIgASgCAEECRw0CCyABKAIoDQEgAS0ANA0BIAEtADUNAQsgABCWAkUNARCiAiEGCyAFQSBqJAAgBg8LIAVB/5Pr3AM2AhggBUL///////////8ANwMQIAVC////////////ADcDACAFIAUpAxg3AwggACAFQQAQjQIAC9kBAQh/An9BAEG4sw8oAgAiBEUNABoDQCAEIAEgBCgCAEYNARogBCgCHCIEDQALQQALIQoCQCACKAIMIgFBAEwNACABQQNxIQYgAigCCCEHQQAhBCABQQRPBEAgAUH8////B3EhCwNAIAcgBEEDdGoiASgCHCABKAIUIAEoAgwgASgCBCAFampqaiEFIARBBGohBCAJQQRqIgkgC0cNAAsgBkUNAQsDQCAHIARBA3RqKAIEIAVqIQUgBEEBaiEEIAhBAWoiCCAGRw0ACwsgACAKIAIgBSADELEHC4UCAQJ/IwBBMGsiBSQAAkACQCABRQ0AIARBwBBxDQAgASgCBCIERQ0AIAEtABlBCHENACAEIAIgBUEoahCrB0F/Rg0AIAEoAgQiBC0ANg0AIAUoAigiAUUNACABLQA1DQAgASgCSEUEQCABKAJARQ0BCyADRQ0AAkAgBCgCAEECRgRAIANBgIAQSw0CIAEoAjAgA2pBgIAQSw0BDAILIAEoAjBBgIAQSQ0BCyAAEJYCRQ0BEKICIQYLIAVBMGokACAGDwsgBUH/k+vcAzYCICAFQv///////////wA3AxggBUL/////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KDcASCAAIAE0AjA3AFAgACABKQM4NwBYIAAgATQCQDcAYCAAIAEpA0g3AGggACABNAJQNwBwCyoAIAAgASkDADcAACAAIAE0Agg3AAggACABKQMQNwAQIAAgATQCGDcAGAupBAEDfyMAQRBrIgQkACAAQQA2AjggAEIANwIwIABCADcCKCAAQgA3AiAgAEIANwIYIABCADcCECAAQgA3AgggAEIANwIAIAAgASgAAEH//wFxNgIAIAEoAAQiA0H9A3EhAgJAAkACQAJAIANBCXZBA3FBAWsOAwABAgMLIAJBgARyIQIMAgsgAkGACHIhAgwBCyACQYAMciECCwJAAkACQAJAIANBC3ZBA3FBAWsOAwABAgMLIAJBgBByIQIMAgsgAkGAIHIhAgwBCyACQYAwciECCyAAIAIgA0GCwABxcjYCBCABKAAIIgNBwB9xIQICQAJAAkACQCADQQR2QQNxQQFrDgMAAQIDCyACQRByIQIMAgsgAkEgciECDAELIAJBMHIhAgsgACACNgIIIAAgASgADEH/vwNxNgIMIAEoAAhBjyBxIgJBgCBGBEAgBEGAIDYCAEHayQBBsQ5BqREgBBCEA0EPIQILIAAgAhD8BxogACACEPsHGiAAIAEtABE6ABEgACABLQASOgASIAAgAS0AEzoAEyAAIAEtABQ6ABQgACABLQAVOgAVIAAgAS0AFjoAFiAAIAEtABc6ABcgACABLQAZOgAZIAAgAS0AGjoAGiAAIAEtABs6ABsgACABLQAcOgAcIAAgAS0AGDoAGCAAIAEtAB06AB0gACABLQAeOgAeIAAgAS0AHzoAHyAAIAEtACA6ACAgACABLQAhOgAhIARBEGokAAvfBAEDfyMAQSBrIgMkACAAQQA2ACAgAEIANwAYIABCADcAECAAQgA3AAggAEIANwAAIAAgASgCAEH//wFxNgAAIAEoAgQiBEH9A3EhAgJAAkACQAJAIARBCXZBA3FBAWsOAwABAgMLIAJBgARyIQIMAgsgAkGACHIhAgwBCyACQYAMciECCwJAAkACQAJAIARBC3ZBA3FBAWsOAwABAgMLIAJBgBByIQIMAgsgAkGAIHIhAgwBCyACQYAwciECCyAAIAIgBEGCwANxcjYABCABKAIIIgRBwB9xIQICQAJAAkACQCAEQQR2QQNxQQFrDgMAAQIDCyAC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IAFBQGshASACQUBrIgIgBU0NAAsLIAIgBE8NAQNAIAIgASgCADYCACABQQRqIQEgAkEEaiICIARJDQALDAELIANBBEkEQCAAIQIMAQsgAkEESQRAIAAhAgwBCyADQQRrIQQgACECA0AgAiABLQAAOgAAIAIgAS0AAToAASACIAEtAAI6AAIgAiABLQADOgADIAFBBGohASACQQRqIgIgBE0NAAsLIAIgA0kEQANAIAIgAS0AADoAACABQQFqIQEgAkEBaiICIANHDQALCyAAC74BAQN/IwBBoAJrIgMkACADIAJBBGo2ApwCIAMgAigCACIENgIQIAAgASADQRBqEEAhAgJAIAFFDQAgAkFFRw0AQQAhAgJAA0AgAkEUbCIFKAKQ9AEgAUYNASACQQFqIgJBFEcNAAtBRSECDAELIAVBkPQBaiIBIANBGGogBEEBEJgIIAMgA0EYajYCACAAIAEoAgQgAxBAIgJBAEgNACABIANBGGogBEECEJgICyACENcIIQIgA0GgAmokACACC6UDAQp/IwBBEGsiBSQAAkAgAyAALQAJcUUNAANAAkAgAC0ACCILBEAgAC0AC0UEQEEAIQRBACEGDAILIABBDGohDCADQQFHIQ1BACEGQQAhBANAIAYgByAMai0AACIIIARrIgpqQQdqQXhxIQkCQCANRQRAIAEgBGogAiAGaiAKEJYIGiAFQQhqIAIgCWpBCBCWCBogBSAFKQMIPgIEIAEgCGogBUEEakEEEJYIGgwBCyACIAZqIAEgBGogChCWCBogBUEEaiABIAhqQQQQlggaIAUgBTQCBDcDCCACIAlqIAVBCGpBCBCWCBoLIAhBBGohBCAJQQhqIQYgB0EBaiIHIAAtAAtJDQALDAELIABBFGogASACIAMQmAggAEEoaiABQQRqIAJBCGogAxCYCCAAQTxqIgQgAUHEAGogAkHIAGogAxCYCCACQcwAaiECIAFByABqIQEgAC0ARSEGIAQhACADIAZxDQEMAgsLIAsgBGshACADQQFGBEAgASAEaiACIAZqIAAQlggaDAELIAIgBmogASAEaiAAEJYIGgsgBUEQaiQACxEAIAAgASACIAMgBBBBENcIC+QEAwd8AX8CfiAAvUIwiKchCCAAvSIJQoCAgIDwlan3P31C/////5+VhAFYBEAgCUKAgICAgICA+D9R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CyADBUEACyABLQAAawsXAQF/IABBACABEJwIIgIgAGsgASACGws7AQJ/An8CQCAAEMwIQQFqIgFFDQADQCAAIAFBAWsiAWoiAi0AAEEvRwRAIAENAQwCCwsgAgwBC0EACwvbAQEDfyMAQSBrIgRCADcDGCAEQgA3AxAgBEIANwMIIARCADcDACABLQAAIgJFBEBBAA8LIAEtAAFFBEAgACEBA0AgASIDQQFqIQEgAy0AACACRg0ACyADIABrDwsDQCAEIAJBA3ZBHHFqIgMgAygCAEEBIAJ0cjYCACABLQABIQIgAUEBaiEBIAINAAsgACEDAkAgAC0AACICRQ0AIAAhAQNAIAQgAkEDdkEccWooAgAgAnZBAXFFBEAgASEDDAILIAEtAAEhAiABQQFqIgMhASACDQALCyADIABrC8QBAQN/IwBBIGsiBCQAAkACQCABLAAAIgIEQCABLQABDQELIAAgAhDHCCEDDAELIARBAEEgEJ8IIAEtAAAiAgRAA0AgBCACQQN2QRxxaiIDIAMoAgBBASACdHI2AgAgAS0AASECIAFBAWohASACDQALCyAAIQMgAC0AACICRQ0AIAAhAQNAIAQgAkEDdkEccWooAgAgAnZBAXEEQCABIQMMAgsgAS0AASECIAFBAWoiAyEBIAINAAsLIARBIGokACADIABrC28BAX8CQCAARQRAQejHDygCACIARQ0BCyAAQYuHARDQCCAAaiIBLQAARQRAQejHD0EANgIAQQAPCyABQYuHARDRCCABaiIALQAABEBB6McPIABBAWo2AgAgAEEAOgAAIAEPC0Hoxw9BADYCAAsgAQtnAQF/AkAgAA0AIAEoAgAiAA0AQQAPCyAAQY7oABDQCCAAaiIALQAARQRAIAFBADYCAEEADwsgAEGO6AAQ0QggAGoiAi0AAARAIAEgAkEBajYCACACQQA6AAAgAA8LIAFBADYCACAAC6YDAgd/A34jAEEQayIHJAACQCAALQAAIgNFBEAgACEEDAELIAAhBAJAA0AgA8AQ+gdFDQEgBC0AASEDIARBAWohBCADDQALDAELAkAgA0H/AXEiA0Eraw4DAAEAAQtBf0EAIANBLUYbIQYgBEEBaiEECwNAAkACQCAELQAAIgVBMGsiA0H/AXFBCkkNACAFQeEAa0H/AXFBGU0EQCAFQdcAayEDDAELIAVBwQBrQf8BcUEZSw0BIAVBN2shAwsgA0H/AXFBCk8NACAHQgpCACAKEPkIQQEhBQJAIAcpAwhCAFINACAKQgp+IgsgA61C/wGDIgxCf4VWDQAgCyAMfCEKQQEhCSAIIQULIARBAWohBCAFIQgMAQsLIAEEQCABIAQgACAJGzYCAAsCQAJAAkAgCARAQcizD0HEADYCACAGQQAgAkIBg1AbIQYgAiEKDAELIAIgClYNAQsCQCAGDQAgAqdBAXENAEHIsw9BxAA2AgAgAkIBfSECDAILIAIgCloNAEHIsw9BxAA2AgAMAQsgCiAGrCIChSACfSECCyAHQRBqJAAgAgsQACAAIAFCgICAgAgQ1AinCw0AIAAgASACEFYQ1wgLHAAgAEGBYE8Ef0HIsw9BACAAazYCAEF/BSAACwuRAQEBfwJAIABB+gFNBEAgAEEBdC4BkJwCIgANAQtByLMPQRw2AgBBfw8LAkACQCAAQX5KDQBB6aAMIQECQAJAAkACQAJAAkACQCAAQf8BcUEBaw4LCAABAgMEBAUFBgMHC0GAgAgPC0GAgAIPC0GAgAQPC0H/////Bw8LQQEPCxBXQRB2DwtBAA8LIAAhAQsgAQufAwMCfAF+An8gAL0iBUKAgICAgP////8Ag0KBgICA8ITl8j9UIgZFBEBEGC1EVPsh6T8gAJmhRAdcFDMmpoE8IAEgAZogBUIAWSIHG6GgIQBEAAAAAAAAAAAhAQsgACAAIAAgAKIiBKIiA0RjVVVVVVXVP6IgBCADIAQgBKIiAyADIAMgAyADRHNTYNvLdfO+okSmkjegiH4UP6CiRAFl8vLYREM/oKJEKANWySJtbT+gokQ31gaE9GSWP6CiRHr+EBEREcE/oCAEIAMgAyADIAMgA0TUer90cCr7PqJE6afwMg+4Ej+gokRoEI0a9yYwP6CiRBWD4P7I21c/oKJEk4Ru6eMmgj+gokT+QbMbuqGrP6CioKIgAaCiIAGgoCIEoCEDIAZFBEBBASACQQF0a7ciASAAIAQgAyADoiADIAGgo6GgIgMgA6ChIgMgA5ogBxsPCyACBHxEAAAAAAAA8L8gA6MiASABvUKAgICAcIO/IgEgBCADvUKAgICAcIO/IgMgAKGhoiABIAOiRAAAAAAAAPA/oKCiIAGgBSADCwsvAQF/IwBBEGsiAiQAIAIgATYCACAAQYGoASACEJcIIQEgAkEQaiQAQX9BACABGwtFAQF/IwBBEGsiAyQAAn8gAUEDTwRAQcizD0EcNgIAQX8MAQsgAyACNgIAIAAgAUGCqAFqIAMQlwgLIQEgA0EQaiQAIAELCQAgABBYENcICw0AIAAgASACEFkQ1wgLPwACQCACRQRAQQAhAgwBCyACKAIIQf////8DRw0AIAJBACACKAIYQf////8DRxshAgsgACABIAIgAxBaENcIC38CAX8BfiAAvSIDQjSIp0H/D3EiAkH/D0cEfCACRQRAIAEgAEQAAAAAAAAAAGEEf0EABSAARAAAAAAAAPBDoiABEN8IIQAgASgCAEFAags2AgAgAA8LIAEgAkH+B2s2AgAgA0L/////////h4B/g0KAgICAgICA8D+EvwUgAAsL/xICEn8CfiMAQUBqIgUkACAFIAE2AjwgBUEpaiEVIAVBJ2ohFiAFQShqIRECQAJAAkACQANAQQAhAQNAIAEgC0H/////B3NKDQIgASALaiELIAUoAjwiCiEBAkACQAJAAkAgCi0AACIJBEADQAJAAkAgCUH/AXEiCUUEQCABIQYMAQsgCUElRw0BIAEhCQNAIAktAAFBJUcEQCAJIQYMAgsgAUEBaiEBIAktAAIhByAJQQJqIgYhCSAHQSVGDQALCyAFIAY2AjwgASAKayIBIAtB/////wdzIglKDQkgAARAIAAgCiABEOEICyABDQcgBkEBaiEBQX8hEAJAIAYsAAFBMGsiB0EJSw0AIAYtAAJBJEcNACAGQQNqIQFBASESIAchEAsgBSABNgI8QQAhDAJAIAEsAAAiDkEgayIGQR9LBEAgASEHDAELIAEhB0EBIAZ0IgZBidEEcUUNAANAIAUgAUEBaiIHNgI8IAYgDHIhDCABLAABIg5BIGsiBkEgTw0BIAchAUEBIAZ0IgZBidEEcQ0ACwsCQCAOQSpGBEACfwJAIAcsAAFBMGsiAUEJSw0AIActAAJBJEcNAAJ/IABFBEAgBCABQQJ0akEKNgIAQQAMAQsgAyABQQN0aigCAAshDSAHQQNqIQFBAQwBCyASDQYgB0EBaiEBIABFBEAgBSABNgI8QQAhEkEAIQ0MAwsgAiACKAIAIgdBBGo2AgAgBygCACENQQALIRIgBSABNgI8IA1BAE4NAUEAIA1rIQ0gDEGAwAByIQwMAQsgBUE8ahDiCCINQQBIDQogBSgCPCEBC0EAIQdBfyEIAkAgAS0AAEEuRwRAQQAhEwwBCyABLQABQSpGBEACfwJAIAEsAAJBMGsiBkEJSw0AIAEtAANBJEcNACABQQRqIQECfyAARQRAIAQgBkECdGpBCjYCAEEADAELIAMgBkEDdGooAgALDAELIBINBiABQQJqIQFBACAARQ0AGiACIAIoAgAiBkEEajYCACAGKAIACyEIIAUgATYCPCAIQQBOIRMMAQsgBSABQQFqNgI8QQEhEyAFQTxqEOIIIQggBSgCPCEBCwNAIAchBkEcIQ8gASIOLAAAIgdB+wBrQUZJDQsgAUEBaiEBIAZBOmwgB2pBz58Cai0AACIHQQFrQf8BcUEISQ0ACyAFIAE2AjwCQCAHQRtHBEAgB0UNDCAQQQBOBEAgAEUEQCAEIBBBAnRqIAc2AgAMDAsgBSADIBBBA3RqKQMANwMwDAILIABFDQggBUEwaiAHIAIQ4wgMAQsgEEEATg0LQQAhASAARQ0ICyAALQAAQSBxDQsgDEH//3txIhQgDCAMQYDAAHEbIQdBACEMQZkPIRAgESEPAkACQAJ/AkACQAJAAkACQAJAAn8CQAJAAkACQAJAAkACQCAOLQAAIg7AIgFBU3EgASAOQQ9xQQNGGyABIAYbIgFB2ABrDiEEFhYWFhYWFhYQFgkGEBAQFgYWFhYWAgUDFhYKFgEWFgQACwJAIAFBwQBrDgcQFgsWEBAQAAsgAUHTAEYNCwwVCyAFKQMwIRdBmQ8MBQtBACEBAkACQAJAAkACQAJAAkAgBg4IAAECAwQcBQYcCyAFKAIwIAs2AgAMGwsgBSgCMCALNgIADBoLIAUoAjAgC6w3AwAMGQsgBSgCMCALOwEADBgLIAUoAjAgCzoAAAwXCyAFKAIwIAs2AgAMFgsgBSgCMCALrDcDAAwVC0EIIAggCEEITRshCCAHQQhyIQdB+AAhAQsgESEGIAFBIHEhFCAFKQMwIhciGEIAUgRAA0AgBkEBayIGIBinQQ9xLQDgowIgFHI6AAAgGEIEiCIYQgBSDQALCyAGIQogF1ANAyAHQQhxRQ0DIAFBBHZBmQ9qIRBBAiEMDAMLIBEhASAFKQMwIhciGEIAUgRAA0AgAUEBayIBIBinQQdxQTByOgAAIBhCA4giGEIAUg0ACwsgASEKIAdBCHFFDQIgCCAVIAFrIgEgASAISBshCAwCCyAFKQMwIhdCAFMEQCAFQgAgF30iFzcDMEEBIQxBmQ8MAQsgB0GAEHEEQEEBIQxBmg8MAQtBmw9BmQ8gB0EBcSIMGwshECAXIBEQ5AghCgsgEyAIQQBIcQ0RIAdB//97cSAHIBMbIQcCQCAXQgBSDQAgCA0AIBEhCkEAIQgMDgsgCCAXUCARIApraiIBIAEgCEgbIQgMDQsgBS0AMCEBDAsLIAUoAjAiAUHp7wAgARsiCkH/////ByAIIAhB/////wdPGxDOCCIBIApqIQ8gCEEATgRAIBQhByABIQgMDAsgFCEHIAEhCCAPLQAADQ8MCwsgBSkDMCIXQgBSDQFBACEBDAkLIAgEQCAFKAIwDAILQQAhASAAQSAgDUEAIAcQ5QgMAgsgBUEANgIMIAUgFz4CCCAFIAVBCGo2AjBBfyEIIAVBCGoLIQlBACEBA0ACQCAJKAIAIgZFDQAgBUEEaiAGEOwIIgZBAEgNDyAGIAggAWtLDQAgCUEEaiEJIAEgBmoiASAISQ0BCwtBPSEPIAFBAEgNDCAAQSAgDSABIAcQ5QggAUUEQEEAIQEMAQtBACEGIAUoAjAhCQNAIAkoAgAiCkUNASAFQQRqIAoQ7AgiCiAGaiIGIAFLDQEgACAFQQRqIAoQ4QggCUEEaiEJIAEgBksNAAsLIABBICANIAEgB0GAwABzEOUIIA0gASABIA1IGyEBDAgLIBMgCEEASHENCUE9IQ8gACAFKwMwIA0gCCAHIAEgBhDmCCIBQQBODQcMCgsgAS0AASEJIAFBAWohAQwACwALIAANCSASRQ0DQQEhAQNAIAQgAUECdGooAgAiCQRAIAMgAUEDdGogCSACEOMIQQEhCyABQQFqIgFBCkcNAQwLCwsgAUEKTwRAQQEhCwwKCwNAIAQgAUECdGooAgANAUEBIQsgAUEBaiIBQQpHDQALDAkLQRwhDwwGCyAFIAE6ACdBASEIIBYhCiAUIQcLIAggDyAKayIOIAggDkobIgggDEH/////B3NKDQNBPSEPIA0gCCAMaiIGIAYgDUgbIgEgCUsNBCAAQSAgASAGIAcQ5QggACAQIAwQ4QggAEEwIAEgBiAHQYCABHMQ5QggAEEwIAggDkEAEOUIIAAgCiAOEOEIIABBICABIAYgB0GAwABzEOUIDAELCwtBACELDAMLQT0hDwtByLMPIA82AgALQX8hCwsgBUFAayQAIAsLGAAgAC0AAEEgcUUEQCABIAIgABCmCBoLC3MBBX8gACgCACIDLAAAQTBrIgJBCUsEQEEADwsDQEF/IQQgAUHMmbPmAE0EQEF/IAIgAUEKbCIBaiACIAFB/////wdzSxshBAsgACADQQFqIgI2AgAgAywAASEFIAQhASACIQMgBUEwayICQQpJDQALIAELtAQAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkAgAUEJaw4SAAECBQMEBgcICQoLDA0ODxAREgsgAiACKAIAIgFBBGo2AgAgACABKAIANgIADwsgAiACKAIAIgFBBGo2AgAgACABNAIANwMADwsgAiACKAIAIgFBBGo2AgAgACABNQIANwMADwsgAiACKAIAIgFBBGo2AgAgACABNAIANwMADwsgAiACKAIAIgFBBGo2AgAgACABNQIANwMADwsgAiACKAIAQQdqQXhxIgFBCGo2AgAgACABKQMANwMADwsgAiACKAIAIgFBBGo2AgAgACABMgEANwMADwsgAiACKAIAIgFBBGo2AgAgACABMwEANwMADwsgAiACKAIAIgFBBGo2AgAgACABMAAANwMADwsgAiACKAIAIgFBBGo2AgAgACABMQAANwMADwsgAiACKAIAQQdqQXhxIgFBCGo2AgAgACABKQMANwMADwsgAiACKAIAIgFBBGo2AgAgACABNQIANwMADwsgAiACKAIAQQdqQXhxIgFBCGo2AgAgACABKQMANwMADwsgAiACKAIAQQdqQXhxIgFBCGo2AgAgACABKQMANwMADwsgAiACKAIAIgFBBGo2AgAgACABNAIANwMADwsgAiACKAIAIgFBBGo2AgAgACABNQIANwMADwsgAiACKAIAQQdqQXhxIgFBCGo2AgAgACABKwMAOQMADwsgACACEOcICwuIAQICfwF+IABCgICAgBBaBEADQCABQQFrIgEgACIEIABCCoAiAEIKfn2nQTByOgAAIARC/////58BVg0ACwsgAKchAiAAQgpaBEADQCABQQFrIgEgAiIDIAJBCm4iAkEKbGtBMHI6AAAgA0HjAEsNAAsLIAIEQCABQQFrIgEgAkEwcjoAAAsgAQttAQF/IwBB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axC6CCEYIAZBLUYEQCAYIAGaIBihoJohAQwBCyABIBigIBihIQELIBIgDCgCrAQiByAHQR91IgZzIAZrrSASEOQIIgZGBEAgBkEBayIGQTA6AAAgDCgCrAQhBwsgEEECciEOIAVBIHEhCSAGQQJrIg0gBUEPajoAACAGQQFrQS1BKyAHQQBIGzoAACAEQQhxRSADQQBMcSEIIAxBkARqIQcDQCAHIgYgAfwCIgdB4KMCai0AACAJcjoAACABIAe3oUQAAAAAAAAwQKIhAQJAIAZBAWoiByAMQZAEamtBAUcNACABRAAAAAAAAAAAYSAIcQ0AIAZBLjoAASAGQQJqIQcLIAFEAAAAAAAAAABiDQALQX8hCiADQfv///8HIBAgEiANayIJamtKDQAgAEEgIAIgA0ECaiAHIAxBkARqayIGIAZBAmsgA0gbIAYgAxsiCCAJIA5qaiIHIAQQ5QggACAPIA4Q4QggAEEwIAIgByAEQYCABHMQ5QggACAMQZAEaiAGEOEIIABBMCAIIAZrQQBBABDlCCAAIA0gCRDhCCAAQSAgAiAHIARBgMAAcxDlCCACIAcgAiAHShshCgsgDEGwBGokACAKC+oEAgR+A38gASABKAIAQQdqQXhxIgFBEGo2AgAgACABKQMAIQMgASkDCCEFIwBBIGsiASQAIAVC////////P4MhAgJ+IAVCMIhC//8BgyIEpyIAQYH4AGtB/Q9NBEAgAkIEhiADQjyIhCECIABBgPgAa60hBAJAIANC//////////8PgyIDQoGAgICAgICACFoEQCACQgF8IQIMAQsgA0KAgICAgICAgAhSDQAgAkIBgyACfCECC0IAIAIgAkL/////////B1YiABshAyAArSAEfAwBCwJAIAIgA4RQDQAgBEL//wFSDQAgAkIEhiADQjyIhEKAgICAgICABIQhA0L/DwwBCyAAQf6HAUsEQEIAIQNC/w8MAQtBgPgAQYH4ACAEUCIHGyIIIABrIgZB8ABKBEBCACEDQgAMAQsgAiACQoCAgICAgMAAhCAHGyECQQAhByAAIAhHBEAgAUEQaiADIAJBgAEgBmsQ+gggASkDECABKQMYhEIAUiEHCwJAIAZBwABxBEAgAiAGQUBqrYghA0IAIQIMAQsgBkUNACACQcAAIAZrrYYgAyAGrSIEiIQhAyACIASIIQIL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AUH/AU0EQCABQfgBcUHMyA9qIQICf0GkyA8oAgAiA0EBIAFBA3Z0IgFxRQRAQaTIDyABIANyNgIAIAIMAQsgAigCCAshASACIAA2AgggASAANgIMIAAgAjYCDCAAIAE2AggPC0EfIQIgAUH///8HTQRAIAFBJiABQQh2ZyICa3ZBAXEgAkEBdHJBPnMhAgsgACACNgIcIABCADcCECACQQJ0QdTKD2ohAwJAAkBBqMgPKAIAIgVBASACdCIEcUUEQEGoyA8gBCAFcjYCACADIAA2AgAgACADNgIYDAELIAFBGSACQQF2a0EAIAJBH0cbdCECIAMoAgAhBQNAIAUiAygCBEF4cSABRg0CIAJBHXYhBSACQQF0IQIgAyAFQQRxaiIEKAIQIgUNAAsgBCAANgIQIAAgAzYCGAsgACAANgIMIAAgADYCCA8LIAMoAggiASAANgIMIAMgADYCCCAAQQA2AhggACADNgIMIAAgATYCCAsLVwIBfwF+AkAgAK1CB3xC+P///x+DQfSsAigCACIArXwiAkL/////D1gEQCACpyIBPwBBEHRNDQEgARBcDQELQcizD0EwNgIAQX8PC0H0rAIgATYCACAACx8AIABBASABIAFBAU0bNgIMIAAgADYCCCAAQQhqCAALbwECfiAAIAIgA34gA0IgiCICIAFCIIgiBH58IANC/////w+DIgMgAUL/////D4MiAX4iBUIgiCADIAR+fCIDQiCIfCABIAJ+IANC/////w+DfCIBQiCIfDcDCCAAIAVC/////w+DIAFCIIaENwMAC1ABAX4CQCADQcAAcQRAIAEgA0FAaq2GIQJCACEBDAELIANFDQAgAiADrSIEhiABQcAAIANrrYiEIQIgASAEhiEBCyAAIAE3AwAgACACNwMIC6IGAgZ+A38jAEEQayIMJAACQAJAIAEgA1ogAiAEWiACIARRG0UEQCAFRQRADAILIAUgATcDACAFIAI3AwgMAQsgBFAEQAJAIAIgA1QEQCACIAN5IgeGIAFCAYggB0J/hYiEIgggCCADIAeGIglCIIgiAoAiBCACfn0hAyABIAeGIgFC/////w+DIQogAUIgiCEBIAlC/////w+DIQYDQAJAIARC/////w9YBEAgBCAGfiADQiCGIAGEWA0BCyAEQgF9IQQgAiADfCIDQoCAgIAQVA0BCwsgASAIQiCGhCAEIAl+fSIIIAggAoAiAyACfn0hAQNAAkAgA0L/////D1gEQCADIAZ+IAFCIIYgCoRYDQELIANCAX0hAyABIAJ8IgFCgICAgBBUDQELCyAIQiCGIAqEIAMgCX59IAeIIQFCACEKDAELIAIgAiADgCIKIAN+fSADeSIJhiABQgGIIAlCf4WIhCILIAsgAyAJhiIIQiCIIgKAIgQgAn59IQMgASAJhiIBQv////8PgyEHIAFCIIghASAIQv////8PgyEGA0ACQCAEQv////8PWARAIAQgBn4gA0IghiABhFgNAQsgBEIBfSEEIAIgA3wiA0KAgICAEFQNAQsLIAtCIIYgAYQgBCAIfn0iCyALIAKAIgMgAn59IQEDQAJAIANC/////w9YBEAgAyAGfiABQiCGIAeEWA0BCyADQgF9IQMgASACfCIBQoCAgIAQVA0BCwsgC0IghiAHhCADIAh+fSAJiCEBCyADIARCIIZ8IQYgBUUNAiAFQgA3AwggBSABNwMADAILIAR5pyACeadrIg1BAE4EQCAMIAMgBCANEPoIIAwpAwAhBCAMKQMIIQMDQCACIAQgAUJ/hXwgBFStIAMgAkJ/hXx8IgpCP4ciByADg30gASAEIAeDIgdUrX0hAiADQj+GIARCAYiEIQQgBkIBhiAKQj+IhCEGIAEgB30hASANIg5BAWshDSADQgGIIQMgDg0ACwsgBUUNACAFIAI3AwggBSABNwMAC0IAIQoLIAAgBjcDACAAIAo3AwggDEEQaiQAC08BAX9BASAAIABBAU0bIQECQANAIAEQ7wgiAA0BQZzMDygCACIABEAgABEHAAwBCwtBBBCGCSIAQeCnAjYCACAAQYSoAkGSBBCJCQALIAALaAEDfyMAIQIgAEGoqAI2AgAGQCAAQQRqIQQgARDMCCIDQQ1qEPwIIgJBADYCCCACIAM2AgQgAiADNgIAIAJBDGohAiADQQFqIgMEQCACIAEgA/wKAAALIAQgAjYCABkgAiQACQALIAALYAEBfyMAQRBrIgIkACABQff///8HSQRAAkAgAUEKTQRAIAAgAToACwwBCyACQQRqIAEQ/wggACACKAIMNgIIIAAgAikCBDcCACAAKAIAIQALIAJBEGokACAADwsQzgEACy8BAn8gAUF4cUEIaiICEPwIIQMgACACQYCAgIB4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ACAAa0FwcSIAJAAgAAsEACMACwMAAAsSACAAQQh0IABBCHZyQf//A3ELC6CnAkcAQYAIC8KNAShzeXMpIGRlbGl2ZXJpbmcgJXMgey5zaV9jb2RlID0gJWQsIC5zaV9hZGRyID0gJSNsbHh9ACwiYXBwZW5kIjp0cnVlfQAsImFwcGVuZCI6ZmFsc2V9AChzeXMpIGRlbGl2ZXJpbmcgJXMsIHsuc2lfY29kZSA9ICVkfQB7Im1vZGUiOiJpbmhlcml0In0AeyJtb2RlIjoibnVsbCJ9AHsibW9kZSI6InBpcGUifQAwMTIzNDU2Nzg5YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXoAYmFkIHBoZHIgZmlsZXN6AC9kZXYvdHR5AGV4ZWN1dGFibGUgZmlsZSBlbXB0eQBhcml0eQBzY2hlZF9nZXRhZmZpbml0eQBtbWFwKCUjbGx4LCAlI2xseCkgcmFuIG91dCBvZiBob3N0IG1lbW9yeQBmYWlsZWQgdG8gcmVzZXJ2ZSBzdGFjayBtZW1vcnkAYW5jaWxsYXJ5AHBhdGhfY29ubmVjdGVkX2RpcmVjdGx5AHBhdGhfY29ubmVjdGVkX2xhemlseQBzb2NrZXQgZmFtaWx5AFVpbnQ4QXJyYXkAZ2V0dGltZW9mZGF5AHNvY2thZGRyX2luX2xpbnV4AHNvY2thZGRyX2luNl9saW51eABzb2NrYWRkcl91biBwYXRoIHRvbyBsb25nIGZvciBsaW51eABMaW51eAAhbmF1eABtaXNzaW5nIHN5c2NhbGwgMHglMDNsbHgAJTAxMmxseC0lMDEybGx4AG5vdCBlbm91Z2ggdmlydHVhbCBtZW1vcnkgKCVseCAvICVseCBwYWdlcykgdG8gbWFwIHNpemUgJWxseABwcm9ncmFtIGhlYWRlcnMgYXJlbid0IG9yZGVyZWQsIGV4cGVjdGVkICVsbHggPj0gJWxseABtaXNzaW5nIGlvY3RsICUjbGx4AG5vdCBlbm91Z2ggdmlydHVhbCBtZW1vcnkgKCVseCAvICUjbHggcGFnZXMpIHRvIG1hcCBzaXplICUjbGx4AHRvbyBtYW55IHRocmVhZHMgbG9ja2VkIHBhZ2UgJSNsbHgAdW5yZWNvZ25pemVkIHNpZ2FjdGlvbigpIGZsYWdzOiAlI2xseABjb3VsZG4ndCBzY2hsZXAgbmV3IHNpZ2FsdHN0YWNrOiAlI2xseABmdXRleAByZHgAcmN4AHJieAByYXgAXHUlMDR4ACAlMDJ4AC0rICAgMFgweAAtMFgrMFggMFgtMHgrMHggMHgAZXhlY3ZlIG5lZWRzIGNobW9kICt4AHNpZ2FsdHN0YWNrIHNzX3NpemU9JSNsbHggbXVzdCBiZSBhdCBsZWFzdCAlI3gAdW5zdXBwb3J0ZWQgJXMgZmxhZ3MgJSN4AE9fVE1QRklMRSB1bnN1cHBvcnRlZCBmbGFncyAlI3gAdW5zdXBwb3J0ZWQgbXN5bmMoKSBmbGFncyAlI3gAdW5zdXBwb3J0ZWQgJXMgb3AgJSN4AHVuc3VwcG9ydGVkICVzIGZsYWdzOiAlI3gAdW5zdXBwb3J0ZWQgbXByb3RlY3QoKSBwcm90ZWN0aW9uOiAlI3gAdW5rbm93biBiYXVkIHJhdGU6ICUjeABiYWQgZmxvY2soKSB0eXBlOiAlI3gAJXMgZmxhZ3Mgbm90IHN1cHBvcnRlZDogJSN4AGNvbnRyb2xGbG93AC5yYXcAcHdyaXRldgB3cml0ZXZfaW1wbCA9IGZkLT5jYi0+d3JpdGV2AHByZWFkdgByZWFkdl9pbXBsID0gZmQtPmNiLT5yZWFkdgByZWN2ACUuKnMucmVuYW1lYXQyLSV6dQBhbmNpbGxhcnkgY29ycnVwdGVkIGxlbj0ldSBsZXZlbD0ldSB0eXBlPSV1IGF2YWlsPSV6dSBuZWVkPSV1AGJsaW5rZW5saWJDbGVhcklucHV0AGJsaW5rZW5saWJQcm92aWRlRW5kT2ZJbnB1dABibGlua2VubGliUHJvdmlkZUlucHV0AC9kZXYvc3Rkb3V0AHNvY2thZGRyX3VuIHBhdGggdG9vIGxvbmcgZm9yIGhvc3QAYmxpbmtlbmxpYlVuaXhTb2NrVW5yZWdpc3Rlckhvc3QAYmxpbmtlbmxpYlVuaXhTb2NrUmVnaXN0ZXJIb3N0AGppdF9pbnRzX2FsbG9jX2ZyZWVsaXN0AGppdF9qdW1wX2FsbG9jX2ZyZWVsaXN0AHNldF9yb2J1c3RfbGlzdABnZXRfcm9idXN0X2xpc3QAIWZkcy0+bGlzdABwYXRoX2xvbmdlc3QAcG9ydAB1bnNpZ25lZCBzaG9ydABsb2NhbFBvcnQAcmVtb3RlUG9ydABzZXRzb2Nrb3B0AGdldHNvY2tvcHQAYWNjZXB0ACFwdABibGlua2VubGliR2V0UmVnaXN0ZXJTbmFwc2hvdABwYXRoX2NvdW50AGJyZWFrcG9pbnQAdW5zaWduZWQgaW50AGN1cnJlbnQAIW0tPm5vZmF1bHQAc2VnZmF1bHQAbS0+Y2FuaGFsdABleGl0AHNldHJsaW1pdABnZXRybGltaXQAZXBvbGxfcHdhaXQAZXBvbGxfd2FpdAB1bmNhdWdodABybGltaXQgJWQgbm90IHN1cHBvcnRlZCB5ZXQAJXMgJWQgbm90IHN1cHBvcnRlZCB5ZXQAc29ja2V0IGxldmVsICVkIG9wdG5hbWUgJWQgbm90IHN1cHBvcnRlZCB5ZXQAYmFkIHBoZHIgb2Zmc2V0AHNvY2tldABtcHJvdGVjdABjb25uZWN0AGJsaW5rZW5saWJVbml4U29ja0hvc3RDb25uZWN0AHNlbGVjdABsc3RhdABmc3RhdABuZXdmc3RhdGF0AGZhY2Nlc3NhdAB1dGltZW5zYXQAZnV0aW1lc2F0AG1rZGlyYXQAZmxvYXQAZmNob3duYXQAb3BlbmF0AHVubGlua2F0AHN5bWxpbmthdAByZWFkbGlua2F0AGV4ZWN2ZWF0AGNyZWF0AHJlbmFtZWF0AGZjaG1vZGF0AHJlZHJhd19sYXRlbmN5X3VzAHNoZWxsIHNjcmlwdHMgY2FuJ3QgaW50ZXJwcmV0IHNoZWxsIHNjcmlwdHMAYnJlYWtwb2ludHMAYmxpbmtlbmxpYlNldFByb2dyYW1Bcmd1bWVudHMAaW92X2ZyYWdtZW50cwBwYXRoX2VsZW1lbnRzAGppdF9oYXNoX2VsZW1lbnRzAHBhdGhfYXZlcmFnZV9lbGVtZW50cwBzbWNfc2VnZmF1bHRzAHRsYl9oaXRzAGppdF9wYWdlX2F2ZXJhZ2VfYml0cwBpY2FjaGVfcmVzZXRzAGppdF9wYWdlX3Jlc2V0cwBzbWNfcmVzZXRzAHRsYl9yZXNldHMAc2V0X3RpZF9hZGRyZXNzAHdvbid0IGxvYWQgcHJvZ3JhbSB0byBudWxsIGJhc2UgYWRkcmVzcwBhY2Nlc3MAZmFpbGVkIHRvIGFsbG9jYXRlIHByb2dyYW0gaGVhZGVyIGJzcwByZWdpc3RlcnMAc2V0Z3JvdXBzAGdldGdyb3VwcwBqaXRfaGFzaF9sb29rdXBzAGludGVycHMAYWx1X29wcwBwYWdlX292ZXJsYXBzAGJsaW5rZW5saWJHZXRGaWxlTWFwcwBleGVjdXRlZEluc3RydWN0aW9ucwBqaXRfaGFzaF9jb2xsaXNpb25zAHBhdGhfb29tcwBibGlua2VubGliU2V0UnVuQ29udHJvbHMAYmxpbmtlbmxpYkdldFJ1bkNvbnRyb2xzAHN5c2NhbGxzAGJsaW5rZW5saWJHZXRTeXNjYWxscwBqaXRfcGFnZV9yZXNldHNfYXZlcmFnZV9ob29rcwBwYWdlX2xvY2tzAHNtY19jaGVja3MAcy0+ZGlzAEVycm9yLiBtYWluIGV4cGVjdGVkIDQgYXJncwBibGlua2VubGliU2V0RW11bGF0aW9uQXJncwBvcGVuIGZsYWdzAGJsaW5rZW5saWJTZXRGbGFncwBmc3RhdGZzAHBhdGhfbG9uZ2VzdF9ieXRlcwBwYXRoX2F2ZXJhZ2VfYnl0ZXMAcmVkcmF3X3VuY29tcHJlc3NlZF9ieXRlcwByZWRyYXdfY29tcHJlc3NlZF9ieXRlcwBibGlua2VubGliV3JpdGVNZW1vcnlCeXRlcwBibGlua2VubGliUmVhZE1lbW9yeUJ5dGVzAGJsaW5rZW5saWJHZXRJbnB1dE1heEJ5dGVzAHdyaXR0ZW5CeXRlcwByZWFkQnl0ZXMAbWVtb3J5V3JpdGVzAHRydW5jYXRlZE1lbW9yeVdyaXRlcwB0bGJfbWlzc2VzAGNsb2NrX2dldHJlcwB1dGltZXMAcGF0aF9jeWNsZXMAc21jX2ZsdXNoZXMAaW92X3N0cmV0Y2hlcwBwYXRoX3BhdGNoZXMAZnVzZWRfYnJhbmNoZXMAZm0tPnBhZ2VzAG1wcm90ZWN0KCUjbGx4LCAlI2xseCkgaW50ZXJ2YWwgaGFzIHVubWFwcGVkIHBhZ2VzAGppdF9mcmVlcwBWZnNEdXAyKGhvc3RmZCwgZmlsZGVzKSA9PSBmaWxkZXMAY29udi0+b3JpZ19mZHMAdG9vIG1hbnkgc2NtX3JpZ2h0cyBmZHMAdHJ1bmNhdGVkICV6ZCBzY21fcmlnaHRzIGZkcwBpb3ZfcmVhbGxvY3MAaml0X3JlYWxsb2NzAGppdF9jYWxsb2NzAHNvY2thZGRyIHNpemUgdG9vIHNtYWxsIGZvciAlcwBzb2NrYWRkciBzaXplICVkIHRvbyBzbWFsbCBmb3IgJXMAKHN5cykgTG9hZEludGVycHJldGVyICVzAChzeXMpIExvYWRQcm9ncmFtICVzAChzeXMpIGV4cGxpY2l0bHkgaWdub3JpbmcgJXMAKHN5cykgaWdub3JpbmcgJXMAdGVybWluYXRpbmcgZHVlIHRvICVzIGV4Y2VwdGlvbiBvZiB0eXBlICVzAHRlcm1pbmF0aW5nIGR1ZSB0byAlcyBleGNlcHRpb24gb2YgdHlwZSAlczogJXMAZmFpbGVkIHRvIGdldCBiYXVkIHJhdGU6ICVzACVzOiBjYW4ndCBlbXVsYXRlOiAlcwBzZW5kZmlsZSgpIHBhcnRpYWwgZmFpbHVyZTogJXMAaWdub3JpbmcgJXp1IGJ5dGUgZF9uYW1lOiAlcwBtcHJvdGVjdChwdD0lI2xseCwgcmVhbD0lcCwgc2l6ZT0lI2x4LCBwcm90PSVkKSBmYWlsZWQ6ICVzACVzOiVkOiAlcwAoc3lzKSBQVF9MT0FEICVjJWMlYyBbJWxseCwlbGx4KSAlcwBtc3luYyglcCBbcHQ9JSNsbHhdLCBzaXplPSUjbHgsIGZsYWdzPSVkKSBmYWlsZWQ6ICVzCiVzAHRjc2V0YXR0cl9pbXBsID0gZmQtPmNiLT50Y3NldGF0dHIAdGNnZXRhdHRyX2ltcGwgPSBmZC0+Y2ItPnRjZ2V0YXR0cgAuZHluc3RyAGJsaW5rZW5saWJNZW1GZFB0cgAvZGV2L3N0ZGVycgB2ZWN0b3IAVW5rbm93biBlcnJvcgBWZnNEdXAyKGZpbGRlcywgdG1wZGlyKSA9PSB0bXBkaXIAcm1kaXIAbWtkaXIAZmNoZGlyAHNvY2tldHBhaXIAYmxpbmtlbmxpYlNldFJlZ2lzdGVyAGJsaW5rZW5saWJHZXRSZWdpc3RlcgBmbGFnc0FmdGVyAHNwQWZ0ZXIAcGNBZnRlcgBwYXRoX2Nvbm5lY3RlZF9pbnRlcnByZXRlcgBzZXRpdGltZXIAZ2V0aXRpbWVyAGxvYWRlcgBjb3JydXB0IGVsZiBwcm9ncmFtIGhlYWRlcgBudW1iZXIAbS0+c3Rhc2hhZGRyAHVuc2lnbmVkIGNoYXIAcnNlcQBleGl0X2dyb3VwAGR1cAByc3AAZ2V0cGdycAAvZW1zZGsvZW1zY3JpcHRlbi9zeXN0ZW0vbGliL2xpYmN4eGFiaS9zcmMvcHJpdmF0ZV90eXBlaW5mby5jcHAAL2Vtc2RrL2Vtc2NyaXB0ZW4vc3lzdGVtL2xpYi9saWJjeHhhYmkvc3JjL2ZhbGxiYWNrX21hbGxvYy5jcHAAYmxpbmtlbmxpYkdldFJ1blN0b3AAaml0X05ld0ppdEp1bXAAcmlwAGNsb2NrX25hbm9zbGVlcAByYnAAbXVubWFwAG1tYXAAbXJlbWFwAHBhdGhfZWxlbWVudHNfYXV0bwBzZW5kdG8Ac3lzaW5mbwBibGlua2VubGliR2V0TGFzdFN0ZXBJbmZvAGxjaG93bgBmY2hvd24Ac2h1dGRvd24AcnRfc2lncmV0dXJuAHRlcm1pbmF0aW5nIGR1ZSB0byAlcyBmb3JlaWduIGV4Y2VwdGlvbgB0ZXJtaW5hdGVfaGFuZGxlciB1bmV4cGVjdGVkbHkgdGhyZXcgYW4gZXhjZXB0aW9uAHJ0X3NpZ2FjdGlvbgBzaWdhbHRzdGFjayBzc19zcD0lI2xseCBzc19zaXplPSUjbGx4IGRpZG4ndCBleGlzdCB3aXRoIHJlYWQrd3JpdGUgcGVybWlzc2lvbgA6IG5vIGNvbnZlcnNpb24AL2Rldi9zdGRpbgAuYmluAHNvY2thZGRyX2luAGxpc3RlbgBlbXNjcmlwdGVuAEVtc2NyaXB0ZW4Ab3BlbgBuYW4AaSA9PSBuAHNlbGVjdCgpIG5mZHM9JWQgY2FuJ3QgZXhjZWVkICVkIG9uIHRoaXMgcGxhdGZvcm0AYWxhcm0AcmVjdmZyb20AL2Rldi91cmFuZG9tAGdldHJhbmRvbQAvZGV2L3JhbmRvbQAuY29tAGppdF9pbnRzX2FsbG9jX3N5c3RlbQBqaXRfanVtcF9hbGxvY19zeXN0ZW0AIXBhcmVudCB8fCBzeXN0ZW0gPT0gcGFyZW50LT5zeXN0ZW0AG1s3bQAbWzFtABtbMzFtABtbMG0AZmNudGwAYXJjaF9wcmN0bABpb2N0bABlcG9sbF9jdGwAYm9vbABzb2NrZXQgcHJvdG9jb2wAYmxpbmtlbmxpYlJlc29sdmVTeW1ib2wAc3RvdWxsAC9kZXYvbnVsbABwcG9sbABwb2xsX2ltcGwgPSBmZC0+Y2ItPnBvbGwAdGtpbGwAdGdraWxsAGNhbGwAc2l6ZSA8PSAoc2l6ZV90KS0xIC8gMiAtIHRhaWwAc29ja2V0IGxldmVsAHBhdGhfY29ubmVjdGVkX3RvdGFsAHN0YWNrIG92ZXJmbG93IGRlbGl2ZXJpbmcgc2lnbmFsAHMtPnJlYWwAbS0+c3lzdGVtLT5yZWFsAHVtYXNrAHJ0X3NpZ3Byb2NtYXNrACVzIHJhaXNlZCAlcyBhZnRlciBkb2luZyB3b3JrAHZmb3JrAGJyawBvawB1bmxpbmsAc3ltbGluawByZWFkbGluawBsc2VlawBmbG9jawBjbG9jawBqaXRfbWF4X3BhdGhzX3Blcl9ibG9jawBqaXRfYXZlcmFnZV9ibG9jawBqaXRfTmV3Sml0QmxvY2sAY2FuJ3QgY2hhbmdlIHNpZ2FsdHN0YWNrIHdoaWxzdCBvbiBzaWdhbHRzdGFjawByc2kAcmRpACFtLT5wYWdlbG9ja3MuaSB8fCBtLT5zeXNkZXB0aAAhbS0+cGFnZWxvY2tzLmkgfHwgbS0+cGFnZWxvY2tzLnBbbS0+cGFnZWxvY2tzLmkgLSAxXS5zeXNkZXB0aCA8PSBtLT5zeXNkZXB0aABsZW5ndGgAcGF0aAAuL2JsaW5rL3RpbWVzcGVjLmgAbXVnAGRlYnVnAHJlY3Ztc2cAcmVjdm1tc2cAc2VuZG1tc2cAc2VuZG1zZwBwcm9nAHVuc2lnbmVkIGxvbmcgbG9uZwB1bnNpZ25lZCBsb25nAHRlcm1pbmF0aW5nAHN0ZDo6d3N0cmluZwBiYXNpY19zdHJpbmcAc3RkOjpzdHJpbmcAc3RkOjp1MTZzdHJpbmcAc3RkOjp1MzJzdHJpbmcAbW1hcChhZGRyPSUjbGx4LCBzaXplPSUjbGx4KSBpcyBub3QgYSBsZWdhbCBtYXBwaW5nAGJyayglI2xseCkgd291bGQgY29tZSB0b28gY2xvc2UgdG8gYSBtYXBwaW5nAGJsaW5rZW5saWJTZXRTdGVwUmVjb3JkaW5nAHJ0X3NpZ3BlbmRpbmcALmltZwBiaWcAJXMuZGJnAGluZgBkdXAyKCkgZWJhZGYAdGNzZXR3aW5zaXplX2ltcGwgPSBmZC0+Y2ItPnRjc2V0d2luc2l6ZQB0Y2dldHdpbnNpemVfaW1wbCA9IGZkLT5jYi0+dGNnZXR3aW5zaXplAGludmFsaWQgYWRkciBzaXplAGJsaW5rZW5saWJTZXRUZXJtaW5hbFNpemUAYmxpbmtlbmxpYk1lbUZkU2l6ZQBleGVjdmUALCJleGVjIjp0cnVlAC5ieXRlAHdyaXRlAGJsaW5rZW5saWJTZXRGcHVTdGF0ZQBibGlua2VubGliR2V0RnB1U3RhdGUAZXBvbGxfY3JlYXRlAG1lbWZkX2NyZWF0ZQBmdHJ1bmNhdGUAcGF1c2UAY2xvc2UAYmxpbmtlbmxpYlVuaXhTb2NrSG9zdENsb3NlACwiZXhlYyI6ZmFsc2UAbWFkdmlzZQBmbGFnc0JlZm9yZQBzcEJlZm9yZQBwY0JlZm9yZQBzb2NrZXQgdHlwZQBwaXBlAHN0ZG91dFBpcGUAc3RkZXJyUGlwZQBzdGRpblBpcGUAbm9uZQBjbG9uZQBnX21hY2hpbmUAdXRpbWUAY2xvY2tfZ2V0dGltZQB1bmFtZQBnZXRwZWVybmFtZQBnZXRzb2NrbmFtZQByZW5hbWUAc2VuZGZpbGUAZXhlY3ZlIG5lZWRzIHJlZ3VsYXIgZmlsZQBub3QgRUxGLCBub3QgQVBFLCBhbmQgbm90IGEgLmJpbiBmaWxlAGRvdWJsZQBGaW5kVmlydHVhbCBbJSNsbHgsJSNsbHgpIC0+IFslI2xseCwlI2xseCkgbm90IHBvc3NpYmxlAHNpZ2FjdGlvbigpIFNBX1JFU1RPUkVSIGF0ICVsbHggaXNuJ3QgZXhlY3V0YWJsZQBjb3VsZG4ndCBkZXRlcm1pbmUgYm91bmRhcmllcyBvZiBsb2FkZWQgZXhlY3V0YWJsZQBFTEYgaXMgT3BlbkJTRCBleGVjdXRhYmxlAEVMRiBpcyBGcmVlQlNEIGV4ZWN1dGFibGUAY291bGQgbm90IGxvYWQgZWxmIHN5bWJvbCB0YWJsZQBjb3VsZCBub3QgbG9hZCBlbGYgc3RyaW5nIHRhYmxlAGNsb3NlX3JhbmdlADogb3V0IG9mIHJhbmdlAGppdF9OZXdKaXRTdGFnZQBnZXRydXNhZ2UAaml0X21heF9lZGdlc19wZXJfcGFnZQBqaXRfTmV3Sml0UGFnZQBjb2RlAHNsaWNlAHB0cmFjZQBnZXRjd2QAZmNobW9kAGtpbmQAYmluZABzZW5kAHJ0X3NpZ3N1c3BlbmQAYmxpbmtlbmxpYlVuaXhTb2NrSG9zdFNlbmQAdmFkZHIgKyBmaWxlc3ogPD0gZW5kAHN0YXJ0IDw9IGVuZABvbGQAY2hpbGQAc2NoZWRfeWllbGQAdW5yZWNvZ25pemVkIGJhdWQgcmF0ZTogJWxkAHNldHVpZABnZXR1aWQAc2V0cmVzdWlkAGdldHJlc3VpZABnZXRldWlkAHNldHJldWlkAGdldHRpZAB3YWl0aWQAc2V0c2lkAGdldHNpZABnZXRwaWQAZ2V0cHBpZAB2b2lkAHZhbGlkAHNldGdpZABnZXRnaWQAc2V0cmVzZ2lkAGdldHJlc2dpZABzZXRwZ2lkAGdldHBnaWQAZ2V0ZWdpZABzZXRyZWdpZABzbWNfZW5xdWV1ZWQAaW5zdHJ1Y3Rpb25zX2ppdHRlZABmcmVlbGlzdGVkAHVuc3VwcG9ydGVkACVzKCkgZmxhZ3MgJSN4IG5vdCBzdXBwb3J0ZWQAJXMgJSN4IG5vdCBzdXBwb3J0ZWQAJXMoKSBmbGFncyAlZCBub3Qgc3VwcG9ydGVkADMyLWJpdCBFTEYgbm90IHN1cHBvcnRlZABhbmNpbGxhcnkgY29ycnVwdGVkAGppdF9ob29rc19kZWxldGVkAHVuZXhwZWN0ZWQAaW92X2NyZWF0ZWQAdHJ1bmNhdGVkAGppdF9ibG9ja3Nfd2lyZWQAaml0X2Jsb2Nrc19yZXRpcmVkAGppdF9ob29rc19jbG9iYmVyZWQAdmlydHVhbCBhZGRyZXNzIGlzIG5vdCBtYXBwZWQAdGVybWluYXRlX2hhbmRsZXIgdW5leHBlY3RlZGx5IHJldHVybmVkAHBhdGhfYWJhbmRvbmVkAG1tYXAob2Zmc2V0PSUjbGx4KSBpc24ndCA0MDk2LWJ5dGUgcGFnZSBhbGlnbmVkAGppdF9ibG9ja3Nfa2lsbGVkAGppdF9ob29rc19pbnN0YWxsZWQAdGhyZWFkaW5nIHN1cHBvcnQgZGlzYWJsZWQAanVtcHNfYXBwbGllZABhbHVfc2ltcGxpZmllZABpbnN0cnVjdGlvbnNfZGlzcGF0Y2hlZABpbnN0cnVjdGlvbnNfY2FjaGVkAGFsdV91bmZsYWdnZWQAaml0X2hvb2tzX3N0YWdlZABqdW1wc19yZWNvcmRlZABpbnN0cnVjdGlvbnNfZGVjb2RlZABqaXRfY3ljbGVzX2F2b2lkZWQAa01heEFuY2lsbGFyeSBleGNlZWRlZABwYXRoX3NwbGljZWQAcmVhZAAlcyBhbmNpbGxhcnkgbGV2ZWw9JWQgdHlwZT0lZABtaXNzaW5nIGZjbnRsKCkgY29tbWFuZCAlZAAlcygpIHVuc3VwcG9ydGVkIGZsYWdzOiAlZAB1bnJlY29nbml6ZWQgd2hlbmNlOiAlZABwYwBzdGQ6OmJhZF9hbGxvYwBtc3luYwBmc3luYwBmZGF0YXN5bmMAYmxpbmsvbWVtb3J5LmMAYmxpbmsvYW5jaWxsYXJ5LmMAYmxpbmsvdGhyb3cuYwBibGluay9hcmd2LmMAYmxpbmsvcG1sNHRmbXQuYwBibGluay94bGF0LmMAYmxpbmsvYnVzLmMAYmxpbmsvZmRzLmMAYmxpbmsvbG9hZGVyLmMAYmxpbmsvaG9zdHNwYXduLmMAYmxpbmsvaW5zdHJ1Y3Rpb24uYwBibGluay9vcGVuLmMAYmxpbmsvbW9kcm0uYwBibGluay9pb2N0bC5jAGJsaW5rL3N5c2NhbGwuYwBibGluay90ZXJtaW5hbC5jAGJsaW5rL3NpZ25hbC5jAGJsaW5rL2xvZy5jAGJsaW5rL2Rpc2VsZi5jAGJsaW5rL2Nsb3NlLmMAYmxpbmsvYnJvd3NlcnBpcGUuYwBibGluay9waXBlLmMAYmxpbmsvbWFjaGluZS5jAGJsaW5rL3RpbWUuYwBibGluay9yZHJhbmQuYwBibGluay9tZW1vcnltYWxsb2MuYwBibGluay94ODYuYwBibGluay9kZWJ1ZzIuYwBmZC0+Y2IALnN0cnRhYgBqaXRfaW50c19hbGxvY19zbGFiAGZhaWxlZCB0byBtYXAgZWxmIHByb2dyYW0gaGVhZGVyIGZpbGUgZGF0YQB2XwBbaGVhcF0AW3N0YWNrXQBwWzFdAHBbMF0AU0lHWEZTWgBFTk9UVFkARU5PVEVNUFRZAEVCVVNZAEVUWFRCU1kARUFMUkVBRFkAWFhYWFhYAEVPVkVSRkxPVwAuUkFXAGVudHJ5ICYgUEFHRV9WAHB0ICYgUEFHRV9WAH5lbnRyeSAmIFBBR0VfUlNSVgBTSUdTRUdWAEVYREVWAEVOT0RFVgBTSUdYQ1BVAFNJR1RUT1UARVRJTUVET1VUAEVFWElTVABFU09DS1ROT1NVUFBPUlQARVBST1RPTk9TVVBQT1JUAEVQRk5PU1VQUE9SVABFQUZOT1NVUFBPUlQAU0lHQUJSVABFUkVTVEFSVABFTk9QUk9UT09QVABFRFFVT1QAU0lHQ09OVABTSUdJTlQARU5PRU5UAEVGQVVMVABTSUdTVEtGTFQAU0lHUVVJVABFTkVUUkVTRVQARUNPTk5SRVNFVABFTk9ORVQARU5PU1lTAFNJR1NZUwBTSUdCVVMARUlOUFJPR1JFU1MARVVTRVJTAGVudHJ5ICYgUEFHRV9MT0NLUwBMb2FkUHRlKHBzbG90KSAmIFBBR0VfTE9DS1MARU5PQlVGUwBFUk9GUwBFVE9PTUFOWVJFRlMARUFDQ0VTAFNJR1BXUgBPX1RNUEZJTEUgbXVzdCBPX1dST05MWSBvciBPX1JEV1IARU5PU1RSAEVJTlRSAEVOT1NSAEVOT1RESVIARUlTRElSAHNpZ2FjdGlvbigpIGZsYWdzIG1pc3NpbmcgU0FfUkVTVE9SRVIARUlMU0VRAEVERVNUQUREUlJFUQBFTk9UU1VQAFNJR0hVUABTSUdUU1RQAEVPUE5PVFNVUFAAU0lHU1RPUABFTE9PUABFTVVMVElIT1AAU0lHVFJBUABFUFJPVE8ARU5YSU8AU0lHSU8ARUlPAFNJR0lORk8ARUxGIGlzIG5laXRoZXIgRVRfRVhFQyBvciBFVF9EWU4ARVNIVVRET1dOAEVIT1NURE9XTgBFTkVURE9XTgBFTk9UQ09OTgBFSVNDT05OAFNJR1RUSU4ALkJJTgBFQUdBSU4ATkFOAEVOT01FRElVTQBTSUdWVEFMUk0AU0lHQUxSTQBTSUdURVJNAEVQRVJNAEVJRFJNAEVET00ALkNPTQBFTk9NRU0AU0lHS0lMTABTSUdJTEwARUFERFJOT1RBVkFJTABFSU5WQUwAbW9kZSA9PSBYRURfTU9ERV9MT05HIHx8IG1vZGUgPT0gWEVEX01PREVfTEVHQUNZIHx8IG1vZGUgPT0gWEVEX01PREVfUkVBTABFTk9MSU5LAEVNTElOSwBFREVBRExLAEVOT1RCTEsARU5PVFNPQ0sARVdPVUxEQkxPQ0sARU5PTENLAEVJAEVTUkNIAFNJR1dJTkNIAEVIT1NUVU5SRUFDSABFTkVUVU5SRUFDSABFTk9NU0cARUJBRE1TRwBTSUdVUkcAcy0+bW9kZS5vbW9kZSA9PSBYRURfTU9ERV9MT05HAG0tPm1vZGUub21vZGUgPT0gWEVEX01PREVfTE9ORwBtb2RlLm9tb2RlID09IFhFRF9NT0RFX1JFQUwgfHwgbW9kZS5vbW9kZSA9PSBYRURfTU9ERV9MRUdBQ1kgfHwgbW9kZS5vbW9kZSA9PSBYRURfTU9ERV9MT05HAEVOQU1FVE9PTE9ORwAuSU1HAEVGQklHAEUyQklHAFNJR1BST0YASU5GAEVCQURGAEVNU0dTSVpFAEVSRU1PVEUARUFERFJJTlVTRQBFUFJPVE9UWVBFAEVNRURJVU1UWVBFAEVTUElQRQBTSUdQSVBFAEVQSVBFAFNJR0ZQRQBFVElNRQBFTkZJTEUARU1GSUxFAEVOT1RSRUNPVkVSQUJMRQBFU1RBTEUARVJBTkdFAEVDSElMRABTSUdDSExEAEVDT05OQUJPUlRFRABtb2RlLmdlbm1vZGUgPT0gWEVEX0dFTl9NT0RFX1JFQUwgfHwgbW9kZS5nZW5tb2RlID09IFhFRF9HRU5fTU9ERV9QUk9URUNURUQARUNPTk5SRUZVU0VEAEVDQU5DRUxFRABFT1dORVJERUFEAEVOT1NQQwBFTk9FWEVDAGNvZGUgIT0gMHhCAGNvZGUgIT0gMHhBAEVOT0RBVEEAY2F0Y2hpbmcgYSBjbGFzcyB3aXRob3V0IGFuIG9iamVjdD8AZW1zY3JpcHRlbjo6bWVtb3J5X3ZpZXc8c2hvcnQ+AGVtc2NyaXB0ZW46Om1lbW9yeV92aWV3PHVuc2lnbmVkIHNob3J0PgBlbXNjcmlwdGVuOjptZW1vcnlfdmlldzxpbnQ+AGVtc2NyaXB0ZW46Om1lbW9yeV92aWV3PHVuc2lnbmVkIGludD4AZW1zY3JpcHRlbjo6bWVtb3J5X3ZpZXc8ZmxvYXQ+AGVtc2NyaXB0ZW46Om1lbW9yeV92aWV3PHVpbnQ4X3Q+AGVtc2NyaXB0ZW46Om1lbW9yeV92aWV3PGludDhfdD4AZW1zY3JpcHRlbjo6bWVtb3J5X3ZpZXc8dWludDE2X3Q+AGVtc2NyaXB0ZW46Om1lbW9yeV92aWV3PGludDE2X3Q+AGVtc2NyaXB0ZW46Om1lbW9yeV92aWV3PHVpbnQ2NF90PgBlbXNjcmlwdGVuOjptZW1vcnlfdmlldzxpbnQ2NF90PgBlbXNjcmlwdGVuOjptZW1vcnlfdmlldzx1aW50MzJfdD4AZW1zY3JpcHRlbjo6bWVtb3J5X3ZpZXc8aW50MzJfdD4AZW1zY3JpcHRlbjo6bWVtb3J5X3ZpZXc8Y2hhcj4AZW1zY3JpcHRlbjo6bWVtb3J5X3ZpZXc8dW5zaWduZWQgY2hhcj4AZW1zY3JpcHRlbjo6bWVtb3J5X3ZpZXc8c2lnbmVkIGNoYXI+AGVtc2NyaXB0ZW46Om1lbW9yeV92aWV3PGxvbmc+AGVtc2NyaXB0ZW46Om1lbW9yeV92aWV3PHVuc2lnbmVkIGxvbmc+AGVtc2NyaXB0ZW46Om1lbW9yeV92aWV3PGRvdWJsZT4APG1hY2hpbmUgc3RhdGUgdW5hdmFpbGFibGU+ADxibGluayBiYWNrdHJhY2UgdW5hdmFpbGFibGU+ACwiZW52IjoALCJzdGRvdXQiOgAsInN0ZGVyciI6ACwic3RkaW4iOgB7Im1vZGUiOiJmaWxlIiwicGF0aCI6ACwiY3dkIjoAeDkAcjkANi4wLjkAeDgAcjgAR2V0UmFuZG9tKCZ4LCA4LCAwKSA9PSA4AEdldFJhbmRvbSgmcm5nLCA4LCAwKSA9PSA4AHg3AHg2AHBzZWxlY3Q2AHNvY2thZGRyX2luNgBuIDw9IDQwOTYAIzEgTk9KSVQgTk9TT0NLIE1vbiBPY3QgIDUgMDA6MDA6MDAgVVRDIDIwMjYAeDUAcjE1AG4gPD0gMTUAeDQAYWNjZXB0NAB3YWl0NABwcmxpbWl0NjQAZ2V0ZGVudHM2NABwd3JpdGU2NABmYWR2aXNlNjQAcHJlYWQ2NAB4ODZfNjQARUxGIGlzIG5vdCBBTUQ2NAByMTQAeDMAbS0+c3lzdGVtLT5jcjMAZHVwMwBjbG9uZTMAcjEzAHgyAHB3cml0ZXYyAHByZWFkdjIAZXBvbGxfcHdhaXQyAGZhY2Nlc3NhdDIAcmVuYW1lYXQyAGR1cDIAcGlwZTIAaml0X3BhZ2VzX2hpdHNfMgBTSUdVU1IyAHdhc20zMgByMTIAeDEAZXBvbGxfY3JlYXRlMQBqaXRfcGFnZXNfaGl0c18xAFNJR1VTUjEAcjExADEyNy4wLjAuMQBDb3B5VG9Vc2VyV3JpdGUobSwgY29udHJvbCArIGkgKyBoZHJzcGFjZSwgZGF0YSwgbGVuKSAhPSAtMQBDb3B5VG9Vc2VyV3JpdGUobSwgbXNnc2FkZHIgKyBpICogc2l6ZW9mKCptc2dzKSArIG9mZnNldG9mKHN0cnVjdCBtbXNnaGRyX2xpbnV4LCBsZW4pLCB3b3JkLCA0KSAhPSAtMQBDb3B5VG9Vc2VyV3JpdGUobSwgbXNnYWRkciwgJmdtLCBzaXplb2YoZ20pKSAhPSAtMQBDb3B5VG9Vc2VyV3JpdGUobSwgY29udHJvbCArIGksICZnY21zZywgc2l6ZW9mKGdjbXNnKSkgIT0gLTEAKGdfbG9nLmZkID0gZmNudGwoZmQsIEZfRFVQRkRfQ0xPRVhFQywga01pbkJsaW5rRmQpKSAhPSAtMQAoaG9zdGZkID0gVmZzT3BlbihBVF9GRENXRCwgIi8iLCBPX1JET05MWSB8IE9fRElSRUNUT1JZLCAwKSkgIT0gLTEAKG9mbGFncyA9IFZmc0ZjbnRsKGZpbGRlcywgRl9HRVRGTCwgMCkpICE9IC0xACMxAHgxMAByMTAAdHMudHZfbnNlYyA8IDEwMDAwMDAwMDAANC41LjAtYmxpbmstMS4xLjAAMC4wLjAuMABtLT5zeXNkZXB0aCA+IDAAcmVjZWl2ZWQgPiAwAC0tbS0+c3lzZGVwdGggPj0gMAAvZGV2LwAvcHJvYy9zZWxmL2ZkLwAuAFNJR1JUTUlOKwAoc3lzKSAlcyglI2xseCkAKHN5cykgcnRfc2lncmV0dXJuKCUjbGx4KQAhVmZzRnN0YXQoZmQsICZzdCkAIUNvcHlUb1VzZXIobSwgdmFkZHIsICh1OCAqKWltYWdlICsgb2Zmc2V0LCBhbXQpAGJsYW5rID0gY2FsbG9jKDEsIGFtdCkAQWRkRmlsZU1hcChtLT5zeXN0ZW0sIHN0YXJ0LCBmaWxlc3osIHBhdGgsIG9mZnNldCkAIUhvc3ROb3coQ0xPQ0tfUkVBTFRJTUUsICZ0cykAIUhvc3ROb3coQ0xPQ0tfTU9OT1RPTklDLCAmdHMpACFwdGhyZWFkX3NpZ21hc2soU0lHX0JMT0NLLCAmc3MsICZvbGRzcykAIXNpZ2ZpbGxzZXQoJnNzKQBmZCA9IEFkZEZkKCZtLT5zeXN0ZW0tPmZkcywgZmlsZGVzLCBzeXNmbGFncykAZmQgPSBBZGRGZCgmbS0+c3lzdGVtLT5mZHMsIGZkc1sxXSwgc3lzZmxhZ3MpAGZkID0gQWRkRmQoJm0tPnN5c3RlbS0+ZmRzLCBmZHNbMF0sIHN5c2ZsYWdzKQB3ID0gQWRkRmQoJm0tPnN5c3RlbS0+ZmRzLCBmZHNbMV0sIE9fV1JPTkxZIHwgb2ZsYWdzKQByID0gQWRkRmQoJm0tPnN5c3RlbS0+ZmRzLCBmZHNbMF0sIE9fUkRPTkxZIHwgb2ZsYWdzKQBmZCA9IEFkZEZkKCZtLT5zeXN0ZW0tPmZkcywgZmlsZGVzLCBPX1JEV1IgfCBvZmxhZ3MpAEZvcmtGZCgmbS0+c3lzdGVtLT5mZHMsIGZkLCBuZXdmaWxkZXMsIG9mbGFncykAZGxsX2lzX2VtcHR5KHMtPm1hY2hpbmVzKQByYW4gb3V0IG9mIHJlc2lkZW50IG1lbW9yeSAoJWx4IC8gJWx4IHBhZ2VzKQByYW4gb3V0IG9mIHJlc2lkZW50IG1lbW9yeSAoJSNseCAvICUjbHggcGFnZXMpACFWZnNDbG9zZShmaWxkZXMpAGZkID0gR2V0RmQoJm0tPnN5c3RlbS0+ZmRzLCBmaWxkZXMpAENoZWNrTWVtb3J5SW52YXJpYW50cyhzKQAhVmZzQ2xvc2UodG1wZGlyKQAhQ29weVRvVXNlcihtLCBzcCwgcywgbikAIU11bm1hcChwLCBuKQBDaGVja01lbW9yeUludmFyaWFudHMobS0+c3lzdGVtKQAocyA9IG0tPnN5c3RlbSkAdXRpbWVuc2F0KHBhdGg9bnVsbCkAKG51bGwpACFwdGhyZWFkX3NpZ21hc2soU0lHX0JMT0NLLCAmYmxvY2ssICZvbGRtYXNrKQAhc2lnZmlsbHNldCgmYmxvY2spAEdldFJhbmRvbShlbGYtPnJuZywgc2l6ZW9mKGVsZi0+cm5nKSwgMCkgPT0gc2l6ZW9mKGVsZi0+cm5nKQAhVmZzTXVubWFwKG1hcCwgbWFwc2l6ZSkAIU11bm1hcChtYXAsIHN0LnN0X3NpemUpACFNdW5tYXAoZWhkcmksIHN0LnN0X3NpemUpACFWZnNNdW5tYXAoaW1nLCBzdC5zdF9zaXplKQAhTXVubWFwKCh2b2lkICopbXVnLCByZWFsIC0gbXVnICsgc2l6ZSkAIVByb3RlY3RWaXJ0dWFsKG0tPnN5c3RlbSwgYmFzZSwgdmFkZHIgKyBhbXQgLSBiYXNlLCBwcm90LCBmYWxzZSkAIVByb3RlY3RWaXJ0dWFsKG0tPnN5c3RlbSwgYmFzZSwgdmFkZHIgKyBhbXQgLSBiYXNlLCBQUk9UX1JFQUQgfCBQUk9UX1dSSVRFLCBmYWxzZSkAKG5vbmUpACFJc01vZHJtUmVnaXN0ZXIocmRlKQAhUmVnTG9nMihyZGUpACFWZnNDbG9zZShob3N0ZmQpAGZkID0gR2V0RmQoJm0tPnN5c3RlbS0+ZmRzLCBvdXRfZmQpACFjbG9zZShmZCkAIVZmc0Nsb3NlKGZkKQAoc3lzKSBSZWNlaXZlU2NtUmlnaHRzKGZkPSVkKQAoc3lzKSBTZW5kU2NtUmlnaHRzKGZkPSVkKQAhVmZzRmNudGwoZmQsIEZfU0VURkwsIE9fTkRFTEFZKQBpc19jcjMgfHwgKGVudHJ5ICYgUEFHRV9WKQAhKGVudHJ5ICYgUEFHRV9SU1JWKQAhKGZsYWdzICYgUEFHRV9SU1JWKQAhKGZsYWdzICYgUEFHRV9IT1NUKQAhKHJjID09IC0xICYmIGVycm5vID09IEVJTlRSKQAoZW50cnkgJiAoUEFHRV9IT1NUIHwgUEFHRV9NQVApKSA9PSAoUEFHRV9IT1NUIHwgUEFHRV9NQVApACEoZmxhZ3MgJiBQQUdFX01BUCkAIVZmc0ZjbnRsKG5ld2ZpbGRlcywgRl9TRVRGRCwgRkRfQ0xPRVhFQykAIVZmc0ZjbnRsKGZpbGRlcywgRl9TRVRGRCwgRkRfQ0xPRVhFQykAIVZmc0ZjbnRsKGZkLCBGX1NFVEZELCBGRF9DTE9FWEVDKQAhKHJlYWwgJiB+UEFHRV9UQSkAIShmbGFncyAmIFBBR0VfVEEpACFDb3B5VG9Vc2VyKG0sIHNwLCBieXRlcywgbmFsbCAqIDgpACEodmlydCAmIDQwOTUpACEocGFnZSAmIDQwOTUpAChlbnRyeSA9IG0tPnN5c3RlbS0+Y3IzKQBBZGRGaWxlTWFwKHMsIHMtPmJya3N0YXJ0LCBuZXdlbmQgLSBzLT5icmtzdGFydCwgIltoZWFwXSIsIC0xKQBBZGRGaWxlTWFwKG0tPnN5c3RlbSwgc3RhY2ssIGtTdGFja1NpemUsICJbc3RhY2tdIiwgLTEpAEZyZWVFbXB0eVBhZ2VUYWJsZXMocywgcy0+Y3IzLCAxKQAhY2ZzZXRvc3BlZWQodGlvLCBCMzg0MDApACFjZnNldGlzcGVlZCh0aW8sIEIzODQwMCkAIUZyZWVWaXJ0dWFsKHMsIC0weDgwMDAwMDAwMDAwMCwgMHgxMDAwMDAwMDAwMDAwKQAhcHRocmVhZF9zaWdtYXNrKFNJR19TRVRNQVNLLCAmb2xkc3MsIDApACFwdGhyZWFkX3NpZ21hc2soU0lHX1NFVE1BU0ssICZvbGRtYXNrLCAwKQAhVmZzVW5saW5rKHRtcGRpciwgbmFtZSwgMCkAZ19idXMgPSAoc3RydWN0IEJ1cyAqKUFsbG9jYXRlQmlnKHNpemVvZigqZ19idXMpLCBQUk9UX1JFQUQgfCBQUk9UX1dSSVRFLCBCVVNfTUVNT1JZIHwgTUFQX0FOT05ZTU9VU18sIC0xLCAwKQAhQ29weVRvVXNlcldyaXRlKG0sIGV2ZW50c2FkZHIsIGdldmVudHMsIHJjICogc2l6ZW9mKHN0cnVjdCBlcG9sbF9ldmVudF9saW51eCkpACFDb3B5VG9Vc2VyV3JpdGUobSwgcGlwZWZkc19hZGRyLCBmZHNfbGludXgsIHNpemVvZihmZHNfbGludXgpKQAoZ3Jvd24gPSAodTggKilyZWFsbG9jKGlucHV0LCB3YW50KSkAZC0+c3ltcy5wID0gKHN0cnVjdCBEaXNTeW0gKilyZWFsbG9jKCBkLT5zeW1zLnAsIGQtPnN5bXMubiAqIHNpemVvZigqZC0+c3ltcy5wKSkAZC0+bG9hZHMucCA9IChzdHJ1Y3QgRGlzTG9hZCAqKXJlYWxsb2MoIGQtPmxvYWRzLnAsIGQtPmxvYWRzLm4gKiBzaXplb2YoKmQtPmxvYWRzLnApKQAhQ29weUZyb21Vc2VyUmVhZChtLCAmc2YsIFJlYWQ2NChtLT5zcCkgLSA4LCBzaXplb2Yoc2YpKQBkLT5zeW1zLnBbZC0+c3ltcy5pXS5uYW1lID0gc3RyZHVwKHN0YWIgKyBSZWFkMzIoc3RbaV0ubmFtZSkpACFDb3B5VG9Vc2VyV3JpdGUobSwgb2Zmc2V0YWRkciwgd29yZCwgc2l6ZW9mKHdvcmQpKQAoZmQgPSBBZGRGZChmZHMsIGZpbGRlcywgT19SRFdSKSkAcHJvdCAmJiAhKHByb3QgJiB+KFBST1RfUkVBRCB8IFBST1RfV1JJVEUgfCBQUk9UX0VYRUMpKQAhKG9mZnNldCAmIChwYWdlc2l6ZSAtIDEpKQBmZCA9IEFkZEZkKCZtLT5zeXN0ZW0tPmZkcywgbmV3ZmQsIE9fUkRXUiB8IChmbGFncyAmIFNPQ0tfQ0xPRVhFQ19MSU5VWCA/IE9fQ0xPRVhFQyA6IDApIHwgKGZsYWdzICYgU09DS19OT05CTE9DS19MSU5VWCA/IE9fTkRFTEFZIDogMCkpAGZkID0gQWRkRmQoJm0tPnN5c3RlbS0+ZmRzLCBmaWxkZXMsIE9fUkRXUiB8IChmbGFncyAmIDEgPyBPX0NMT0VYRUMgOiAwKSkAKGlvdnMgPSAoY29uc3Qgc3RydWN0IGlvdmVjX2xpbnV4ICopU2NobGVwUiggbSwgaW92YWRkciwgaW92bGVuICogc2l6ZW9mKHN0cnVjdCBpb3ZlY19saW51eCkpKQAoZ3Jvd24gPSAodTY0ICopcmVhbGxvYyhlbmRzLCBlbmRfYWxsb2NhdGVkICogc2l6ZW9mKCplbmRzKSkpAChoID0gTmV3SG9zdFBhZ2UoKSkAaG9zdCBwbGF0Zm9ybSBkb2Vzbid0IHN1cHBvcnQgc2Vla2RpcigpAEFkZEZkKCZtLT5zeXN0ZW0tPmZkcywgZmlsZGVzLCBYbGF0T3BlbkZsYWdzKG9mbGFncykgfCBPX1RNUEZJTEUgKQAhImltcG9zc2libGUgbWVtb3J5IgAhImltcG9zc2libGUgY29uZGl0aW9uIgAhImluY29uc2lzdGVudCBhbmNpbGxhcnkgbGV2ZWwiACEiaW5jb25zaXN0ZW50IGFuY2lsbGFyeSB0eXBlIgAhIm5vdCBwb3NzaWJsZSIAISJpbmNvbnNpc3RlbnQgY29kZSIAJWMlNXMgADogZmFpbGVkIHRvIGxvYWQgaW50ZXJwcmV0ZXIgKGVycm5vIAA6IGZhaWxlZCB0byBsb2FkIGV4ZWN1dGFibGUgKGVycm5vIAA6IGZhaWxlZCB0byBsb2FkIGFsdGVybmF0ZSBCSU9TIChlcnJubyAAJWMlczolczolZDolZCAAJTNkJSUgACVzOiBhcGUgcHJpbnRmIGVsZiBoZWFkZXIgdG9vIHNob3J0CgAlczogcHJpbnRmIHN0YXRlbWVudCBub3QgZm91bmQgaW4gZmlyc3QgNDA5NiBieXRlcwoAJXM6JWQ6JWQgYXNzZXJ0aW9uIGZhaWxlZDogJXMgKCVzKQoJJXMKCSVzCgBwX3ZhZGRyIHBfb2Zmc2V0IHNrZXcgdW5lcXVhbCB3LnIudC4gcGFnZSBzaXplOyB0cnkgZWl0aGVyICgxKSByZWJ1aWxkaW5nIHlvdXIgcHJvZ3JhbSB1c2luZyB0aGUgbGlua2VyIGZsYWdzOiAtc3RhdGljIC1XbCwteixjb21tb24tcGFnZS1zaXplPTY1NTM2LC16LG1heC1wYWdlLXNpemU9NjU1MzYgb3IgKDIpIHVzaW5nIGBibGluayAtbWAgdG8gZGlzYWJsZSB0aGUgbGluZWFyIG1lbW9yeSBvcHRpbWl6YXRpb24KACVzOiBhcGUgcHJpbnRmIGVsZiBoZWFkZXIgdG9vIGxvbmcKACUtMzJzID0gJS42ZwoAJS0zMnMgPSAlbGQKAGFzc2VydGlvbiBmYWlsZWQKACVzOiBhcGUgcHJpbnRmIGVsZiBoZWFkZXIgZGlkbid0IGhhdmUgZWxmIG1hZ2ljCgBlcnJvcjogdW5zdXBwb3J0ZWQgZXhlY3V0YWJsZTsgd2UgbmVlZDoKLSB4ODZfNjQtbGludXggZWxmIGV4ZWN1dGFibGVzCi0gZmxhdCBleGVjdXRhYmxlcyAoLmJpbiBmaWxlcykKLSBhY3R1YWxseSBwb3J0YWJsZSBleGVjdXRhYmxlcyAoTVpxRnBEL2phcnRzcikKLSBzY3JpcHRzIHdpdGggIyFzaGViYW5nIG1lZXRpbmcgYWJvdmUgY3JpdGVyaWEKADogZmFpbGVkIHRvIGxvYWQgYWx0ZXJuYXRlIEJJT1MgKGZpbGUgdG9vIHNtYWxsKQoAOiBmYWlsZWQgdG8gbG9hZCBhbHRlcm5hdGUgQklPUyAoZmlsZSB0b28gbGFyZ2UpCgAgUEMgJWxseCAlcwoJIEFYICUwMTZsbHggIENYICUwMTZsbHggIERYICUwMTZsbHggIEJYICUwMTZsbHgKCSBTUCAlMDE2bGx4ICBCUCAlMDE2bGx4ICBTSSAlMDE2bGx4ICBESSAlMDE2bGx4CgkgUjggJTAxNmxseCAgUjkgJTAxNmxseCBSMTAgJTAxNmxseCBSMTEgJTAxNmxseAoJUjEyICUwMTZsbHggUjEzICUwMTZsbHggUjE0ICUwMTZsbHggUjE1ICUwMTZsbHgKCSBGUyAlMDE2bGx4ICBHUyAlMDE2bGx4IE9QUyAlLTE2bGQgRkxHICVzCgklcwoJAFyTAAC4RwAATlN0M19fMjEyYmFzaWNfc3RyaW5nSXdOU18xMWNoYXJfdHJhaXRzSXdFRU5TXzlhbGxvY2F0b3JJd0VFRUUAAFyTAAAASAAATlN0M19fMjEyYmFzaWNfc3RyaW5nSURzTlNfMTFjaGFyX3RyYWl0c0lEc0VFTlNfOWFsbG9jYXRvcklEc0VFRUUAAABckwAATEgAAE5TdDNfXzIxMmJhc2ljX3N0cmluZ0lEaU5TXzExY2hhcl90cmFpdHNJRGlFRU5TXzlhbGxvY2F0b3JJRGlFRUVFAAAAXJMAAJhIAABOMTBlbXNjcmlwdGVuMTFtZW1vcnlfdmlld0ljRUUAAFyTAADASAAATjEwZW1zY3JpcHRlbjExbWVtb3J5X3ZpZXdJYUVFAABckwAA6EgAAE4xMGVtc2NyaXB0ZW4xMW1lbW9yeV92aWV3SXNFRQAAXJMAABBJAABOMTBlbXNjcmlwdGVuMTFtZW1vcnlfdmlld0l0RUUAAFyTAAA4SQAATjEwZW1zY3JpcHRlbjExbWVtb3J5X3ZpZXdJaUVFAABckwAAYEkAAE4xMGVtc2NyaXB0ZW4xMW1lbW9yeV92aWV3SWpFRQAAXJMAAIhJAABOMTBlbXNjcmlwdGVuMTFtZW1vcnlfdmlld0lsRUUAAFyTAACwSQAATjEwZW1zY3JpcHRlbjExbWVtb3J5X3ZpZXdJbUVFAABckwAA2EkAAE4xMGVtc2NyaXB0ZW4xMW1lbW9yeV92aWV3SXhFRQAAXJMAAABKAABOMTBlbXNjcmlwdGVuMTFtZW1vcnlfdmlld0l5RUUAAFyTAAAoSgAATjEwZW1zY3JpcHRlbjExbWVtb3J5X3ZpZXdJZkVFAABckwAAUEoAAE4xMGVtc2NyaXB0ZW4xMW1lbW9yeV92aWV3SWRFRQAAMJMAAHhKAABckwAAgEoAAE5TdDNfXzIxMmJhc2ljX3N0cmluZ0ljTlNfMTFjaGFyX3RyYWl0c0ljRUVOU185YWxsb2NhdG9ySWNFRUVFAGpwcABB0JUBC6MDiAcAAAAAAACEBwAAAQAAAIAHAAACAAAAfAcAAAMAAACJFQAABAAAAEwWAAAFAAAAexoAAAYAAAB/GgAABwAAABswAAAIAAAADzAAAAkAAACVMwAACgAAAMIxAAALAAAAlDEAAAwAAAAvMQAADQAAAA0xAAAOAAAAqDAAAA8AAAA4FgAAEAAAAKySAAB4SgAAMJMAAGlwcGoAAAAAoJIAAACTAAB2cGkAoJIAAKySAAB2cGkAiEsAAFyTAACQSwAATjEwZW1zY3JpcHRlbjN2YWxFAHBwAAAAiEsAADCTAACISwAAAJMAAIhLAAD0kgAAiEsAAMhLAABckwAA0EsAAE4xMGVtc2NyaXB0ZW4xMW1lbW9yeV92aWV3SWhFRQAArJIAAIhLAABpcHAAAJMAAIhLAACgkgAAiEsAAIhLAAAwkwAAAJMAAHBwamkAAAAAiEsAAKySAACISwAAxJIAAIhLAAAwkwAAiEsAAHBwanAAAAAAiEsAAHhKAACgkgAAMJMAAIhLAAB2cGpwAAAAAHhKAACISwAAiEsAADCTAABwcGoAQYCZAQvxAaCSAAB4SgAAeEoAAHhKAAB2cHBwcAAAAKySAACISwAAiEsAAGlwcHAAAAAAMJMAAGpwAACgkgAAiEsAAHZwcACgkgAAdnAAAKCSAAD0kgAA9JIAAHZwaWkAAAAA9JIAAHhKAABpcHAAoJIAAPSSAAB2cGkA9JIAAPSSAACISwAAaXBpcAAAAAD0kgAA9JIAAGlwaQA6AAAAOwAAADwAAAA9AAAAPgAAAD8AAABAAAAAQQAAAEIAAABDAAAARAAAAEUAAABGAAAARwAAAEgAAABJAAAASgAAAEsAAABMAAAATQAAAE4AAABPAAAAUAAAAFEAQYCbAQvVAtopAAA/AAAAtCcAACwAAACZKAAAGwAAAEMpAAAdAAAApSsAAAgAAACrKQAABgAAAPApAAAwAAAAYigAAAIAAAC7JwAAFQAAALYmAAAKAAAAQCcAABQAAAAUKgAAHAAAAAAsAAApAAAABywAACEAAADtKwAAQAAAAPAnAAA0AAAAhCoAADkAAADhKAAAEQAAAKsrAAAjAAAAxysAAEMAAACSJwAAMgAAAFcnAABCAAAABSkAAIoAAAB0JwAABQAAALwrAAADAAAABioAAAQAAACEKQAAJgAAAL8qAAAoAAAAOywAAA0AAADeJwAADwAAAEcoAAAqAAAAlikAAB4AAACNKQAANQAAADYnAABJAAAAlCwAAA4AAACyKgAAFwAAAMQmAAAHAAAABSgAABoAAACNKgAABgAAAFIAAABTAAAAVAAAAFUAAABWAAAAVwAAAFgAAABZAEHgnQELlQPaKQAAPwAAALQnAAAsAAAAoyoAAEcAAACZKAAAGwAAAEMpAAAdAAAANykAADwAAACTKwAAAQAAAL0sAAAtAAAApSsAAAgAAAAsLAAADAAAAKspAAAGAAAA8CkAADAAAABiKAAAAgAAALsnAAAVAAAAtiYAAAoAAABAJwAAFAAAABknAABLAAAAHycAACsAAAClKAAANgAAAK0oAAAfAAAAFCoAABwAAAAALAAAKQAAAAcsAAAhAAAApSYAADsAAAC8JgAASgAAAI0rAAAWAAAAtiwAADMAAADeKwAARgAAAE8oAABFAAAAbSoAACIAAADtKwAAQAAAACUsAABEAAAAeysAACUAAADwJwAANAAAAKwmAAA3AAAAGCkAACAAAADLKgAAMQAAANQmAAA9AAAAhCoAADkAAACrKwAAIwAAAO4oAACKAAAABSkAAIoAAADeJwAADwAAAEcoAAAqAAAAlikAAB4AAACNKQAANQAAADYnAABJAAAAlCwAAA4AAACyKgAAFwAAAL8qAAAoAAAAjSoAAAYAQYChAQumAQ//NwAP/3cBD/93Ag//dwMP/3cED/93BQ//dwYP/3cHD/93CA//dwkP/3cKD/93Cw//dwwP/3cND/93Dg//dw8P/3cQD/93EQ//dxIP/3cTD/93FA//dxUP/3cWD/93Fw//dxgP/3cZD/93Gg//dxsP/3cc3wIlAg8b/1T2DwgAD/93cA//d3EP/3dyD/93cw//d3QP/3d1D/93dg//d3cP/38Z6/oAQbCiAQukFFsAAABcAAAAXQAAAF4AAABfAAAAYAAAAGEAAABiAAAAYwAAAGQAAABlAAAAZgAAAGcAAABoAAAAaQAAAGoAAABrAAAAbAAAAG0AAABuAAAAbwAAAHAAAABxAAAAcgAAAHMAAAB0AAAAdQAAAHYAAABvAAAAcAAAAHEAAAByAAAAdwAAAHgAAAB5AAAAegAAAHsAAAB8AAAAfQAAAH4AAAB/AAAAgAAAAIEAAACCAAAAgwAAAIQAAACFAAAAhgAAAIcAAACIAAAAiQAAAIoAAACLAAAAjAAAAI0AAACOAAAAjwAAAJAAAACRAAAAkgAAAJMAAACUAAAAlQAAAJYAAACXAAAAmAAAAJkAAACaAAAAmwAAAJwAAACdAAAAngAAAJcAAACYAAAAmQAAAJoAAACfAAAAoAAAAKEAAACiAAAAAAgQGAEJERkACBAYAQkRGQAIEBggKDA4QEhQWGBocHghQQAcIkEAHENBABxjwQMcPwDAAT8AwAE/AMABPwDAAz8APwD/Af8fAAAABgIDAQO0AAAAtQAAALYAAAC2AAAAtwAAALcAAACrAAAAqwAAALQAAAC1AAAAtgAAALYAAAC3AAAAtwAAAKsAAACrAAAAtAAAALUAAAC2AAAAtgAAALcAAAC3AAAAqwAAAKsAAAC0AAAAtQAAALYAAAC2AAAAtwAAALcAAACrAAAAqwAAALQAAAC1AAAAtgAAALYAAAC3AAAAtwAAAKsAAACrAAAAtAAAALUAAAC2AAAAtgAAALcAAAC3AAAAqwAAAKsAAAC0AAAAtQAAALYAAAC2AAAAtwAAALcAAACrAAAAqwAAALgAAAC4AAAAuQAAALkAAAC6AAAAugAAAKsAAACrAAAAqwAAAKsAAACrAAAAqwAAAKsAAACrAAAAqwAAAKsAAACrAAAAqwAAAKsAAACrAAAAqwAAAKsAAACrAAAAqwAAALsAAAC7AAAAuwAAALsAAAC7AAAAuwAAALsAAAC7AAAAvAAAALwAAAC8AAAAvAAAALwAAAC8AAAAvAAAALwAAACrAAAAqwAAAKsAAAC9AAAAqwAAAKsAAACrAAAAqwAAAL4AAAC/AAAAvgAAAL8AAADAAAAAwAAAAMEAAADBAAAAwgAAAMIAAADCAAAAwgAAAMIAAADCAAAAwgAAAMIAAADCAAAAwgAAAMMAAADEAAAAwgAAAMIAAADCAAAAwgAAAMUAAADFAAAAxQAAAMUAAADGAAAAxgAAAMcAAADIAAAAyQAAAMoAAADLAAAAzAAAAKsAAADNAAAAqwAAAM4AAADPAAAA0AAAANAAAADQAAAA0AAAANAAAADQAAAA0AAAANEAAADSAAAAqwAAANMAAADUAAAA1QAAANYAAADXAAAA2AAAANkAAADaAAAA2wAAANwAAADdAAAA3gAAAN4AAADfAAAA3wAAAOAAAADhAAAA4gAAAOIAAADjAAAA4wAAAOQAAADkAAAA5AAAAOQAAADkAAAA5AAAAOQAAADkAAAA5QAAAOUAAADlAAAA5QAAAOUAAADlAAAA5QAAAOUAAADmAAAA5wAAAOgAAADpAAAAqwAAAKsAAADqAAAA6gAAAOsAAADsAAAAqwAAAKsAAADtAAAA7gAAAKsAAACrAAAA7wAAAPAAAADxAAAA8gAAAKsAAACrAAAA8wAAAPQAAAD1AAAA9QAAAPUAAAD1AAAA9QAAAPUAAAD1AAAA9QAAAPYAAAD3AAAA+AAAAPkAAAD6AAAA+gAAAPoAAAD6AAAA+wAAAPwAAACrAAAA/AAAAPoAAAD6AAAA+gAAAPoAAACrAAAA/QAAAKsAAACrAAAA/gAAAP8AAAAAAQAAAQEAAAIBAAADAQAABAEAAAUBAAAGAQAABwEAAAgBAAAJAQAAqwAAAAoBAACrAAAACwEAAKsAAAAMAQAAqwAAAKsAAACrAAAADQEAAKsAAACrAAAAqwAAAA4BAACrAAAAqwAAAA8BAAAQAQAAEQEAABIBAAATAQAAFAEAABUBAAAWAQAADgEAAA4BAAAOAQAADgEAAA4BAAAOAQAADgEAABcBAACrAAAAqwAAAKsAAACrAAAAqwAAAKsAAACrAAAAqwAAABgBAAAQAQAAGQEAABoBAAAbAQAAHAEAAB0BAAAdAQAAqwAAAB4BAACrAAAAqwAAAKsAAACrAAAAqwAAAKsAAACrAAAAqwAAAKsAAACrAAAAqwAAAKsAAACrAAAAqwAAAB8BAAAfAQAAHwEAAB8BAAAfAQAAHwEAAB8BAAAfAQAAHwEAAB8BAAAgAQAAIQEAAB8BAAAfAQAAHwEAAB8BAAAiAQAAIwEAACQBAAAlAQAAJgEAACcBAAAoAQAAKQEAACoBAAArAQAALAEAAC0BAAAuAQAALwEAADABAAAxAQAAMgEAADMBAAA0AQAANQEAADYBAAA3AQAAOAEAADkBAAA6AQAAOwEAADwBAAA9AQAAPgEAAD8BAABAAQAAQQEAAEIBAABDAQAARAEAAEUBAABGAQAARwEAAEgBAABJAQAAqwAAAKsAAACrAAAAqwAAAEoBAABLAQAATAEAAE0BAADCAAAAwgAAAMIAAADCAAAAwgAAAMIAAADCAAAAwgAAAMIAAADCAAAAwwAAAMQAAADCAAAAwgAAAMIAAADCAAAATgEAAE4BAABOAQAATgEAAE4BAABOAQAATgEAAE4BAABOAQAATgEAAE8BAABQAQAATgEAAE4BAABOAQAATgEAAKsAAACrAAAAUQEAAFIBAABTAQAAUwEAAKsAAACrAAAAqwAAAKsAAACrAAAAUgEAAFMBAABTAQAAVAEAAFUBAABWAQAAVwEAAKsAAABSAQAAqwAAAKsAAABYAQAAWQEAAFoBAACrAAAAUgEAAFIBAABbAQAAXAEAAF0BAABeAQAAXwEAAGABAABhAQAAYgEAAGMBAABkAQAAZQEAAGYBAABnAQAAZwEAAGcBAABnAQAAZwEAAGcBAABnAQAAZwEAAGgBAABpAQAAagEAAGsBAABsAQAAbQEAAG4BAABvAQAAcAEAAHEBAAByAQAAcwEAAHQBAAB1AQAAdgEAAHcBAAB4AQAAeQEAAHoBAAB7AQAAfAEAAH0BAAB+AQAAfwEAAIABAACBAQAAggEAAIMBAACEAQAAhQEAAIYBAACHAQAAiAEAAIkBAACKAQAAiwEAAIwBAACNAQAAjgEAAI8BAACQAQAAkQEAAJIBAACTAQAAlAEAAJUBAACWAQAAqwAAAJcBAACYAQAAmQEAAJoBAACbAQAAnAEAAJ0BAACeAQAAnwEAAKABAAChAQAAogEAAKMBAACjAQAApAEAAKUBAACmAQAApwEAAKgBAACpAQAAowEAAKMBAACqAQAAqwEAAKwBAACtAQAArgEAAK8BAACwAQAAsQEAALIBAACrAAAAswEAAKsAAAC0AQAAqwAAAAIDAQMAQeC2AQsVL3RtcC9ibGluay5kYXQuWFhYWFhYAEGMtwELA/CWAwBBqbcBC4EBAQACAAAAAfYoAACtJwAAzCcAAP8pAAAoKQAAgScAAP4nAADzKwAA9ykAALoxAAARJwAAhTEAAOUrAADKKQAA0ikAAMInAAAzLAAApScAABApAAD9KAAAnikAAC4nAADaKgAAJicAAJ0mAADAKQAAmSsAAKkqAAA9KQAAaSgAAPcnAEGouQELCkcpAAAEBAgCAgIAQcS5AQuSAzIAAABLAAAAbgAAAIYAAACWAAAAyAAAACwBAABYAgAAsAQAAAgHAABgCQAAwBIAAIAlAAAASwAAAJYAAAAAAAAA4QAAAMIBAACEAwAACAcAIKEHAADKCAAAEA4AQEIPAACUEQBg4xYAgIQeAKAlJgDAxi0A4Gc1AAAJPQDQAQAA0QEAANIBAADTAQAA1AEAANUBAADWAQAA1wEAAAECAAAFBgAIBhwIAj8uHYobEAAA2AEAANkBAADaAQAA2wEAANwBAADdAQAA3gEAAN8BAADYAQAA2QEAAOABAADbAQAA3AEAAN0BAADeAQAA3wEAANgBAADhAQAA4gEAAOMBAADkAQAA5QEAAOYBAADnAQAA6AEAAOkBAADqAQAA6wEAAOwBAADtAQAA7gEAAO8BAADoAQAA8AEAAPEBAADyAQAA7AEAAO0BAADuAQAA7wEAAPMBAAD0AQAA9QEAAPYBAAD3AQAA+AEAAAAAAAD5AQAA+gEAAPsBAAD8AQAA/QEAAP4BAAD/AQAAAAIAAAECAAACAgBB4LwBCx4DAgAABAIAAAUCAAAGAgAAAgMBAwAAAAAAAQIBAAEAQaK9AQsRAQAAAAAAAAABAAAAAAAAAAEAQcK9AQsRAQAAAAAAAAABAAAAAAAAAAEAQeS9AQsSAgABAQEBAQEBAQICAgICAgICAEGDvgELEwQAAAEBAQEBAQEBBAQEBAQEBAQAQaO+AQvaBAQAAAEBAQEBAQEBBAQEBAQEBAQAAAAAAAAAAAEBAQEFBwEBAQEBAQkHAQABAQEBBQcBAQEBAQEFBwEBAQEBAQUHAAEBAQEBBQcAAQEBAQEJBwABAQEBAQUHAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEAAAAABgcFBQEBAQEBAQEBAQEBAQEBAQEBAQEBBQcFBQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEIAQEBAQEBAQEBAQEBAQUHAQEBAQEBCQkJCQkJCQkKCgoKCgoKCgkJCAEBAQkCCwEIAQEJAQEBAQEBCQkBAQEBAQEBAQEBAQEBAQkJCQkBAQgBAQEBAQABAAABAQMEAQEBAQEBAQEBAQEBAAEBAQEBAAEAAQEAAQEBAQEBAQEBAQEBAQEBAQEBAQEAAAAAAQEBAQEBAQEBAQEBAQEAAQAAAAAAAAAAAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBCQkJCQEBAQEMAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQkBAAABAQEBCQEBAQEBAQEBAQEBAQEJAQEBAQEBAQkBCQkJAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQAAAAABAQEBAAAAAwEBAQEAAAAAAQEBAQAAAAABAQEBAAADAAEBAQEAAAMAAQEBAQAAAwABAQEBAAADAEGgwwELCgEBAwMDAwABAAEAQb7DAQsQAQEBAQEBAQEBAQEBAQEBAQBB/sMBCyABAQAAAQEBAQAAAAAAAAAAAQEBAQAAAAABAQEBAQEBAQBBrsQBC5ABAwADAwAAAQEAAAAAAAABAQEBAQEDAAAAAAADAAMBAAMBAQEBAQEBAQEBAQEBAQEBAgICAgMDAwMBAQEBAQEBAQAAAAAAAAMAAwMDAwMDAwMBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAAEBAQEBAQEBAEHOxQELrwUBAQEBAQEBAQEBAQEBAQEBAAAAAQEBAwMAAAABAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQAAAAAAAAAAAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBBAQEBAQEBAQEBAQEBAQEAAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQABAQEBAQEBAAEBAQEBAQEAAQEBAQEBAQABAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAAAAAAEBAQEBAQEBAEBAQEBAQEBAQEBAQEBAQEEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAIEBAQEBAUFBQUEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAYEBAQEBAQEBAQEBAQEBAQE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ZQBCcm9rZW4gcGlwZQBJL08gZXJyb3IATm8gc3VjaCBkZXZpY2Ugb3IgYWRkcmVzcwBCbG9jayBkZXZpY2UgcmVxdWlyZWQATm8gc3VjaCBkZXZpY2UATm90IGEgZGlyZWN0b3J5AElzIGEgZGlyZWN0b3J5AFRleHQgZmlsZSBidXN5AEV4ZWMgZm9ybWF0IGVycm9yAEludmFsaWQgYXJndW1lbnQAQXJndW1lbnQgbGlzdCB0b28gbG9uZwBTeW1ib2xpYyBsaW5rIGxvb3AARmlsZW5hbWUgdG9vIGxvbmcAVG9vIG1hbnkgb3BlbiBmaWxlcyBpbiBzeXN0ZW0ATm8gZmlsZSBkZXNjcmlwdG9ycyBhdmFpbGFibGUAQmFkIGZpbGUgZGVzY3JpcHRvcgBObyBjaGlsZCBwcm9jZXNzAEJhZCBhZGRyZXNzAEZpbGUgdG9vIGxhcmdlAFRvbyBtYW55IGxpbmtzAE5vIGxvY2tzIGF2YWlsYWJsZQBSZXNvdXJjZSBkZWFkbG9jayB3b3VsZCBvY2N1cgBTdGF0ZSBub3QgcmVjb3ZlcmFibGUAT3duZXIgZGllZABPcGVyYXRpb24gY2FuY2VsZWQARnVuY3Rpb24gbm90IGltcGxlbWVudGVkAE5vIG1lc3NhZ2Ugb2YgZGVzaXJlZCB0eXBlAElkZW50aWZpZXIgcmVtb3ZlZABEZXZpY2Ugbm90IGEgc3RyZWFtAE5vIGRhdGEgYXZhaWxhYmxlAERldmljZSB0aW1lb3V0AE91dCBvZiBzdHJlYW1zIHJlc291cmNlcwBMaW5rIGhhcyBiZWVuIHNldmVyZWQAUHJvdG9jb2wgZXJyb3IAQmFkIG1lc3NhZ2UARmlsZSBkZXNjcmlwdG9yIGluIGJhZCBzdGF0ZQBOb3QgYSBzb2NrZXQARGVzdGluYXRpb24gYWRkcmVzcyByZXF1aXJlZABNZXNzYWdlIHRvbyBsYXJnZQBQcm90b2NvbCB3cm9uZyB0eXBlIGZvciBzb2NrZXQAUHJvdG9jb2wgbm90IGF2YWlsYWJsZQBQcm90b2NvbCBub3Qgc3VwcG9ydGVkAFNvY2tldCB0eXBlIG5vdCBzdXBwb3J0ZWQATm90IHN1cHBvcnRlZABQcm90b2NvbCBmYW1pbHkgbm90IHN1cHBvcnRlZABBZGRyZXNzIGZhbWlseSBub3Qgc3VwcG9ydGVkIGJ5IHByb3RvY29sAEFkZHJlc3Mgbm90IGF2YWlsYWJsZQBOZXR3b3JrIGlzIGRvd24ATmV0d29yayB1bnJlYWNoYWJsZQBDb25uZWN0aW9uIHJlc2V0IGJ5IG5ldHdvcmsAQ29ubmVjdGlvbiBhYm9ydGVkAE5vIGJ1ZmZlciBzcGFjZSBhdmFpbGFibGUAU29ja2V0IGlzIGNvbm5lY3RlZABTb2NrZXQgbm90IGNvbm5lY3RlZABDYW5ub3Qgc2VuZCBhZnRlciBzb2NrZXQgc2h1dGRvd24AT3BlcmF0aW9uIGFscmVhZHkgaW4gcHJvZ3Jlc3MAT3BlcmF0aW9uIGluIHByb2dyZXNzAFN0YWxlIGZpbGUgaGFuZGxlAERhdGEgY29uc2lzdGVuY3kgZXJyb3IAUmVzb3VyY2Ugbm90IGF2YWlsYWJsZQBSZW1vdGUgSS9PIGVycm9yAFF1b3RhIGV4Y2VlZGVkAE5vIG1lZGl1bSBmb3VuZABXcm9uZyBtZWRpdW0gdHlwZQBNdWx0aWhvcCBhdHRlbXB0ZWQAUmVxdWlyZWQga2V5IG5vdCBhdmFpbGFibGUAS2V5IGhhcyBleHBpcmVkAEtleSBoYXMgYmVlbiByZXZva2VkAEtleSB3YXMgcmVqZWN0ZWQgYnkgc2VydmljZQAAAAL/AARkACAAAAT//xAAAQABAAEA//8B/wH//////wH/Af8B/wH/Af8B/wH/Af//////Cv8gAP//A/8B/wT/HgAAAQX//////2MAAAhjAOgDAgAAAP//////AAAAAf8B//////////////8AQYmdAgsBBABBlp0CC0QB/wH//////wABIAAEAIAAAAj//wH/Af///////////wb/B/8I/wn//////7wCvAIBAP//AQABAP//AAD//////////wBB6p0CCwEUAEGKngILHv//AQAK////////////Af8B/wAAAAAAAAH/Af8B/wBBup4CC0gB/wAAAAAAAAH/Af8BAAAAAQAAAAH//////wAAAAAB////AAAAAP////////////8oAAr//////wEACv////8A//////////8AQeafAgsgAf8B////AQD//////////////////wr//////wz/Df8AQZCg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", imports);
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
	netHandler = null;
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
		module.blinkHostNetCall = (op, a, b, c, inPtr, outPtr, outCap, errPtr, errCap) => runtime.hostNetCall(op, a, b, c, inPtr, outPtr, outCap, errPtr, errCap);
		runtime.spawnHandler = options.spawnHandler ?? null;
		runtime.netHandler = options.netHandler ?? null;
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
	/**
	* Set the host handler AF_INET sockets delegate to, or null to
	* restore the old behaviour. The handler persists across programs,
	* like the spawn handler. Removing it while delegated sockets are
	* open makes those sockets read as EOF, write as EPIPE and poll as
	* hangup. See X86NetHandler for the synchronous, blocking contract.
	*/
	setNetHandler(handler) {
		this.netHandler = handler;
	}
	/**
	* The native side's one net bridge (protocol in hostnet.c): op 0
	* available, 1 create, 2 bind, 3 listen, 4 connect, 5 accept, 6
	* send, 7 recv, 8 shutdown, 9 close, 10 poll, 11 sockname, 12
	* count, 13 disconnect. Handler results and exceptions are
	* normalized here, where the handler lives: -1 is the contract's
	* null (would-block / timeout), -2 is an {error} with the errno
	* name in errbuf. Send input is a 24-byte header (u16 destination
	* port, i32 timeout ms, 16-byte destination address) then the
	* payload; recv output is a 24-byte header (u16 source port, u32
	* full datagram length at +2, 16-byte source address at +6) then
	* the data, and the return is the whole length including the
	* header.
	*/
	hostNetCall(op, a, b, c, inPtr, outPtr, outCap, errPtr, errCap) {
		const handler = this.netHandler;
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
		const readCString = (ptr) => {
			const heap = this.heapBytes();
			let end = ptr;
			while (heap[end] !== 0) ++end;
			return new TextDecoder().decode(heap.subarray(ptr, end));
		};
		if (!handler) {
			if (op === 7) {
				if (outCap < 24) return fail("ENOSPC");
				this.heapBytes().fill(0, outPtr, outPtr + 24);
				return 24;
			}
			if (op === 6) return fail("EPIPE");
			if (op === 9) return 0;
			if (op === 10) return 4;
			if (op === 12) return 0;
			return fail("ENOSYS");
		}
		try {
			switch (op) {
				case 1: {
					const result = handler.create(a === 2 ? "udp" : "tcp");
					const error = spawnErrorName(result);
					if (error) return fail(error);
					const id = spawnInt(result.id);
					if (id === null || id < 0) return fail("EIO");
					return writeJson({ id });
				}
				case 2: {
					const result = handler.bind(a, b, readCString(inPtr));
					const error = spawnErrorName(result);
					if (error) return fail(error);
					return writeJson({ localPort: spawnInt(result.localPort) ?? b });
				}
				case 3: {
					const result = handler.listen(a, b);
					const error = spawnErrorName(result);
					if (error) return fail(error);
					return writeJson({ localPort: spawnInt(result.localPort) ?? 0 });
				}
				case 4: {
					const result = handler.connect(a, b, readCString(inPtr));
					const error = spawnErrorName(result);
					if (error) return fail(error);
					const r = result;
					return writeJson({
						localPort: spawnInt(r.localPort) ?? 0,
						remotePort: spawnInt(r.remotePort) ?? b
					});
				}
				case 5: {
					const result = handler.accept(a, b !== 0, c < 0 ? null : c);
					if (result === null || result === void 0) return -1;
					const error = spawnErrorName(result);
					if (error) return fail(error);
					const r = result;
					const id = spawnInt(r.id);
					if (id === null || id < 0) return fail("EIO");
					return writeJson({
						id,
						localPort: spawnInt(r.localPort) ?? 0,
						remotePort: spawnInt(r.remotePort) ?? 0
					});
				}
				case 6: {
					const heap = this.heapBytes();
					const view = new DataView(heap.buffer, heap.byteOffset);
					const destPort = view.getUint16(inPtr, true);
					const timeoutMs = view.getInt32(inPtr + 2, true);
					const address = readCString(inPtr + 6);
					const bytes = heap.slice(inPtr + 24, inPtr + b);
					const result = handler.send(a, bytes, {
						port: c & 2 ? destPort : void 0,
						address: c & 2 ? address : void 0,
						nonblock: (c & 1) !== 0,
						timeoutMs: timeoutMs < 0 ? null : timeoutMs
					});
					if (result === null || result === void 0) return -1;
					const error = spawnErrorName(result);
					if (error) return fail(error);
					const accepted = spawnInt(result);
					if (accepted === null || accepted < 0) return fail("EIO");
					return Math.min(accepted, bytes.length);
				}
				case 7: {
					const heap = this.heapBytes();
					const timeoutMs = new DataView(heap.buffer, heap.byteOffset).getInt32(inPtr, true);
					const result = handler.recv(a, b, {
						nonblock: (c & 1) !== 0,
						peek: (c & 2) !== 0,
						waitAll: (c & 4) !== 0,
						timeoutMs: timeoutMs < 0 ? null : timeoutMs
					});
					if (result === null || result === void 0) return -1;
					const error = spawnErrorName(result);
					if (error) return fail(error);
					const r = result;
					const data = spawnBytes(r.data);
					if (!data) return fail("EIO");
					if (outCap < 24) return fail("ENOSPC");
					const take = Math.min(data.length, b, outCap - 24);
					const out = this.heapBytes();
					const outView = new DataView(out.buffer, out.byteOffset);
					outView.setUint16(outPtr, spawnInt(r.port) ?? 0, true);
					outView.setUint32(outPtr + 2, spawnInt(r.fullLength) ?? take, true);
					out.fill(0, outPtr + 6, outPtr + 24);
					const address = new TextEncoder().encode(typeof r.address === "string" ? r.address : "127.0.0.1");
					out.set(address.subarray(0, 15), outPtr + 6);
					out.set(data.subarray(0, take), outPtr + 24);
					return 24 + take;
				}
				case 8: {
					const error = spawnErrorName(handler.shutdown(a, b));
					if (error) return fail(error);
					return writeJson({ ok: true });
				}
				case 9:
					handler.close(a);
					return 0;
				case 10: {
					const result = handler.poll(a);
					const error = spawnErrorName(result);
					if (error) return fail(error);
					const poll = result;
					return (poll.readable ? 1 : 0) | (poll.writable ? 2 : 0) | (poll.hangup ? 4 : 0) | (poll.error ? 8 : 0);
				}
				case 11: {
					const result = handler.sockname(a, b !== 0);
					const error = spawnErrorName(result);
					if (error) return fail(error);
					const r = result;
					return writeJson({
						port: spawnInt(r.port) ?? 0,
						address: typeof r.address === "string" ? r.address : "127.0.0.1"
					});
				}
				case 12: {
					const result = handler.count(a);
					const error = spawnErrorName(result);
					if (error) return fail(error);
					const count = spawnInt(result);
					if (count === null || count < 0) return fail("EIO");
					return count;
				}
				case 13: {
					const error = spawnErrorName(handler.disconnect(a));
					if (error) return fail(error);
					return writeJson({ ok: true });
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
	/**
	* Set the host handler AF_INET sockets delegate to, or null for the
	* old behaviour. Persists across programs. The handler is
	* synchronous and blocking; see X86NetHandler.
	*/
	setNetHandler(handler) {
		this.runtime.setNetHandler(handler);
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