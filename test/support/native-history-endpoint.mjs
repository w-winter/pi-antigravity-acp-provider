import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { nestedModelParts } from "./native-history-cuts.mjs";

export async function serve(writeEvent, { toolName, modelToolName, toolResult, artifactResult, imageBlock }) {
	const requests = [];
	const tools = [];
	const failures = [];
	const held = Promise.withResolvers();
	const release = Promise.withResolvers();
	let port;
	async function handle(request, response) {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
		const route = new URL(request.url, `http://127.0.0.1:${port}`).pathname;
		if (/^\/model\/[a-z-]+\/v1(?:beta)?\/models$/u.test(route) && request.method === "GET") {
			response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
				models: [{ name: "models/gemini-3.8-flash", supportedGenerationMethods: ["generateContent"] }],
			}));
			return;
		}
		if (route === "/mcp" && request.method === "POST") {
			await serveTool({ request, response, body, port, tools, writeEvent, toolName, toolResult, artifactResult, imageBlock });
			return;
		}
		const match = /^\/model\/([a-z-]+)\//u.exec(route);
		if (!match) { response.writeHead(404).end(); return; }
		const phase = match[1];
		assert(Array.isArray(body.contents), "Expected a structured model request");
		requests.push({ phase, contents: body.contents });
		writeEvent("model-requests", { phase, body });
		if (phase === "cancel-writer") {
			held.resolve();
			await release.promise;
		}
		const parts = modelParts(phase, body, modelToolName);
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.end(`data: ${JSON.stringify({
			candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }],
			usageMetadata: { promptTokenCount: phase === "compaction-seed" ? 16_384 : 0,
				candidatesTokenCount: 0, totalTokenCount: phase === "compaction-seed" ? 16_384 : 0 },
		})}\n\n`);
	}
	const server = http.createServer((request, response) => {
		void handle(request, response).catch((error) => {
			failures.push(error.message);
			if (!response.headersSent) response.writeHead(500);
			response.end();
		});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	port = server.address().port;
	return { server, port, requests, tools, failures, held, release };
}

function modelParts(phase, body, modelToolName) {
	const userText = body.contents[0]?.parts[0]?.text;
	const literalSourceId = /SELECTED_PREFIX ([a-f0-9-]+)/u.exec(userText)?.[1];
	const earlierResults = body.contents.flatMap((entry) => entry.parts).filter((part) => part.functionResponse);
	let parts = [{ text: `REPLY_${phase.toUpperCase()}` }];
	if (phase === "native-parallel" && earlierResults.length === 0) {
		parts = Array.from({ length: 2 }, () => ({ functionCall: { name: modelToolName, args: { marker: "IDENTICAL" } } }));
	}
	if (phase === "native-nested") parts = nestedModelParts(body.contents);
	if (["create", "acp-create", "prod-parent"].includes(phase) && earlierResults.length === 0) {
		parts = [{ functionCall: { name: modelToolName, args: { marker: literalSourceId } } }];
	}
	if (phase === "native-interleaved" && earlierResults.length === 0) {
		parts = [
			{ text: "NATIVE_TEXT_BEFORE_CALL" },
			{ functionCall: { name: modelToolName, args: { marker: "INTERLEAVED_ARGUMENT" } } },
			{ text: "NATIVE_TEXT_AFTER_CALL" },
		];
	}
	if (phase === "artifact-create" && earlierResults.length === 0) {
		parts = [{ functionCall: { name: modelToolName, args: { marker: "ARTIFACT_ARGUMENT" } } }];
	}
	if (phase === "native-result-media" && earlierResults.length === 0) {
		parts = [{ functionCall: { name: modelToolName, args: { marker: "MEDIA_ARGUMENT" } } }];
	}
	return parts;
}

async function serveTool({ request, response, body, port, tools, writeEvent, toolName, toolResult, artifactResult, imageBlock }) {
	const protocol = new Server({ name: "native-history-qualification", version: "1.0.0" }, { capabilities: { tools: {} } });
	protocol.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [{
		name: toolName, description: "Return a fixed synthetic result.",
		inputSchema: { type: "object", properties: { marker: { type: "string" } }, required: ["marker"] },
	}] }));
	protocol.setRequestHandler(CallToolRequestSchema, ({ params }) => {
		assert.equal(params.name, toolName);
		const execution = { id: randomUUID(), phase: new URL(request.url, `http://127.0.0.1:${port}`).searchParams.get("phase"), ...params };
		tools.push(execution);
		writeEvent("tool-executions", execution);
		if (execution.phase === "native-result-media") {
			return { content: [
				{ type: "text", text: "RESULT_BEFORE_IMAGE" }, imageBlock, { type: "text", text: "RESULT_AFTER_IMAGE" },
			] };
		}
		if (execution.phase === "native-parallel") {
			const step = params._meta.progressToken.split(":").at(-1);
			return { content: [{ type: "text", text: `NATIVE_RESULT_STEP_${step}` }] };
		}
		return { content: [{ type: "text", text: execution.phase === "artifact-create" ? artifactResult : `${toolResult} ${params.arguments.marker}` }] };
	});
	const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
	try {
		await protocol.connect(transport);
		await transport.handleRequest(request, response, body);
	} finally {
		await transport.close();
		await protocol.close();
	}
}
