import { mnemonicToAccount, privateKeyToAccount } from "viem/accounts";
import type { LocalAccount } from "viem/accounts";

/** Hardhat's public, well-known development mnemonic. Never valid anywhere except chain 31337. */
export const HARDHAT_DEV_MNEMONIC = "test test test test test test test test test test test junk";
export const LOCAL_CHAIN_ID = 31337;

export const ROLE_NAMES = ["admin", "masterMinter", "minter", "pauser", "compliance", "attestor"] as const;
export type RoleName = (typeof ROLE_NAMES)[number];

export const ROLE_ENV: Record<RoleName, string> = {
  admin: "ADMIN_PRIVATE_KEY",
  masterMinter: "MASTER_MINTER_PRIVATE_KEY",
  minter: "MINTER_PRIVATE_KEY",
  pauser: "PAUSER_PRIVATE_KEY",
  compliance: "COMPLIANCE_PRIVATE_KEY",
  attestor: "ATTESTOR_PRIVATE_KEY",
};

function devAccount(index: number): LocalAccount {
  return mnemonicToAccount(HARDHAT_DEV_MNEMONIC, { addressIndex: index });
}

/** Addresses of the first 20 Hardhat dev accounts, lowercased. */
export function devAddresses(): Set<string> {
  const set = new Set<string>();
  for (let i = 0; i < 20; i++) set.add(devAccount(i).address.toLowerCase());
  return set;
}

/**
 * One signing key per role.
 * - Chain 31337: Hardhat's dev accounts #0..#5.
 * - Any other chain: one private key per role from env; dev keys are refused.
 */
export function loadRoleAccounts(chainId: number): Record<RoleName, LocalAccount> {
  const accounts = {} as Record<RoleName, LocalAccount>;

  if (chainId === LOCAL_CHAIN_ID) {
    ROLE_NAMES.forEach((role, index) => {
      accounts[role] = devAccount(index);
    });
    return accounts;
  }

  const dev = devAddresses();
  for (const role of ROLE_NAMES) {
    const envName = ROLE_ENV[role];
    const raw = process.env[envName];
    if (!raw || !/^0x[0-9a-fA-F]{64}$/.test(raw)) {
      throw new Error(`Chain ${chainId} is not the local devnet: ${envName} must be set to a 0x-prefixed 32-byte private key.`);
    }
    const account = privateKeyToAccount(raw as `0x${string}`);
    if (dev.has(account.address.toLowerCase())) {
      throw new Error(`Refusing to use a Hardhat dev key (${envName}) on chain ${chainId}. Dev keys are public.`);
    }
    accounts[role] = account;
  }

  const unique = new Set(ROLE_NAMES.map((r) => accounts[r].address.toLowerCase()));
  if (unique.size !== ROLE_NAMES.length) {
    throw new Error("Every role needs its own key: two of the configured role keys are the same address.");
  }
  return accounts;
}
