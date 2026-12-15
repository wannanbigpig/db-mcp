// Shared executable content only. Every login gets its own socket, and the
// tunnel checks the parent PID before supplying its one permitted response.
export const askpassProgram = [
  '#!/bin/sh',
  'if [ "$1" = "--check" ]; then exit 0; fi',
  "exec \"$DB_MCP_ASKPASS_NODE\" -e '",
  'const socket = require("node:net").createConnection(process.env.DB_MCP_ASKPASS_SOCKET);',
  'socket.setTimeout(2000, () => socket.destroy());',
  'socket.once("connect", () => socket.write(String(process.ppid) + "\\n"));',
  'socket.on("error", () => { process.exitCode = 1; });',
  'socket.pipe(process.stdout);',
  "'",
].join('\n') + '\n';
