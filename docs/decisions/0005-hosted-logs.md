# 0005: Hosted logs in the EU, and what a log line may hold

- **Status:** accepted
- **Date:** 2026-12-23
- **Decided by:** the owner for the service and the region (CORE-1302); the owner's delegate for the rest. The owner can overrule any point.
- **Issue:** CORE-1341

## Context

[0001](0001-service-stack-and-contract.md) sends the logs to Axiom on EU Central 1, or to Better Stack if a free Axiom organization cannot have that region as its default. The organization does not exist yet. On 2026-12-23 Axiom's documentation listed only the US as an edge deployment of the free plan, so the second choice is likely.

## Decision: the service

1. One transport sends JSON over HTTP. Axiom is the default, and Better Stack needs other settings and no other code. No vendor SDK.
2. Without `LOG_TOKEN` nothing is sent, and the service starts as usual. The rules below apply only with a token.
3. The EU host of Axiom is built in. The service does not start with another Axiom host, whatever the settings say. The others that Axiom documents store in the US, `api.axiom.co` included. A name that starts with `eu-` is no proof either: AWS has such regions in London and Zurich. A new EU region of Axiom needs a change in `src/config.ts`.
4. `LOG_REGION=eu` is the override for a host that is not one of Axiom, and Better Stack requires it, because the region of a source does not show in its host name. It records that a person checked the region. The service cannot check it.

## Decision: a log line

1. Each line is redacted once, before stdout and the hosted service get the same text. `src/domain/redact.ts` lists the events and the fields, with the values that each may have. Anything else is dropped.
2. The value checks look at the shape alone. They cannot tell a user id that is a UUID from a request id, or a path of plain words from a route pattern. The code that logs must still pass the right thing.

## Decision: when something fails

1. Losing log lines is acceptable, and slowing a request is not. At most 1000 lines wait, besides those being sent. When the queue is full, the oldest goes, so that the line of a crash gets through.
2. A request to the hosted service may take 3 seconds and is tried 3 times. In a stop or a crash, the lines that wait join the next try, and what is left gets 3 more, half a second apart. It never follows a redirect, which could lead out of the EU.
3. Lost lines are counted, and reported on stdout alone, at most once a minute.
4. A stop gives the last lines 4 seconds after the database has closed, because a request that was cut off logs its end only then. So a stop can take 4 seconds longer than without hosted logs: 20 at most, with 10 for open requests, 5 for the database, 4 for these lines and 1 for stdout. The platform that runs the service must allow that. When the hosted service refuses connections, it adds about 1 second.
5. An error that nothing catches is logged once, on stderr and in the hosted service, with the request id and the name and code of the error, and never its message or stack. The service then exits with 1, after a flush of 4 seconds at most. Without a hosted service it exits at once.

## Consequences

- A line can arrive twice, when the answer to a request is lost and it is sent again.
- During the flush of a crash the server still answers requests.
- An error while Node loads the service's modules, before any of its code runs, still goes to stderr through Node. That is a broken build and holds no request.
- A new event, field or kind of route pattern needs a change in `src/domain/redact.ts`, or it does not show in the log.
