import { once } from "node:events";
import { createServer, type AddressInfo, type Socket } from "node:net";

/** AuthenticationOk and ReadyForQuery: the driver takes the connection for a good one and sends its query. */
const LOGGED_IN = Buffer.from([82, 0, 0, 0, 8, 0, 0, 0, 0, 90, 0, 0, 0, 5, 73]);

/** Nothing listens on port 1, so a connection is refused at once. */
export const UNREACHABLE_URL = "postgresql://someone:hunter2@127.0.0.1:1/postgres";

export interface SilentPostgres {
  readonly url: string;
  /** Resolves when the first client connects. */
  readonly connected: Promise<void>;
  close(): Promise<void>;
}

/**
 * A server that takes a connection and never answers a query; with `login`, it answers the login first. Port 0 is any
 * free port.
 */
export async function silentPostgres({ login = false, port = 0 } = {}): Promise<SilentPostgres> {
  const sockets = new Set<Socket>();
  const connected = Promise.withResolvers<void>();
  const server = createServer((socket) => {
    sockets.add(socket);
    connected.resolve();
    socket.on("error", () => undefined);
    if (login) socket.once("data", () => socket.write(LOGGED_IN));
    else socket.resume();
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `postgresql://someone:hunter2@127.0.0.1:${String((server.address() as AddressInfo).port)}/postgres`,
    connected: connected.promise,
    async close() {
      for (const socket of sockets) socket.destroy();
      server.close();
      await once(server, "close");
    },
  };
}
