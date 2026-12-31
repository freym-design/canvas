// Words of a command line that the CLI and the MCP server read the same way.

export function takeJson(argv: string[]): { json: boolean; args: string[] } {
  const end = argv.indexOf("--");
  const args = argv.filter((a, i) => a !== "--json" || (end >= 0 && i > end));
  return { json: args.length < argv.length, args };
}
