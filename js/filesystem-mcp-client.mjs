import {
  Client,
  StreamableHTTPClientTransport
} from "@modelcontextprotocol/client";
import path from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_MCP_URL = "http://127.0.0.1:8765/mcp";

export class FilesystemMcpClient {
  constructor({
    url = process.env.MCP_URL || DEFAULT_MCP_URL,
    name = "your-agent-ui",
    version = "1.0.0"
  } = {}) {
    this.url = new URL(url);
    this.client = new Client({ name, version });
    this.transport = new StreamableHTTPClientTransport(this.url);
    this.connected = false;
    this.closed = false;
    this.tools = null;
  }

  async connect() {
    if (this.connected) return this;
    if (this.closed) {
      throw new Error("Filesystem MCP client is already closed");
    }
    await this.client.connect(this.transport);
    this.connected = true;
    return this;
  }

  async listTools({ refresh = false } = {}) {
    await this.connect();
    if (!this.tools || refresh) {
      const result = await this.client.listTools();
      this.tools = result.tools;
    }
    return this.tools;
  }

  async listAgentTools(options) {
    const tools = await this.listTools(options);
    return tools.map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description || "",
        parameters: tool.inputSchema || {
          type: "object",
          properties: {}
        }
      }
    }));
  }

  async callTool(name, args = {}, options) {
    if (typeof name !== "string" || !name) {
      throw new TypeError("Tool name must be a non-empty string");
    }
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      throw new TypeError("Tool arguments must be an object");
    }

    await this.connect();
    return this.client.callTool(
      {
        name,
        arguments: args
      },
      options
    );
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    try {
      if (this.connected) {
        await this.transport.terminateSession();
      }
    } finally {
      await this.client.close();
      this.connected = false;
      this.tools = null;
    }
  }
}

export async function createFilesystemMcpClient(options) {
  const client = new FilesystemMcpClient(options);
  await client.connect();
  return client;
}

function printUsage() {
  console.log(`Usage:
  npm run mcp:client -- list
  npm run mcp:client -- agent-tools
  npm run mcp:client -- call <tool-name> '<json-arguments>'

Environment:
  MCP_URL=${DEFAULT_MCP_URL}`);
}

async function runCli() {
  const [command = "list", toolName, rawArguments = "{}"] = process.argv.slice(2);
  const client = await createFilesystemMcpClient();

  try {
    if (command === "list") {
      console.log(JSON.stringify(await client.listTools(), null, 2));
      return;
    }

    if (command === "agent-tools") {
      console.log(JSON.stringify(await client.listAgentTools(), null, 2));
      return;
    }

    if (command === "call") {
      if (!toolName) {
        throw new Error("call requires a tool name");
      }
      const args = JSON.parse(rawArguments);
      console.log(JSON.stringify(await client.callTool(toolName, args), null, 2));
      return;
    }

    printUsage();
    process.exitCode = 1;
  } finally {
    await client.close();
  }
}

const entryPath = process.argv[1]
  ? pathToFileURL(path.resolve(process.argv[1])).href
  : null;

if (entryPath === import.meta.url) {
  runCli().catch((error) => {
    console.error(`[filesystem-mcp-client] ${error.message}`);
    process.exitCode = 1;
  });
}
