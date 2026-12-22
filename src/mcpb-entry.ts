#!/usr/bin/env node
import { canonicalPath } from './graph/paths.js';

// This is the entry point when running as an MCPB bundle in Claude Desktop
// It reads config from environment variables set by Claude Desktop

import { resolve } from 'path';
import { parseProject } from './parser/index.js';
import { buildGraph } from './graph/index.js';
import { countGraphSymbols } from './graph/counts.js';
import { startMcpServer } from './mcp/server.js';
import { createEmptyState } from './mcp/state.js';
import { projectStamp } from './parser/inputs.js';
import { watchGraph } from './mcp/live-graph.js';

async function main() {
  const state = createEmptyState();

  // Read user config from environment variables
  // Claude Desktop passes user_config values as MCPB_CONFIG_<FIELD_NAME_UPPERCASED>
  const projectPath = process.env.MCPB_CONFIG_PROJECT_PATH || process.env.DEPWIRE_PROJECT_PATH || '';

  if (projectPath) {
    try {
      const projectRoot = resolve(projectPath);
      
      // Log to stderr only (NEVER stdout - it corrupts MCP protocol)
      console.error(`[MCPB] Parsing project: ${projectRoot}`);
      
      // Parse all TypeScript files
      const stamp = projectStamp(projectRoot);
      const parsedFiles = await parseProject(projectRoot);
      console.error(`[MCPB] Parsed ${parsedFiles.length} files`);
      if (parsedFiles.errorFiles.length > 0) {
        console.error(`[MCPB] ${parsedFiles.errorFiles.length} files failed`);
      }
      
      // Build the graph
      const graph = buildGraph(parsedFiles, projectRoot);
      console.error(`[MCPB] Built graph: ${countGraphSymbols(graph)} symbols, ${graph.size} edges`);
      
      // Set initial state
      state.graph = graph;
      state.projectRoot = projectRoot;
      state.projectName = canonicalPath(projectRoot).split('/').pop() || 'project';

      // Start file watcher
      console.error("[MCPB] Starting file watcher...");
      watchGraph(state, projectRoot, stamp);
    } catch (error) {
      console.error(`[MCPB] Failed to parse project: ${error}`);
      console.error("[MCPB] Starting without a project loaded. Use connect_repo to connect.");
    }
  }
  
  // Start MCP server (communicates via stdin/stdout)
  await startMcpServer(state);
}

main().catch(err => {
  console.error('[MCPB] Fatal error:', err);
  process.exit(1);
});
