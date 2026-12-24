import { Socket } from "node:net";

// test/main.test.ts loads this file before the server. The first connection to the database (UNREACHABLE_URL, port 1)
// then fails where no handler can catch it, in the middle of the request that needed it.
const original = Object.getOwnPropertyDescriptor(Socket.prototype, "connect")?.value as (...args: unknown[]) => Socket;

Socket.prototype.connect = function (this: Socket, ...args: unknown[]) {
  // net.connect() passes its arguments on as one list, with the options first.
  const [options] = args.flat() as { port?: unknown }[];
  if (options?.port === 1) {
    const error = new TypeError("secret-message");
    if (process.env.CRASH === "rejection") void Promise.reject(error);
    else {
      setImmediate(() => {
        throw error;
      });
    }
  }
  return original.apply(this, args);
};
