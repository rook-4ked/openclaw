import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, beforeEach } from "vitest";
import { ToolResultCache, getToolResultCache } from "./tool-result-cache.js";

describe("ToolResultCache", () => {
  let cache: ToolResultCache;

  beforeEach(() => {
    cache = new ToolResultCache({ enabled: true });
  });

  describe("isCacheable", () => {
    it("returns true for read tool", () => {
      expect(cache.isCacheable("read")).toBe(true);
      expect(cache.isCacheable("READ")).toBe(true);
    });

    it("returns false for write tool", () => {
      expect(cache.isCacheable("write")).toBe(false);
    });

    it("returns false for edit tool", () => {
      expect(cache.isCacheable("edit")).toBe(false);
    });

    it("returns false for non-cacheable tools", () => {
      expect(cache.isCacheable("browser")).toBe(false);
      expect(cache.isCacheable("message")).toBe(false);
      expect(cache.isCacheable("exec")).toBe(false);
    });
  });

  describe("hashParams", () => {
    it("produces consistent hash for same params", () => {
      const params = { path: "/tmp/test.txt", limit: 100 };
      const hash1 = cache.hashParams(params);
      const hash2 = cache.hashParams(params);
      expect(hash1).toBe(hash2);
    });

    it("produces different hash for different params", () => {
      const hash1 = cache.hashParams({ path: "/tmp/a.txt" });
      const hash2 = cache.hashParams({ path: "/tmp/b.txt" });
      expect(hash1).not.toBe(hash2);
    });
  });

  describe("get/set", () => {
    it("returns cache miss for non-cached tool", async () => {
      const result = await cache.get("read", { path: "/tmp/test.txt" });
      expect(result.hit).toBe(false);
    });

    it("returns cache hit after setting", async () => {
      const params = { path: "/tmp/test.txt" };
      const mockResult = { type: "tool_result", content: "file content" } as const;

      await cache.set("read", params, mockResult);
      const result = await cache.get("read", params);

      expect(result.hit).toBe(true);
      if (result.hit) {
        expect(result.result).toBe(mockResult);
      }
    });

    it("does not cache non-cacheable tools", async () => {
      const params = { path: "/tmp/test.txt", content: "hello" };
      const mockResult = { type: "tool_result", content: "written" } as const;

      await cache.set("write", params, mockResult);
      const result = await cache.get("write", params);

      expect(result.hit).toBe(false);
    });
  });

  describe("invalidatePath", () => {
    it("invalidates cached read for path", async () => {
      const params = { path: "/tmp/test.txt" };
      const mockResult = { type: "tool_result", content: "file content" } as const;

      await cache.set("read", params, mockResult);
      cache.invalidatePath("/tmp/test.txt");
      const result = await cache.get("read", params);

      expect(result.hit).toBe(false);
    });
  });

  describe("turn tracking", () => {
    it("tracks turn index correctly", () => {
      expect(cache.getTurnIndex()).toBe(0);
      cache.incrementTurn();
      expect(cache.getTurnIndex()).toBe(1);
      cache.incrementTurn();
      expect(cache.getTurnIndex()).toBe(2);
    });

    it("stores turn index with cached result", async () => {
      cache.incrementTurn(); // Turn 1
      cache.incrementTurn(); // Turn 2

      const params = { path: "/tmp/test.txt" };
      const mockResult = { type: "tool_result", content: "file content" } as const;

      await cache.set("read", params, mockResult);
      const result = await cache.get("read", params);

      expect(result.hit).toBe(true);
      if (result.hit) {
        expect(result.turnIndex).toBe(2);
      }
    });
  });
});

describe("getToolResultCache", () => {
  it("returns same cache for same sessionKey", () => {
    const cache1 = getToolResultCache("session-1");
    const cache2 = getToolResultCache("session-1");
    expect(cache1).toBe(cache2);
  });

  it("returns different cache for different sessionKey", () => {
    const cache1 = getToolResultCache("session-1");
    const cache2 = getToolResultCache("session-2");
    expect(cache1).not.toBe(cache2);
  });

  it("returns non-caching instance for undefined sessionKey", () => {
    const cache = getToolResultCache(undefined);
    expect(cache.isCacheable("read")).toBe(false);
  });
});

describe("file mtime detection", () => {
  it("invalidates cache when file is modified", async () => {
    // Create a temp file
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "cache-test-"));
    const tmpFile = path.join(tmpDir, "test.txt");

    try {
      await fs.writeFile(tmpFile, "original content");

      const cache = new ToolResultCache({ enabled: true });
      const params = { path: tmpFile };
      const mockResult = { type: "tool_result", content: "file content" } as const;

      // Get initial mtime
      const stats1 = await fs.stat(tmpFile);

      // Cache the result with file mtime
      await cache.set("read", params, mockResult, stats1.mtimeMs);

      // Should get cache hit
      const result1 = await cache.get("read", params);
      expect(result1.hit).toBe(true);

      // Modify the file
      await new Promise((resolve) => setTimeout(resolve, 10)); // Ensure mtime changes
      await fs.writeFile(tmpFile, "modified content");

      // Should get cache miss (file changed)
      const result2 = await cache.get("read", params);
      expect(result2.hit).toBe(false);
    } finally {
      // Cleanup
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
