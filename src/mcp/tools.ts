import fs from 'fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { PRContextService, Page } from './context.service.js';
import { Logger } from '../utils/logger.js';
import { SecretScanner } from '../core/privacy/secret.scanner.js';
import { BitbucketCollector } from '../core/bitbucket/bitbucket.collector.js';
import { ConfigManager } from '../config/config.manager.js';
import { RESULT, ToolResult, errorKind, registerBatonTools } from './baton.js';

const { version } = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf-8'));

export const INSTRUCTIONS = `mcp-pr-companion provides sanitized Bitbucket PR context.
1. Start with get_pr_context_pack(pr_url). PR-specific reads check the latest commits, state, and draft flag by default (FRESHNESS_TTL_SECONDS=0); changed or missing revisions sync before data is returned. refresh=true forces a full sync. The pack includes live approvals, build status and open review threads.
2. Use search_pr_files(pr_url, filters) to find file ids; read one with get_pr_file_context or get_pr_file_changes. Long text is paged by offset.
3. Use get_pr_comments(pr_url) for comment previews and resolved threads; use get_pr_comment(pr_url, comment_id, offset, max_chars, snapshot_id) to read the full sanitized text of a long comment in pages. Pass the returned snapshot_id with each next_offset; if the snapshot changes, restart at offset=0.
Re-review: open only ids in the pack's "Changed since last sync" section.
No PR URL? list_my_open_prs finds the account's open PRs; list_synced_prs lists encrypted local PRs by status. sync_my_open_prs syncs open PRs; show its prs as a table.
config_status reports offline where the Bitbucket settings come from (names only).
The cache is encrypted. Never read ai-context/ files directly. "No access: …" means the access check failed.
Paths and text are sanitized; filter on paths returned by search_pr_files. Tools never write to Bitbucket.`;

const prUrl = z.string().min(1).describe('Full Bitbucket Cloud PR URL: https://bitbucket.org/{workspace}/{repo}/pull-requests/{id}');
const fileId = z.union([z.string(), z.number().int().nonnegative()]).describe('File id from the context pack or search_pr_files, e.g. "file_0001" (a number such as 1 also works).');
const offset = z.number().int().min(0).default(0).describe('Character offset to start from. Use next_offset from the previous page.');
const maxChars = z.number().int().min(500).max(100_000).default(16_000).describe('Maximum characters to return in this page.');

// Reads the local revision after a live metadata check; a changed or missing revision can sync/write local cache.
const LOCAL_READ = { readOnlyHint: true, openWorldHint: true } as const;
const LOCAL_FRESHNESS_WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

/**
 * Wraps every tool body: errors become isError results prefixed "Error:"; logs carry the tool name and error type only.
 * Every result also carries the batonworks envelope (`structuredContent`, see baton.ts); the text is unchanged.
 */
async function run(tool: string, body: () => Promise<string> | string): Promise<ToolResult> {
  try {
    return { content: [{ type: 'text', text: await body() }], structuredContent: { schema: RESULT, status: 'ok' } };
  } catch (err) {
    Logger.warn(`tool_failed tool=${tool} type=${err instanceof Error ? err.name : typeof err}`);
    const message = SecretScanner.scanAndRedact(err instanceof Error ? err.message : String(err));
    const error = { kind: errorKind(message), message: `Error: ${message}`.slice(0, 2000) };
    return { isError: true, content: [{ type: 'text', text: `Error: ${message}` }], structuredContent: { schema: RESULT, status: 'error', error } };
  }
}

const json = (value: unknown) => JSON.stringify(value);
const withHint = (p: Page) => (p.next_offset === null ? p.text : `${p.text}\n\n… ${p.total_chars} chars in total; continue with offset ${p.next_offset}.`);

export function createServer(): McpServer {
  const server = new McpServer({ name: 'mcp-pr-companion', version }, { instructions: INSTRUCTIONS });

  server.registerTool(
    'get_pr_context_pack',
    {
      title: 'PR context pack',
      description:
        'START HERE. Returns sanitized PR context, a Read Strategy, and live approvals, build status and open review threads. Checks commits/state/draft on every call by default (FRESHNESS_TTL_SECONDS=0); syncs when missing, changed, or status-folder migration is pending. Cached revisions remain available with a freshness warning when Bitbucket is temporarily unreachable.',
      inputSchema: {
        pr_url: prUrl,
        refresh: z.boolean().default(false).describe('Force a full re-sync even if the cached revision looks current or was checked within the freshness TTL.'),
        include_file_table: z.boolean().default(false).describe('Append the table of every changed file (larger output).')
      },
      // Writes only the local ai-context cache; reads Bitbucket.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    },
    ({ pr_url, refresh, include_file_table }) => run('get_pr_context_pack', () => PRContextService.getContextPack(pr_url, refresh, include_file_table))
  );

  server.registerTool(
    'search_pr_files',
    {
      title: 'Search PR files',
      description: 'Checks PR freshness and syncs a missing or changed revision before listing changed files, filtered by path substring, language, status, change_kind or risk_tag. Returns JSON {total, files, warning?}.',
      inputSchema: {
        pr_url: prUrl,
        path: z.string().optional().describe('Case-insensitive substring of the sanitized path.'),
        language: z.string().optional().describe('e.g. typescript, csharp, sql.'),
        status: z.enum(['added', 'modified', 'deleted', 'renamed']).optional(),
        change_kind: z.string().optional().describe('e.g. functional_logic, comment_only, configuration, test_only.'),
        risk_tag: z.string().optional().describe('e.g. public_api, auth_security, database_schema, secret_config.'),
        limit: z.number().int().min(1).max(200).default(50)
      },
      annotations: LOCAL_FRESHNESS_WRITE
    },
    ({ pr_url, ...filters }) => run('search_pr_files', async () => json(await PRContextService.searchPRFiles(pr_url, filters)))
  );

  server.registerTool(
    'get_pr_file_context',
    {
      title: 'PR file context',
      description: 'Checks PR freshness and syncs a missing or changed revision before returning one changed file: path, status, change kind, risk tags and sanitized diff. Paged by offset/max_chars.',
      inputSchema: { pr_url: prUrl, file_id: fileId, offset, max_chars: maxChars },
      annotations: LOCAL_FRESHNESS_WRITE
    },
    ({ pr_url, file_id, offset, max_chars }) =>
      run('get_pr_file_context', async () => withHint(await PRContextService.getFileContext(pr_url, file_id, offset, max_chars)))
  );

  server.registerTool(
    'get_pr_file_changes',
    {
      title: 'PR file changes (JSON)',
      description:
        'Checks PR freshness and syncs a missing or changed revision before returning JSON for one changed file: classification with evidence, risk level/tags/evidence, up to 50 symbols (symbols_total when capped), and optionally a page of the sanitized patch ({text, total_chars, next_offset}).',
      inputSchema: {
        pr_url: prUrl,
        file_id: fileId,
        include_patch: z.boolean().default(true),
        offset,
        max_chars: maxChars
      },
      annotations: LOCAL_FRESHNESS_WRITE
    },
    ({ pr_url, file_id, include_patch, offset, max_chars }) =>
      run('get_pr_file_changes', async () => json(await PRContextService.getFileChange(pr_url, file_id, include_patch, offset, max_chars)))
  );

  server.registerTool(
    'get_pr_comments',
    {
      title: 'PR comments',
      description:
        'Checks PR freshness, then reads sanitized comments from the latest complete encrypted review snapshot: general and inline (with file_id/path/line when available), resolved flag, bounded text preview, and author_kind (app or person). Paged by offset/limit. If the first refresh was incomplete and no complete snapshot exists, returns complete=false, no rows, and the sanitized warning. Use get_pr_comment for full long comment text.',
      inputSchema: {
        pr_url: prUrl,
        include_resolved: z.boolean().default(true).describe('false = only unresolved threads.'),
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(200).default(50)
      },
      annotations: LOCAL_FRESHNESS_WRITE
    },
    ({ pr_url, ...opts }) => run('get_pr_comments', async () => json(await PRContextService.getComments(pr_url, opts)))
  );

  server.registerTool(
    'get_pr_comment',
    {
      title: 'PR comment text page',
      description: 'Checks PR freshness and reads one comment from the latest complete encrypted review snapshot. Returns sanitized comment metadata and one bounded page of its full text; continue using next_offset and the returned snapshot_id. If the snapshot changes, restart at offset=0.',
      inputSchema: {
        pr_url: prUrl,
        comment_id: z.number().int().nonnegative().describe('Numeric comment id returned by get_pr_comments.'),
        snapshot_id: z.string().min(1).optional().describe('Snapshot id returned by the first page or get_pr_comments. Required when offset > 0; restart at offset=0 if the snapshot changes.'),
        offset,
        max_chars: maxChars
      },
      annotations: LOCAL_FRESHNESS_WRITE
    },
    ({ pr_url, comment_id, offset, max_chars, snapshot_id }) =>
      run('get_pr_comment', async () => json(await PRContextService.getComment(pr_url, comment_id, offset, max_chars, snapshot_id)))
  );

  server.registerTool(
    'list_synced_prs',
    {
      title: 'List synced PRs',
      description:
        'Lists locally synced PRs after unlocking each repository with a live Bitbucket check. Optional status filters open, draft, merged or declined PRs. Returns paged JSON {total, prs:[{pr_url, repository, id, title, pr_status, updated_at}], next_offset}.',
      inputSchema: {
        repository: z.string().optional().describe('"workspace/repo"; omit to use BITBUCKET_REPOSITORY.'),
        status: z.enum(['open', 'draft', 'merged', 'declined']).optional(),
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(200).default(50)
      },
      annotations: LOCAL_READ
    },
    ({ repository, status, offset, limit }) => run('list_synced_prs', async () => json(await PRContextService.listSyncedPRs(repository, status, offset, limit)))
  );

  server.registerTool(
    'list_my_open_prs',
    {
      title: 'My open PRs',
      description:
        'Open PRs authored by the configured Bitbucket account, in one repository or every repository listed in BITBUCKET_REPOSITORY. Returns JSON {total, prs:[{pr_url, repository, id, title, is_draft, source_branch, target_branch, updated_on, local}], warnings?}; local is missing | cached | outdated; warnings labels a cut-off fallback listing.',
      inputSchema: {
        repository: z.string().optional().describe('"workspace/repo"; omit to use BITBUCKET_REPOSITORY.')
      },
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    ({ repository }) => run('list_my_open_prs', async () => json(await PRContextService.listMyOpenPRs(repository)))
  );

  server.registerTool(
    'sync_my_open_prs',
    {
      title: 'Sync my open PRs',
      description:
        'Syncs every open PR authored by the configured account in one repository (or every BITBUCKET_REPOSITORY entry) into the encrypted local cache, skipping PRs whose commits, state, draft flag, and storage location match the listing unless force (no per-PR request for those). Returns JSON {total, synced, unchanged, failed, prs:[{pr_url, id, title, status, ticket, overall_risk, files_changed, updated_on, error?}], warnings?}: show it to the user as a table.',
      inputSchema: {
        repository: z.string().optional().describe('"workspace/repo"; omit to use BITBUCKET_REPOSITORY.'),
        force: z.boolean().default(false).describe('Re-sync every PR even if its commits did not move.')
      },
      // Writes only the local ai-context cache; reads Bitbucket.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    },
    ({ repository, force }) => run('sync_my_open_prs', async () => json(await PRContextService.syncMyOpenPRs(repository, force)))
  );

  server.registerTool(
    'check_bitbucket_connection',
    {
      title: 'Check Bitbucket connection',
      description:
        'Health check: verifies that the configured Bitbucket credentials authenticate (and pass ALLOWED_EMAILS) with one read-only request. Returns JSON {connected: true, config_source} (config_source names where credentials, workspace, repository and allowed_emails came from: env, hub, local or unset); failures are errors. Changes nothing.',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    () =>
      run('check_bitbucket_connection', async () => {
        await new BitbucketCollector().checkConnection();
        return json({ connected: true, config_source: ConfigManager.sources() });
      })
  );

  server.registerTool(
    'config_status',
    {
      title: 'Configuration status',
      description:
        'Reports where each required setting group comes from, without any network call. Returns JSON {groups: {bitbucket}}; bitbucket is env, hub, local or unset (unset when the email, API token or workspace is missing; otherwise the source of the API token). Names only, never values. Changes nothing.',
      inputSchema: {},
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false }
    },
    () => run('config_status', () => json({ groups: ConfigManager.requirementSources() }))
  );

  server.registerTool(
    'get_pr_sync_status',
    {
      title: 'PR sync status',
      description: 'Checks the PR head and returns whether its revision is synced, revision ID, PR status, sync time, source/target commits and stats. Syncs a missing or changed revision before returning.',
      inputSchema: { pr_url: prUrl },
      annotations: LOCAL_FRESHNESS_WRITE
    },
    ({ pr_url }) => run('get_pr_sync_status', async () => json(await PRContextService.getSyncStatus(pr_url)))
  );

  registerBatonTools(server);
  return server;
}
