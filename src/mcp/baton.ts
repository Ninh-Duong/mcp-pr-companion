/**
 * The Batonworks Child Protocol v1 (batonworks docs/child-protocol.md): the result envelope and the three tools only
 * the Hub calls. `baton_describe` returns the manifest (what each tool means), `baton_health` the settings and
 * connection report, `baton_fetch` the next page of a cut result. These tools return no PR data; when a tool is added,
 * renamed or changes kind or access, update TOOLS in the same change (batonworks checks it with scripts/check_child.py).
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { BitbucketCollector } from '../core/bitbucket/bitbucket.collector.js';
import { ConfigManager } from '../config/config.manager.js';

export const RESULT = 'batonworks.result/v1';

/** What each domain tool means to the Hub: kind, access, capability, entities, scope, evidence, freshness and writes. */
export const TOOLS: Record<string, Record<string, unknown>> = {
  "get_pr_context_pack": {
    "kind": "read",
    "access": "read",
    "capability": "pr.context",
    "writes": "local_cache",
    "evidence": [
      "pr"
    ],
    "entities": {
      "pr_url": "pr_url"
    },
    "scope": {
      "bind": [
        "pr_url"
      ]
    }
  },
  "search_pr_files": {
    "kind": "search",
    "access": "read",
    "capability": "pr.search_files",
    "writes": "local_cache",
    "evidence": [
      "file"
    ],
    "entities": {
      "pr_url": "pr_url"
    },
    "scope": {
      "bind": [
        "pr_url"
      ]
    }
  },
  "get_pr_file_context": {
    "kind": "read",
    "access": "read",
    "capability": "pr.file_context",
    "writes": "local_cache",
    "evidence": [
      "file"
    ],
    "entities": {
      "pr_url": "pr_url",
      "file_id": "file_id"
    },
    "scope": {
      "bind": [
        "pr_url"
      ]
    }
  },
  "get_pr_file_changes": {
    "kind": "read",
    "access": "read",
    "capability": "pr.file_changes",
    "writes": "local_cache",
    "evidence": [
      "file"
    ],
    "entities": {
      "pr_url": "pr_url",
      "file_id": "file_id"
    },
    "scope": {
      "bind": [
        "pr_url"
      ]
    }
  },
  "get_pr_sync_status": {
    "kind": "read",
    "access": "read",
    "capability": "pr.sync_status",
    "freshness": true,
    "entities": {
      "pr_url": "pr_url"
    },
    "scope": {
      "bind": [
        "pr_url"
      ]
    }
  },
  "list_synced_prs": {
    "kind": "list",
    "access": "read",
    "capability": "pr.list_synced"
  },
  "check_bitbucket_connection": {
    "kind": "check",
    "access": "read",
    "capability": "pr.check"
  },
  "get_pr_comments": {
    "kind": "read",
    "access": "read",
    "capability": "pr.comments",
    "writes": "local_cache",
    "evidence": [
      "pr"
    ],
    "entities": {
      "pr_url": "pr_url"
    },
    "scope": {
      "bind": [
        "pr_url"
      ]
    }
  },
  "get_pr_comment": {
    "kind": "read",
    "access": "read",
    "capability": "pr.comment",
    "writes": "local_cache",
    "evidence": [
      "pr"
    ],
    "entities": {
      "pr_url": "pr_url"
    },
    "scope": {
      "bind": [
        "pr_url"
      ]
    }
  },
  "list_my_open_prs": {
    "kind": "list",
    "access": "read",
    "capability": "pr.list_open"
  },
  "sync_my_open_prs": {
    "kind": "cache_sync",
    "access": "sync",
    "capability": "pr.sync_open",
    "writes": "local_files"
  }
};

const ERROR_KINDS: Array<[RegExp, string]> = [
  [/^No access|401|403|ALLOWED_EMAILS/i, 'no_access'],
  [/not configured|is not set|missing (?:credentials|BITBUCKET)/i, 'not_configured'],
  [/not found|not synced|no synced/i, 'not_found'],
  [/^Invalid|must be|expected/i, 'invalid_input'],
];

/** The envelope's `error.kind` for an error message; `upstream` when none fits. */
export const errorKind = (message: string): string => ERROR_KINDS.find(([pattern]) => pattern.test(message))?.[1] ?? 'upstream';

export type ToolResult = { content: { type: 'text'; text: string }[]; structuredContent: Record<string, unknown>; isError?: boolean };

/** A result whose structuredContent is `data`, with the same JSON as its one text block. */
export const structured = (data: Record<string, unknown>, isError = false): ToolResult =>
  ({ content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, isError });

export function manifest(): Record<string, unknown> {
  return { schema: 'batonworks.describe/v1', protocol: '1.1', domain: 'pull_requests', tools: TOOLS };
}

export async function health(check: 'config' | 'connection'): Promise<Record<string, unknown>> {
  const source = ConfigManager.requirementSources().bitbucket;
  let upstream = 'skipped';
  if (check === 'connection' && source !== 'unset') {
    try {
      await new BitbucketCollector().checkConnection();
      upstream = 'ok';
    } catch (err) {
      upstream = errorKind(err instanceof Error ? err.message : String(err)) === 'no_access' ? 'no_access' : 'unreachable';
    }
  }
  const status = source === 'unset' ? 'not_configured' : upstream === 'ok' || upstream === 'skipped' ? 'ok' : 'unreachable';
  return { schema: 'batonworks.health/v1', status, groups: { bitbucket: source }, upstream };
}

export function registerBatonTools(server: McpServer): void {
  const local = { readOnlyHint: true, idempotentHint: true, openWorldHint: false } as const;
  server.registerTool('baton_describe', {
    title: 'Describe for batonworks',
    description: 'For batonworks only: the manifest that says what each tool of this server means (batonworks.describe/v1).',
    inputSchema: {},
    annotations: local,
  }, () => structured(manifest()));

  server.registerTool('baton_health', {
    title: 'Health for batonworks',
    description: 'For batonworks only: where the Bitbucket settings come from (env, hub, local, unset) and, with check=connection, whether Bitbucket accepts them. Names only, never values.',
    inputSchema: { check: z.enum(['config', 'connection']).describe('config: setting sources only, no network call; connection: also one read-only Bitbucket request.') },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ check }) => structured(await health(check)));

  server.registerTool('baton_fetch', {
    title: 'Fetch a page for batonworks',
    description: 'For batonworks only: the next page of a cut result. This server pages with offset instead, so every ref is not_found.',
    inputSchema: {
      ref: z.string().min(1).describe('The page.ref of a cut result.'),
      cursor: z.string().optional().describe('The page.next_cursor of that result.'),
    },
    annotations: local,
  }, ({ ref }) => structured({ schema: RESULT, status: 'error', error: { kind: 'not_found', message: `No result page '${ref.slice(0, 64)}'` } }, true));
}
