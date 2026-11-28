import express, {
  type Request,
  type Response,
  type NextFunction,
} from "express";
import { installBanking } from "./banking";
import { installMcp } from "./mcp-http";
import { agentReceiptManagement } from "./agent-receipts";
import { finalizeReceiptsSchema, listDraftsSchema } from "./mcp-tools";
import { installOAuth, oauthIssuer, oauthPublicPaths } from "./oauth";
import { configuredBanking, type Banking } from "./bank-provider";
import {
  configuredClerk,
  configuredClerkProfile,
  type ClerkProfile,
  type ClerkProfileLookup,
  type ClerkVerifier,
} from "./clerk";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z, ZodError } from "zod";
import type { Database } from "./db";
import { hash, token } from "./auth";
import { normalizePhone } from "./phone";
import { passwordHash, verifyPassword } from "./password";
import {
  balances,
  simplifyDebts,
  expenseSchema,
  receiptSchema,
  validateSplits,
  currencies,
  moneySchema,
} from "../shared/domain";
class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
const fail = (status: number, message: string): never => {
  throw new HttpError(status, message);
};
const uid = () => randomUUID();
const nameSchema = z.string().trim().min(1).max(80);
const param = (req: Request, name: string) => String(req.params[name]);
export function createApp(
  db: Database,
  options: {
    banking?: Banking | null;
    oauthIssuer?: string;
    /** Clerk session-token verifier; null disables Clerk sign-in. */
    clerk?: ClerkVerifier | null;
    /**
     * Looks up a Clerk user's verified phones and name. Defaults to Clerk's
     * Backend API when `clerk` is also defaulted; with an injected verifier and
     * no lookup, Clerk users are treated as having no verified phone.
     */
    clerkProfile?: ClerkProfileLookup | null;
  } = {},
) {
  const app = express();
  const issuer = oauthIssuer(options.oauthIssuer);
  app.disable("x-powered-by");
  // Vercel overwrites X-Forwarded-For; trust its single ingress hop only there.
  app.set("trust proxy", process.env.VERCEL === "1" ? 1 : false);
  app.use((req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (oauthPublicPaths.has(req.path)) {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Content-Type,Authorization",
      );
      res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
      if (req.method === "OPTIONS") return res.sendStatus(204);
      return next();
    }
    const origin = req.headers.origin;
    const allowed = (process.env.ALLOWED_ORIGINS || "http://localhost:8081")
      .split(",")
      .map((s: string) => s.trim());
    const ownOrigin = `${req.headers["x-forwarded-proto"] || req.protocol}://${req.headers.host}`;
    if (origin && origin !== ownOrigin && !allowed.includes(origin))
      return res.status(403).json({ error: "Origin is not allowed" });
    if (origin) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Credentials", "true");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Authorization,Content-Type,MCP-Protocol-Version,Mcp-Session-Id,Last-Event-ID",
      );
      res.setHeader("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS");
    }
    if (req.method === "OPTIONS") return res.sendStatus(204);
    next();
  });
  app.use(express.json({ limit: "1600kb" }));
  const asyncRoute =
    (fn: (req: Request, res: Response) => Promise<unknown>) =>
    (req: Request, res: Response, next: NextFunction) => {
      Promise.resolve(fn(req, res)).catch(next);
    };
  const credential = (req: Request) =>
    req.headers.authorization?.replace(/^Bearer /i, "") ||
    req.headers.cookie
      ?.split(";")
      .map((s: string) => s.trim())
      .find((s: string) => s.startsWith("fairshare_session="))
      ?.slice(18) ||
    "";
  async function user(req: Request) {
    const rows = (
      await db.query(
        "SELECT u.id,u.name FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>now()",
        [hash(credential(req))],
      )
    ).rows;
    return (
      rows[0] ||
      fail(
        401,
        "Your workspace session is unavailable. Reload to open a private workspace.",
      )
    );
  }
  async function groupAccess(req: Request, groupId: string, owner = false) {
    const u = await user(req);
    const g = (
      await db.query(
        "SELECT g.* FROM groups g JOIN members m ON m.group_id=g.id WHERE g.id=$1 AND m.user_id=$2",
        [groupId, u.id],
      )
    ).rows[0];
    if (!g) fail(404, "Group not found");
    if (owner && g.owner_id !== u.id)
      fail(403, "Only the group owner can do this");
    return { u, g };
  }
  async function limit(key: string, max = 30, seconds = 900) {
    const r = (
      await db.query(
        "INSERT INTO rate_limits(key,hits,reset_at) VALUES($1,1,now()+$2::int*interval '1 second') ON CONFLICT(key) DO UPDATE SET hits=CASE WHEN rate_limits.reset_at<now() THEN 1 ELSE rate_limits.hits+1 END,reset_at=CASE WHEN rate_limits.reset_at<now() THEN now()+$2::int*interval '1 second' ELSE rate_limits.reset_at END RETURNING hits",
        [hash(key), seconds],
      )
    ).rows[0];
    if (r.hits > max) fail(429, "Too many requests. Try again in 15 minutes.");
  }
  function saveCookie(res: Response, value: string) {
    res.cookie("fairshare_session", value, {
      httpOnly: true,
      secure:
        process.env.NODE_ENV === "production" || process.env.VERCEL === "1",
      sameSite: "strict",
      maxAge: 365 * 86400000,
      path: "/",
    });
  }
  async function validateExpense(
    connection: Database,
    gid: string,
    data: z.infer<typeof expenseSchema>,
  ) {
    const members = (
      await connection.query("SELECT id FROM members WHERE group_id=$1", [gid])
    ).rows;
    try {
      validateSplits(
        data,
        members.map((m) => m.id),
      );
    } catch (e) {
      fail(400, (e as Error).message);
    }
  }
  async function addExpense(
    connection: Database,
    gid: string,
    data: z.infer<typeof expenseSchema>,
    userId: string,
  ) {
    await validateExpense(connection, gid, data);
    const id = uid();
    return (
      await connection.query(
        "INSERT INTO expenses(id,group_id,title,amount_minor,paid_by,splits,category,spent_on,created_by,itemization,conversion) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *",
        [
          id,
          gid,
          data.title,
          data.amountMinor,
          data.paidBy,
          JSON.stringify(data.splits),
          data.category,
          data.spentOn,
          userId,
          data.itemization ? JSON.stringify(data.itemization) : null,
          data.conversion ? JSON.stringify(data.conversion) : null,
        ],
      )
    ).rows[0];
  }
  function verifyImage(image?: string) {
    if (!image) return;
    const match = image.match(
      /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/,
    );
    if (!match) fail(400, "Receipt must be a PNG, JPEG, or WebP data URL");
    const bytes = Buffer.from(match![2], "base64");
    if (bytes.length > 1024 * 1024)
      fail(400, "Receipt image must be at most 1 MB");
    const valid =
      (match![1] === "png" &&
        bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") ||
      (match![1] === "jpeg" &&
        bytes.subarray(0, 3).toString("hex") === "ffd8ff") ||
      (match![1] === "webp" &&
        bytes.toString("ascii", 0, 4) === "RIFF" &&
        bytes.toString("ascii", 8, 12) === "WEBP");
    if (!valid) fail(400, "Image contents do not match the declared format");
  }
  async function submitReceipt(
    gid: string,
    raw: unknown,
    agentId: string | null,
    userId: string | null,
  ) {
    const data = receiptSchema.parse(raw);
    verifyImage(data.imageData);
    const { imageData, ...payload } = data;
    return db.transaction(async (tx) => {
      const group = (
        await tx.query("SELECT currency FROM groups WHERE id=$1 FOR UPDATE", [
          gid,
        ])
      ).rows[0];
      if (data.currency !== group.currency)
        fail(400, "Receipt currency must match the group");
      await validateExpense(tx, gid, data);
      if (agentId) {
        const existing = (
          await tx.query(
            "SELECT * FROM receipts WHERE agent_id=$1 AND source_id=$2",
            [agentId, data.sourceId],
          )
        ).rows[0];
        if (existing) {
          if (
            !isDeepStrictEqual(existing.payload, payload) ||
            (imageData !== undefined && existing.image_data !== imageData)
          )
            fail(409, "sourceId already exists with different content");
          return { id: existing.id, status: existing.status, replayed: true };
        }
      }
      const id = uid();
      await tx.query(
        "INSERT INTO receipts(id,group_id,agent_id,submitted_by,source_id,payload,image_data) VALUES($1,$2,$3,$4,$5,$6,$7)",
        [
          id,
          gid,
          agentId,
          userId,
          data.sourceId,
          JSON.stringify(payload),
          imageData || null,
        ],
      );
      return { id, status: "pending", replayed: false };
    });
  }
  app.get(
    "/api/health",
    asyncRoute(async (_req, res) => {
      await db.query("SELECT 1");
      res.json({ status: "ok" });
    }),
  );
  app.post(
    "/api/workspace",
    asyncRoute(async (req, res) => {
      z.object({})
        .strict()
        .parse(req.body || {});
      const value = credential(req);
      if (value) {
        const existing = (
          await db.query(
            "UPDATE sessions SET expires_at=now()+interval '365 days' WHERE token_hash=$1 AND expires_at>now() RETURNING user_id",
            [hash(value)],
          )
        ).rows[0];
        if (existing) {
          const current = await ownProfile(db, existing.user_id);
          if (current) {
            saveCookie(res, value);
            res.json({
              ...(req.headers.origin || req.headers["sec-fetch-mode"]
                ? {}
                : { token: value }),
              user: current,
              created: false,
            });
            return;
          }
        }
      }
      await limit("workspace-new:" + req.ip, 20);
      const id = uid(),
        valueNew = token("fs_"),
        name = "Guest " + id.slice(0, 4);
      await db.transaction(async (tx) => {
        await tx.query("INSERT INTO users(id,name) VALUES($1,$2)", [id, name]);
        await tx.query(
          "INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,now()+interval '365 days')",
          [hash(valueNew), id],
        );
      });
      saveCookie(res, valueNew);
      res.status(201).json({
        ...(req.headers.origin || req.headers["sec-fetch-mode"]
          ? {}
          : { token: valueNew }),
        user: { id, name, phone_e164: null, sign_in_enabled: false },
        created: true,
      });
    }),
  );
  const passwordSchema = z
    .string()
    .min(12, "Use at least 12 characters for your password.")
    .max(128);
  // `clerk_linked` appears only for Clerk-linked users, so profiles of every
  // other user keep exactly the shape they had before Clerk sign-in existed.
  const ownProfile = async (tx: Database, id: string) => {
    const row = (
      await tx.query(
        "SELECT id,name,phone_e164,EXISTS(SELECT 1 FROM user_credentials c WHERE c.user_id=users.id) AS sign_in_enabled,clerk_user_id IS NOT NULL AS clerk_linked FROM users WHERE id=$1",
        [id],
      )
    ).rows[0];
    if (!row) return row;
    const { clerk_linked, ...profile } = row;
    return clerk_linked ? { ...profile, clerk_linked: true } : profile;
  };
  const sendSession = (
    req: Request,
    res: Response,
    value: string,
    profile: any,
  ) => {
    saveCookie(res, value);
    res.json({
      ...(req.headers.origin || req.headers["sec-fetch-mode"]
        ? {}
        : { token: value }),
      user: profile,
    });
  };
  app.post(
    "/api/auth/register",
    asyncRoute(async (req, res) => {
      const u = await user(req);
      const data = z
        .object({ phone: z.string().max(80), password: passwordSchema })
        .strict()
        .parse(req.body);
      const phone = normalizePhone(data.phone);
      if (!phone)
        fail(
          400,
          "Enter a valid phone number, including the country code outside the US.",
        );
      await limit("account-setup:" + u.id, 5);
      await limit("account-setup-ip:" + req.ip, 10);
      const digest = await passwordHash(data.password),
        value = token("fs_");
      let profile;
      try {
        profile = await db.transaction(async (tx) => {
          await tx.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [u.id]);
          if (
            (
              await tx.query(
                "SELECT user_id FROM user_credentials WHERE user_id=$1",
                [u.id],
              )
            ).rows.length
          )
            fail(
              409,
              "Sign-in is already enabled. Use your account settings to change the password.",
            );
          await tx.query(
            "UPDATE users SET phone_verified_at=CASE WHEN phone_e164=$1 THEN phone_verified_at ELSE NULL END,phone_e164=$1 WHERE id=$2",
            [phone, u.id],
          );
          await tx.query(
            "INSERT INTO user_credentials(user_id,password_hash) VALUES($1,$2)",
            [u.id, digest],
          );
          await tx.query("DELETE FROM sessions WHERE token_hash=$1", [
            hash(credential(req)),
          ]);
          await tx.query(
            "INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,now()+interval '365 days')",
            [hash(value), u.id],
          );
          return ownProfile(tx, u.id);
        });
      } catch (e) {
        if ((e as { code?: string }).code === "23505")
          fail(
            409,
            "This number already has an account. Sign in instead. If you have not set a password yet, open Fairshare on your original device and set it there first.",
          );
        throw e;
      }
      sendSession(req, res, value, profile);
    }),
  );
  app.post(
    "/api/auth/login",
    asyncRoute(async (req, res) => {
      const data = z
        .object({
          phone: z.string().max(80),
          password: z.string().min(1).max(128),
        })
        .strict()
        .parse(req.body);
      const phone = normalizePhone(data.phone);
      await limit("login-ip:" + req.ip, 30);
      await limit("login-phone:" + (phone || "invalid"), 10);
      const candidate = phone
        ? (
            await db.query(
              "SELECT u.id,c.password_hash FROM users u JOIN user_credentials c ON c.user_id=u.id WHERE u.phone_e164=$1",
              [phone],
            )
          ).rows[0]
        : null;
      if (!(await verifyPassword(data.password, candidate?.password_hash)))
        fail(
          401,
          "Phone number or password is incorrect. If you have not set a password yet, open your original device to set one.",
        );
      const value = token("fs_");
      const profile = await db.transaction(async (tx) => {
        await tx.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [
          candidate.id,
        ]);
        const current = (
          await tx.query(
            "SELECT u.phone_e164,c.password_hash FROM users u JOIN user_credentials c ON c.user_id=u.id WHERE u.id=$1",
            [candidate.id],
          )
        ).rows[0];
        if (
          current?.phone_e164 !== phone ||
          current?.password_hash !== candidate.password_hash
        )
          fail(401, "Account details changed. Please sign in again.");
        await tx.query("DELETE FROM sessions WHERE token_hash=$1", [
          hash(credential(req)),
        ]);
        await tx.query(
          "INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,now()+interval '365 days')",
          [hash(value), candidate.id],
        );
        return ownProfile(tx, candidate.id);
      });
      sendSession(req, res, value, profile);
    }),
  );
  const clerk = options.clerk === undefined ? configuredClerk() : options.clerk;
  const clerkProfile =
    options.clerkProfile !== undefined
      ? options.clerkProfile
      : options.clerk === undefined
        ? configuredClerkProfile()
        : null;
  // Exchanges a verified Clerk session token for an ordinary Fairshare session.
  app.post(
    "/api/auth/clerk",
    asyncRoute(async (req, res) => {
      if (!clerk) fail(404, "Clerk sign-in is not configured on this server.");
      const data = z
        .object({
          token: z.string().min(1).max(8192),
          name: nameSchema.optional(),
          currentPassword: z.string().min(1).max(128).optional(),
        })
        .strict()
        .parse(req.body);
      await limit("clerk-ip:" + req.ip, 30);
      const identity = await clerk!(data.token).catch(() => null);
      if (!identity?.userId)
        fail(
          401,
          "Your Clerk sign-in could not be verified. Please sign in again.",
        );
      const clerkId = identity!.userId,
        presented = credential(req),
        value = token("fs_");
      // Only a Clerk identity Fairshare has not seen before costs a Backend API
      // call. If that call fails nothing may be created or linked: a fresh user
      // would bind this Clerk identity to the wrong account for good.
      const unavailable = () =>
        fail(
          503,
          "We could not reach the sign-in service to finish setting up your account. Please try again in a moment.",
        );
      let profile: ClerkProfile | null = null;
      if (
        !(
          await db.query("SELECT 1 FROM users WHERE clerk_user_id=$1", [
            clerkId,
          ])
        ).rows.length
      )
        profile = clerkProfile
          ? await clerkProfile(clerkId).catch(unavailable)
          : { phones: [] };
      // Both sides are compared in Fairshare's canonical E.164 form.
      const phones = [
        ...new Set(
          (profile?.phones || [])
            .map((phone) => normalizePhone(String(phone)))
            .filter((phone): phone is string => !!phone),
        ),
      ];
      const clerkName = nameSchema.safeParse(profile?.name);
      if (data.currentPassword) {
        const holder = (
          await db.query(
            "SELECT user_id FROM sessions WHERE token_hash=$1 AND expires_at>now()",
            [hash(presented)],
          )
        ).rows[0];
        if (holder) await limit("clerk-link-password:" + holder.user_id, 5);
      }
      const exchange = () =>
        db.transaction(async (tx) => {
          let outcome = "signed_in";
          // 1. A Clerk identity that is already linked always opens its own user.
          let id: string | undefined = (
            await tx.query("SELECT id FROM users WHERE clerk_user_id=$1", [
              clerkId,
            ])
          ).rows[0]?.id;
          // The link vanished after the check above, so Clerk was never asked.
          if (!id && !profile) unavailable();
          let freePhone: string | null = null;
          if (!id) {
            // 2. A phone number Clerk verified opens the unlinked Fairshare user
            // that holds it, from any device and without the Fairshare password.
            for (const phone of phones) {
              const holder = (
                await tx.query(
                  "SELECT id,clerk_user_id FROM users WHERE phone_e164=$1 FOR UPDATE",
                  [phone],
                )
              ).rows[0];
              if (!holder) freePhone ||= phone;
              // A holder linked to another Clerk identity is never reassigned.
              else if (!holder.clerk_user_id && !id) id = holder.id as string;
            }
            if (id) {
              await tx.query(
                "UPDATE users SET clerk_user_id=$1,phone_verified_at=now() WHERE id=$2",
                [clerkId, id],
              );
              // Fairshare never verified that number itself, so whoever typed it
              // in first may not be its owner. Every way in that predates this
              // proof of ownership is closed: all sessions and the password.
              await tx.query("DELETE FROM sessions WHERE user_id=$1", [id]);
              await tx.query("DELETE FROM user_credentials WHERE user_id=$1", [
                id,
              ]);
              outcome = "linked";
            }
          }
          if (!id) {
            const held = (
              await tx.query(
                "SELECT user_id FROM sessions WHERE token_hash=$1 AND expires_at>now()",
                [hash(presented)],
              )
            ).rows[0];
            const current = held
              ? (
                  await tx.query(
                    "SELECT id,clerk_user_id FROM users WHERE id=$1 FOR UPDATE",
                    [held.user_id],
                  )
                ).rows[0]
              : null;
            if (current && !current.clerk_user_id) {
              // 3. Link this device's workspace so its groups and data are kept.
              const secret = (
                await tx.query(
                  "SELECT password_hash FROM user_credentials WHERE user_id=$1",
                  [current.id],
                )
              ).rows[0];
              // A session alone must not add a permanent sign-in method to a
              // password-protected account: prove knowledge of the password.
              if (
                secret &&
                !(await verifyPassword(
                  data.currentPassword || "",
                  secret.password_hash,
                ))
              )
                fail(
                  409,
                  "This device is signed in to a password-protected account. Sign out first, or enter the current password to connect it.",
                );
              await tx.query("UPDATE users SET clerk_user_id=$1 WHERE id=$2", [
                clerkId,
                current.id,
              ]);
              // Drop every older session: a copy kept by whoever prepared this
              // workspace must not follow the new owner.
              await tx.query("DELETE FROM sessions WHERE user_id=$1", [
                current.id,
              ]);
              id = current.id as string;
              outcome = "linked";
            } else {
              // 4. No linkable user (none, or it belongs to another Clerk
              // identity, which is never reassigned): start a new one. It takes
              // a verified phone nobody holds, so that number stays unique and
              // a later phone sign-up cannot claim it.
              id = uid();
              await tx.query(
                "INSERT INTO users(id,name,clerk_user_id,phone_e164,phone_verified_at) VALUES($1,$2,$3,$4::text,CASE WHEN $4::text IS NULL THEN NULL ELSE now() END)",
                [
                  id,
                  data.name ||
                    (clerkName.success && clerkName.data) ||
                    "Guest " + id.slice(0, 4),
                  clerkId,
                  freePhone,
                ],
              );
              outcome = "created";
            }
          }
          await tx.query("DELETE FROM sessions WHERE token_hash=$1", [
            hash(presented),
          ]);
          await tx.query(
            "INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,now()+interval '365 days')",
            [hash(value), id],
          );
          return { outcome, user: await ownProfile(tx, id!) };
        });
      // Two first sign-ins can race on the unique Clerk id or phone number;
      // the loser retries and resolves against the winner's row.
      const result = await exchange().catch((e) => {
        if ((e as { code?: string }).code === "23505") return exchange();
        throw e;
      });
      saveCookie(res, value);
      res.json({
        ...(req.headers.origin || req.headers["sec-fetch-mode"]
          ? {}
          : { token: value }),
        ...result,
      });
    }),
  );
  app.post(
    "/api/me/password",
    asyncRoute(async (req, res) => {
      const u = await user(req);
      const data = z
        .object({
          currentPassword: z.string().min(1).max(128),
          password: passwordSchema,
        })
        .strict()
        .parse(req.body);
      await limit("password-change:" + u.id, 5);
      const digest = await passwordHash(data.password),
        value = token("fs_");
      const profile = await db.transaction(async (tx) => {
        await tx.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [u.id]);
        const current = (
          await tx.query(
            "SELECT password_hash FROM user_credentials WHERE user_id=$1",
            [u.id],
          )
        ).rows[0];
        if (
          !(await verifyPassword(data.currentPassword, current?.password_hash))
        )
          fail(401, "Current password is incorrect.");
        await tx.query(
          "UPDATE user_credentials SET password_hash=$1,updated_at=now() WHERE user_id=$2",
          [digest, u.id],
        );
        await tx.query("DELETE FROM sessions WHERE user_id=$1", [u.id]);
        await tx.query(
          "INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,now()+interval '365 days')",
          [hash(value), u.id],
        );
        return ownProfile(tx, u.id);
      });
      sendSession(req, res, value, profile);
    }),
  );
  app.post(
    "/api/me/name",
    asyncRoute(async (req, res) => {
      const u = await user(req);
      const { name } = z.object({ name: nameSchema }).strict().parse(req.body);
      await db.transaction(async (tx) => {
        await tx.query("UPDATE users SET name=$1 WHERE id=$2", [name, u.id]);
        await tx.query("UPDATE members SET name=$1 WHERE user_id=$2", [
          name,
          u.id,
        ]);
      });
      res.json(await ownProfile(db, u.id));
    }),
  );
  app.post(
    "/api/me/phone",
    asyncRoute(async (req, res) => {
      const u = await user(req);
      const { phone, currentPassword } = z
        .object({
          phone: z.string().trim().min(1).max(80),
          currentPassword: z.string().max(128).optional(),
        })
        .strict()
        .parse(req.body);
      const normalized = normalizePhone(phone);
      if (!normalized)
        fail(
          400,
          "Enter a valid phone number. Include + and the country code outside the US.",
        );
      await limit("phone-entry:" + u.id, 10);
      try {
        const profile = await db.transaction(async (tx) => {
          await tx.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [u.id]);
          const credentialRow = (
            await tx.query(
              "SELECT password_hash FROM user_credentials WHERE user_id=$1",
              [u.id],
            )
          ).rows[0];
          if (
            credentialRow &&
            !(await verifyPassword(
              currentPassword || "",
              credentialRow.password_hash,
            ))
          )
            fail(
              401,
              "Enter your current password to change your phone number.",
            );
          await tx.query(
            "UPDATE users SET phone_verified_at=CASE WHEN phone_e164=$1 THEN phone_verified_at ELSE NULL END,phone_e164=$1 WHERE id=$2",
            [normalized, u.id],
          );
          return ownProfile(tx, u.id);
        });
        res.json(profile);
      } catch (error) {
        if ((error as { code?: string }).code === "23505")
          fail(
            409,
            "This number is already associated with another workspace. Use its original device or enter a different number.",
          );
        throw error;
      }
    }),
  );
  app.delete(
    "/api/workspace/session",
    asyncRoute(async (req, res) => {
      await db.query("DELETE FROM sessions WHERE token_hash=$1", [
        hash(credential(req)),
      ]);
      res.clearCookie("fairshare_session", { path: "/" });
      res.json({ ok: true });
    }),
  );
  app.get(
    "/api/me",
    asyncRoute(async (req, res) => {
      const u = await user(req);
      res.json(await ownProfile(db, u.id));
    }),
  );
  app.get(
    "/api/groups",
    asyncRoute(async (req, res) => {
      const u = await user(req);
      res.json(
        (
          await db.query(
            "SELECT g.id,g.name,g.currency,g.owner_id,g.created_at FROM groups g JOIN members m ON m.group_id=g.id WHERE m.user_id=$1 ORDER BY g.created_at DESC",
            [u.id],
          )
        ).rows,
      );
    }),
  );
  app.post(
    "/api/groups",
    asyncRoute(async (req, res) => {
      const u = await user(req);
      const data = z
        .object({ name: nameSchema, currency: z.enum(currencies) })
        .parse(req.body);
      const id = uid();
      await db.transaction(async (tx) => {
        await tx.query(
          "INSERT INTO groups(id,name,currency,owner_id,invite_token) VALUES($1,$2,$3,$4,$5)",
          [id, data.name, data.currency, u.id, token("join_")],
        );
        await tx.query(
          "INSERT INTO members(id,group_id,name,user_id) VALUES($1,$2,$3,$4)",
          [uid(), id, u.name, u.id],
        );
      });
      res.status(201).json({ id, ...data });
    }),
  );
  app.post(
    "/api/invites/preview",
    asyncRoute(async (req, res) => {
      await limit("invite-preview:" + req.ip, 60);
      const { inviteToken } = z
        .object({ inviteToken: z.string().regex(/^join_[A-Za-z0-9_-]{43}$/) })
        .parse(req.body);
      const group = (
        await db.query(
          "SELECT g.name,g.currency,(SELECT count(*)::int FROM members m WHERE m.group_id=g.id) AS member_count FROM groups g WHERE g.invite_token=$1",
          [inviteToken],
        )
      ).rows[0];
      if (!group)
        fail(
          404,
          "This invitation is no longer available. Ask the group owner for a new link.",
        );
      res.json(group);
    }),
  );
  app.post(
    "/api/groups/join",
    asyncRoute(async (req, res) => {
      const u = await user(req);
      const { inviteToken } = z
        .object({ inviteToken: z.string().max(100) })
        .parse(req.body);
      await limit("join:" + u.id);
      const g = (
        await db.query("SELECT id FROM groups WHERE invite_token=$1", [
          inviteToken,
        ])
      ).rows[0];
      if (!g) fail(404, "Invite not found");
      await db.query(
        "INSERT INTO members(id,group_id,name,user_id) VALUES($1,$2,$3,$4) ON CONFLICT(group_id,user_id) DO NOTHING",
        [uid(), g.id, u.name, u.id],
      );
      res.json({ id: g.id });
    }),
  );
  app.get(
    "/api/groups/:id",
    asyncRoute(async (req, res) => {
      const { g, u } = await groupAccess(req, param(req, "id"));
      const [members, expenses, settlements, receipts, agents] =
        await Promise.all(
          [
            "SELECT * FROM members WHERE group_id=$1 ORDER BY id",
            "SELECT * FROM expenses WHERE group_id=$1 ORDER BY created_at DESC",
            "SELECT * FROM settlements WHERE group_id=$1 ORDER BY created_at DESC",
            "SELECT id,agent_id,source_id,payload,status,expense_id,created_at,(image_data IS NOT NULL) AS has_image FROM receipts WHERE group_id=$1 ORDER BY created_at DESC",
            "SELECT a.id,a.name,a.created_at,a.created_by,a.revoked_at,a.last_used_at,g.expires_at AS authorization_expires_at FROM agents a LEFT JOIN oauth_grants g ON g.agent_id=a.id WHERE a.group_id=$1 ORDER BY a.created_at DESC",
          ].map((q) => db.query(q, [g.id])),
        );
      const defaults =
        (
          await db.query(
            "SELECT preference FROM split_defaults WHERE user_id=$1 AND group_id=$2",
            [u.id, g.id],
          )
        ).rows[0]?.preference || null;
      const net = balances(members.rows, expenses.rows, settlements.rows);
      if (g.owner_id !== u.id) delete g.invite_token;
      res.json({
        ...g,
        splitDefaults: defaults,
        members: members.rows,
        expenses: expenses.rows,
        settlements: settlements.rows,
        receipts: receipts.rows,
        agents: agents.rows,
        balances: net,
        transfers: simplifyDebts(net),
      });
    }),
  );
  app.post(
    "/api/groups/:id/split-defaults",
    asyncRoute(async (req, res) => {
      const { g, u } = await groupAccess(req, param(req, "id"));
      const data = z
        .object({
          paidBy: z.string().min(1),
          weights: z
            .array(
              z
                .object({
                  memberId: z.string().min(1),
                  weight: z.number().int().positive().max(100_000_000),
                })
                .strict(),
            )
            .min(1)
            .max(100),
        })
        .strict()
        .parse(req.body);
      const ids = (
        await db.query("SELECT id FROM members WHERE group_id=$1", [g.id])
      ).rows.map((m) => m.id);
      if (
        !ids.includes(data.paidBy) ||
        data.weights.some((w) => !ids.includes(w.memberId)) ||
        new Set(data.weights.map((w) => w.memberId)).size !==
          data.weights.length
      )
        fail(400, "Choose unique participants and a payer from this group.");
      await db.query(
        "INSERT INTO split_defaults(user_id,group_id,preference) VALUES($1,$2,$3) ON CONFLICT(user_id,group_id) DO UPDATE SET preference=EXCLUDED.preference",
        [u.id, g.id, JSON.stringify(data)],
      );
      res.json({ ok: true });
    }),
  );
  app.delete(
    "/api/groups/:id/split-defaults",
    asyncRoute(async (req, res) => {
      const { g, u } = await groupAccess(req, param(req, "id"));
      await db.query(
        "DELETE FROM split_defaults WHERE user_id=$1 AND group_id=$2",
        [u.id, g.id],
      );
      res.json({ ok: true });
    }),
  );
  app.get(
    "/api/exchange-rate",
    asyncRoute(async (req, res) => {
      const u = await user(req);
      await limit("fx:" + u.id, 60);
      const data = z
        .object({
          from: z.enum(currencies),
          to: z.enum(currencies),
          date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        })
        .strict()
        .parse(req.query);
      if (data.from === data.to)
        return res.json({ rate: 1, date: data.date, source: "Manual" });
      try {
        const response = await fetch(
          `https://api.frankfurter.dev/v2/rate/${data.from.toLowerCase()}/${data.to.toLowerCase()}?date=${data.date}`,
          { signal: AbortSignal.timeout(8000) },
        );
        const rate = await response.json();
        if (
          !response.ok ||
          !Number.isFinite(rate.rate) ||
          rate.rate <= 0 ||
          typeof rate.date !== "string"
        )
          throw new Error();
        res.json({ rate: rate.rate, date: rate.date, source: "Frankfurter" });
      } catch {
        fail(
          503,
          "Exchange rate unavailable. Enter the rate shown on your statement instead.",
        );
      }
    }),
  );
  app.post(
    "/api/groups/:id/members",
    asyncRoute(async (req, res) => {
      const { g } = await groupAccess(req, param(req, "id"), true);
      const name = nameSchema.parse(req.body.name);
      const member = (
        await db.query(
          "INSERT INTO members(id,group_id,name) VALUES($1,$2,$3) RETURNING *",
          [uid(), g.id, name],
        )
      ).rows[0];
      res.status(201).json(member);
    }),
  );
  app.post(
    "/api/groups/:id/invite",
    asyncRoute(async (req, res) => {
      const { g } = await groupAccess(req, param(req, "id"), true);
      const value = token("join_");
      await db.query("UPDATE groups SET invite_token=$1 WHERE id=$2", [
        value,
        g.id,
      ]);
      res.json({ inviteToken: value });
    }),
  );
  app.post(
    "/api/groups/:id/expenses",
    asyncRoute(async (req, res) => {
      const { g, u } = await groupAccess(req, param(req, "id"));
      const data = expenseSchema.parse(req.body);
      res
        .status(201)
        .json(await db.transaction((tx) => addExpense(tx, g.id, data, u.id)));
    }),
  );
  app.delete(
    "/api/groups/:id/expenses/:expenseId",
    asyncRoute(async (req, res) => {
      const { g, u } = await groupAccess(req, param(req, "id"));
      const e = (
        await db.query("SELECT * FROM expenses WHERE id=$1 AND group_id=$2", [
          param(req, "expenseId"),
          g.id,
        ])
      ).rows[0];
      if (!e) fail(404, "Expense not found");
      if (e.created_by !== u.id && g.owner_id !== u.id)
        fail(403, "Only the author or group owner can remove an expense");
      await db.query(
        "UPDATE expenses SET voided_at=COALESCE(voided_at,now()) WHERE id=$1",
        [e.id],
      );
      res.json({ ok: true });
    }),
  );
  app.post(
    "/api/groups/:id/settlements",
    asyncRoute(async (req, res) => {
      const { g, u } = await groupAccess(req, param(req, "id"));
      const data = z
        .object({
          fromMember: z.string(),
          toMember: z.string(),
          amountMinor: moneySchema,
          note: z.string().max(200).default(""),
        })
        .parse(req.body);
      if (data.fromMember === data.toMember)
        fail(400, "Choose two different members");
      const ids = (
        await db.query("SELECT id FROM members WHERE group_id=$1", [g.id])
      ).rows.map((m) => m.id);
      if (!ids.includes(data.fromMember) || !ids.includes(data.toMember))
        fail(400, "Both members must belong to this group");
      res
        .status(201)
        .json(
          (
            await db.query(
              "INSERT INTO settlements(id,group_id,from_member,to_member,amount_minor,note,created_by) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *",
              [
                uid(),
                g.id,
                data.fromMember,
                data.toMember,
                data.amountMinor,
                data.note,
                u.id,
              ],
            )
          ).rows[0],
        );
    }),
  );
  app.post(
    "/api/groups/:id/receipts",
    asyncRoute(async (req, res) => {
      const { g, u } = await groupAccess(req, param(req, "id"));
      res.status(201).json(await submitReceipt(g.id, req.body, null, u.id));
    }),
  );
  app.get(
    "/api/groups/:id/receipts/:receiptId/image",
    asyncRoute(async (req, res) => {
      const { g } = await groupAccess(req, param(req, "id"));
      const row = (
        await db.query(
          "SELECT image_data FROM receipts WHERE id=$1 AND group_id=$2",
          [param(req, "receiptId"), g.id],
        )
      ).rows[0];
      if (!row?.image_data) fail(404, "Receipt image not found");
      res.json({ imageData: row.image_data });
    }),
  );
  app.post(
    "/api/groups/:id/receipts/:receiptId/review",
    asyncRoute(async (req, res) => {
      const { g, u } = await groupAccess(req, param(req, "id"));
      const data = z
        .object({
          action: z.enum(["approve", "reject"]),
          expense: expenseSchema.optional(),
        })
        .parse(req.body);
      const result = await db.transaction(async (tx) => {
        const receipt = (
          await tx.query(
            "SELECT * FROM receipts WHERE id=$1 AND group_id=$2 FOR UPDATE",
            [param(req, "receiptId"), g.id],
          )
        ).rows[0];
        if (!receipt) fail(404, "Receipt not found");
        if (receipt.status !== "pending")
          return {
            status: receipt.status,
            expenseId: receipt.expense_id,
            replayed: true,
          };
        let expenseId = null;
        if (data.action === "approve") {
          const { currency, sourceId, notes, ...original } = receipt.payload;
          const expense = await addExpense(
            tx,
            g.id,
            data.expense || expenseSchema.parse(original),
            u.id,
          );
          expenseId = expense.id;
        }
        const status = data.action === "approve" ? "approved" : "rejected";
        await tx.query(
          "UPDATE receipts SET status=$1,expense_id=$2,reviewed_at=now() WHERE id=$3",
          [status, expenseId, receipt.id],
        );
        return { status, expenseId };
      });
      res.json(result);
    }),
  );
  app.post(
    "/api/groups/:id/agents",
    asyncRoute(async (req, res) => {
      // Any member can connect an agent; it is tied to the member who made it.
      const { u, g } = await groupAccess(req, param(req, "id"));
      const name = nameSchema.parse(req.body.name);
      const key = token("fsa_");
      const id = uid();
      await db.query(
        "INSERT INTO agents(id,group_id,name,token_hash,created_by) VALUES($1,$2,$3,$4,$5)",
        [id, g.id, name, hash(key), u.id],
      );
      res.status(201).json({ id, name, key, groupId: g.id });
    }),
  );
  app.delete(
    "/api/groups/:id/agents/:agentId",
    asyncRoute(async (req, res) => {
      const { u, g } = await groupAccess(req, param(req, "id"));
      const a = (
        await db.query(
          "SELECT created_by FROM agents WHERE id=$1 AND group_id=$2",
          [param(req, "agentId"), g.id],
        )
      ).rows[0];
      if (!a) fail(404, "Agent not found");
      // The member who connected an agent, or the group owner, can revoke it.
      if (a.created_by !== u.id && g.owner_id !== u.id)
        fail(
          403,
          "Only the member who connected this agent or the group owner can revoke it",
        );
      await db.query(
        "UPDATE agents SET revoked_at=now() WHERE id=$1 AND group_id=$2",
        [param(req, "agentId"), g.id],
      );
      res.json({ ok: true });
    }),
  );
  async function agent(req: Request) {
    const a = (
      await db.query(
        "SELECT * FROM agents WHERE token_hash=$1 AND revoked_at IS NULL",
        [hash(credential(req))],
      )
    ).rows[0];
    if (!a) fail(401, "Invalid or revoked agent key");
    await limit("agent:" + a.id, 120);
    await db.query(
      "UPDATE agents SET last_used_at=now() WHERE id=$1 AND revoked_at IS NULL",
      [a.id],
    );
    return a;
  }
  async function agentContext(a: {
    id: string;
    group_id: string;
    name: string;
  }) {
    const g = (
      await db.query("SELECT id,name,currency FROM groups WHERE id=$1", [
        a.group_id,
      ])
    ).rows[0];
    const members = (
      await db.query(
        "SELECT id,name FROM members WHERE group_id=$1 ORDER BY id",
        [a.group_id],
      )
    ).rows;
    return {
      group: g,
      members,
      agent: { id: a.id, name: a.name },
      capabilities: [
        "receipts:submit",
        "receipts:read-own",
        "receipts:finalize-own",
        "receipts:edit-own",
        "receipts:reject-own",
        "expenses:edit-own",
        "expenses:void-own",
      ],
    };
  }
  const receiptManagement = agentReceiptManagement(db, validateExpense);
  const agentReceiptStatus = receiptManagement.read;
  async function agentDrafts(
    a: { id: string; group_id: string },
    raw: unknown,
  ) {
    return receiptManagement.list(a, {
      ...listDraftsSchema.parse(raw),
      status: "pending",
    });
  }
  async function finalizeAgentReceipts(
    a: { id: string; group_id: string },
    raw: unknown,
  ) {
    const data = finalizeReceiptsSchema.parse(raw);
    return db.transaction(async (tx) => {
      // Posted expenses are attributed to the member who connected the agent
      // (agents from before that was recorded fall back to the group owner).
      const group = (
        await tx.query(
          "SELECT COALESCE(a.created_by,g.owner_id) AS author,g.currency FROM groups g JOIN agents a ON a.group_id=g.id WHERE g.id=$1 AND a.id=$2",
          [a.group_id, a.id],
        )
      ).rows[0];
      if (!group) fail(404, "Group not found");
      const results = new Map<
        string,
        { id: string; status: string; expenseId: string; replayed: boolean }
      >();
      // Stable lock order prevents overlapping batches from deadlocking. The same
      // row lock also serializes posting against the app's human review action.
      for (const id of [...data.receiptIds].sort()) {
        const receipt = (
          await tx.query(
            "SELECT * FROM receipts WHERE id=$1 AND agent_id=$2 AND group_id=$3 FOR UPDATE",
            [id, a.id, a.group_id],
          )
        ).rows[0];
        if (!receipt) fail(404, "Receipt not found");
        if (receipt.status === "rejected")
          fail(409, "Rejected receipts cannot be posted");
        if (receipt.status === "approved") {
          results.set(id, {
            id,
            status: "approved",
            expenseId: receipt.expense_id,
            replayed: true,
          });
          continue;
        }
        const { currency, sourceId, notes, ...original } = receipt.payload;
        if (currency !== group.currency)
          fail(400, "Receipt currency must match the group");
        const expense = await addExpense(
          tx,
          a.group_id,
          expenseSchema.parse(original),
          group.author,
        );
        await tx.query(
          "UPDATE receipts SET status='approved',expense_id=$1,reviewed_at=now() WHERE id=$2",
          [expense.id, id],
        );
        results.set(id, {
          id,
          status: "approved",
          expenseId: expense.id,
          replayed: false,
        });
      }
      return { receipts: data.receiptIds.map((id) => results.get(id)!) };
    });
  }
  app.get(
    "/api/v1/agent/context",
    asyncRoute(async (req, res) => {
      res.json(await agentContext(await agent(req)));
    }),
  );
  app.post(
    "/api/v1/agent/receipts",
    asyncRoute(async (req, res) => {
      const a = await agent(req);
      const result = await submitReceipt(a.group_id, req.body, a.id, null);
      res.status(result.replayed ? 200 : 201).json(result);
    }),
  );
  app.get(
    "/api/v1/agent/receipts/:id",
    asyncRoute(async (req, res) => {
      res.json(await agentReceiptStatus(await agent(req), param(req, "id")));
    }),
  );
  app.post(
    "/api/v1/agent/receipts/drafts",
    asyncRoute(async (req, res) => {
      res.json(await agentDrafts(await agent(req), req.body));
    }),
  );
  app.post(
    "/api/v1/agent/receipts/finalize",
    asyncRoute(async (req, res) => {
      res.json(await finalizeAgentReceipts(await agent(req), req.body));
    }),
  );
  const uploadTokenSchema = z.string().regex(/^up_[A-Za-z0-9_-]{43}$/);
  const uploadLinkGone =
    "This upload link has expired or was already used. Ask your assistant for a new one.";
  /** A one-time, one-hour link that lets the user attach a photo to one of this
   * agent's receipts from their own browser, for chat apps that cannot pass
   * image bytes to a tool. */
  async function createUploadLink(
    a: { id: string; group_id: string },
    raw: unknown,
  ) {
    const { receiptId } = z
      .object({ receiptId: z.string().min(1).max(150) })
      .strict()
      .parse(raw);
    const r = (
      await db.query(
        "SELECT id,status,(image_data IS NOT NULL) AS has_image FROM receipts WHERE id=$1 AND agent_id=$2 AND group_id=$3",
        [receiptId, a.id, a.group_id],
      )
    ).rows[0];
    if (!r) fail(404, "Receipt not found");
    if (r.status === "rejected")
      fail(409, "This receipt was rejected, so it does not need a photo");
    if (r.has_image) fail(409, "This receipt already has a photo");
    await limit("upload-link:" + a.id, 30);
    const value = token("up_");
    const link = (
      await db.query(
        "INSERT INTO receipt_upload_links(token_hash,receipt_id,expires_at) VALUES($1,$2,now()+interval '1 hour') RETURNING expires_at",
        [hash(value), r.id],
      )
    ).rows[0];
    return {
      uploadUrl: issuer + "/#upload=" + value,
      expiresAt: new Date(link.expires_at).toISOString(),
      instructions:
        "Give this link to the user and ask them to open it and take or choose a photo of the receipt. It works once, for this receipt only, for one hour. No sign-in is needed. Check get_receipt_status later: has_image becomes true once they upload.",
    };
  }
  app.post(
    "/api/v1/agent/receipts/upload-link",
    asyncRoute(async (req, res) => {
      res.status(201).json(await createUploadLink(await agent(req), req.body));
    }),
  );
  app.post(
    "/api/receipt-uploads/preview",
    asyncRoute(async (req, res) => {
      await limit("upload-preview:" + req.ip, 60);
      const { uploadToken } = z
        .object({ uploadToken: uploadTokenSchema })
        .strict()
        .parse(req.body);
      const row = (
        await db.query(
          "SELECT l.expires_at,r.payload,g.name AS group_name FROM receipt_upload_links l JOIN receipts r ON r.id=l.receipt_id JOIN groups g ON g.id=r.group_id WHERE l.token_hash=$1 AND l.used_at IS NULL AND l.expires_at>now() AND r.image_data IS NULL AND r.status<>'rejected'",
          [hash(uploadToken)],
        )
      ).rows[0];
      if (!row) fail(404, uploadLinkGone);
      res.json({
        title: row.payload.title,
        amountMinor: row.payload.amountMinor,
        currency: row.payload.currency,
        spentOn: row.payload.spentOn,
        groupName: row.group_name,
        expiresAt: new Date(row.expires_at).toISOString(),
      });
    }),
  );
  app.post(
    "/api/receipt-uploads/submit",
    asyncRoute(async (req, res) => {
      await limit("upload-submit:" + req.ip, 20);
      const { uploadToken, imageData } = z
        .object({
          uploadToken: uploadTokenSchema,
          imageData: z.string().max(1_400_000),
        })
        .strict()
        .parse(req.body);
      verifyImage(imageData);
      await db.transaction(async (tx) => {
        const link = (
          await tx.query(
            "SELECT receipt_id FROM receipt_upload_links WHERE token_hash=$1 AND used_at IS NULL AND expires_at>now() FOR UPDATE",
            [hash(uploadToken)],
          )
        ).rows[0];
        if (!link) fail(404, uploadLinkGone);
        const saved = (
          await tx.query(
            "UPDATE receipts SET image_data=$1 WHERE id=$2 AND image_data IS NULL AND status<>'rejected' RETURNING id",
            [imageData, link.receipt_id],
          )
        ).rows[0];
        if (!saved) fail(409, "This receipt already has a photo");
        await tx.query(
          "UPDATE receipt_upload_links SET used_at=now() WHERE token_hash=$1",
          [hash(uploadToken)],
        );
      });
      res.json({ ok: true });
    }),
  );
  for (const [path, action] of Object.entries({
    "/receipts/list": receiptManagement.list,
    "/receipts/update": receiptManagement.updateDraft,
    "/receipts/reject": receiptManagement.rejectDraft,
    "/expenses/update": receiptManagement.updateExpense,
    "/expenses/void": receiptManagement.voidExpense,
  })) {
    app.post(
      "/api/v1/agent" + path,
      asyncRoute(async (req, res) => {
        res.json(await action(await agent(req), req.body));
      }),
    );
  }
  const oauth = installOAuth(app, {
    db,
    issuer,
    user,
    credential,
    limit,
  });
  installMcp(app, {
    route: asyncRoute,
    challenge: oauth.challenge,
    authenticate: async (req) => {
      const value = req.headers.authorization?.replace(/^Bearer /i, "") || "";
      if (!value.startsWith("foa_")) return agent(req);
      const a = await oauth.authenticate(value);
      if (!a) fail(401, "Invalid, expired, or revoked access token");
      await limit("agent:" + a.id, 120);
      await db.query(
        "UPDATE agents SET last_used_at=now() WHERE id=$1 AND revoked_at IS NULL",
        [a.id],
      );
      return a;
    },
    context: agentContext,
    submit: (a, body) => submitReceipt(a.group_id, body, a.id, null),
    drafts: agentDrafts,
    finalize: finalizeAgentReceipts,
    status: agentReceiptStatus,
    management: receiptManagement,
    uploadLink: createUploadLink,
  });
  installBanking(app, {
    db,
    banking:
      options.banking === undefined ? configuredBanking() : options.banking,
    user,
    limit,
    route: asyncRoute,
    addExpense,
  });
  app.use("/api", (_req, res) =>
    res.status(404).json({ error: "Endpoint not found" }),
  );
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ZodError)
      return res.status(400).json({
        error: err.issues
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join("; "),
      });
    const status = err.status || 500;
    if (status >= 500) console.error("API error", err.message);
    res.status(status).json({
      error:
        status >= 500 ? "Something went wrong. Please try again." : err.message,
    });
  });
  return app;
}
