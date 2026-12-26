import { AntigravityAcpError } from "./errors.js";

/**
 * Minimal protobuf wire codec for the native records this provider rewrites or
 * synthesizes. Fields outside a rewrite path are copied byte for byte, so
 * unknown and unrelated data survives unchanged.
 */

const WIRE_VARINT = 0;
const WIRE_FIXED64 = 1;
const WIRE_LENGTH = 2;
const WIRE_FIXED32 = 5;

/** Field paths to visit: `true` marks a length-delimited leaf, a nested tree marks a sub-message. */
export interface FieldTree {
	readonly [field: number]: FieldTree | true;
}

/** Replacement for a visited leaf, or undefined to keep its bytes. */
export type LeafRewrite = (path: readonly number[], value: Uint8Array) => Uint8Array | undefined;

export function rewriteFields(bytes: Uint8Array, tree: FieldTree, rewrite: LeafRewrite, path: readonly number[] = []): Uint8Array {
	const parts: Uint8Array[] = [];
	let changed = false;
	let offset = 0;
	while (offset < bytes.length) {
		const start = offset;
		const tag = readVarint(bytes, offset);
		offset = tag.next;
		const field = Math.floor(tag.value / 8);
		const wireType = tag.value % 8;
		const node = tree[field];
		if (wireType !== WIRE_LENGTH || node === undefined) {
			offset = skipValue(bytes, offset, wireType);
			parts.push(bytes.subarray(start, offset));
			continue;
		}
		const length = readVarint(bytes, offset);
		const valueStart = length.next;
		offset = valueStart + length.value;
		if (offset > bytes.length) throw malformed();
		const value = bytes.subarray(valueStart, offset);
		const childPath = [...path, field];
		const replacement = node === true ? rewrite(childPath, value) : rewriteFields(value, node, rewrite, childPath);
		if (replacement === undefined || replacement === value) {
			parts.push(bytes.subarray(start, offset));
			continue;
		}
		changed = true;
		parts.push(new ProtoWriter().bytes(field, replacement).finish());
	}
	return changed ? Buffer.concat(parts) : bytes;
}

/** Visits leaves without modifying the message. */
export function collectFields(bytes: Uint8Array, tree: FieldTree): Array<{ path: readonly number[]; value: Uint8Array }> {
	const found: Array<{ path: readonly number[]; value: Uint8Array }> = [];
	rewriteFields(bytes, tree, (path, value) => {
		found.push({ path, value });
		return undefined;
	});
	return found;
}

/** Reads a numeric field without interpreting unrelated fields as JavaScript numbers. */
export function varintField(bytes: Uint8Array, field: number): number | undefined {
	let offset = 0;
	while (offset < bytes.length) {
		const tag = readVarint(bytes, offset);
		if (tag.value === field * 8 + WIRE_VARINT) return readVarint(bytes, tag.next).value;
		offset = skipValue(bytes, tag.next, tag.value % 8);
	}
	return undefined;
}

export class ProtoWriter {
	private readonly parts: Uint8Array[] = [];

	varint(field: number, value: number): this {
		this.parts.push(encodeVarint(field * 8 + WIRE_VARINT), encodeVarint(value));
		return this;
	}

	bytes(field: number, value: Uint8Array): this {
		this.parts.push(encodeVarint(field * 8 + WIRE_LENGTH), encodeVarint(value.length), value);
		return this;
	}

	string(field: number, value: string): this {
		return this.bytes(field, Buffer.from(value, "utf8"));
	}

	finish(): Buffer {
		return Buffer.concat(this.parts);
	}
}

/** A decoded varint and the offset just past it. */
interface Varint {
	value: number;
	next: number;
}

function readVarint(bytes: Uint8Array, offset: number): Varint {
	let value = 0;
	let scale = 1;
	for (let index = offset; index < bytes.length && index < offset + 10; index++) {
		const byte = bytes[index]!;
		value += (byte & 0x7f) * scale;
		if (byte < 0x80) {
			if (!Number.isSafeInteger(value)) throw malformed();
			return { value, next: index + 1 };
		}
		scale *= 128;
	}
	throw malformed();
}

function skipValue(bytes: Uint8Array, offset: number, wireType: number): number {
	let next: number;
	switch (wireType) {
		case WIRE_VARINT:
			// A negative int32 (e.g. checkpoint_index = -1) occupies ten bytes on the wire.
			for (let i = offset; i < bytes.length && i < offset + 10; i++) {
				if (bytes[i]! < 0x80) return i + 1;
			}
			throw malformed();
		case WIRE_FIXED64:
			next = offset + 8;
			break;
		case WIRE_LENGTH: {
			const length = readVarint(bytes, offset);
			next = length.next + length.value;
			break;
		}
		case WIRE_FIXED32:
			next = offset + 4;
			break;
		default:
			throw malformed();
	}
	if (next > bytes.length) throw malformed();
	return next;
}

function encodeVarint(value: number): Uint8Array {
	if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`Cannot encode varint ${value}`);
	const bytes: number[] = [];
	let remaining = value;
	while (remaining >= 0x80) {
		bytes.push((remaining % 128) | 0x80);
		remaining = Math.floor(remaining / 128);
	}
	bytes.push(remaining);
	return Uint8Array.from(bytes);
}

function malformed(): AntigravityAcpError {
	return new AntigravityAcpError("history_unsupported", "Antigravity native record has an unrecognized protobuf encoding");
}
