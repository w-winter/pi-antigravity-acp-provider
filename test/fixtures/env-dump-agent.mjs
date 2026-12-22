// Prints the effective child-only environment it inherited on stderr, then exits.
// stderr is used because the supervisor pipes stdout eagerly and the streamed
// data isn't reliably retained for a synchronous read from the parent after
// the child exits.
process.stderr.write(
	JSON.stringify({
		sslCertFile: process.env.SSL_CERT_FILE ?? null,
		forceFileStorage: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE ?? null,
		autoCompactOverride: process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE ?? null,
	}),
);
process.exit(0);
