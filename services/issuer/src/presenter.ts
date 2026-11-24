/**
 * The presenter kit: one secret for whoever presents the demo, instead of every staff password and
 * the demo partner's key.
 *
 * With PRESENTER_CODE (sent as `x-presenter-code`) a browser can
 *  - list the staff logins and sign in as any of them: a normal staff session, so every approval
 *    still carries that officer's name and the session expires and logs out like any other;
 *  - fetch the demo partner's credentials, saved here by the demo-data script.
 *
 * Off unless PRESENTER_CODE is set: every route answers 404 without it. The code is as strong as all
 * the staff passwords together, so it is kept like one: long, random, compared in constant time,
 * rate-limited per address like a login, and never written to the database or the log.
 *
 * The demo partner's credentials are stored sealed (AES-256-GCM, key from the code by scrypt).
 * Changing the code makes the saved ones unreadable; load demo data again.
 */
import crypto from "node:crypto";
import { promisify } from "node:util";
import type { FastifyRequest } from "fastify";
import type { PresenterPartner } from "../../../shared/api-v1.ts";
import { header } from "./auth.ts";
import type { IssuerConfig } from "./config.ts";
import type { Db } from "./db.ts";
import { HttpError } from "./errors.ts";
import { timingSafeEqualStrings } from "./util.ts";

const scrypt = promisify(crypto.scrypt) as (password: string, salt: Buffer, keylen: number) => Promise<Buffer>;
const b64 = (buffer: Buffer) => buffer.toString("base64url");

export class PresenterKit {
  constructor(
    private readonly db: Db,
    private readonly config: IssuerConfig,
  ) {}

  get enabled(): boolean {
    return this.config.presenterCode !== null;
  }

  /** Refuses a request that does not carry the presenter code. 404 when there is no kit at all. */
  require(request: FastifyRequest): void {
    const expected = this.config.presenterCode;
    if (expected === null) throw new HttpError(404, "not_found", "This deployment has no presenter kit (PRESENTER_CODE is not set).");
    const given = header(request, "x-presenter-code");
    if (!given || !timingSafeEqualStrings(given, expected)) {
      throw new HttpError(401, "invalid_presenter_code", "That presenter code is not this deployment's.");
    }
  }

  private async key(salt: Buffer): Promise<Buffer> {
    return scrypt(this.config.presenterCode!, salt, 32);
  }

  async savePartner(partner: PresenterPartner): Promise<void> {
    const salt = crypto.randomBytes(16);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", await this.key(salt), iv);
    const data = Buffer.concat([cipher.update(JSON.stringify(partner), "utf8"), cipher.final()]);
    const sealed = [salt, iv, cipher.getAuthTag(), data].map(b64).join(".");
    await this.db.query(
      `INSERT INTO presenter_kit (id, sealed) VALUES (1, $1)
       ON CONFLICT (id) DO UPDATE SET sealed = EXCLUDED.sealed, updated_at = clock_timestamp()`,
      [sealed],
    );
  }

  /** The saved demo partner, or null when none was saved or it was sealed under another code. */
  async partner(): Promise<PresenterPartner | null> {
    const { rows } = await this.db.query<{ sealed: string }>("SELECT sealed FROM presenter_kit WHERE id = 1");
    if (!rows[0]) return null;
    try {
      const [salt, iv, tag, data] = rows[0].sealed.split(".").map((part) => Buffer.from(part, "base64url"));
      const decipher = crypto.createDecipheriv("aes-256-gcm", await this.key(salt), iv);
      decipher.setAuthTag(tag);
      return JSON.parse(Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8")) as PresenterPartner;
    } catch {
      return null;
    }
  }
}
