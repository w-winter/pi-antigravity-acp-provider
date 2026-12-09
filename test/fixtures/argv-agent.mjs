// Prints the arguments the supervisor passed, then waits for stdin to close like an ACP agent.
process.stdout.write(`${JSON.stringify(process.argv.slice(2))}\n`);
process.stdin.resume();
