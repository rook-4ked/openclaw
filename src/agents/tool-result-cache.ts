/**
 * Tool Result Cache
 *
 * Session-scoped cache for deduplicating tool calls. When the same tool
 * is called with the same parameters, returns cached result instead of
 * re-executing.
 *
 * Phase 1 of "Local Execution Intelligence Layer" — eliminates redundant
 * tool calls that waste tokens and context space.
 */

import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import type { AgentToolResult } from "@mariozechner/pi-agent-core";
import { logDebug } from "../logger.js";

/**
 * Cached result from a previous tool execution.
 */
interface CachedToolResult {
  toolName: string;
  paramsHash: string;
  result: AgentToolResult<unknown>;
  timestamp: number;
  /** For read operations: file modification time for staleness detection */
  fileMtime?: number;
  /** Turn index when this was cached (for "unchanged since turn N" messages) */
  turnIndex: number;
  /** Full params for cache key comparison */
  params: unknown;
}

/**
 * Configuration for the tool result cache.
 */
export interface ToolResultCacheConfig {
  /** Enable caching (default: true) */
  enabled?: boolean;
  /** Max age in milliseconds (default: 30 minutes) */
  maxAge?: number;
  /** Max number of results to cache per session (default: 100) */
  maxResults?: number;
  /** Max result size in bytes to cache (default: 100KB) */
  maxResultSize?: number;
  /** Tools that are safe to cache (default: read-only tools) */
  cacheableTools?: string[];
}

const DEFAULT_CONFIG: Required<ToolResultCacheConfig> = {
  enabled: true,
  maxAge: 30 * 60 * 1000, // 30 minutes
  maxResults: 100,
  maxResultSize: 100 * 1024, // 100KB
  cacheableTools: ["read"],
};

/**
 * Tools that are NEVER cached (have side effects).
 */
const NEVER_CACHE_TOOLS = new Set([
  "write",
  "edit",
  "browser",
  "message",
  "gateway",
  "cron",
  "tts",
  "process", // Can have side effects
]);

/**
 * Session-scoped cache for tool results.
 */
export class ToolResultCache {
  private results = new Map<string, CachedToolResult>();
  private config: Required<ToolResultCacheConfig>;
  private currentTurnIndex = 0;
  private sessionKey?: string;

  constructor(config: ToolResultCacheConfig = {}, sessionKey?: string) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.sessionKey = sessionKey;
  }

  /**
   * Check if a tool is cacheable.
   */
  isCacheable(toolName: string): boolean {
    if (!this.config.enabled) {
      return false;
    }
    const normalized = toolName.toLowerCase();
    if (NEVER_CACHE_TOOLS.has(normalized)) {
      return false;
    }
    return this.config.cacheableTools.includes(normalized);
  }

  /**
   * Generate a stable hash for tool parameters.
   */
  hashParams(params: unknown): string {
    try {
      const serialized = JSON.stringify(params, Object.keys(params as object).toSorted());
      return createHash("sha256").update(serialized).digest("hex").slice(0, 16);
    } catch {
      // If params can't be serialized, use a random hash (no cache hits)
      return createHash("sha256").update(String(Math.random())).digest("hex").slice(0, 16);
    }
  }

  /**
   * Generate cache key for a tool call.
   */
  private getCacheKey(toolName: string, params: unknown): string {
    const hash = this.hashParams(params);
    return `${toolName.toLowerCase()}:${hash}`;
  }

  /**
   * Check if a cached result is still valid.
   */
  private isValid(cached: CachedToolResult): boolean {
    const age = Date.now() - cached.timestamp;
    if (age > this.config.maxAge) {
      return false;
    }
    return true;
  }

  /**
   * Check if a file has been modified since it was cached.
   * Returns true if the file is unchanged, false if modified or error.
   */
  private async isFileUnchanged(filePath: string, cachedMtime: number): Promise<boolean> {
    try {
      const stats = await fs.stat(filePath);
      return stats.mtimeMs === cachedMtime;
    } catch {
      // If we can't stat the file, consider it changed
      return false;
    }
  }

  /**
   * Get a cached result if available and valid.
   * For read operations, also checks file modification time.
   */
  async get(
    toolName: string,
    params: unknown,
  ): Promise<{ hit: true; result: AgentToolResult<unknown>; turnIndex: number } | { hit: false }> {
    if (!this.isCacheable(toolName)) {
      return { hit: false };
    }

    const key = this.getCacheKey(toolName, params);
    const cached = this.results.get(key);

    if (!cached) {
      return { hit: false };
    }

    if (!this.isValid(cached)) {
      this.results.delete(key);
      return { hit: false };
    }

    // For read operations, check if file has been modified
    if (toolName.toLowerCase() === "read" && cached.fileMtime !== undefined) {
      const pathParam =
        (params as { path?: string; file_path?: string })?.path ??
        (params as { path?: string; file_path?: string })?.file_path;
      if (pathParam) {
        const unchanged = await this.isFileUnchanged(pathParam, cached.fileMtime);
        if (!unchanged) {
          this.results.delete(key);
          logDebug(`tool-result-cache: file modified, invalidating cache for ${pathParam}`);
          return { hit: false };
        }
      }
    }

    logDebug(`tool-result-cache: cache hit for ${toolName} (cached at turn ${cached.turnIndex})`);

    return {
      hit: true,
      result: cached.result,
      turnIndex: cached.turnIndex,
    };
  }

  /**
   * Store a result in the cache.
   */
  async set(
    toolName: string,
    params: unknown,
    result: AgentToolResult<unknown>,
    fileMtime?: number,
  ): Promise<void> {
    if (!this.isCacheable(toolName)) {
      return;
    }

    // Check result size
    const resultSize = this.estimateResultSize(result);
    if (resultSize > this.config.maxResultSize) {
      logDebug(
        `tool-result-cache: skipping cache for ${toolName} (result too large: ${resultSize} bytes)`,
      );
      return;
    }

    // Evict oldest if at capacity
    if (this.results.size >= this.config.maxResults) {
      const oldestKey = this.results.keys().next().value;
      if (oldestKey) {
        this.results.delete(oldestKey);
      }
    }

    const key = this.getCacheKey(toolName, params);
    this.results.set(key, {
      toolName: toolName.toLowerCase(),
      paramsHash: this.hashParams(params),
      result,
      timestamp: Date.now(),
      fileMtime,
      turnIndex: this.currentTurnIndex,
      params,
    });

    logDebug(`tool-result-cache: cached result for ${toolName} at turn ${this.currentTurnIndex}`);
  }

  /**
   * Estimate the size of a result in bytes.
   */
  private estimateResultSize(result: AgentToolResult<unknown>): number {
    try {
      return JSON.stringify(result).length;
    } catch {
      return Infinity;
    }
  }

  /**
   * Invalidate cache entries for a specific file path.
   * Called when write/edit modifies a file.
   */
  invalidatePath(filePath: string): void {
    const normalizedPath = filePath;
    for (const [key, cached] of this.results) {
      if (cached.toolName === "read") {
        const pathParam =
          (cached.params as { path?: string; file_path?: string })?.path ??
          (cached.params as { path?: string; file_path?: string })?.file_path;
        if (pathParam === normalizedPath) {
          this.results.delete(key);
          logDebug(`tool-result-cache: invalidated cache for ${pathParam}`);
        }
      }
    }
  }

  /**
   * Increment turn index (called at start of each LLM turn).
   */
  incrementTurn(): void {
    this.currentTurnIndex++;
  }

  /**
   * Get current turn index.
   */
  getTurnIndex(): number {
    return this.currentTurnIndex;
  }

  /**
   * Clear all cached results.
   */
  clear(): void {
    this.results.clear();
    logDebug("tool-result-cache: cleared all cached results");
  }

  /**
   * Get cache statistics.
   */
  getStats(): { size: number; maxSize: number; turnIndex: number } {
    return {
      size: this.results.size,
      maxSize: this.config.maxResults,
      turnIndex: this.currentTurnIndex,
    };
  }
}

/**
 * Global registry of session-scoped caches.
 * Keyed by sessionKey to ensure isolation between sessions.
 */
const sessionCaches = new Map<string, ToolResultCache>();

/**
 * Get or create a cache for a session.
 */
export function getToolResultCache(
  sessionKey: string | undefined,
  config?: ToolResultCacheConfig,
): ToolResultCache {
  if (!sessionKey) {
    // Return a non-caching instance for sessions without a key
    return new ToolResultCache({ enabled: false });
  }

  let cache = sessionCaches.get(sessionKey);
  if (!cache) {
    cache = new ToolResultCache(config, sessionKey);
    sessionCaches.set(sessionKey, cache);
  }
  return cache;
}

/**
 * Clear cache for a session (called when session ends).
 */
export function clearSessionCache(sessionKey: string): void {
  sessionCaches.delete(sessionKey);
}

/**
 * Get file modification time for caching purposes.
 */
export async function getFileMtime(filePath: string): Promise<number | undefined> {
  try {
    const stats = await fs.stat(filePath);
    return stats.mtimeMs;
  } catch {
    return undefined;
  }
}
