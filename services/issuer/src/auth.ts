/**
 * Who is calling.
 *
 *  - Staff (officers and admins): users from STAFF_USERS, passwords hashed with scrypt at startup and
 *    kept only as hashes. Logging in creates a session stored in the database (sha256 of the token)
 *    with an expiry. Calls send `Authorization: Bearer <token>`; SSE endpoints may use `?access_token=`.
 *  - Presenter mode (local `npm run demo` only): the per-approver `x-approver-token` and the
 *    `x-admin-token` are accepted as well, so one presenter can play every part.
 *  - The presenter kit (presenter.ts): with PRESENTER_CODE set, its holder signs in as any staff user
 *    without the password. The session is an ordinary staff session.
 *  - Partners: `Authorization: Bearer vsk_test_...` (partners.ts).
 */
import crypto from "node:crypto";
import { promisify } from "node:util";
import type { FastifyRequest } from "fastify";
import type { StaffRole, StaffUser } from "../../../shared/api-v1.ts";
import type { ApproverIdentity } from "./app.ts";
import type { IssuerConfig } from "./config.ts";
import type { Db } from "./db.ts";
import { toIso } from "./db.ts";
import { HttpError } from "./errors.ts";
import { timingSafeEqualStrings } from "./util.ts";

const scrypt = promisify(crypto.scrypt) as (password: string, salt: Buffer, keylen: number, options: crypto.ScryptOptions) => Promise<Buffer>;
const SCRYPT = { N: 16_384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const KEY_LENGTH = 64;

interface StoredUser {
  user: StaffUser;
  salt: Buffer;
  hash: Buffer;
}

const sha256 = (value: string) => crypto.createHash("sha256").update(value).digest("hex");

export function header(request: FastifyRequest, name: string): string | undefined {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

/** Bearer token from the Authorization header, or from ?access_token= (EventSource cannot set headers). */
export function bearer(request: FastifyRequest, allowQuery = false): string | null {
  const auth = header(request, "authorization") ?? "";
  if (/^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, "").trim() || null;
  if (allowQuery) {
    const token = (request.query as Record<string, unknown> | undefined)?.access_token;
    if (typeof token === "string" && token) return token;
  }
  return null;
}

export class StaffAuth {
  private constructor(
    private readonly db: Db,
    private readonly config: IssuerConfig,
    private readonly users: Map<string, StoredUser>,
    private readonly dummy: StoredUser,
  ) {}

  static async create(db: Db, config: IssuerConfig): Promise<StaffAuth> {
    const users = new Map<string, StoredUser>();
    for (const entry of config.staffUsers) {
      const salt = crypto.randomBytes(16);
      const hash = await scrypt(entry.password, salt, KEY_LENGTH, SCRYPT);
      users.set(entry.username, {
        user: { id: entry.id, username: entry.username, displayName: entry.displayName, roles: entry.roles },
        salt,
        hash,
      });
      entry.password = ""; // the clear text is not kept
    }
    // Wrong usernames cost the same scrypt work as wrong passwords, so timing does not reveal who exists.
    const dummySalt = crypto.randomBytes(16);
    const dummy: StoredUser = {
      user: { id: "", username: "", displayName: "", roles: [] },
      salt: dummySalt,
      hash: await scrypt(crypto.randomBytes(16).toString("hex"), dummySalt, KEY_LENGTH, SCRYPT),
    };
    return new StaffAuth(db, config, users, dummy);
  }

  get count(): number {
    return this.users.size;
  }

  private byId(id: string): StaffUser | null {
    for (const stored of this.users.values()) if (stored.user.id === id) return stored.user;
    return null;
  }

  /** Every staff login, without anything secret: for the presenter kit's one-click sign-in. */
  list(): StaffUser[] {
    return [...this.users.values()].map((stored) => stored.user);
  }

  private async open(user: StaffUser): Promise<{ token: string; user: StaffUser; expiresAt: string }> {
    const token = `vss_${crypto.randomBytes(32).toString("base64url")}`;
    const { rows } = await this.db.query<{ expires_at: unknown }>(
      `INSERT INTO staff_sessions (token_hash, user_id, expires_at)
       VALUES ($1, $2, clock_timestamp() + ($3::double precision * interval '1 millisecond')) RETURNING expires_at`,
      [sha256(token), user.id, this.config.sessionTtlMs],
    );
    return { token, user, expiresAt: toIso(rows[0].expires_at) };
  }

  async login(username: string, password: string): Promise<{ token: string; user: StaffUser; expiresAt: string }> {
    const stored = this.users.get(username.trim().toLowerCase());
    const candidate = await scrypt(password, (stored ?? this.dummy).salt, KEY_LENGTH, SCRYPT);
    const ok = stored !== undefined && crypto.timingSafeEqual(candidate, stored.hash);
    if (!ok || !stored) throw new HttpError(401, "invalid_credentials", "Wrong username or password.");
    return this.open(stored.user);
  }

  /**
   * A session for `username` without its password. Only for a caller who has already proved the
   * presenter code (presenter.ts): the session is the same as a password gives.
   */
  async loginAs(username: string): Promise<{ token: string; user: StaffUser; expiresAt: string }> {
    const stored = this.users.get(username.trim().toLowerCase());
    if (!stored) throw new HttpError(404, "unknown_staff_user", `There is no staff login "${username}".`);
    return this.open(stored.user);
  }

  /** The user behind a session token, or null when it is unknown, expired or logged out. */
  async session(token: string | null): Promise<StaffUser | null> {
    if (!token || !token.startsWith("vss_")) return null;
    const { rows } = await this.db.query<{ user_id: string }>(
      "SELECT user_id FROM staff_sessions WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > clock_timestamp()",
      [sha256(token)],
    );
    return rows[0] ? this.byId(rows[0].user_id) : null;
  }

  async logout(token: string | null): Promise<void> {
    if (!token) return;
    await this.db.query("UPDATE staff_sessions SET revoked_at = clock_timestamp() WHERE token_hash = $1 AND revoked_at IS NULL", [
      sha256(token),
    ]);
  }

  /* ───────────── Request guards ───────────── */

  async staff(request: FastifyRequest, allowQuery = false): Promise<StaffUser | null> {
    return this.session(bearer(request, allowQuery));
  }

  /** Any logged-in staff member. */
  async requireStaff(request: FastifyRequest, allowQuery = false): Promise<StaffUser> {
    const user = await this.staff(request, allowQuery);
    if (!user) throw new HttpError(401, "unauthorized", "Log in as staff first (POST /api/auth/login) and send Authorization: Bearer <token>.");
    return user;
  }

  /** Reading the console state and its event stream: staff, or anyone in presenter mode. */
  async requireReader(request: FastifyRequest, allowQuery = false): Promise<void> {
    if (this.config.presenterMode) return;
    await this.requireStaff(request, allowQuery);
  }

  private presenterAdmin(request: FastifyRequest): boolean {
    const token = header(request, "x-admin-token");
    return this.config.presenterMode && this.config.adminToken !== null && !!token && timingSafeEqualStrings(token, this.config.adminToken);
  }

  /** Controls, guards and partner admin. */
  async requireAdmin(request: FastifyRequest): Promise<{ actorId: string }> {
    if (this.presenterAdmin(request)) return { actorId: "presenter:admin" };
    const user = await this.staff(request);
    if (!user) throw new HttpError(401, "unauthorized", "This needs an admin login.");
    if (!user.roles.includes("admin")) throw new HttpError(403, "forbidden", `${user.displayName} does not hold the admin role.`);
    return { actorId: user.id };
  }

  /**
   * An officer for an approval. With a staff session the approver id comes from the session's roles,
   * never from the body. In presenter mode an `x-approver-token` identifies one approver; a body
   * `approverId` that does not match that token is refused.
   */
  async requireApprover(request: FastifyRequest, bodyApproverId: string | undefined): Promise<ApproverIdentity> {
    const approverIds = this.config.policy.approvers.map((a) => a.id);
    const user = await this.staff(request);
    if (user) {
      const roles = user.roles.filter((r): r is StaffRole => approverIds.includes(r));
      if (roles.length === 0) throw new HttpError(403, "forbidden", `${user.displayName} is not an approving officer.`);
      return { actorId: user.id, approverIds: roles, displayName: user.displayName };
    }
    if (this.config.presenterMode) {
      if (bodyApproverId !== undefined && !approverIds.includes(bodyApproverId)) {
        throw new HttpError(400, "unknown_approver", `There is no approver "${bodyApproverId}".`);
      }
      const token = header(request, "x-approver-token");
      const match = token ? [...this.config.approverTokens.entries()].find(([, expected]) => timingSafeEqualStrings(token, expected)) : undefined;
      if (!match || (bodyApproverId !== undefined && match[0] !== bodyApproverId)) {
        throw new HttpError(401, "invalid_approver_token", `The x-approver-token header does not match approver "${bodyApproverId ?? "?"}".`);
      }
      return { actorId: `presenter:${match[0]}`, approverIds: [match[0]], displayName: null };
    }
    throw new HttpError(401, "unauthorized", "Log in as an officer first (POST /api/auth/login).");
  }
}
