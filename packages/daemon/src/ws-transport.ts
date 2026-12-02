import { createServer, type Server } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";

export interface WsTransportHandle {
  server: Server;
  wss: WebSocketServer;
  port: number;
  broadcast: (payload: Record<string, unknown>) => void;
  close: () => Promise<void>;
}

export async function startWsTransport(opts: {
  port?: number;
  authToken: string;
  getHealthPayload: () => Record<string, unknown>;
  isClosing: () => boolean;
  dispatch: (method: string, params: Record<string, unknown>) => Promise<unknown>;
}): Promise<WsTransportHandle> {
  const requests = new Set<Promise<unknown>>();
  const clients = new Set<WebSocket>();

  const broadcast = (payload: Record<string, unknown>): void => {
    const text = JSON.stringify(payload);
    for (const ws of clients) {
      if (ws.readyState === ws.OPEN) ws.send(text);
    }
  };

  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${opts.authToken}`) {
      res.writeHead(401).end();
    } else if (req.url === "/health" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(opts.getHealthPayload()));
    } else {
      res.writeHead(404).end();
    }
  });

  const wss = new WebSocketServer({ server, maxPayload: 1024 * 1024 });
  wss.on("connection", (ws, req) => {
    ws.on("error", () => ws.terminate());
    if (req.headers.authorization !== `Bearer ${opts.authToken}`) {
      ws.close(1008, "Unauthorized");
      return;
    }
    clients.add(ws);
    ws.on("close", () => clients.delete(ws));
    ws.on("message", async (raw) => {
      let id: string | undefined;
      try {
        const message = JSON.parse(raw.toString("utf8")) as { id?: string; method?: unknown; params?: unknown } | null;
        if (!message || typeof message.id !== "string" || typeof message.method !== "string") return;
        id = message.id;
        if (opts.isClosing()) throw new Error("后台正在关闭");
        const params = message.params;
        if (params !== undefined && (!params || typeof params !== "object" || Array.isArray(params))) {
          throw new Error("无效的 RPC 参数");
        }
        const request = opts.dispatch(message.method, (params ?? {}) as Record<string, unknown>);
        requests.add(request);
        try {
          const result = await request;
          if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ id, result }));
        } finally { requests.delete(request); }
      } catch (error) {
        if (id && ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ id, error: error instanceof Error ? error.message : String(error) }));
        }
      }
    });
  });

  try {
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(opts.port ?? 0, "127.0.0.1", () => {
        server.off("error", rejectListen);
        resolveListen();
      });
    });
  } catch (error) {
    wss.close();
    throw error;
  }

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    wss.close();
    throw new Error("无法读取 SimFlow Daemon 端口");
  }

  return {
    server,
    wss,
    port: addr.port,
    broadcast,
    close: async () => {
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      await Promise.allSettled(requests);
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}
