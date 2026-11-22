import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import protobuf from "protobufjs";

const { Reader, Writer } = protobuf;

/** Loads an extracted descriptor export and the runtime version its manifest names. */
export function readDescriptors(directory) {
	const manifest = JSON.parse(fs.readFileSync(path.join(directory, "source-manifest.json"), "utf8"));
	const types = new Map();
	const schemas = [];
	function index(messages, scope) {
		for (const message of messages ?? []) {
			const name = `${scope}.${message.name}`;
			types.set(name, new Map((message.field ?? []).map((field) => [field.number, field])));
			index(message.nestedType, name);
		}
	}
	const schemaDir = path.join(directory, "schemas");
	for (const name of fs.readdirSync(schemaDir, { recursive: true }).sort()) {
		if (!name.endsWith(".descriptor.json")) continue;
		const bytes = fs.readFileSync(path.join(schemaDir, name));
		const descriptor = JSON.parse(bytes);
		index(descriptor.messageType, descriptor.package ? `.${descriptor.package}` : "");
		schemas.push({ path: `schemas/${name}`, sha256: createHash("sha256").update(bytes).digest("hex") });
	}
	return { version: manifest.version, types, schemas };
}

export function walkMessage(bytes, types, type, visit, scope = type) {
	const fields = types.get(type);
	assert(fields, `No descriptor for ${type}`);
	const reader = Reader.create(bytes);
	const parts = [];
	let changed = false;
	while (reader.pos < reader.len) {
		const start = reader.pos;
		const tag = reader.uint32();
		const number = tag >>> 3;
		const wireType = tag & 7;
		const field = fields.get(number);
		const fieldPath = `${scope}.${field?.name ?? `#${number}`}`;
		let replacement;
		let value;
		if (wireType === 2) {
			value = reader.bytes();
			replacement = field?.type === "TYPE_MESSAGE" && types.has(field.typeName)
				? walkMessage(value, types, field.typeName, visit, fieldPath)
				: visit(fieldPath, value);
		} else {
			reader.skipType(wireType);
		}
		if (replacement && replacement !== value) {
			changed = true;
			parts.push(Writer.create().uint32(tag).bytes(replacement).finish());
		} else {
			parts.push(bytes.subarray(start, reader.pos));
		}
	}
	// Keep unknown and untouched fields byte-identical, including their ordering.
	return changed ? Buffer.concat(parts) : bytes;
}

export function encodeMessage(types, type, values) {
	const fields = types.get(type);
	assert(fields, `No descriptor for ${type}`);
	const writer = Writer.create();
	for (const [name, value] of Object.entries(values)) {
		const field = [...fields.values()].find((entry) => entry.name === name);
		assert(field, `No descriptor for ${type}.${name}`);
		const entries = field.label === "LABEL_REPEATED" ? value : [value];
		for (const entry of entries) {
			switch (field.type) {
				case "TYPE_STRING": writer.uint32(field.number * 8 + 2).string(entry); break;
				case "TYPE_BYTES": writer.uint32(field.number * 8 + 2).bytes(entry); break;
				case "TYPE_MESSAGE":
					writer.uint32(field.number * 8 + 2).bytes(entry instanceof Uint8Array ? entry : encodeMessage(types, field.typeName, entry));
					break;
				case "TYPE_UINT32":
				case "TYPE_ENUM": writer.uint32(field.number * 8).uint32(entry); break;
				default: assert.fail(`Unsupported fixture field type: ${type}.${name} (${field.type})`);
			}
		}
	}
	return writer.finish();
}
