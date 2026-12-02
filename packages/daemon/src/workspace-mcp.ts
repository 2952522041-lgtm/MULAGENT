import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AgentSessionTools, SessionMcpEndpoint } from "@simflow/adapters";

type Registration = { token: string; tools: AgentSessionTools };

export class WorkspaceMcpServer {
  private readonly registrations = new Map<string, Registration>();
  private readonly server = createServer({ requestTimeout: 15_000 }, (req, res) => {
    void this.handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    });
  });
  private listening?: Promise<string>;

  private listen(): Promise<string> {
    this.listening ??= new Promise<string>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => {
        this.server.off("error", reject);
        const address = this.server.address();
        if (!address || typeof address === "string") return reject(new Error("无法启动工作台 MCP"));
        this.server.unref();
        resolve(`http://127.0.0.1:${address.port}/mcp`);
      });
    }).catch(error => { this.listening = undefined; throw error; });
    return this.listening;
  }

  async register(taskId: string, tools: AgentSessionTools): Promise<SessionMcpEndpoint> {
    const url = await this.listen();
    this.revoke(taskId);
    const token = randomBytes(32).toString("base64url");
    this.registrations.set(taskId, { token, tools });
    return { url, token };
  }

  revoke(taskId: string) { this.registrations.delete(taskId); }

  async close() {
    this.registrations.clear();
    if (!this.listening) return;
    await this.listening;
    await new Promise<void>(resolve => {
      this.server.close(() => resolve());
      this.server.closeAllConnections();
    });
    this.listening = undefined;
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const address = this.server.address();
    const host = address && typeof address === "object" ? `127.0.0.1:${address.port}` : "";
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== `http://${host}`)) {
      res.writeHead(403).end(); return;
    }
    if (req.url !== "/mcp") { res.writeHead(404).end(); return; }
    const bearer = req.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]+)$/)?.[1];
    const registration = [...this.registrations.values()].find(entry => entry.token === bearer);
    if (!registration) { res.writeHead(401).end(); return; }
    if (req.method !== "POST") { res.writeHead(405, { Allow: "POST" }).end(); return; }
    if (req.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") { res.writeHead(415).end(); return; }
    const parts: Buffer[] = [];
    let size = 0;
    for await (const part of req) {
      size += part.length;
      if (size > 256_000) { res.writeHead(413).end(); return; }
      parts.push(part);
    }
    const message = JSON.parse(Buffer.concat(parts).toString("utf8"));
    if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") { res.writeHead(400).end(); return; }
    // A session may have been replaced while its request body was arriving.
    if (![...this.registrations.values()].includes(registration)) { res.writeHead(401).end(); return; }
    if (message.id === undefined) { res.writeHead(202).end(); return; }
    if (typeof message.id !== "string" && typeof message.id !== "number") { res.writeHead(400).end(); return; }
    const reply = (payload: Record<string, unknown>) => {
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...payload }));
    };
    const { tools } = registration;
    switch (message.method) {
      case "initialize": {
        const requested = message.params?.protocolVersion;
        const protocolVersion = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"].includes(requested) ? requested : "2025-06-18";
        reply({ result: { protocolVersion, serverInfo: { name: "simflow-workspace", version: "1" }, capabilities: { tools: {} } } });
        break;
      }
      case "ping": reply({ result: {} }); break;
      case "tools/list": reply({ result: { tools: tools.definitions } }); break;
      case "tools/call": {
        const name = message.params?.name;
        if (!tools.definitions.some(tool => tool.name === name)) { reply({ error: { code: -32602, message: "未知工具" } }); break; }
        try {
          const value = await tools.invoke(name, message.params.arguments, String(message.id), "");
          reply({ result: { content: [{ type: "text", text: JSON.stringify(value) }] } });
        } catch (error) {
          reply({ result: { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] } });
        }
        break;
      }
      default: reply({ error: { code: -32601, message: "Method not found" } });
    }
  }
}
