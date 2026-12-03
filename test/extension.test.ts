import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Loads the real extension against a stand-in for senpi that records what the extension registers. */
type Handler = (event: unknown, ctx: unknown) => unknown;
type Route = (request: unknown, ctx: unknown) => Promise<unknown>;
const handlers = new Map<string, Handler[]>();
const routes = new Map<string, Route>();
const catalog = new Map(
	["claude-haiku-4-5", "claude-sonnet-5-5", "claude-opus-5-5"].map((id) => [
		id,
		{ api: "claude-sdk-oauth", provider: "anthropic-subscription", id, contextWindow: 200_000, maxTokens: 64_000 },
	]),
);
const find = (provider: string, id: string) => (provider === "anthropic-subscription" ? catalog.get(id) : undefined);
const dir = mkdtempSync(join(tmpdir(), "auto-router-"));
const saved = { AUTO_ROUTER_CONFIG: process.env.AUTO_ROUTER_CONFIG, OMO_CODING_AGENT_DIR: process.env.OMO_CODING_AGENT_DIR };

beforeAll(async () => {
	// No config file means the built-in claude-auto profile, and nothing reads the real agent dir.
	process.env.AUTO_ROUTER_CONFIG = join(dir, "auto-router.jsonc");
	process.env.OMO_CODING_AGENT_DIR = dir;
	const { default: autoRouter } = await import("../extensions/auto-router.ts");
	const pi = {
		registerVirtualModel: (model: { provider: string; id: string; route: Route }) => routes.set(`${model.provider}/${model.id}`, model.route),
		unregisterVirtualModel() {},
		registerCommand() {},
		on: (event: string, handler: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
	};
	autoRouter(pi as unknown as Parameters<typeof autoRouter>[0]);
});

afterAll(() => {
	for (const [name, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	rmSync(dir, { recursive: true, force: true });
});

test("after session_start, a summary request on claude-auto streams on compactionModel", async () => {
	const sent: { model: string; options: unknown }[] = [];
	// senpi's builtin compaction summarizer calls this stream(), which cannot send an unrouted virtual model.
	const modelRuntime = {
		stream(model: { api: string; provider: string; id: string }, _context: unknown, options?: unknown): unknown {
			if (model.api === "pi-virtual") throw new Error(`Virtual model ${model.provider}/${model.id} must be routed before streaming`);
			sent.push({ model: `${model.provider}/${model.id}`, options });
			return "stream";
		},
	};
	const ctx = {
		hasUI: false,
		modelRegistry: {
			modelRuntime,
			find,
			hasConfiguredAuth: () => true,
		},
	};
	for (const handler of handlers.get("session_start") ?? []) await handler({ type: "session_start", reason: "startup" }, ctx);

	const claudeAuto = { api: "pi-virtual", provider: "anthropic-subscription", id: "claude-auto", maxTokens: 0 };
	expect(modelRuntime.stream(claudeAuto, { messages: [] }, { maxTokens: 32_768, apiKey: "oauth" })).toBe("stream");
	expect(sent).toEqual([{ model: "anthropic-subscription/claude-sonnet-5-5", options: { maxTokens: 32_768, apiKey: "oauth" } }]);
});

test("the classifier sees the previous turn read from the async session branch", async () => {
	const classifierInputs: string[] = [];
	const ctx = {
		hasUI: false,
		cwd: dir,
		getContextUsage: () => undefined,
		sessionManager: {
			getSessionId: () => "session",
			// senpi keeps session bodies on disk, so branch reads return a Promise.
			getBranch: async () => [
				{ type: "message", message: { role: "user", content: "rename loadConfig to readConfig" } },
				{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Renamed it in src/config.ts." }] } },
			],
		},
		modelRegistry: {
			find,
			hasConfiguredAuth: () => true,
			streamSimple: (_model: unknown, context: { messages: { content: string }[] }) => {
				classifierInputs.push(context.messages.map((message) => message.content).join("\n"));
				return { result: async () => ({ stopReason: "stop", content: [{ type: "text", text: "standard" }] }) };
			},
		},
	};

	await routes.get("anthropic-subscription/claude-auto")?.({ reason: "user", thinkingLevel: "high", messages: [{ role: "user", content: "now update the README" }] }, ctx);

	expect(classifierInputs).toHaveLength(1);
	expect(classifierInputs[0]).toContain("rename loadConfig to readConfig");
	expect(classifierInputs[0]).toContain("Renamed it in src/config.ts.");
});
