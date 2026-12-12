import { Hono, type Context } from "hono";
import { createMiddleware } from "hono/factory";
import { eq, desc, getTableColumns, sql } from "drizzle-orm";
import { requireAuthJson, type AuthEnv } from "../lib/auth.js";
import { credentials, links, syncLog } from "../lib/schema-user.js";
import { syncLink, syncBalances } from "../lib/sync.js";
import { classifySyncError, describeError } from "../lib/errors.js";
import { createSplitwiseClient, getGroups, getGroup, getUserBalances } from "../lib/splitwise.js";
import { createLunchMoneyClient, getManualAccounts, getUser } from "../lib/lunch-money.js";
import { getExchangeRates, convertCurrency } from "../lib/exchange-rates.js";
import { getSharedDb } from "../lib/db.js";
import { encrypt } from "../lib/crypto.js";
import { createLogger } from "../lib/logger.js";
import { requestBudgetExceeded, requestsUsed, withRequestBudget } from "../lib/request-budget.js";
import {
  getSyncFailures,
  isCredentialRejection,
  logLinkSyncFailure,
  syncFailureMessages,
} from "../lib/sync-failure.js";

const api = new Hono<AuthEnv>();

// ahead of requireAuthJson, so the budget counts authentication's queries
const requestBudget = createMiddleware((_c, next) => withRequestBudget(next));
api.use("/links/:id/dry-run", requestBudget);
api.use("/sync/:linkId", requestBudget);

api.use("*", requireAuthJson);

api.onError((err, c) => {
  if (err instanceof SyntaxError) {
    return c.json({ error: "Invalid JSON" }, 400);
  }
  throw err;
});

api.use("*", async (c, next) => {
  const limiter = c.env.RATE_LIMITER;
  if (limiter) {
    const user = c.get("user");
    const { success } = await limiter.limit({ key: `user:${user.id}` });
    if (!success) {
      return c.json({ error: "Too many requests" }, 429);
    }
  }
  await next();
});

interface LinkBody {
  splitwiseGroupId?: string | null;
  lmAccountId: number;
  startDate?: string | null;
  includePayments?: boolean;
  syncBalance?: boolean;
  enabled?: boolean;
}

function validateLinkBody(body: LinkBody): string | null {
  if (!Number.isInteger(body.lmAccountId) || body.lmAccountId <= 0) {
    return "Invalid account ID";
  }
  if (body.startDate && !/^\d{4}-\d{2}-\d{2}$/.test(body.startDate)) {
    return "startDate must be YYYY-MM-DD";
  }
  if (body.splitwiseGroupId && !/^\d+$/.test(body.splitwiseGroupId)) {
    return "Invalid Splitwise group ID";
  }
  return null;
}

function parseLinkId(c: Context, param = "id") {
  const raw = c.req.param(param);
  if (!raw) return null;
  const id = parseInt(raw, 10);
  if (!Number.isFinite(id) || id <= 0) return null;
  return id;
}

// --- User ---

api.get("/me", async (c) => {
  const user = c.get("user");
  if (!user.lunchMoneyApiKey) {
    return c.json({ hasLunchMoney: false, lunchMoneyKeyRejected: false });
  }
  const failures = await getSyncFailures(c.get("db"));
  const lunchMoneyKeyRejected = [...failures.values()].some((f) => f.reason === "lunch-money-key");
  return c.json({ hasLunchMoney: true, lunchMoneyKeyRejected });
});

// --- Settings ---

api.post("/settings/lunch-money", async (c) => {
  const db = c.get("db");
  const body = await c.req.json<{ apiKey: string }>();
  const apiKey = (body.apiKey || "").trim();

  if (!apiKey) {
    return c.json({ error: "API key is required" }, 400);
  }

  const client = createLunchMoneyClient(apiKey);
  const { error } = await client.GET("/me");
  if (error) {
    return c.json({ error: "Invalid API key" }, 400);
  }

  const now = new Date().toISOString();
  await db
    .update(credentials)
    .set({ lunchMoneyApiKey: await encrypt(apiKey), lunchMoneyKeyUpdatedAt: now, updatedAt: now })
    .where(eq(credentials.id, 1));

  const user = c.get("user");
  const log = createLogger({ source: "api", userId: user.id });
  log.info("Lunch Money API key updated");

  return c.json({ ok: true });
});

api.delete("/settings/lunch-money", async (c) => {
  const db = c.get("db");
  const existingLinks = await db.select().from(links).limit(1);
  if (existingLinks.length > 0) {
    return c.json({ error: "Remove all links before disconnecting" }, 400);
  }

  await db
    .update(credentials)
    .set({ lunchMoneyApiKey: null, updatedAt: new Date().toISOString() })
    .where(eq(credentials.id, 1));

  const user = c.get("user");
  const log = createLogger({ source: "api", userId: user.id });
  log.info("Lunch Money API key removed");

  return c.json({ ok: true });
});

// --- Proxies ---

api.get("/splitwise/groups", async (c) => {
  const user = c.get("user");
  const sw = createSplitwiseClient(user.splitwiseAccessToken);
  const { data, error, response } = await sw.GET("/get_groups");

  if (error) {
    const log = createLogger({ source: "api", endpoint: "splitwise/groups" });
    log.error("Failed to fetch Splitwise groups", { error, statusCode: response.status });
    return c.json({ error: "Failed to fetch groups" }, 500);
  }

  return c.json(data?.groups ?? []);
});

api.get("/lunch-money/accounts", async (c) => {
  const user = c.get("user");
  if (!user.lunchMoneyApiKey) {
    return c.json({ error: "Lunch Money not connected" }, 400);
  }

  try {
    const accounts = await getManualAccounts(user.lunchMoneyApiKey);
    return c.json(accounts);
  } catch (err) {
    const log = createLogger({ source: "api", endpoint: "lunch-money/accounts" });
    log.error("Failed to fetch LM accounts", { error: describeError(err), cause: err });
    return c.json({ error: "Failed to fetch accounts" }, 500);
  }
});

// --- Links ---

api.get("/links", async (c) => {
  const db = c.get("db");
  const rows = await db
    .select({
      ...getTableColumns(links),
      // Drizzle leaves a one-table query's columns unqualified, so they'd bind to sync_log here
      lastSuccessAt: sql<string | null>`(
        SELECT max(sync_log.started_at) FROM sync_log
        WHERE sync_log.link_id = links.id AND sync_log.status = 'success'
      )`,
    })
    .from(links)
    .orderBy(desc(links.createdAt));
  const failures = await getSyncFailures(db);
  return c.json(
    rows.map((link) => ({
      ...link,
      catchingUp: link.catchUpOffset !== null,
      lastFailure: failures.get(link.id) ?? null,
    })),
  );
});

api.get("/links/:id", async (c) => {
  const linkId = parseLinkId(c);
  if (!linkId) return c.json({ error: "Invalid ID" }, 400);
  const db = c.get("db");
  const rows = await db.select().from(links).where(eq(links.id, linkId));
  const link = rows[0];
  if (!link) {
    return c.json({ error: "Link not found" }, 404);
  }
  return c.json(link);
});

api.post("/links", async (c) => {
  const body = await c.req.json<LinkBody>();
  const validationError = validateLinkBody(body);
  if (validationError) return c.json({ error: validationError }, 400);

  const db = c.get("db");
  const [created] = await db
    .insert(links)
    .values({
      splitwiseGroupId: body.splitwiseGroupId || null,
      lmAccountId: body.lmAccountId,
      startDate: body.startDate || null,
      includePayments: body.includePayments ? 1 : 0,
      syncBalance: body.syncBalance ? 1 : 0,
      enabled: 0,
    })
    .returning({ id: links.id });

  const user = c.get("user");
  const log = createLogger({ source: "api", userId: user.id });
  log.info("Link created", { linkId: created.id });

  return c.json({ id: created.id });
});

api.put("/links/:id", async (c) => {
  const linkId = parseLinkId(c);
  if (!linkId) return c.json({ error: "Invalid ID" }, 400);
  const body = await c.req.json<LinkBody>();
  const validationError = validateLinkBody(body);
  if (validationError) return c.json({ error: validationError }, 400);

  const db = c.get("db");
  const [existing] = await db
    .select({
      splitwiseGroupId: links.splitwiseGroupId,
      startDate: links.startDate,
      includePayments: links.includePayments,
      lastSyncedAt: links.lastSyncedAt,
      catchUpOffset: links.catchUpOffset,
    })
    .from(links)
    .where(eq(links.id, linkId));
  if (!existing) return c.json({ error: "Link not found" }, 404);

  const now = new Date().toISOString();
  const splitwiseGroupId = body.splitwiseGroupId || null;
  const startDate = body.startDate || null;
  const groupChanged = splitwiseGroupId !== existing.splitwiseGroupId;
  const paymentsAdded = !!body.includePayments && !existing.includePayments;
  const startsEarlier =
    existing.startDate !== null && (startDate === null || startDate < existing.startDate);

  let catchUp: Partial<typeof links.$inferInsert> = {};
  if (existing.lastSyncedAt !== null && (groupChanged || startsEarlier || paymentsAdded)) {
    // A sync fetches only what was updated since lastSyncedAt, which leaves out the older expenses
    // a widening edit takes in. A catch-up from the start date reads them without the uncapped
    // backfill a first sync starts with.
    catchUp = { lastSyncedAt: null, catchUpOffset: 0, catchUpStartedAt: now };
  } else if (
    existing.catchUpOffset !== null &&
    (groupChanged || startDate !== existing.startDate || paymentsAdded)
  ) {
    // A catch-up's offset means nothing in a different listing, so the catch-up starts over. Ending
    // it would make an unfinished first sync backfill again, over everything it has created.
    catchUp = { catchUpOffset: 0 };
  }

  await db
    .update(links)
    .set({
      splitwiseGroupId,
      lmAccountId: body.lmAccountId,
      startDate,
      includePayments: body.includePayments ? 1 : 0,
      syncBalance: body.syncBalance ? 1 : 0,
      enabled: body.enabled ? 1 : 0,
      ...catchUp,
      updatedAt: now,
    })
    .where(eq(links.id, linkId));

  const user = c.get("user");
  const log = createLogger({ source: "api", userId: user.id });
  log.info("Link updated", { linkId, enabled: !!body.enabled, ...catchUp });

  return c.json({ ok: true });
});

api.delete("/links/:id", async (c) => {
  const linkId = parseLinkId(c);
  if (!linkId) return c.json({ error: "Invalid ID" }, 400);
  const db = c.get("db");

  const existing = await db.select({ id: links.id }).from(links).where(eq(links.id, linkId));
  if (!existing[0]) return c.json({ error: "Link not found" }, 404);

  const client = db.$client;
  await client.batch([
    {
      sql: "DELETE FROM synced_transactions WHERE link_id = ?",
      args: [linkId],
    },
    {
      sql: "DELETE FROM sync_log WHERE link_id = ?",
      args: [linkId],
    },
    {
      sql: "DELETE FROM links WHERE id = ?",
      args: [linkId],
    },
  ]);

  const user = c.get("user");
  const log = createLogger({ source: "api", userId: user.id });
  log.info("Link deleted", { linkId });

  return c.json({ ok: true });
});

// --- History ---

api.get("/links/:id/history", async (c) => {
  const linkId = parseLinkId(c);
  if (!linkId) return c.json({ error: "Invalid ID" }, 400);
  const db = c.get("db");
  const rows = await db
    .select()
    .from(syncLog)
    .where(eq(syncLog.linkId, linkId))
    .orderBy(desc(syncLog.startedAt))
    .limit(51);
  return c.json({ logs: rows.slice(0, 50), hasMore: rows.length > 50 });
});

// --- Dry Run ---

api.get("/links/:id/dry-run", async (c) => {
  const user = c.get("user");
  const linkId = parseLinkId(c);
  if (!linkId) return c.json({ error: "Invalid ID" }, 400);
  const db = c.get("db");

  const rows = await db.select().from(links).where(eq(links.id, linkId));
  const link = rows[0];
  if (!link) {
    return c.json({ error: "Link not found" }, 404);
  }

  try {
    const result = await syncLink(db, link, user, { dryRun: true });

    // Compute projected balance if balance sync is enabled
    let balancePreview: {
      would_sync: boolean;
      balance: number | null;
      currency: string | null;
      balances_by_currency?: { currency: string; amount: number }[];
    } = { would_sync: false, balance: null, currency: null };

    if (link.syncBalance === 1 && user.lunchMoneyApiKey) {
      try {
        const [lmUser, rates] = await Promise.all([
          getUser(user.lunchMoneyApiKey),
          getExchangeRates(getSharedDb()),
        ]);
        const targetCurrency = lmUser.primary_currency.toUpperCase();

        const groups = link.splitwiseGroupId
          ? [await getGroup(user.splitwiseAccessToken, parseInt(link.splitwiseGroupId, 10))]
          : await getGroups(user.splitwiseAccessToken);

        const rawBalances: { currency: string; amount: number }[] = [];
        let total = 0;
        for (const group of groups) {
          if (!group) continue;
          for (const { currency, amount } of getUserBalances(group, user.splitwiseUserId)) {
            rawBalances.push({ currency, amount });
            total += convertCurrency(amount, currency, targetCurrency, rates);
          }
        }

        balancePreview = {
          would_sync: true,
          balance: Math.round(total * 10000) / 10000,
          currency: targetCurrency,
          balances_by_currency: rawBalances,
        };
      } catch (err) {
        if (requestBudgetExceeded()) throw err;
        const log = createLogger({ source: "api", endpoint: "dry-run", linkId });
        log.warn("Balance preview failed", { error: describeError(err) });
      }
    }

    return c.json({
      expenses_fetched: result.expenses_fetched,
      created: result.created,
      updated: result.updated,
      deleted: result.deleted,
      more_to_sync: result.more_to_sync,
      actions: (result.actions ?? []).map((a) => ({
        type: a.type,
        date: a.date,
        payee: a.payee,
        amount: a.amount,
        currency: a.currency,
        expenseId: a.expenseId,
      })),
      balance: balancePreview,
    });
  } catch (err) {
    const log = createLogger({ source: "api", endpoint: "dry-run", linkId });
    if (requestBudgetExceeded()) {
      const requests = requestsUsed();
      log.error(
        `Dry run for user ${user.id}, link ${linkId} ran out of requests after ${requests} requests`,
        { userId: user.id, requests },
      );
      return c.json({ error: "This dry run was too large to finish in one go." }, 500);
    }
    await logLinkSyncFailure(db, linkId, log, "Dry run failed", err);
    return c.json({ error: "Dry run failed" }, 500);
  }
});

// --- Sync ---

api.post("/sync/:linkId", async (c) => {
  const user = c.get("user");
  const linkId = parseLinkId(c, "linkId");
  if (!linkId) return c.json({ error: "Invalid ID" }, 400);
  const db = c.get("db");

  const rows = await db.select().from(links).where(eq(links.id, linkId));
  const link = rows[0];
  if (!link) {
    return c.json({ error: "Link not found" }, 404);
  }

  try {
    const result = await syncLink(db, link, user);

    // Balance sync for this link (failures are logged but don't fail the response)
    if (link.syncBalance === 1 && user.lunchMoneyApiKey) {
      try {
        const rates = await getExchangeRates(getSharedDb());
        const balanceLog = createLogger({ source: "api", endpoint: "sync", linkId });
        await syncBalances([link], user, rates, balanceLog);
      } catch (err) {
        if (requestBudgetExceeded()) throw err;
        const balanceLog = createLogger({ source: "api", endpoint: "sync", linkId });
        balanceLog.warn("Balance sync failed during manual sync", { error: describeError(err) });
      }
    }

    return c.json({
      created: result.created,
      updated: result.updated,
      deleted: result.deleted,
      more_to_sync: result.more_to_sync,
    });
  } catch (err) {
    const log = createLogger({ source: "api", endpoint: "sync", linkId });
    if (requestBudgetExceeded()) {
      const requests = requestsUsed();
      log.error(
        `Sync for user ${user.id}, link ${linkId} ran out of requests after ${requests} requests`,
        { userId: user.id, requests },
      );
      return c.json(
        { error: "This sync was too large to finish in one go and stopped partway." },
        500,
      );
    }
    const reason = classifySyncError(describeError(err));
    // syncLink has already logged a rejected credential
    if (!isCredentialRejection(reason)) {
      log.error("Sync failed", { error: describeError(err), cause: err });
    }
    return c.json({ error: `Sync failed. ${syncFailureMessages[reason]}` }, 500);
  }
});

export { api };
