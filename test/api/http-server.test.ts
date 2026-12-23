import { once } from "node:events";
import { connect } from "node:net";
import { Hono } from "hono";
import { expect, it } from "vitest";
import { startHttpServer } from "../../src/api/http-server.js";

/** An app whose `/slow` answers when `finish` is called, and `reached` resolves once a request is there. */
function slowApp() {
  const reached = Promise.withResolvers<undefined>();
  const answer = Promise.withResolvers<undefined>();
  const app = new Hono()
    .get("/", (c) => c.text("ok"))
    .get("/slow", async (c) => {
      reached.resolve(undefined);
      await answer.promise;
      return c.text("done");
    });
  return {
    app,
    reached: reached.promise,
    finish: () => {
      answer.resolve(undefined);
    },
  };
}

const urlOf = ({ port }: { port: number }, path = "/") => `http://127.0.0.1:${String(port)}${path}`;

it("lets an open request finish, and takes no new connection meanwhile", async () => {
  const { app, reached, finish } = slowApp();
  const server = await startHttpServer(app, 0);
  const response = fetch(urlOf(server, "/slow"));
  await reached;

  const stopped = server.stop(5000);
  const late = connect(server.port, "127.0.0.1");
  const [error] = (await once(late, "error")) as [NodeJS.ErrnoException];
  expect(error.code).toBe("ECONNREFUSED");

  finish();
  expect(await (await response).text()).toBe("done");
  expect(await stopped).toBe(true);
});

it("does not wait for connections without a request", async () => {
  const server = await startHttpServer(slowApp().app, 0);
  // fetch keeps this connection open for its next request; the other one never sends any.
  await (await fetch(urlOf(server))).text();
  const silent = connect(server.port, "127.0.0.1").on("error", () => undefined);
  await once(silent, "connect");

  const start = performance.now();
  expect(await server.stop(5000)).toBe(true);
  expect(performance.now() - start).toBeLessThan(1000);
  silent.destroy();
});

it("cuts off a request that does not finish in time, and says so", async () => {
  const { app, reached } = slowApp();
  const server = await startHttpServer(app, 0);
  const cutOff = expect(fetch(urlOf(server, "/slow"))).rejects.toThrow();
  await reached;
  expect(await server.stop(50)).toBe(false);
  await cutOff;
});

it("fails when the port is taken", async () => {
  const server = await startHttpServer(slowApp().app, 0);
  await expect(startHttpServer(slowApp().app, server.port)).rejects.toMatchObject({ code: "EADDRINUSE" });
  await server.stop(1000);
});
