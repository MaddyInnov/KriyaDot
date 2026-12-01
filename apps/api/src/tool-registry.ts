// SPDX-License-Identifier: Apache-2.0
// Tool registry assembly: built-in tools plus MCP tools from every configured
// server, as a Map<string, ToolDefinition> (what AgentRuntime expects).
// MCPClient.listTools() already returns fully-wired ToolDefinitions named
// `mcp:<server>:<tool>` (server = the config key in mcp.json, e.g. "fetch");
// they are registered verbatim. A failing MCP connection is
// logged and skipped — the bot keeps working with the remaining tools.

import path from 'node:path';
import {
  BotMemoryStore,
  FileCheckpointStore,
  LspManager,
  MCPClient,
  McpOAuthClient,
  McpOAuthRequiredError,
  SkillLoader,
  UserSkillStore,
  createBuiltInTools,
  createBuildRepairTools,
  createCodingTools,
  createProcessTools,
  createTaskTools,
  createGitTools,
  createMemoryTools,
  createSkillAuthoringTools,
  createSkillTools,
  createVerifyTools,
  filterToolsByRequiredEnv,
  makeWorkspaceResolver,
} from '@mvp/agent-runtime';
import type { BotConfig, SchemaDriftApprovalBroker, SyncEmbedder, ToolDefinition } from '@mvp/agent-runtime';
import type { McpServerConfig } from './seed.js';
import {
  createMcpOAuthTokenStore,
  peekMcpOAuthClientInfo,
} from './mcp-oauth.js';

export interface McpConnection {
  server: string;
  tools: string[];
  ok: boolean;
  error?: string;
}

export interface BuiltRegistry {
  registry: Map<string, ToolDefinition>;
  connections: McpConnection[];
  /**
   * Live MCP clients by server name (the mcp.json config key), populated by
   * connectMcp(). Consumed by the MCP Apps routes (resources/read, bridge
   * tools/call) — clients appear here only after a successful connect.
   */
  mcpClientsByServer: Map<string, MCPClient>;
  /**
   * User skill lifecycle store (OpenMausBot parity P1 #20): authoring,
   * learning proposals, review, and the disabled-by-default gate. Shared
   * with the API skill routes and the runtime usability gate.
   */
  userSkillStore: UserSkillStore;
  /**
   * H5 file-checkpoint store (<dataDir>/file-checkpoints.db): pre-write
   * snapshots for the built-in file tools, shared with the
   * /api/file-checkpoints routes for list + rollback.
   */
  fileCheckpointStore: FileCheckpointStore;
  /**
   * Connect to configured MCP servers and register their tools.
   * Deferred until after the HTTP server is listening so a slow/failing
   * MCP server (e.g. npx registry timeouts) never delays boot. Mutates the
   * shared `connections` array and `registry` map in place.
   */
  connectMcp: () => Promise<void>;
  close: () => Promise<void>;
}

export async function buildToolRegistry(opts: {
  workspaceDir: string;
  /** Directory for the TOFU schema-pin database (mcp-pins.db). */
  dataDir: string;
  /** Seed skills dir (for the read_skill tool's SkillLoader). */
  skillsDir: string;
  mcpServers: Record<string, McpServerConfig>;
  /** Broker used to request human approval when an MCP tool's schema drifts. */
  approvalBroker?: SchemaDriftApprovalBroker;
  /**
   * Optional bot lookup for per-bot workspaces (Octop-style isolation).
   * When provided, file/shell/git tools resolve the calling bot's workspace
   * per tool-call; bots without a workspace use `workspaceDir`.
   */
  getBotConfig?: (botId: string) => BotConfig | undefined;
  /**
   * Embedder for the semantic code-search tool (#60). The host passes
   * the platform embedder (selectDefaultEmbedder — neural when a local
   * endpoint is reachable, trigram otherwise). Absent → the tool keeps
   * its built-in trigram default.
   */
  embedder?: SyncEmbedder;
}): Promise<BuiltRegistry> {
  const registry = new Map<string, ToolDefinition>();
  // Per-bot workspace resolver: falls back to the global workspaceDir when
  // no bot lookup is wired or the bot has no workspace configured.
  const resolveWorkspace = opts.getBotConfig
    ? makeWorkspaceResolver({
        getBotWorkspace: (botId) => opts.getBotConfig!(botId)?.workspace,
        globalWorkspaceDir: opts.workspaceDir,
        dataDir: opts.dataDir,
      })
    : opts.workspaceDir;
  // CA-9: ONE LspManager shared by the coding tools and write_file so
  // post-edit formatting + diagnostics come from the same server fleet.
  const sharedLspManager = new LspManager();
  // H5: ONE checkpoint store for every built-in file-mutation seam
  // (write_file + edit/patch/notebook_edit). It lives in the data dir,
  // outside every workspace the agent can reach.
  const fileCheckpointStore = new FileCheckpointStore(opts.dataDir);
  for (const tool of createBuiltInTools({ workspaceDir: resolveWorkspace, lspManager: sharedLspManager, checkpoints: fileCheckpointStore })) {
    registry.set(tool.name, tool);
  }
  // Phase 2: coding tools (patch/edit/glob/grep/LSP), per-bot memory tools,
  // and read_skill (progressive skill disclosure). All are ordinary registry
  // tools, so deny-by-default governance applies to each of them.
  for (const tool of createCodingTools({ workspaceDir: resolveWorkspace, embedder: opts.embedder, lspManager: sharedLspManager, checkpoints: fileCheckpointStore })) {
    registry.set(tool.name, tool);
  }
  // Wave-3 closure (CA-13 / ADD-6 / CA-12): background shell processes with
  // a streaming monitor, the native build-and-repair loop, and model-owned
  // per-session task lists. Same workspace resolver and deny-by-default
  // governance as the coding tools; the process registry is the shared
  // default (the host disposes it on shutdown — see index.ts).
  for (const tool of createProcessTools({ workspaceDir: resolveWorkspace })) {
    registry.set(tool.name, tool);
  }
  for (const tool of createBuildRepairTools({ workspaceDir: resolveWorkspace })) {
    registry.set(tool.name, tool);
  }
  for (const tool of createTaskTools()) {
    registry.set(tool.name, tool);
  }
  // PR integration: git tools (status/diff auto-allowed; commit/branch/push
  // require approval via the default deny-by-default policy).
  for (const tool of createGitTools({ workspaceDir: resolveWorkspace })) {
    registry.set(tool.name, tool);
  }
  // Atomic parity: verify-before-commit tools. verify_changes runs the
  // project's own test/lint/build checks; diff_review summarizes the
  // session's changes. The host (index.ts) may add a session tracker later
  // for non-git workspaces — git-based diff works without one.
  for (const tool of createVerifyTools({ workspaceDir: resolveWorkspace })) {
    registry.set(tool.name, tool);
  }
  for (const tool of createMemoryTools({ store: new BotMemoryStore(opts.dataDir) })) {
    registry.set(tool.name, tool);
  }
  // OpenMausBot parity P1 #20: user skill lifecycle. The store owns status,
  // scope, and draft proposals; skill files land in <dataDir>/skills (an
  // additionalDir below). The usability gate keeps disabled/out-of-scope
  // skills out of every bot's prompt and read_skill — seed and imported
  // skills are unaffected.
  const userSkillStore = new UserSkillStore(opts.dataDir, path.join(opts.dataDir, 'skills'), {
    seedSkillsDir: opts.skillsDir,
  });
  const skillUsabilityGate = (name: string, botId?: string): boolean =>
    userSkillStore.isUserSkill(name) ? userSkillStore.isUsable(name, botId) : true;
  for (const tool of createSkillAuthoringTools({
    store: userSkillStore,
    approval: opts.approvalBroker
      ? {
          requestApproval: (toolName, args, ctx) => opts.approvalBroker!.requestApproval(toolName, args, ctx),
        }
      : undefined,
  })) {
    registry.set(tool.name, tool);
  }
  for (const tool of createSkillTools(
    new SkillLoader(opts.skillsDir, {
      pinDbPath: path.join(opts.dataDir, 'skill-pins.db'),
      approvalBroker: opts.approvalBroker,
      // User-imported skills (e.g. from Claude Code) land here; the primary
      // seed dir wins on name collisions.
      additionalDirs: [path.join(opts.dataDir, 'skills')],
      usabilityGate: skillUsabilityGate,
    }),
  )) {
    registry.set(tool.name, tool);
  }

  const connections: McpConnection[] = [];
  const clients: MCPClient[] = [];
  const mcpClientsByServer = new Map<string, MCPClient>();

  async function connectMcp(): Promise<void> {
  for (const [serverName, serverConfig] of Object.entries(opts.mcpServers)) {
    // serverName becomes the `<server>` segment of `mcp:<server>:<tool>` so
    // governance policy can allowlist per server (mcpServerAllowRule).
    // TOFU schema pinning is enabled (mcp-pins.db): tool schemas are pinned
    // at first connect and any drift requires fresh human approval via the
    // governance broker (fail closed). Drift at boot is awaited with the
    // broker's default timeout — a rare, bounded delay; the tool stays
    // blocked on timeout/deny.
    const client = new MCPClient({
      serverName,
      pinDbPath: path.join(opts.dataDir, 'mcp-pins.db'),
      approvalBroker: opts.approvalBroker,
      // MCP completion: servers may elicit mid-call input; route it to
      // the calling turn's widget host (declines when no UI is attached).
      elicitation: 'widget',
    });
    try {
      if ('url' in serverConfig && serverConfig.url) {
        // OAuth-protected MCP server: mint a bearer token from the encrypted
        // store (refreshing when needed). Missing/expired tokens fail with a
        // clear "OAuth required" error pointing at the connect URL.
        let authToken: string | undefined;
        if (serverConfig.oauth === true) {
          const oauthStore = createMcpOAuthTokenStore(opts.dataDir);
          const oauthClient = new McpOAuthClient({
            serverId: serverName,
            serverUrl: serverConfig.url,
            store: oauthStore,
            // #50: CIMD client id (https metadata URL) when the server
            // config carries one.
            cimdClientId: serverConfig.cimdClientId,
            resolveClient: async (sid, metadata) => {
              const peeked = peekMcpOAuthClientInfo(opts.dataDir, sid);
              if (peeked) return peeked;
              // No client known and no request context for dynamic
              // registration here — the user must run the API connect flow.
              void metadata;
              throw new McpOAuthRequiredError(
                sid,
                `/api/mcp/oauth/start?server=${encodeURIComponent(sid)}`,
              );
            },
          });
          authToken = await oauthClient.getValidAccessToken();
        }
        await client.connectHttp(serverConfig.url, authToken ? { authToken } : undefined);
      } else if ('command' in serverConfig) {
        await client.connectStdio(serverConfig);
      } else {
        throw new Error('MCP server config needs either "url" or "command"');
      }
      clients.push(client);
      mcpClientsByServer.set(serverName, client);
      const registered: string[] = [];
      for (const tool of await client.listTools()) {
        if (registry.has(tool.name)) {
          console.warn(
            `[tools] MCP tool name collision for "${tool.name}" from server "${serverName}" — skipping`,
          );
          continue;
        }
        registry.set(tool.name, tool);
        registered.push(tool.name);
      }
      connections.push({ server: serverName, tools: registered, ok: true });
      console.log(`[tools] MCP server "${serverName}" connected: ${registered.length} tool(s)`);
    } catch (err) {
      // Contract: connection failure → log + continue, bot still works.
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[tools] MCP server "${serverName}" failed to connect: ${message} — continuing without it`);
      connections.push({ server: serverName, tools: [], ok: false, error: message });
      try {
        await client.close();
      } catch {
        // ignore close errors on a failed client
      }
    }
  }
  }

  // Environment-gated tools (#123): a built-in whose declared
  // requiredEnv is unmet in this process is removed from the registry
  // (it could only fail at call time); every skip is logged with its
  // reason — never silent. MCP tools join later via connectMcp() and
  // are governed by their server configs instead.
  {
    const { skipped } = filterToolsByRequiredEnv([...registry.values()], process.env);
    for (const s of skipped) {
      registry.delete(s.name);
      console.warn(`[tools] ${s.reason}`);
    }
  }

  return {
    registry,
    connections,
    mcpClientsByServer,
    userSkillStore,
    fileCheckpointStore,
    connectMcp,
    close: async () => {
      await Promise.allSettled(clients.map((c) => c.close()));
      try {
        userSkillStore.close();
      } catch {
        // ignore
      }
      try {
        fileCheckpointStore.close();
      } catch {
        // ignore
      }
    },
  };
}
