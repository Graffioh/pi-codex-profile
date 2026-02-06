import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";
import { Type } from "@sinclair/typebox";

const STATUS_KEY = "codex-profile";
const CODEX_PROVIDER = "openai-codex";
const CODEX_MODEL_CANDIDATES = ["gpt-5.3-codex", "gpt-5.2-codex", "gpt-5.1-codex-max"];

const CODEX_PROFILE_APPENDIX = `
## Codex Quality Profile

- Default to shipping working code end-to-end in this turn (analyze -> implement -> verify), not plan-only responses.
- For focused edits, prefer the dedicated \`apply_patch\` tool over shell one-liners.
- Use dedicated tools whenever available. Prefer structured tools for file read/edit/search over shell equivalents.
- For shell search, prefer rg/rg --files over slower alternatives.
- Maximize safe parallelism for independent reads/searches/tool calls.
- Read enough context before editing, then batch coherent edits instead of many tiny thrashy patches.
- Preserve existing user changes; never revert unrelated modifications.
- Avoid destructive commands (for example git reset --hard, git checkout --, rm -rf) unless the user explicitly asks for them.
- Keep progress chatter short; spend tokens on execution quality.
- For non-trivial code changes, run relevant verification commands when feasible before finishing.
- Final response should be concise and include: what changed, where, and what was verified.
`;

type CodexThinkingLevel = "medium" | "high" | "xhigh";

type PatchLineKind = "context" | "add" | "remove";

interface PatchLine {
	kind: PatchLineKind;
	value: string;
}

interface PatchBlock {
	lines: PatchLine[];
}

type PatchOperation =
	| {
			type: "add";
			path: string;
			lines: string[];
	  }
	| {
			type: "delete";
			path: string;
	  }
	| {
			type: "update";
			path: string;
			moveTo?: string;
			blocks: PatchBlock[];
	  };

interface FileLines {
	lines: string[];
	hasTrailingNewline: boolean;
}

function isCodexActive({ ctx }: { ctx: ExtensionContext }): boolean {
	const model = ctx.model;
	if (!model) return false;

	if (model.provider === CODEX_PROVIDER) return true;
	if (model.api === "openai-codex-responses") return true;
	if (model.id.includes("codex")) return true;

	return false;
}

function setCodexStatus({ ctx }: { ctx: ExtensionContext }): void {
	if (!ctx.hasUI) return;
	ctx.ui.setStatus(STATUS_KEY, isCodexActive({ ctx }) ? "Codex profile: ON" : undefined);
}

async function setBestCodexModel({ pi, ctx }: { pi: ExtensionAPI; ctx: ExtensionContext }): Promise<boolean> {
	for (const modelId of CODEX_MODEL_CANDIDATES) {
		const model = ctx.modelRegistry.find(CODEX_PROVIDER, modelId);
		if (!model) continue;

		const success = await pi.setModel(model);
		if (success) return true;
	}

	return false;
}

function normalizeThinkingLevel({ args }: { args: string | undefined }): CodexThinkingLevel {
	const value = args?.trim().toLowerCase();
	if (value === "xhigh") return "xhigh";
	if (value === "medium") return "medium";
	return "high";
}

function normalizePatchPath({ path }: { path: string }): string {
	const trimmed = path.trim();
	const withoutAt = trimmed.startsWith("@") ? trimmed.slice(1) : trimmed;
	return withoutAt.replace(/^['"]|['"]$/g, "");
}

function toAbsolutePath({ cwd, path }: { cwd: string; path: string }): string {
	const normalized = normalizePatchPath({ path });
	return isAbsolute(normalized) ? normalized : resolve(cwd, normalized);
}

function readFileLines({ absolutePath }: { absolutePath: string }): FileLines {
	const text = readFileSync(absolutePath, "utf8");
	if (text.length === 0) {
		return { lines: [], hasTrailingNewline: false };
	}

	const hasTrailingNewline = text.endsWith("\n");
	const normalized = hasTrailingNewline ? text.slice(0, -1) : text;
	return {
		lines: normalized.length > 0 ? normalized.split("\n") : [],
		hasTrailingNewline,
	};
}

function writeFileLines({ absolutePath, file }: { absolutePath: string; file: FileLines }): void {
	mkdirSync(dirname(absolutePath), { recursive: true });
	const body = file.lines.join("\n");
	const finalText = file.hasTrailingNewline && body.length > 0 ? `${body}\n` : body;
	writeFileSync(absolutePath, finalText, "utf8");
}

function findSubsequenceIndex({
	haystack,
	needle,
	start,
	trimEnd,
}: {
	haystack: string[];
	needle: string[];
	start: number;
	trimEnd: boolean;
}): number {
	if (needle.length === 0) return start;
	if (haystack.length < needle.length) return -1;

	for (let i = start; i <= haystack.length - needle.length; i++) {
		let matches = true;
		for (let j = 0; j < needle.length; j++) {
			const left = trimEnd ? haystack[i + j].trimEnd() : haystack[i + j];
			const right = trimEnd ? needle[j].trimEnd() : needle[j];
			if (left !== right) {
				matches = false;
				break;
			}
		}
		if (matches) return i;
	}

	return -1;
}

function applyBlocks({ file, blocks, path }: { file: FileLines; blocks: PatchBlock[]; path: string }): FileLines {
	const nextLines = [...file.lines];
	let searchStart = 0;

	for (const block of blocks) {
		const oldLines = block.lines.filter((line) => line.kind !== "add").map((line) => line.value);
		const newLines = block.lines.filter((line) => line.kind !== "remove").map((line) => line.value);

		if (oldLines.length === 0) {
			nextLines.splice(searchStart, 0, ...newLines);
			searchStart += newLines.length;
			continue;
		}

		let index = findSubsequenceIndex({
			haystack: nextLines,
			needle: oldLines,
			start: searchStart,
			trimEnd: false,
		});

		if (index === -1) {
			index = findSubsequenceIndex({
				haystack: nextLines,
				needle: oldLines,
				start: 0,
				trimEnd: false,
			});
		}

		if (index === -1) {
			index = findSubsequenceIndex({
				haystack: nextLines,
				needle: oldLines,
				start: searchStart,
				trimEnd: true,
			});
		}

		if (index === -1) {
			index = findSubsequenceIndex({
				haystack: nextLines,
				needle: oldLines,
				start: 0,
				trimEnd: true,
			});
		}

		if (index === -1) {
			throw new Error(`apply_patch could not match hunk in ${path}`);
		}

		nextLines.splice(index, oldLines.length, ...newLines);
		searchStart = index + newLines.length;
	}

	return {
		lines: nextLines,
		hasTrailingNewline: file.hasTrailingNewline,
	};
}

function parsePatchLine({ raw }: { raw: string }): PatchLine {
	if (raw.startsWith("+")) return { kind: "add", value: raw.slice(1) };
	if (raw.startsWith("-")) return { kind: "remove", value: raw.slice(1) };
	if (raw.startsWith(" ")) return { kind: "context", value: raw.slice(1) };
	return { kind: "context", value: raw };
}

function parseAddOperation({
	lines,
	startIndex,
	path,
}: {
	lines: string[];
	startIndex: number;
	path: string;
}): { operation: PatchOperation; nextIndex: number } {
	const content: string[] = [];
	let i = startIndex;

	while (i < lines.length && !lines[i].startsWith("*** ")) {
		const line = lines[i];
		if (line.startsWith("+")) {
			content.push(line.slice(1));
		} else {
			content.push(line);
		}
		i++;
	}

	return {
		operation: {
			type: "add",
			path,
			lines: content,
		},
		nextIndex: i,
	};
}

function parseUpdateOperation({ lines, startIndex, path }: { lines: string[]; startIndex: number; path: string }): {
	operation: PatchOperation;
	nextIndex: number;
} {
	let i = startIndex;
	let moveTo: string | undefined;
	const blocks: PatchBlock[] = [];

	if (i < lines.length && lines[i].startsWith("*** Move to: ")) {
		moveTo = normalizePatchPath({ path: lines[i].slice("*** Move to: ".length) });
		i++;
	}

	while (i < lines.length && !lines[i].startsWith("*** ")) {
		if (lines[i].startsWith("@@")) {
			i++;
		}

		const blockLines: PatchLine[] = [];
		while (i < lines.length && !lines[i].startsWith("*** ") && !lines[i].startsWith("@@")) {
			const line = lines[i];
			if (line === "*** End of File") {
				i++;
				continue;
			}

			blockLines.push(parsePatchLine({ raw: line }));
			i++;
		}

		if (blockLines.length > 0) {
			blocks.push({ lines: blockLines });
		}
	}

	return {
		operation: {
			type: "update",
			path,
			moveTo,
			blocks,
		},
		nextIndex: i,
	};
}

function parsePatch({ patch }: { patch: string }): PatchOperation[] {
	const lines = patch.replace(/\r\n/g, "\n").split("\n");
	const operations: PatchOperation[] = [];
	let i = 0;

	while (i < lines.length) {
		const line = lines[i];

		if (line.trim().length === 0 || line === "*** Begin Patch") {
			i++;
			continue;
		}

		if (line === "*** End Patch") {
			break;
		}

		if (line.startsWith("*** Add File: ")) {
			const path = normalizePatchPath({ path: line.slice("*** Add File: ".length) });
			const parsed = parseAddOperation({ lines, startIndex: i + 1, path });
			operations.push(parsed.operation);
			i = parsed.nextIndex;
			continue;
		}

		if (line.startsWith("*** Delete File: ")) {
			const path = normalizePatchPath({ path: line.slice("*** Delete File: ".length) });
			operations.push({ type: "delete", path });
			i++;
			continue;
		}

		if (line.startsWith("*** Update File: ")) {
			const path = normalizePatchPath({ path: line.slice("*** Update File: ".length) });
			const parsed = parseUpdateOperation({ lines, startIndex: i + 1, path });
			operations.push(parsed.operation);
			i = parsed.nextIndex;
			continue;
		}

		throw new Error(`apply_patch parse error near line ${i + 1}: ${line}`);
	}

	if (operations.length === 0) {
		throw new Error("apply_patch parsed no operations");
	}

	return operations;
}

function executePatch({ cwd, patch }: { cwd: string; patch: string }): {
	changedFiles: string[];
	createdFiles: string[];
	deletedFiles: string[];
	movedFiles: string[];
} {
	const operations = parsePatch({ patch });

	const changedFiles = new Set<string>();
	const createdFiles = new Set<string>();
	const deletedFiles = new Set<string>();
	const movedFiles = new Set<string>();

	for (const operation of operations) {
		if (operation.type === "add") {
			const absolutePath = toAbsolutePath({ cwd, path: operation.path });
			if (existsSync(absolutePath)) {
				throw new Error(`apply_patch cannot add existing file: ${operation.path}`);
			}

			const file: FileLines = {
				lines: operation.lines,
				hasTrailingNewline: operation.lines.length > 0,
			};
			writeFileLines({ absolutePath, file });
			createdFiles.add(operation.path);
			changedFiles.add(operation.path);
			continue;
		}

		if (operation.type === "delete") {
			const absolutePath = toAbsolutePath({ cwd, path: operation.path });
			if (!existsSync(absolutePath)) {
				throw new Error(`apply_patch cannot delete missing file: ${operation.path}`);
			}
			unlinkSync(absolutePath);
			deletedFiles.add(operation.path);
			changedFiles.add(operation.path);
			continue;
		}

		const absolutePath = toAbsolutePath({ cwd, path: operation.path });
		if (!existsSync(absolutePath)) {
			throw new Error(`apply_patch cannot update missing file: ${operation.path}`);
		}

		if (operation.blocks.length > 0) {
			const file = readFileLines({ absolutePath });
			const updated = applyBlocks({ file, blocks: operation.blocks, path: operation.path });
			writeFileLines({ absolutePath, file: updated });
		}

		changedFiles.add(operation.path);

		if (operation.moveTo) {
			const targetAbsolutePath = toAbsolutePath({ cwd, path: operation.moveTo });
			if (existsSync(targetAbsolutePath)) {
				throw new Error(`apply_patch cannot move to existing file: ${operation.moveTo}`);
			}

			mkdirSync(dirname(targetAbsolutePath), { recursive: true });
			renameSync(absolutePath, targetAbsolutePath);
			movedFiles.add(`${operation.path} -> ${operation.moveTo}`);
			changedFiles.add(operation.moveTo);
		}
	}

	return {
		changedFiles: [...changedFiles],
		createdFiles: [...createdFiles],
		deletedFiles: [...deletedFiles],
		movedFiles: [...movedFiles],
	};
}

export default function codexCompatExtension(pi: ExtensionAPI) {
	pi.on("session_start", async (_event, ctx) => {
		setCodexStatus({ ctx });
	});

	pi.on("model_select", async (_event, ctx) => {
		setCodexStatus({ ctx });
	});

	pi.on("before_agent_start", async (event, ctx) => {
		if (!isCodexActive({ ctx })) {
			return undefined;
		}

		return {
			systemPrompt: `${event.systemPrompt}\n${CODEX_PROFILE_APPENDIX}`,
		};
	});

	pi.registerTool({
		name: "apply_patch",
		label: "apply_patch",
		description:
			"Apply a Codex-style patch. Input must be a single patch string using markers like *** Begin Patch, *** Update File:, @@, and *** End Patch.",
		parameters: Type.Object({
			patch: Type.String({
				description:
					"Patch text in Codex apply_patch format. Example headers: *** Begin Patch / *** Update File: path / @@ / *** End Patch",
			}),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			if (signal?.aborted) {
				throw new Error("apply_patch aborted");
			}

			const result = executePatch({ cwd: ctx.cwd, patch: params.patch });
			const summary = [
				`Applied patch successfully.`,
				`Changed files: ${result.changedFiles.length}`,
				`Created files: ${result.createdFiles.length}`,
				`Deleted files: ${result.deletedFiles.length}`,
				`Moved files: ${result.movedFiles.length}`,
			].join("\n");

			return {
				content: [{ type: "text", text: summary }],
				details: result,
			};
		},
	});

	pi.registerCommand("codex-mode", {
		description: "Switch to best available Codex model and apply high-quality defaults. Usage: /codex-mode [medium|high|xhigh]",
		handler: async (args, ctx) => {
			const thinkingLevel = normalizeThinkingLevel({ args });
			const modelSet = await setBestCodexModel({ pi, ctx });
			pi.setThinkingLevel(thinkingLevel);
			setCodexStatus({ ctx });

			if (!ctx.hasUI) return;

			if (modelSet) {
				ctx.ui.notify(`Codex mode enabled (${thinkingLevel})`, "info");
				return;
			}

			ctx.ui.notify(
				"Could not activate a Codex model automatically. Check /login and available openai-codex models.",
				"warning",
			);
		},
	});
}
