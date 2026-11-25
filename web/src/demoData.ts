import type { DemoPartner } from "./api";
import { resumeAutoSignIn } from "./presenter";
import { setBankSecret, setPartnerKey } from "./session";
import { saveBrowserWallet } from "./wallet";

/**
 * Makes this browser the demo partner: its API key opens the partner portal, its bank login pays in
 * Try it, and its wallet's key signs redemptions. Test keys on a local demo only.
 */
export function adoptDemoPartner(partner: DemoPartner): void {
  saveBrowserWallet(partner.partnerId, partner.wallet);
  setBankSecret(partner.bankAccountId, partner.bankSecret);
  resumeAutoSignIn("partner");
  setPartnerKey(partner.apiKey);
}
