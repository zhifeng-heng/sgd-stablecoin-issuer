/**
 * Guided-demo stories: the guided demo with no login, safe on a public site.
 *
 * A browser that onboards a partner in the guided demo without a story key gets one back, once. The
 * key (sent as `x-story-key`, or `?story=` on the event stream) gives power over that story's own
 * partners only:
 *  - approving their payments as each officer in turn, so one person can show dual control; the
 *    approvals are recorded as "<officer> (guided demo)", never as a person;
 *  - freezing and unfreezing their wallets;
 *  - the unbacked-mint guard, which the contract refuses by design, rate-limited per story;
 *  - a view of the issuer's state cut down to the totals everyone may see plus the story's own
 *    partners, payments, ledger lines, holders and events.
 * It cannot approve, freeze, read or touch anything else, and it cannot pause the coin. Only the key's
 * sha256 is stored. The console's officers and admins keep their own logins for everything else.
 */
import crypto from "node:crypto";
import type { FastifyRequest } from "fastify";
import type { ApproverIdentity } from "./app.ts";
import { header } from "./auth.ts";
import type { Db } from "./db.ts";
import { HttpError } from "./errors.ts";

const sha256 = (value: string) => crypto.createHash("sha256").update(value).digest("hex");

export interface Story {
  id: string;
  customerIds: string[];
}

export class Stories {
  /** The partner sets of the live streams open on each story, kept current by joined(). */
  private readonly live = new Map<string, Set<Set<string>>>();

  constructor(private readonly db: Db) {}

  /** A live set of the story's partners for one stream; call stop() when the stream ends. */
  follow(story: Story | null): { ids: Set<string>; stop: () => void } {
    const ids = new Set(story?.customerIds ?? []);
    if (!story) return { ids, stop: () => undefined };
    const sets = this.live.get(story.id) ?? new Set<Set<string>>();
    sets.add(ids);
    this.live.set(story.id, sets);
    return {
      ids,
      stop: () => {
        sets.delete(ids);
        if (sets.size === 0) this.live.delete(story.id);
      },
    };
  }

  /** A partner just joined a story: every stream following it sees that partner's events from now on. */
  joined(storyId: string, customerId: string): void {
    for (const ids of this.live.get(storyId) ?? []) ids.add(customerId);
  }

  /** The key on a request: the header, or `?story=` (EventSource cannot set headers). */
  static keyOf(request: FastifyRequest, allowQuery = false): string | null {
    const given = header(request, "x-story-key");
    if (given) return given;
    if (allowQuery) {
      const query = (request.query as Record<string, unknown> | undefined)?.story;
      if (typeof query === "string" && query) return query;
    }
    return null;
  }

  /** The story a key opens, with its partners, or null for no key or an unknown one. */
  async find(key: string | null): Promise<Story | null> {
    if (!key || !key.startsWith("vst_")) return null;
    const { rows } = await this.db.query<{ id: string }>("SELECT id FROM stories WHERE key_hash = $1", [sha256(key)]);
    if (!rows[0]) return null;
    const customers = await this.db.query<{ id: string }>("SELECT id FROM customers WHERE story_id = $1 ORDER BY created_at", [rows[0].id]);
    return { id: rows[0].id, customerIds: customers.rows.map((r) => r.id) };
  }

  /** A new story and its key. The key is returned once and never stored. */
  async open(): Promise<{ id: string; key: string }> {
    const id = `sty_${crypto.randomBytes(8).toString("hex")}`;
    const key = `vst_${crypto.randomBytes(24).toString("base64url")}`;
    await this.db.query("INSERT INTO stories (id, key_hash) VALUES ($1, $2)", [id, sha256(key)]);
    return { id, key };
  }

  /** The story on a request that owns `customerId`; refuses any other. */
  async requireOwner(request: FastifyRequest, customerId: string): Promise<Story> {
    const story = await this.find(Stories.keyOf(request));
    if (!story) throw new HttpError(401, "invalid_story_key", "That story key is not this issuer's. Start the guided demo again.");
    if (!story.customerIds.includes(customerId)) {
      throw new HttpError(403, "not_your_story", "A guided-demo story acts only on the partners it onboarded itself.");
    }
    return story;
  }

  /** An approval given from a story: one officer at a time, as the guided demo shows dual control. */
  static approver(story: Story, approverId: string | undefined, approverIds: string[]): ApproverIdentity {
    if (!approverId || !approverIds.includes(approverId)) {
      throw new HttpError(400, "unknown_approver", `Say which officer approves: one of ${approverIds.join(", ")}.`);
    }
    return { actorId: `story:${story.id}:${approverId}`, approverIds: [approverId], displayName: "guided demo" };
  }
}
