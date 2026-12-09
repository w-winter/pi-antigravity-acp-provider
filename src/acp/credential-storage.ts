/** Credential storage belongs to the CLI; Pi supplies a credential only for explicit API-key authentication. */
export function describeCredentialStorage(): string {
	return "Antigravity CLI credential service (cached sign-in or configured API key)";
}
