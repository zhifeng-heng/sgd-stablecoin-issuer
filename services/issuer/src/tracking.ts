/**
 * Public tracking links. The token is base64url(HMAC-SHA256(TRACKING_SECRET, flow id)), so nothing
 * extra is stored and a link cannot be guessed from the id. A wrong token is answered exactly like an
 * unknown id (404), so the tracker never reveals whether a flow exists.
 */
import crypto from "node:crypto";

export class Tracking {
  constructor(
    private readonly secret: string,
    private readonly webUrl: string,
  ) {}

  token(flowId: string): string {
    return crypto.createHmac("sha256", this.secret).update(flowId).digest("base64url");
  }

  url(flowId: string): string {
    return `${this.webUrl}/flows/${encodeURIComponent(flowId)}?t=${this.token(flowId)}`;
  }

  verify(flowId: string, token: string | undefined): boolean {
    if (!token) return false;
    const expected = Buffer.from(this.token(flowId));
    const given = Buffer.from(token);
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  }
}
