import type { ApiError } from "../../../shared/types.ts";

/** An error that maps straight onto a non-2xx response with an `ApiError` body. */
export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }

  toBody(): ApiError {
    return { error: this.code, message: this.message };
  }
}

/** The contract refused a call. `reason` is the decoded custom error, e.g. "AccountFrozen(account=0x…)". */
export class ContractRevertError extends Error {
  constructor(
    public readonly reason: string,
    public readonly functionName: string,
    public readonly txHash: `0x${string}` | null = null,
  ) {
    super(`${functionName} reverted: ${reason}`);
  }
}

export class SanctionsUnavailableError extends HttpError {
  constructor() {
    super(
      503,
      "sanctions_list_unavailable",
      "The OFAC sanctions list is not loaded, so nobody can be screened. Onboarding and minting are refused until it is.",
    );
  }
}

/**
 * Cuts every URL in a text down to its scheme and host. RPC providers put the API key in the path
 * or query (".../v2/<key>"), and library errors quote the full URL, so nothing logged or shown may
 * carry more than the host.
 */
export function redactUrls(text: string): string {
  return text.replace(/(https?:\/\/[^\s/?#"'<>]+)[^\s"'<>]*/gi, (_match, origin: string) => `${origin}/…`);
}

export function errorMessage(error: unknown): string {
  return redactUrls(rawErrorMessage(error));
}

/** For logs: the message plus the stack, with URLs redacted. */
export function errorForLog(error: unknown): string {
  const stack = error instanceof Error && error.stack ? error.stack : "";
  const message = errorMessage(error);
  return redactUrls(stack && !stack.includes(message) ? `${message}\n${stack}` : stack || message);
}

function rawErrorMessage(error: unknown): string {
  // viem errors carry the whole request in `message`; the short form plus its details is what matters.
  const viem = error as { shortMessage?: string; details?: string };
  if (error instanceof Error && typeof viem.shortMessage === "string") {
    return viem.details && !viem.shortMessage.includes(viem.details) ? `${viem.shortMessage} (${viem.details})` : viem.shortMessage;
  }
  if (error instanceof Error) {
    const cause = (error as { cause?: { code?: string; message?: string } }).cause;
    return cause?.code ? `${error.message} (${cause.code})` : error.message;
  }
  return String(error);
}
