import { BaseError as ViemError } from "viem";
import type { ApiError } from "../../../shared/types.ts";
import { BankApiError } from "./bankClient.ts";
import { ContractRevertError, HttpError } from "./errors.ts";

/** The HTTP answer for any error: a status and an ApiError body. Null means "unexpected, log it". */
export function errorToResponse(error: unknown): { status: number; body: ApiError } | null {
  if (error instanceof HttpError) return { status: error.status, body: error.toBody() };
  if (error instanceof ContractRevertError) return { status: 409, body: { error: "contract_reverted", message: error.message } };
  if (error instanceof BankApiError) {
    return { status: 502, body: { error: "bank_error", message: `The bank refused the request: ${error.message}` } };
  }
  if (error instanceof ViemError) {
    return { status: 502, body: { error: "chain_unavailable", message: `The chain node could not serve the request: ${error.shortMessage}` } };
  }
  const status = (error as { statusCode?: number }).statusCode;
  if (status && status >= 400 && status < 500) {
    const code = status === 413 ? "payload_too_large" : status === 415 ? "unsupported_media_type" : "bad_request";
    return { status, body: { error: code, message: (error as Error).message } };
  }
  return null;
}

export const INTERNAL_ERROR: ApiError = { error: "internal_error", message: "The issuer service hit an unexpected error." };
