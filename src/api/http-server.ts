import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { getRequestListener } from "@hono/node-server";
import type { Hono } from "hono";

export interface HttpServer {
  readonly port: number;
  /** Takes no new connection and lets open requests finish. Returns false when it had to cut one off. */
  stop(timeoutMs: number): Promise<boolean>;
}

/** Listens on this machine only. Port 0 takes any free port. Rejects when the port is taken. */
export async function startHttpServer(app: Hono, port: number): Promise<HttpServer> {
  const listener = getRequestListener(app.fetch);
  let answering = 0;
  let stopping = false;

  const server = createServer((request, response) => {
    answering += 1;
    response.once("close", () => {
      answering -= 1;
      closeWhenDone();
    });
    void listener(request, response);
  });

  /** server.close() alone would also wait for connections with no request, such as a client's keep-alive ones. */
  function closeWhenDone(): void {
    if (stopping && answering === 0) server.closeAllConnections();
  }

  server.listen(port, "127.0.0.1");
  await once(server, "listening");

  return {
    port: (server.address() as AddressInfo).port,
    async stop(timeoutMs) {
      let finished = true;
      const closed = once(server, "close");
      const cutOff = setTimeout(() => {
        finished = false;
        server.closeAllConnections();
      }, timeoutMs);
      server.close();
      stopping = true;
      closeWhenDone();
      await closed;
      clearTimeout(cutOff);
      return finished;
    },
  };
}
