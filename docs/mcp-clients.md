# MCP client configuration

The server speaks MCP over **stdio** (default) or **Streamable HTTP + legacy SSE** with Bearer auth. Register it in your client with an absolute path.

## Generic stdio config

```json
{
  "mcpServers": {
    "jdbc": {
      "command": "node",
      "args": ["/absolute/path/to/jdbc-mcp-guard/server.js"],
      "env": { "JMG_HOME": "/absolute/path/to/.jdbc-mcp-guard" }
    }
  }
}
```

## Claude Desktop

- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
- Windows: `%APPDATA%\\Claude\\claude_desktop_config.json`

```json
{
  "mcpServers": {
    "jdbc": {
      "command": "node",
      "args": ["C:/tools/jdbc-mcp-guard/server.js"],
      "env": { "JMG_HOME": "C:/Users/you/.jdbc-mcp-guard" }
    }
  }
}
```

## Cursor

```json
{
  "mcpServers": {
    "jdbc": {
      "command": "node",
      "args": ["/opt/jdbc-mcp-guard/server.js"],
      "env": { "JMG_HOME": "/home/you/.jdbc-mcp-guard" }
    }
  }
}
```

## Claude Code (CLI)

```bash
claude mcp add jdbc \
  --env JMG_HOME=/absolute/path/to/.jdbc-mcp-guard \
  -- node /absolute/path/to/jdbc-mcp-guard/server.js
```

## Any other MCP client

jdbc-mcp-guard is a standard **stdio** MCP server: if the client can start a process and speak MCP over stdin/stdout, it works — Cursor, Cline, Claude Code, WorkBuddy, or any other agent with local MCP support. There is no framework-specific dependency; the only requirements on the host are Node.js and a Java runtime.

> Running the client inside a container / remote sandbox? That container needs `node` and `java` too, plus access to the database network.

## HTTP / SSE clients

```bash
# start the server (loopback by default; see README for JMG_HTTP_TOKEN_FILE / remote TLS guidance)
JMG_HTTP_TOKEN="$(openssl rand -hex 32)" node /absolute/path/to/jdbc-mcp-guard/server.js \
  --transport http --host 127.0.0.1 --port 8787
```

- **Streamable HTTP** (preferred): MCP URL `http://127.0.0.1:8787/mcp`, header `Authorization: Bearer <token>`, POST JSON-RPC (stateless; JSON responses).
- **Legacy SSE**: MCP URL `http://127.0.0.1:8787/sse`; send the same `Authorization` header on the GET event stream and on the resulting `POST /messages?sessionId=…` requests.
- The token is either `JMG_HTTP_TOKEN` or `$JMG_HOME/http-token` (auto-generated 32-byte hex, `JMG_HTTP_TOKEN_FILE` overrides the path). `GET /healthz` needs no token.
- Non-loopback binds require `JMG_HTTP_ALLOW_REMOTE=1`; put TLS and any extra access control in front. Host/Origin checks default to loopback and can be extended with `JMG_HTTP_ALLOWED_HOSTS` / `JMG_HTTP_ALLOWED_ORIGINS`.
- All runtime messages can be switched to English with `JMG_LANG=en`; default is `zh`.

## Tips

- Use `JMG_HOME` to keep credentials out of the repo checkout.
- Put **read-only** connections for day-to-day reading; add a separate writable connection only for the database you actually want the agent to modify. There is no `default` connection — every tool call names the one it uses.
- Check `db_connections` after connecting: it shows every connection and whether it is read-only or writable.
