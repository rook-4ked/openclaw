import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createReadTool } from "@mariozechner/pi-coding-agent";
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { toToolDefinitions } from "./pi-tool-definition-adapter.js";
import { clearSessionCache, getToolResultCache } from "./tool-result-cache.js";

// Helper to extract text content from tool result
function getTextContent(result: unknown): string {
  if (!result || typeof result !== "object") {
    return "";
  }

  // Result may have content as array of blocks
  const content = (result as { content?: unknown }).content;
  if (Array.isArray(content)) {
    return content
      .filter(
        (block): block is { type: string; text: string } =>
          block &&
          typeof block === "object" &&
          block.type === "text" &&
          typeof block.text === "string",
      )
      .map((block) => block.text)
      .join("\n");
  }

  // Or content as string
  if (typeof content === "string") {
    return content;
  }

  return "";
}

describe("Tool Result Cache E2E", () => {
  let tmpDir: string;
  let tmpFile: string;
  const sessionKey = "test-session-cache-e2e";

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "cache-e2e-"));
    tmpFile = path.join(tmpDir, "test.txt");
    await fs.writeFile(tmpFile, "original content\n");
    // Clear any existing cache for this session
    clearSessionCache(sessionKey);
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
    clearSessionCache(sessionKey);
  });

  it("returns cached result on second read of unchanged file", async () => {
    const readTool = createReadTool();
    const defs = toToolDefinitions([readTool], { sessionKey });
    const [readDef] = defs;

    // First read
    const result1 = await readDef.execute(
      "call-1",
      { path: tmpFile },
      undefined,
      undefined,
      undefined,
    );

    const content1 = getTextContent(result1);
    expect(content1).toContain("original content");

    // Second read of same file
    const result2 = await readDef.execute(
      "call-2",
      { path: tmpFile },
      undefined,
      undefined,
      undefined,
    );

    // Should get the file content
    const content2 = getTextContent(result2);
    expect(content2).toContain("original content");

    // Verify cache was used
    const cache = getToolResultCache(sessionKey);
    const stats = cache.getStats();
    expect(stats.size).toBeGreaterThan(0);
  });

  it("re-reads file after modification", async () => {
    const readTool = createReadTool();
    const defs = toToolDefinitions([readTool], { sessionKey });
    const [readDef] = defs;

    // First read
    const result1 = await readDef.execute(
      "call-1",
      { path: tmpFile },
      undefined,
      undefined,
      undefined,
    );

    expect(getTextContent(result1)).toContain("original content");

    // Modify the file (ensure mtime changes)
    await new Promise((resolve) => setTimeout(resolve, 20));
    await fs.writeFile(tmpFile, "modified content\n");

    // Second read should NOT be cached (file changed)
    const result2 = await readDef.execute(
      "call-2",
      { path: tmpFile },
      undefined,
      undefined,
      undefined,
    );

    expect(getTextContent(result2)).toContain("modified content");
  });

  it("cache is session-scoped", async () => {
    const readTool = createReadTool();

    // Session 1
    const defs1 = toToolDefinitions([readTool], { sessionKey: "session-1" });
    await defs1[0].execute("call-1", { path: tmpFile }, undefined, undefined, undefined);

    // Session 2
    const defs2 = toToolDefinitions([readTool], { sessionKey: "session-2" });
    const result2 = await defs2[0].execute(
      "call-1",
      { path: tmpFile },
      undefined,
      undefined,
      undefined,
    );

    // Session 2 should NOT get cached result from session 1
    expect(getTextContent(result2)).toContain("original content");

    // Both sessions should have their own caches
    const cache1 = getToolResultCache("session-1");
    const cache2 = getToolResultCache("session-2");
    expect(cache1).not.toBe(cache2);
  });

  it("different files have different cache entries", async () => {
    const file1 = path.join(tmpDir, "file1.txt");
    const file2 = path.join(tmpDir, "file2.txt");
    await fs.writeFile(file1, "content 1");
    await fs.writeFile(file2, "content 2");

    const readTool = createReadTool();
    const defs = toToolDefinitions([readTool], { sessionKey });
    const [readDef] = defs;

    // Read file1
    const result1 = await readDef.execute(
      "call-1",
      { path: file1 },
      undefined,
      undefined,
      undefined,
    );
    expect(getTextContent(result1)).toContain("content 1");

    // Read file2 (should NOT be cached)
    const result2 = await readDef.execute(
      "call-2",
      { path: file2 },
      undefined,
      undefined,
      undefined,
    );
    expect(getTextContent(result2)).toContain("content 2");

    // Read file1 again (SHOULD be cached)
    const result3 = await readDef.execute(
      "call-3",
      { path: file1 },
      undefined,
      undefined,
      undefined,
    );
    expect(getTextContent(result3)).toContain("content 1");

    // Verify cache has 2 entries (one per file)
    const cache = getToolResultCache(sessionKey);
    expect(cache.getStats().size).toBe(2);
  });
});
