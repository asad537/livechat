// ─── Visitor module (Zendesk-style profile / CRM) ────────────
// GET    /api/visitors/:id                → full profile + session path + stats
// PATCH  /api/visitors/:id                → edit name/email/phone/notes (CRM)
// GET    /api/visitors/:id/conversations  → past chats (agent, rating, preview)
// GET    /api/conversations/:id/transcript is not needed — dashboard reuses
// the normal messages endpoint for the inline transcript viewer.
import { Router } from 'express';
import type { Role, Visitor, VisitorPage } from '@livechat/shared';
import type { AppDeps } from '../../core/deps.js';
import { requireAgent } from '../../core/auth.js';
import { userCanAccessWebsite } from '../../domain/conversations.js';
import { rangeBounds } from '../../core/time.js';
import {
  HttpError,
  accessibleWebsiteRows,
  agent,
  asString,
  h,
  placeholders,
  toVisitor,
  visitorNumberSql,
  type VisitorRow,
} from '../helpers.js';

const MAX_PATH_ENTRIES = 50;

/**
 * Which conversations a user may see in a visitor's history:
 *  • CSR  → only chats they personally handled (own name)
 *  • LEAD → own chats + their own CSRs' chats (not other teams')
 *  • ADMIN/MANAGER → everything (empty clause)
 * Returns an `assigned_user_id` SQL fragment + params.
 */
async function conversationScope(
  deps: AppDeps,
  user: { id: string; role: Role },
): Promise<{ sql: string; params: string[] }> {
  if (user.role === 'CSR') {
    return { sql: ' AND assigned_user_id = ?', params: [user.id] };
  }
  // Team Leads, like admins/managers, may read every past chat.
  return { sql: '', params: [] };
}

async function loadScopedVisitor(
  deps: AppDeps,
  req: { params: Record<string, string | undefined> },
  userId: string,
  role: Role,
  /** Read-only lookups: a Team Lead may view any visitor (they can read any chat). */
  readOnly = false,
): Promise<VisitorRow> {
  const id = req.params.id as string;
  const row = await deps.db.get<VisitorRow>('SELECT * FROM visitors WHERE id = ?', [id]);
  if (!row) throw new HttpError(404, 'Visitor not found');
  if (readOnly && role === 'LEAD') return row;
  if (!(await userCanAccessWebsite(deps, userId, role, row.website_id))) {
    throw new HttpError(403, 'Forbidden');
  }
  return row;
}

export function buildVisitorsRouter(deps: AppDeps): Router {
  const router = Router();
  const auth = requireAgent(deps.db, deps.config, deps.blocklist);

  // GET /api/visitors/history?limit=&offset=&q=&websiteId= — paginated archive.
  // Must be registered before /api/visitors/:id so "history" isn't taken as an id.
  router.get(
    '/api/visitors/history',
    auth,
    h(async (req, res) => {
      const user = agent(req);
      const scoped = (await accessibleWebsiteRows(deps, user)).map((w) => w.id);
      const websiteId = asString(req.query.websiteId);
      let siteIds = scoped;
      if (websiteId) {
        if (!scoped.includes(websiteId)) throw new HttpError(403, 'Forbidden');
        siteIds = [websiteId];
      }
      if (siteIds.length === 0) {
        res.json({ visitors: [], total: 0, limit: 0, offset: 0 });
        return;
      }

      const limit = Math.min(50, Math.max(1, Number(asString(req.query.limit)) || 25));
      const offset = Math.max(0, Number(asString(req.query.offset)) || 0);
      const q = asString(req.query.q)?.trim().slice(0, 100).replace(/[%_\\]/g, ' ') ?? '';

      // Date range — same noon-PKT business day as the dashboard (12:00 PKT →
      // next 12:00 PKT). Filters on last_seen_at, which is also the Date column.
      const { since, until } = rangeBounds(asString(req.query.range) ?? 'all');

      let where = `website_id IN (${placeholders(siteIds.length)})`;
      const params: unknown[] = [...siteIds];
      if (since) {
        where += ' AND last_seen_at >= ?';
        params.push(since);
      }
      if (until) {
        where += ' AND last_seen_at < ?';
        params.push(until);
      }
      if (q) {
        where +=
          ' AND (name LIKE ? OR email LIKE ? OR phone LIKE ? OR ip LIKE ? OR geo_city LIKE ? OR geo_country LIKE ?)';
        const like = `%${q}%`;
        params.push(like, like, like, like, like, like);
      }

      const totalRow = await deps.db.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM visitors WHERE ${where}`,
        params,
      );
      const rows = await deps.db.all<VisitorRow>(
        `SELECT * FROM visitors WHERE ${where} ORDER BY last_seen_at DESC LIMIT ? OFFSET ?`,
        [...params, limit, offset],
      );

      // Chats count only for the returned page — cheap.
      const chatsBy = new Map<string, number>();
      const landingBy = new Map<string, string>();
      if (rows.length > 0) {
        const ids = rows.map((r) => r.id);
        const counts = await deps.db.all<{ visitor_id: string; n: number }>(
          `SELECT visitor_id, COUNT(*) AS n FROM conversations
            WHERE visitor_id IN (${placeholders(rows.length)}) GROUP BY visitor_id`,
          ids,
        );
        for (const c of counts) chatsBy.set(c.visitor_id, Number(c.n));
        // Landing page = the earliest recorded page per visitor (their entry
        // point). One pass over this page of visitors.
        const landings = await deps.db.all<{ visitor_id: string; url: string }>(
          `SELECT vp.visitor_id, vp.url
             FROM visitor_pages vp
             JOIN (SELECT visitor_id, MIN(created_at) AS mn FROM visitor_pages
                    WHERE visitor_id IN (${placeholders(ids.length)}) GROUP BY visitor_id) x
               ON x.visitor_id = vp.visitor_id AND vp.created_at = x.mn`,
          ids,
        );
        for (const l of landings) if (!landingBy.has(l.visitor_id)) landingBy.set(l.visitor_id, l.url);
      }

      res.json({
        visitors: rows.map((r) => ({
          ...toVisitor(r),
          online: deps.presence.isVisitorOnline(r.id),
          chats: chatsBy.get(r.id) ?? 0,
          landingPage: landingBy.get(r.id) ?? null,
        })),
        total: Number(totalRow?.n ?? 0),
        limit,
        offset,
      });
    }),
  );

  // GET /api/visitors/served?limit= — visitors an agent has actually messaged,
  // most-recently-served first. Role-scoped (CSR own, LEAD own CSRs, ADMIN/
  // MANAGER all). Registered before /:id so "served" isn't taken as an id.
  router.get(
    '/api/visitors/served',
    auth,
    h(async (req, res) => {
      const user = agent(req);
      const scoped = (await accessibleWebsiteRows(deps, user)).map((w) => w.id);
      if (scoped.length === 0) {
        res.json({ visitors: [] });
        return;
      }
      const limit = Math.min(50, Math.max(1, Number(asString(req.query.limit)) || 10));
      // "Recently served" is shown to every agent on the websites they can
      // access, regardless of which CSR is handling the chat — so a CSR can see
      // (and, in the drawer, read-only view) a chat another CSR is serving.
      // Website scoping below still applies; only the per-agent filter is
      // dropped here on purpose.
      const cScope = '';

      // "Served" = an agent is CURRENTLY on an open conversation with them —
      // either they've messaged the visitor, or they've claimed the chat via
      // Space-bar (agent-initiated OFFERED with no opener yet). Once the chat
      // closes they drop out — back to "Online now" if they're still browsing,
      // or simply into Chat History if they left. Sort by whichever is more
      // recent: the last agent message, or the assignment/creation timestamp
      // (so a just-claimed chat with no message still floats to the top).
      const rows = await deps.cache.wrap(
        `served:${scoped.slice().sort().join(',')}:${limit}`,
        5000,
        () => deps.db.all<
        VisitorRow & {
          served_at: string;
          n_chats: number;
          conv_id: string;
          conv_status: string;
          conv_assignee: string | null;
          conv_agent: string | null;
        }
      >(
        `SELECT v.*,
                COALESCE(
                  (SELECT MAX(m.created_at) FROM messages m
                     WHERE m.conversation_id = c.id AND m.sender_type = 'AGENT'),
                  c.activated_at, c.created_at) AS served_at,
                c.id AS conv_id, c.status AS conv_status,
                c.assigned_user_id AS conv_assignee, u.name AS conv_agent,
                (SELECT COUNT(*) FROM conversations cc WHERE cc.visitor_id = v.id) AS n_chats
           FROM conversations c
           JOIN visitors v ON v.id = c.visitor_id
           LEFT JOIN users u ON u.id = c.assigned_user_id
          WHERE c.status IN ('WAITING', 'OFFERED', 'ACTIVE')
            AND c.assigned_user_id IS NOT NULL
            AND (c.status IN ('OFFERED', 'ACTIVE')
                 OR EXISTS (SELECT 1 FROM messages m
                              WHERE m.conversation_id = c.id AND m.sender_type = 'AGENT'))
            AND c.website_id IN (${placeholders(scoped.length)})${cScope}
          ORDER BY served_at DESC
          LIMIT ?`,
        [...scoped, limit],
        ),
      );

      res.json({
        visitors: rows.map((r) => ({
          ...toVisitor(r),
          online: deps.presence.isVisitorOnline(r.id),
          // An idle (backgrounded-tab) visitor is still connected but absent from
          // the live stream — send their page so the row doesn't read "Last seen".
          currentPage: deps.presence.getVisitorPage(r.id),
          chats: Number(r.n_chats),
          lastSeenAt: r.served_at, // sort/display by when we last served them
          activeConversation: {
            id: r.conv_id,
            status: r.conv_status as NonNullable<Visitor['activeConversation']>['status'],
            assignedUserId: r.conv_assignee,
            agentName: r.conv_agent,
          },
        })),
      });
    }),
  );

  // GET /api/visitors/search?q= — master search over visitors by name, email,
  // phone or IP across the user's accessible websites (online or not).
  // Registered before /:id so "search" isn't taken as an id.
  router.get(
    '/api/visitors/search',
    auth,
    h(async (req, res) => {
      const user = agent(req);
      const q = (asString(req.query.q) ?? '').trim().replace(/[%_\\]/g, ' ').trim();
      if (q.length < 2) {
        res.json({ visitors: [] });
        return;
      }
      const scoped = (await accessibleWebsiteRows(deps, user)).map((w) => w.id);
      if (scoped.length === 0) {
        res.json({ visitors: [] });
        return;
      }
      const like = `%${q}%`;
      const rows = await deps.db.all<VisitorRow & { n_chats: number }>(
        `SELECT v.*,
                (SELECT COUNT(*) FROM conversations cc WHERE cc.visitor_id = v.id) AS n_chats
           FROM visitors v
          WHERE v.website_id IN (${placeholders(scoped.length)})
            AND (v.name LIKE ? OR v.email LIKE ? OR v.phone LIKE ? OR v.ip LIKE ?
                 OR ${visitorNumberSql('v.id')} LIKE ?)
          ORDER BY v.last_seen_at DESC
          LIMIT 20`,
        [...scoped, like, like, like, like, like],
      );
      res.json({
        visitors: rows.map((r) => ({
          ...toVisitor(r),
          online: deps.presence.isVisitorOnline(r.id),
          chats: Number(r.n_chats),
        })),
      });
    }),
  );

  // GET /api/visitors/:id — profile, session path, stats
  router.get(
    '/api/visitors/:id',
    auth,
    h(async (req, res) => {
      const user = agent(req);
      const row = await loadScopedVisitor(deps, req, user.id, user.role, true);

      // Chat counts follow the same past-chat visibility rules (see below).
      const chatScope = await conversationScope(deps, user);

      const pathRows = await deps.db.all<{ url: string | null; title: string | null; created_at: string }>(
        `SELECT url, title, created_at FROM (
           SELECT url, title, created_at FROM visitor_pages
            WHERE visitor_id = ? ORDER BY created_at DESC, id DESC LIMIT ?
         ) t ORDER BY created_at ASC`,
        [row.id, MAX_PATH_ENTRIES],
      );
      const sessionPath: VisitorPage[] = pathRows.map((p) => ({
        url: p.url,
        title: p.title,
        at: p.created_at,
      }));

      const cs = chatScope.sql; // '' for admin/manager, ' AND assigned_user_id IN (...)' otherwise
      const stats = await deps.db.get<{ chats: number; pages: number; rated: number; avg: number | null }>(
        `SELECT
           (SELECT COUNT(*) FROM conversations WHERE visitor_id = ?${cs}) AS chats,
           (SELECT COUNT(*) FROM visitor_pages WHERE visitor_id = ?) AS pages,
           (SELECT COUNT(*) FROM conversations WHERE visitor_id = ?${cs} AND rating IS NOT NULL) AS rated,
           (SELECT AVG(rating) FROM conversations WHERE visitor_id = ?${cs} AND rating IS NOT NULL) AS avg`,
        [
          row.id,
          ...chatScope.params,
          row.id,
          row.id,
          ...chatScope.params,
          row.id,
          ...chatScope.params,
        ],
      );

      const online = deps.presence.isVisitorOnline(row.id);
      const page = online
        ? (deps.presence.onlineVisitors(row.website_id).find((p) => p.visitorId === row.id)?.page ?? null)
        : null;
      const visitor: Visitor = {
        ...toVisitor(row),
        online,
        currentPage: page,
        chats: Number(stats?.chats ?? 0),
      };
      res.json({
        visitor,
        sessionPath,
        stats: {
          chats: Number(stats?.chats ?? 0),
          pagesAllTime: Number(stats?.pages ?? 0),
          ratedChats: Number(stats?.rated ?? 0),
          avgRating: stats?.avg != null ? Math.round(Number(stats.avg) * 10) / 10 : null,
          firstSeenAt: row.created_at,
        },
      });
    }),
  );

  // PATCH /api/visitors/:id — CRM fields
  router.patch(
    '/api/visitors/:id',
    auth,
    h(async (req, res) => {
      const user = agent(req);
      const row = await loadScopedVisitor(deps, req, user.id, user.role);
      const body = (req.body ?? {}) as Record<string, unknown>;

      const sets: string[] = [];
      const params: unknown[] = [];
      const field = (key: string, column: string, max: number) => {
        if (!(key in body)) return;
        const value = asString(body[key])?.trim().slice(0, max) ?? '';
        sets.push(`${column} = ?`);
        params.push(value || null);
      };
      field('name', 'name', 255);
      field('email', 'email', 255);
      field('phone', 'phone', 64);
      field('notes', 'notes', 4000);
      if (sets.length > 0) {
        params.push(row.id);
        await deps.db.run(`UPDATE visitors SET ${sets.join(', ')} WHERE id = ?`, params);
      }
      const updated = await deps.db.get<VisitorRow>('SELECT * FROM visitors WHERE id = ?', [row.id]);
      if (!updated) throw new HttpError(404, 'Visitor not found');
      res.json({ ...toVisitor(updated), online: deps.presence.isVisitorOnline(row.id) });
    }),
  );

  // GET /api/visitors/:id/conversations — past chats list.
  // Metadata (status, agent name, date, message count) is visible to every
  // signed-in agent so a CSR knows a colleague handled this visitor before.
  // The `preview` field (last message body) is redacted for chats the caller
  // can't manage — the row is still there, just no leaked content. Transcript
  // access is enforced separately by the /messages endpoint.
  router.get(
    '/api/visitors/:id/conversations',
    auth,
    h(async (req, res) => {
      const user = agent(req);
      const row = await loadScopedVisitor(deps, req, user.id, user.role, true);

      const scope = await conversationScope(deps, user);
      const scopedIds = scope.sql
        ? await deps.db.all<{ id: string }>(
            `SELECT id FROM conversations WHERE visitor_id = ?${scope.sql}`,
            [row.id, ...scope.params],
          )
        : null;
      const canViewSet = new Set(scopedIds?.map((r) => r.id) ?? []);
      const unrestricted = scope.sql === '';

      const convs = await deps.db.all<{
        id: string;
        status: string;
        created_at: string;
        closed_at: string | null;
        rating: number | null;
        assigned_user_id: string | null;
        agent_name: string | null;
        message_count: number;
        preview: string | null;
      }>(
        `SELECT c.id, c.status, c.created_at, c.closed_at, c.rating, c.assigned_user_id,
                u.name AS agent_name,
                (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count,
                (SELECT m.body FROM messages m
                  WHERE m.conversation_id = c.id AND m.kind = 'TEXT'
                  ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS preview
           FROM conversations c
           LEFT JOIN users u ON u.id = c.assigned_user_id
          WHERE c.visitor_id = ?
          ORDER BY c.created_at DESC
          LIMIT 100`,
        [row.id],
      );
      res.json(
        convs.map((c) => {
          const canView = unrestricted || canViewSet.has(c.id);
          return {
            id: c.id,
            status: c.status,
            createdAt: c.created_at,
            closedAt: c.closed_at,
            rating: c.rating,
            assignedUserId: c.assigned_user_id,
            agentName: c.agent_name,
            messageCount: Number(c.message_count),
            // Preview is chat content — hide from users who can't see the
            // transcript. They still see status/agent/date, just not the text.
            preview: canView ? c.preview : null,
            canView,
          };
        }),
      );
    }),
  );

  // GET /api/visitors/:id/last-served — the agent who has done the MOST
  // work with this visitor: ranked by number of AGENT messages sent to
  // them across every conversation. Ties broken by most-recent activity.
  // Returns just name/avatar/last-activity — no transcript or private
  // detail — so a CSR who can't see the full past-chats list still knows
  // who has the deepest relationship with the visitor.
  router.get(
    '/api/visitors/:id/last-served',
    auth,
    h(async (req, res) => {
      const user = agent(req);
      // Auth still runs; we only skip conversationScope so a CSR sees the
      // metadata for a colleague's chat with the same visitor.
      const row = await loadScopedVisitor(deps, req, user.id, user.role, true);
      const rowTop = await deps.db.get<{
        name: string | null;
        avatar_color: string | null;
        served_at: string | null;
        msg_count: number;
      }>(
        `SELECT u.name, u.avatar_color,
                MAX(m.created_at) AS served_at,
                COUNT(*) AS msg_count
           FROM messages m
           JOIN conversations c ON c.id = m.conversation_id
           JOIN users u ON u.id = m.sender_user_id
          WHERE c.visitor_id = ?
            AND c.website_id = ?
            AND m.sender_type = 'AGENT'
            AND m.sender_user_id IS NOT NULL
          GROUP BY m.sender_user_id, u.name, u.avatar_color
          ORDER BY msg_count DESC, served_at DESC
          LIMIT 1`,
        [row.id, row.website_id],
      );
      if (!rowTop?.name) {
        res.json({ agent: null });
        return;
      }
      res.json({
        agent: {
          name: rowTop.name,
          avatarColor: rowTop.avatar_color,
          servedAt: rowTop.served_at,
        },
      });
    }),
  );

  return router;
}
