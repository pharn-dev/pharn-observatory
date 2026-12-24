import { once } from "node:events";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";

export interface Received {
  readonly path: string | undefined;
  readonly headers: IncomingHttpHeaders;
  readonly lines: readonly Record<string, unknown>[];
}

/** Stands in for the hosted log service. With a status of 0 it never answers. */
export async function startLogReceiver(status = 200, headers: Record<string, string> = {}) {
  const requests: Received[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString()));
    request.on("end", () => {
      requests.push({ path: request.url, headers: request.headers, lines: JSON.parse(body) as Received["lines"] });
      if (status > 0) response.writeHead(status, headers).end("{}");
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  return {
    url,
    requests,
    lines: () => requests.flatMap((request) => request.lines),
    /** The settings that send the logs here. */
    settings: { NODE_ENV: "development", LOG_TOKEN: "hunter2-token", LOG_ENDPOINT: url, LOG_REGION: "eu" },
    async close() {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
}
