import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLogger } from "../src/domain/log.js";
import { startLogTransport } from "../src/log-transport.js";
import { startLogReceiver } from "./support/log-receiver.js";

const TOKEN = "hunter2-token";
const TARGET = { url: "https://logs.example/v1/ingest/x", token: TOKEN, timeField: "_time" };
const line = (n: number) => `{"time":"2026-01-01T00:00:00.000Z","n":${String(n)}}`;

type Report = Record<string, unknown>;

function start(target = TARGET) {
  const written: string[] = [];
  const transport = startLogTransport(
    target,
    createLogger((text) => written.push(text)),
  );
  return {
    transport,
    reports: () => {
      expect(written.join()).not.toContain(TOKEN);
      return written.map((text) => JSON.parse(text) as Report);
    },
  };
}

describe("the hosted log transport", () => {
  const fetchMock = vi.fn<typeof fetch>();
  const answer = (status: number, body = "{}") => Promise.resolve(new Response(body, { status }));
  const sent = () =>
    fetchMock.mock.calls.map(([, init]) => JSON.parse(init?.body as string) as { n: number; _time?: string }[]);

  beforeEach(() => {
    vi.useFakeTimers();
    fetchMock.mockReset().mockImplementation(() => answer(200));
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("sends the lines of a second as one batch, with the token and the service's name for the time", async () => {
    const { transport, reports } = start();
    transport.write(line(1));
    transport.write(line(2));
    expect(fetchMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);

    const time = "2026-01-01T00:00:00.000Z";
    expect(sent()).toEqual([
      [
        { _time: time, n: 1 },
        { _time: time, n: 2 },
      ],
    ]);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe(TARGET.url);
    expect(init).toMatchObject({ method: "POST", headers: { Authorization: `Bearer ${TOKEN}` } });

    // Idle now, and starts again with the next line.
    transport.write(line(3));
    await vi.advanceTimersByTimeAsync(1000);
    expect(sent()[1]).toEqual([{ _time: time, n: 3 }]);
    expect(reports()).toEqual([]);
  });

  it.each([408, 429, 500, 503])("tries again after a %i", async (status) => {
    fetchMock.mockImplementationOnce(() => answer(status));
    const { transport, reports } = start();
    transport.write(line(1));
    await vi.advanceTimersByTimeAsync(2000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(reports()).toEqual([]);
  });

  it("gives a batch up after three attempts, and says how many lines were lost and why", async () => {
    const refused = Object.assign(new Error(`connect 10.0.0.1 ${TOKEN}`), { code: "ECONNREFUSED" });
    fetchMock.mockRejectedValue(new TypeError("fetch failed", { cause: refused }));
    const { transport, reports } = start();
    transport.write(line(1));
    transport.write(line(2));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(reports()).toMatchObject([
      { level: "error", event: "hosted logs failed", dropped: 2, code: "ECONNREFUSED", error: "Error" },
    ]);
    expect(JSON.stringify(reports())).not.toContain("10.0.0.1");
  });

  it.each([401, 402, 403, 404, 413, 430])("does not try again after a %i", async (status) => {
    fetchMock.mockImplementation(() => answer(status));
    const { transport, reports } = start();
    transport.write(line(1));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(reports()).toMatchObject([{ dropped: 1, status }]);
  });

  it("counts the lines that the service refused inside a 200", async () => {
    fetchMock.mockImplementation(() => answer(200, '{"ingested":1,"failed":2}'));
    const { transport, reports } = start();
    transport.write(line(1));
    await vi.advanceTimersByTimeAsync(1000);
    expect(reports()).toMatchObject([{ dropped: 2, status: 200 }]);
  });

  it("takes an empty 202, which Better Stack answers, for a success", async () => {
    fetchMock.mockImplementation(() => answer(202, ""));
    const { transport, reports } = start();
    transport.write(line(1));
    await vi.advanceTimersByTimeAsync(1000);
    expect(reports()).toEqual([]);
  });

  it("holds 1000 lines at most, drops the oldest and counts them", async () => {
    const { transport, reports } = start();
    for (let n = 1; n <= 1005; n += 1) transport.write(line(n));
    await transport.close(1000);
    expect(sent().map((batch) => [batch.length, batch[0]?.n, batch.at(-1)?.n])).toEqual([[1000, 6, 1005]]);
    // The first loss at once, the rest at the next report.
    expect(reports()).toMatchObject([
      { dropped: 1, code: "QUEUE_FULL" },
      { dropped: 4, code: "QUEUE_FULL" },
    ]);
  });

  it("reports at most once a minute, with everything lost since", async () => {
    fetchMock.mockImplementation(() => answer(401));
    const { transport, reports } = start();
    for (let second = 0; second < 62; second += 1) {
      transport.write(line(second));
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(reports()).toMatchObject([{ dropped: 1 }, { dropped: 60 }]);
  });

  it("sends what is left when it closes, without the delay, and takes no line after that", async () => {
    const { transport, reports } = start();
    transport.write(line(1));
    // No timer moves here.
    await Promise.all([transport.close(1000), transport.close(1000)]);
    transport.write(line(2));
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent()).toMatchObject([[{ n: 1 }]]);
    expect(reports()).toEqual([]);
  });

  it("closes in time when the service does not answer, and counts what is left", async () => {
    fetchMock.mockImplementation(() => new Promise(() => undefined));
    const { transport, reports } = start();
    transport.write(line(1));
    await vi.advanceTimersByTimeAsync(1000);
    transport.write(line(2));
    let closed = false;
    void transport.close(4000).then(() => (closed = true));
    await vi.advanceTimersByTimeAsync(3999);
    expect(closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(closed).toBe(true);
    expect(reports()).toMatchObject([{ dropped: 2, code: "FLUSH_TIMEOUT" }]);
  });
});

describe("the hosted log transport over HTTP", { timeout: 20_000 }, () => {
  it("does not follow a redirect, which could lead out of the EU", async () => {
    const elsewhere = await startLogReceiver();
    const receiver = await startLogReceiver(307, { Location: elsewhere.url });
    const { transport, reports } = start({ ...TARGET, url: receiver.url });
    transport.write(line(1));
    await transport.close(5000);
    expect(receiver.requests).toHaveLength(1);
    expect(elsewhere.requests).toEqual([]);
    expect(reports()).toMatchObject([{ dropped: 1 }]);
    await receiver.close();
    await elsewhere.close();
  });

  it("ends a request that gets no answer after 3 seconds", async () => {
    const receiver = await startLogReceiver(0);
    const { transport, reports } = start({ ...TARGET, url: receiver.url });
    transport.write(line(1));
    await transport.close(4000);
    // The second attempt shows that the first one ended.
    expect(receiver.requests).toHaveLength(2);
    expect(reports()).toMatchObject([{ dropped: 1, code: "FLUSH_TIMEOUT" }]);
    await receiver.close();
  });
});
