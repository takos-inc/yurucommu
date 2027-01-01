import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

const fixture = fileURLToPath(
  new URL("./useTimelineState.fixture.ts", import.meta.url),
);

test("Home timeline hook routes controls and results through its active feed", () => {
  // The hook imports a component but renders nothing. Solid's package has no
  // function for Bun's automatic JSX runtime, which Bun 1.4.3 selects here.
  const child = Bun.spawnSync(
    [
      process.execPath,
      "--conditions=browser",
      "--jsx-runtime=classic",
      "test",
      fixture,
    ],
    { stdout: "pipe", stderr: "pipe", timeout: 10_000 },
  );
  const output = child.stdout.toString() + child.stderr.toString();
  expect(child.exitCode, output).toBe(0);
  expect(output).toContain("1 pass");
  expect(output).toContain("0 fail");
}, 15_000);
