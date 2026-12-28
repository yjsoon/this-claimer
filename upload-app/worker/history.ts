// Append-only change history for receipts, kept in D1 (migrations/). Each
// entry says what changed, when, and who or what changed it. A failed history
// write never fails the change itself: it is logged and the change stands.

export interface HistoryEnv {
  HISTORY: D1Database;
}

// `actor` is who made the change: the Cloudflare Access identity when there is
// one, or a system part such as the Gmail scan. `client` is what they used:
// the X-Actor header the web app and Amp send, else the User-Agent.
export interface Actor {
  actor: string;
  client: string;
}

export interface HistoryEntry {
  id: number;
  receiptKey: string;
  at: string;
  action: string;
  actor: string;
  client: string;
  details: Record<string, unknown>;
}

export const AI_READER: Actor = { actor: 'AI reader', client: 'worker' };

function clip(value: string | null | undefined, max: number): string {
  return (value || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

export function requestActor(request: Request, accessIdentity?: string): Actor {
  // Access adds the signed-in email at the edge even when the Worker does not
  // verify the JWT itself; a verified identity wins.
  const actor = clip(accessIdentity || request.headers.get('Cf-Access-Authenticated-User-Email'), 120);
  const client = clip(request.headers.get('X-Actor'), 80)
    || clip(request.headers.get('User-Agent'), 80)
    || 'unknown client';
  return { actor: actor || 'password holder', client };
}

export async function recordChange(
  env: HistoryEnv,
  receiptKey: string,
  action: string,
  by: Actor,
  details: Record<string, unknown> = {},
): Promise<void> {
  try {
    await env.HISTORY.prepare(
      'INSERT INTO receipt_history (receipt_key, at, action, actor, client, details) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind(receiptKey, new Date().toISOString(), action, by.actor, by.client, JSON.stringify(details)).run();
  } catch (error) {
    console.error(`history write failed for ${action} ${receiptKey}:`, error instanceof Error ? error.message : error);
  }
}

// Field-level before/after for a metadata rewrite; empty when nothing changed.
export function metadataChanges(
  before: Record<string, string>,
  after: Record<string, string>,
): Record<string, [string | null, string | null]> {
  const changes: Record<string, [string | null, string | null]> = {};
  for (const field of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (before[field] !== after[field]) changes[field] = [before[field] ?? null, after[field] ?? null];
  }
  return changes;
}

const MAX_LIMIT = 500;

export async function readHistory(
  env: HistoryEnv,
  query: { receiptKey?: string; since?: string; actions?: string[]; limit?: number },
): Promise<HistoryEntry[]> {
  const where: string[] = [];
  const binds: unknown[] = [];
  if (query.receiptKey) { where.push('receipt_key = ?'); binds.push(query.receiptKey); }
  if (query.since) { where.push('at >= ?'); binds.push(query.since); }
  if (query.actions?.length) {
    where.push(`action IN (${query.actions.map(() => '?').join(', ')})`);
    binds.push(...query.actions);
  }
  const limit = Math.min(Math.max(query.limit || 100, 1), MAX_LIMIT);
  const { results } = await env.HISTORY.prepare(
    `SELECT id, receipt_key, at, action, actor, client, details FROM receipt_history
     ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY at DESC, id DESC LIMIT ${limit}`
  ).bind(...binds).all<Record<string, string | number>>();
  return results.map((row) => ({
    id: Number(row.id),
    receiptKey: String(row.receipt_key),
    at: String(row.at),
    action: String(row.action),
    actor: String(row.actor),
    client: String(row.client),
    details: JSON.parse(String(row.details || '{}')),
  }));
}
