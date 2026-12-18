// Start checks run commands a workspace commits (.octobots/start-checks.json). VS Code runs the extension
// only in a trusted workspace as long as package.json does not declare untrusted-workspace support, so
// pin that: declaring it would let a freshly cloned, untrusted repo run its checks from the dropdown.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

describe("package.json workspace trust", () => {
  it("does not declare support for untrusted workspaces", () => {
    const pkg = JSON.parse(readFileSync(resolve(__dirname, "../package.json"), "utf8"));
    const supported = pkg.capabilities?.untrustedWorkspaces?.supported;
    expect(supported === true || supported === "limited").toBe(false);
  });
});
