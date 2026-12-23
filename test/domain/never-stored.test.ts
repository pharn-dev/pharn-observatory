import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { NEVER_STORED } from "../../src/domain/never-stored.js";

it("is the list AGENTS.md shows", async () => {
  const agents = await readFile(new URL("../../AGENTS.md", import.meta.url), "utf8");
  const section = agents.split("### Never stored\n")[1]?.split("\n#")[0] ?? "";
  const listed = [...section.matchAll(/^- (.+)$/gm)].map((match) => match[1]);
  expect(listed).toEqual([...NEVER_STORED]);
});
