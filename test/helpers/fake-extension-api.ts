import type { Provider } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { vi } from "vitest";

// Shared across API instances: like pi's native provider registry, the last registration wins.
export type FakeProviderRegistry = Map<string, Provider>;

type Handler = (event: unknown, ctx: unknown) => unknown;
type EventListener = (data: unknown) => void;
type Tool = Parameters<ExtensionAPI["registerTool"]>[0];
type Command = Parameters<ExtensionAPI["registerCommand"]>[1];

export interface FakeExtensionApi {
	api: ExtensionAPI;
	providers: Provider[];
	tools: Map<string, Tool>;
	/** Tool names declared to the model, as Pi's `getActiveTools()` reports them. */
	activeTools: () => string[];
	commands: Map<string, Command>;
	handlers: Map<string, Handler[]>;
	listeners: Map<string, EventListener[]>;
	emit(type: string, payload: object, ctx: FakeContext): Promise<void>;
}

export function createFakeExtensionApi(registry: FakeProviderRegistry): FakeExtensionApi {
	const providers: Provider[] = [];
	const tools = new Map<string, Tool>();
	let active: string[] = [];
	const commands = new Map<string, Command>();
	const handlers = new Map<string, Handler[]>();
	const listeners = new Map<string, EventListener[]>();
	const api = {
		registerProvider(provider: Provider) {
			providers.push(provider);
			registry.set(provider.id, provider);
		},
		registerTool(tool: Tool) {
			tools.set(tool.name, tool);
			if (tool.defaultActive !== false) active = [...active, tool.name];
		},
		getActiveTools: () => [...active],
		setActiveTools(names: string[]) {
			active = [...names];
		},
		registerCommand(name: string, command: Command) {
			commands.set(name, command);
		},
		on(type: string, handler: Handler) {
			handlers.set(type, [...(handlers.get(type) ?? []), handler]);
			return () => handlers.set(type, (handlers.get(type) ?? []).filter((item) => item !== handler));
		},
		events: {
			on(channel: string, handler: EventListener) {
				listeners.set(channel, [...(listeners.get(channel) ?? []), handler]);
				return () => listeners.set(channel, (listeners.get(channel) ?? []).filter((item) => item !== handler));
			},
			emit(channel: string, data: unknown) {
				for (const handler of [...(listeners.get(channel) ?? [])]) handler(data);
			},
		},
	};
	return {
		api: api as unknown as ExtensionAPI,
		providers,
		tools,
		activeTools: () => [...active],
		commands,
		handlers,
		listeners,
		async emit(type, payload, ctx) {
			for (const handler of handlers.get(type) ?? []) await handler({ type, ...payload }, ctx);
		},
	};
}

export interface FakeContext {
	cwd: string;
	/** The selected model; only its provider matters to these tests. */
	model?: { provider: string };
	hasUI: true;
	sessionManager: {
		getSessionId(): string;
		getSessionFile(): string | undefined;
		getHeader(): { parentSession?: string } | null;
	};
	ui: { select: ReturnType<typeof vi.fn>; notify: ReturnType<typeof vi.fn> };
}

export function createFakeContext(options: {
	sessionId: string;
	cwd?: string;
	sessionFile?: string;
	parentSessionFile?: string;
	selectAnswer?: (labels: string[]) => string | undefined;
}): FakeContext {
	return {
		cwd: options.cwd ?? process.cwd(),
		hasUI: true,
		sessionManager: {
			getSessionId: () => options.sessionId,
			getSessionFile: () => options.sessionFile,
			getHeader: () => (options.parentSessionFile ? { parentSession: options.parentSessionFile } : null),
		},
		ui: {
			select: vi.fn(async (_title: string, labels: string[]) => options.selectAnswer?.(labels)),
			notify: vi.fn(),
		},
	};
}
