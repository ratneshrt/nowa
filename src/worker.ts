import { Hono } from "hono";
import { nanoid } from "nanoid";
import { createBot, SiteDeps } from "./bot/bot-core";
import {
  getAllEditsByUid,
  getAllPostsPaginated,
  getDeletedPostsPaginated,
  getLastPosts,
  getMomentByUid,
  getMomentsPage,
  getNewestMomentIds,
  getPublicMoments,
  getPostByUid,
  getPostTotals,
  initDb,
  insertNewPost,
  restorePost,
  setMomentFlags,
  softDeletePostByUid,
  updateMomentCaption,
  updatePostContentByUid,
} from "./db/db-ops";
import {
  LocationError,
  current as currentLocation,
  forget as forgetLocation,
  rename as renameLocation,
  search as searchPlace,
  setFromCoords,
  setFromPlace,
  setFromQuery,
} from "./location/location";
import {
  MomentBucket,
  MomentDeps,
  DEFAULT_PUBLIC_DAYS,
  MOMENTS_ON_HOME,
  MomentError,
  createMoment,
  normaliseCaption,
  publicCutoff,
  removeMoment,
  toArchiveMoment,
  toPublicMoment,
} from "./moments/moments";

type Env = {
  DATABASE_URL: string;
  API_TOKEN: string;
  BOT_TOKEN: string;
  ALLOWED_USERNAMES: string;
  WEBHOOK_SECRET: string;
  MOMENTS: MomentBucket;
  SITE_URL?: string;
  MOMENTS_PUBLIC_DAYS?: string;
};

function publicDays(env: Env): number {
  return parseInt(env.MOMENTS_PUBLIC_DAYS ?? "", 10) || DEFAULT_PUBLIC_DAYS;
}

function momentDeps(env: Env): MomentDeps {
  return {
    bucket: env.MOMENTS,
    notifySite: async () => {
      if (!env.SITE_URL) return;
      try {
        // ratne.sh shares API_TOKEN with this worker (as TELEGRAM_SECRET there).
        await fetch(`${env.SITE_URL}/api/revalidate`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${env.API_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ tag: "moments" }),
        });
        // Re-render the pages now so no visitor pays for the cache miss.
        const warm = { headers: { "User-Agent": "nowa-warmup" } };
        await Promise.all([fetch(env.SITE_URL, warm), fetch(`${env.SITE_URL}/moments`, warm)]);
      } catch (error) {
        console.error("Failed to notify site of moment change:", error);
      }
    },
  };
}

// After a /loc change: drop the site's cached location and warm /now.
function siteDeps(env: Env): SiteDeps {
  return {
    refreshNow: async () => {
      if (!env.SITE_URL) return;
      try {
        await fetch(`${env.SITE_URL}/api/revalidate`, {
          method: "POST",
          headers: { Authorization: `Bearer ${env.API_TOKEN}`, "Content-Type": "application/json" },
          body: JSON.stringify({ tag: "location" }),
        });
        await fetch(`${env.SITE_URL}/now`, { headers: { "User-Agent": "nowa-warmup" } });
      } catch (error) {
        console.error("Failed to notify site of location change:", error);
      }
    },
  };
}

const app = new Hono<{ Bindings: Env }>();

// Initialize DB singleton on first request using the CF env binding.
// initDb() is idempotent — subsequent calls return immediately.
app.use("*", async (c, next) => {
  initDb(c.env.DATABASE_URL);
  await next();
});

// Auth middleware — /webhook is verified separately via secret token header.
app.use("*", async (c, next) => {
  if (c.req.path === "/webhook") return next();
  const apiToken = c.env.API_TOKEN;
  if (!apiToken) {
    return c.json({ error: "API_TOKEN is not configured on the server" }, 500);
  }
  const authHeader = c.req.header("Authorization");
  if (!authHeader || authHeader !== `Bearer ${apiToken}`) {
    return c.json({ error: "unauthorized" }, 401);
  }
  await next();
});

// POST /webhook — receives Telegram updates
app.post("/webhook", async (c) => {
  const secret = c.req.header("X-Telegram-Bot-Api-Secret-Token");
  if (!secret || secret !== c.env.WEBHOOK_SECRET) {
    return c.json({ error: "forbidden" }, 403);
  }
  const bot = createBot(c.env.BOT_TOKEN, c.env.ALLOWED_USERNAMES, momentDeps(c.env), siteDeps(c.env));
  const update = await c.req.json();
  await bot.handleUpdate(update);
  return c.json({ ok: true });
});

// ── Location: where I am, for the /now map ─────────────
// The bot, the CLI and the studio all use these.

type Origin = "tg" | "cli" | "web";
const originOf = (v: unknown): Origin => (v === "tg" || v === "web" ? v : "cli");

function locationError(c: { json: (b: unknown, s: 400 | 500) => Response }, error: unknown) {
  if (error instanceof LocationError) return c.json({ error: error.message }, 400);
  console.error("location:", error);
  return c.json({ error: "location lookup failed, try again" }, 500);
}

// GET /location → { location } or { location: null }
app.get("/location", async (c) => {
  return c.json({ location: await currentLocation() });
});

// GET /location/search?q= → up to 3 matches, nothing saved
app.get("/location/search", async (c) => {
  const q = (c.req.query("q") ?? "").trim();
  if (q.length < 2) return c.json({ results: [] });
  try {
    return c.json({ results: await searchPlace(q) });
  } catch (error) {
    return locationError(c, error);
  }
});

// PUT /location — set it. One of:
//   { query: "banaras" }                       best match for the text
//   { lat, lon }                               a pin, reverse geocoded
//   { place, lat, lon, timezone }              a result picked from /location/search
// plus optional { label, origin }.
app.put("/location", async (c) => {
  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>;
  const origin = originOf(body.origin);
  const label = typeof body.label === "string" && body.label.trim() ? body.label : undefined;
  try {
    let location;
    if (typeof body.query === "string") location = (await setFromQuery(body.query, origin, label)).location;
    else if (typeof body.place === "string") location = await setFromPlace(body as Record<string, never>, origin, label);
    else location = await setFromCoords(Number(body.lat), Number(body.lon), origin, label);
    await siteDeps(c.env).refreshNow();
    return c.json({ location });
  } catch (error) {
    return locationError(c, error);
  }
});

// PATCH /location { label } — rename without moving
app.patch("/location", async (c) => {
  const body = await c.req.json().catch(() => ({})) as { label?: unknown };
  try {
    const location = await renameLocation(typeof body.label === "string" ? body.label : "");
    await siteDeps(c.env).refreshNow();
    return c.json({ location });
  } catch (error) {
    return locationError(c, error);
  }
});

// DELETE /location — forget it, history included
app.delete("/location", async (c) => {
  const deleted = await forgetLocation();
  await siteDeps(c.env).refreshNow();
  return c.json({ deleted });
});

// GET /posts
app.get("/posts", async (c) => {
  const limitParam = c.req.query("limit");
  const cursorParam = c.req.query("cursor");
  const limit = Math.min(Math.max(1, parseInt(limitParam ?? "20", 10)), 100);
  const cursor = cursorParam ? parseInt(cursorParam, 10) : undefined;
  const result = await getAllPostsPaginated(limit, cursor);
  return c.json(result);
});

// GET /posts/stats — must be before /posts/:uid
app.get("/posts/stats", async (c) => {
  const totals = await getPostTotals();
  return c.json(totals);
});

// GET /posts/last — must be before /posts/:uid
app.get("/posts/last", async (c) => {
  const nParam = c.req.query("n");
  const n = Math.min(Math.max(1, parseInt(nParam ?? "1", 10)), 10);
  const posts = await getLastPosts(n);
  return c.json({ posts });
});

// GET /posts/trash — paginated list of deleted posts; must be before /posts/:uid
app.get("/posts/trash", async (c) => {
  const limitParam = c.req.query("limit");
  const cursorParam = c.req.query("cursor");
  const limit = Math.min(Math.max(1, parseInt(limitParam ?? "20", 10)), 100);
  const cursor = cursorParam ? parseInt(cursorParam, 10) : undefined;
  const result = await getDeletedPostsPaginated(limit, cursor);
  return c.json(result);
});

// GET /posts/:uid
app.get("/posts/:uid", async (c) => {
  const uid = c.req.param("uid");
  const post = await getPostByUid(uid);
  if (!post) return c.json({ error: "post not found" }, 404);
  if (post.deleted) return c.json({ error: "post is deleted", deleted: true }, 404);
  return c.json(post);
});

// GET /posts/:uid/edits
app.get("/posts/:uid/edits", async (c) => {
  const uid = c.req.param("uid");
  const edits = await getAllEditsByUid(uid);
  if (edits.length === 0) return c.json({ error: "post not found" }, 404);
  return c.json({ edits });
});

// POST /posts
app.post("/posts", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body.content !== "string" || !body.content.trim()) {
    return c.json({ error: "content is required" }, 400);
  }
  const allowedOrigins = ["tg", "cli", "web"] as const;
  const origin = allowedOrigins.includes(body.origin) ? body.origin : "cli";
  const uid = nanoid(10);
  const post = await insertNewPost({
    uid,
    content: body.content.trim(),
    timestamp: new Date(),
    origin,
  });
  if (!post) return c.json({ error: "failed to insert post" }, 500);
  return c.json(post, 201);
});

// PATCH /posts/:uid
app.patch("/posts/:uid", async (c) => {
  const uid = c.req.param("uid");
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body.content !== "string" || !body.content.trim()) {
    return c.json({ error: "content is required" }, 400);
  }
  const post = await updatePostContentByUid({
    uid,
    newContent: body.content.trim(),
    editedAt: new Date(),
  });
  if (!post) return c.json({ error: "post not found or is deleted" }, 404);
  return c.json(post);
});

// DELETE /posts/:uid
app.delete("/posts/:uid", async (c) => {
  const uid = c.req.param("uid");
  const post = await softDeletePostByUid(uid);
  if (!post) return c.json({ error: "post not found" }, 404);
  return c.json(post);
});

// POST /posts/:uid/restore
app.post("/posts/:uid/restore", async (c) => {
  const uid = c.req.param("uid");
  const post = await restorePost(uid);
  if (!post) return c.json({ error: "post not found" }, 404);
  return c.json(post);
});

// GET /moments — what the site shows: newest 4, last MOMENTS_PUBLIC_DAYS, pinned
app.get("/moments", async (c) => {
  const n = parseInt(c.req.query("n") ?? "4", 10) || 4;
  const rows = await getPublicMoments(n, MOMENTS_ON_HOME, publicCutoff(publicDays(c.env)));
  return c.json({ moments: rows.map(toPublicMoment) });
});

// GET /moments/archive — every moment, newest first. ?limit= (max 60), ?cursor=,
// ?removed=1 to include ones whose image is gone
app.get("/moments/archive", async (c) => {
  const limit = Math.min(Math.max(1, parseInt(c.req.query("limit") ?? "24", 10) || 24), 60);
  const raw = c.req.query("cursor");
  let cursor: { createdAt: Date; id: number } | undefined;
  if (raw) {
    const [at, id] = raw.split("_");
    const createdAt = new Date(at);
    if (Number.isNaN(createdAt.getTime()) || !Number(id)) {
      return c.json({ error: "bad cursor" }, 400);
    }
    cursor = { createdAt, id: Number(id) };
  }

  const [rows, newest] = await Promise.all([
    getMomentsPage(limit, cursor, c.req.query("removed") === "1"),
    getNewestMomentIds(MOMENTS_ON_HOME),
  ]);
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  const cutoff = publicCutoff(publicDays(c.env));
  return c.json({
    moments: page.map((r) => toArchiveMoment(r, cutoff, new Set(newest))),
    nextCursor: rows.length > limit && last ? `${last.createdAt.toISOString()}_${last.id}` : null,
  });
});

// POST /moments — multipart: file, caption?, lqip?, origin?
app.post("/moments", async (c) => {
  const form = await c.req.formData().catch(() => null);
  const file = form?.get("file");
  if (!form || !file || typeof file === "string") {
    return c.json({ error: "file is required" }, 400);
  }
  const allowedOrigins = ["tg", "cli", "web"] as const;
  const originField = form.get("origin");
  const origin = allowedOrigins.find((o) => o === originField) ?? "cli";
  try {
    const row = await createMoment(momentDeps(c.env), {
      bytes: new Uint8Array(await file.arrayBuffer()),
      caption: normaliseCaption(form.get("caption")),
      lqip: form.get("lqip"),
      origin,
    });
    if (!row) return c.json({ error: "failed to insert moment" }, 500);
    return c.json(toPublicMoment(row), 201);
  } catch (error) {
    if (error instanceof MomentError) return c.json({ error: error.message }, 400);
    throw error;
  }
});

// PATCH /moments/:uid — { caption?, featured?, pinned? } (empty caption clears it)
// featured: show an archived moment on the site again. pinned: top of /moments.
app.patch("/moments/:uid", async (c) => {
  const body = await c.req.json().catch(() => null);
  const hasCaption = !!body && "caption" in body;
  const flags: { featured?: boolean; pinned?: boolean } = {};
  if (typeof body?.featured === "boolean") flags.featured = body.featured;
  if (typeof body?.pinned === "boolean") flags.pinned = body.pinned;
  const hasFlags = Object.keys(flags).length > 0;
  if (!hasCaption && !hasFlags) {
    return c.json({ error: "caption, featured or pinned is required" }, 400);
  }
  const uid = c.req.param("uid");
  try {
    let row = hasCaption ? await updateMomentCaption(uid, normaliseCaption(body.caption)) : null;
    if (hasFlags) row = await setMomentFlags(uid, flags);
    if (!row) return c.json({ error: "moment not found" }, 404);
    c.executionCtx.waitUntil(momentDeps(c.env).notifySite());
    const newest = await getNewestMomentIds(MOMENTS_ON_HOME);
    return c.json(toArchiveMoment(row, publicCutoff(publicDays(c.env)), new Set(newest)));
  } catch (error) {
    if (error instanceof MomentError) return c.json({ error: error.message }, 400);
    throw error;
  }
});

// DELETE /moments/:uid — removes the R2 object immediately
app.delete("/moments/:uid", async (c) => {
  const uid = c.req.param("uid");
  const existing = await getMomentByUid(uid);
  if (!existing || existing.deleted) return c.json({ error: "moment not found" }, 404);
  await removeMoment(momentDeps(c.env), uid);
  return c.json({ uid, deleted: true });
});

type ScheduledEvent = { cron: string; scheduledTime: number };
type ExecutionContext = { waitUntil(promise: Promise<unknown>): void };

export default {
  fetch: app.fetch,
  // Daily cron (see wrangler.toml): moments older than MOMENTS_PUBLIC_DAYS drop
  // off the site, so refresh it. Nothing is deleted from R2.
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(momentDeps(env).notifySite());
  },
};
