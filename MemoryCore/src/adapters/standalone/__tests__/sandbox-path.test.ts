/**
 * Sandbox path confinement tests for StandaloneLLMRunner's file tools.
 *
 * Regression nail (2026-11-30): `resolveSandboxedPath` previously checked
 * `resolved.startsWith(path.resolve(workspaceDir))` without a trailing path
 * separator, allowing traversal into sibling directories sharing the same
 * prefix (e.g. `../scene_blocks_x/f.md`).
 */
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveSandboxedPath } from "../llm-runner.js";

describe("resolveSandboxedPath", () => {
  const workspaceDir = "/tmp/tdai-sandbox-test/scene_blocks";

  it("allows files inside the workspace", () => {
    expect(resolveSandboxedPath(workspaceDir, "alpha.md")).toBe(
      path.join(workspaceDir, "alpha.md"),
    );
    expect(resolveSandboxedPath(workspaceDir, "nested/beta.md")).toBe(
      path.join(workspaceDir, "nested", "beta.md"),
    );
    expect(resolveSandboxedPath(workspaceDir, ".")).toBe(path.resolve(workspaceDir));
    expect(resolveSandboxedPath(`${workspaceDir}/`, "alpha.md")).toBe(
      path.join(workspaceDir, "alpha.md"),
    );
  });

  it("rejects sibling directories that share the workspace path prefix", () => {
    expect(resolveSandboxedPath(workspaceDir, "../scene_blocks_x/f.md")).toBeNull();
    expect(resolveSandboxedPath(workspaceDir, "../scene_blocks2/evil.md")).toBeNull();
    expect(resolveSandboxedPath(workspaceDir, `${workspaceDir}_x/f.md`)).toBeNull();
  });

  it("rejects parent traversal and unrelated absolute paths", () => {
    expect(resolveSandboxedPath(workspaceDir, "../persona.md")).toBeNull();
    expect(resolveSandboxedPath(workspaceDir, "../../etc/passwd")).toBeNull();
    expect(resolveSandboxedPath(workspaceDir, "/etc/passwd")).toBeNull();
  });
});
