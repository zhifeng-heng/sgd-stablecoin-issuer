import type { HardhatUserConfig } from "hardhat/config";
import "@nomicfoundation/hardhat-viem";
import "@nomicfoundation/hardhat-verify";

/**
 * Interval mining is switched on only for the long-running local node
 * (`npm run node` sets HARDHAT_INTERVAL_MINING=1). Contract tests use the default
 * automine so they stay fast.
 */
const intervalMining = process.env.HARDHAT_INTERVAL_MINING === "1";
const blockTimeMs = Number(process.env.HARDHAT_BLOCK_TIME_MS ?? 2000);
/**
 * The local node is chain 31337. Giving it another id (HARDHAT_CHAIN_ID) turns it into a stand-in
 * for a foreign chain, which is how the testnet configuration (RPC_URL, CHAIN_ID, one key per
 * role from env, no dev keys) can be rehearsed without a public network.
 */
const localChainId = Number(process.env.HARDHAT_CHAIN_ID ?? 31337);

const targetChainId = process.env.CHAIN_ID ? Number(process.env.CHAIN_ID) : undefined;
const hasTarget = Boolean(process.env.RPC_URL) && targetChainId !== undefined && targetChainId !== 31337;

const config: HardhatUserConfig = {
  solidity: {
    version: "0.8.28",
    settings: {
      optimizer: { enabled: true, runs: 200 },
      evmVersion: "cancun",
    },
  },
  networks: {
    hardhat: {
      chainId: localChainId,
      mining: intervalMining ? { auto: false, interval: blockTimeMs } : { auto: true, interval: 0 },
      // Block timestamps are whole seconds. With blocks faster than one a second (a stand-in for a fast
      // L2), several blocks must share a timestamp, or the chain's clock would run ahead of real time.
      allowBlocksWithSameTimestamp: intervalMining && blockTimeMs < 1000,
    },
    localhost: {
      url: process.env.LOCAL_RPC_URL ?? "http://127.0.0.1:8545",
      chainId: 31337,
    },
    // Public testnet (or any other chain). Keys are read by scripts/deploy.ts from env, one per role.
    ...(hasTarget
      ? {
          target: {
            url: process.env.RPC_URL as string,
            chainId: targetChainId as number,
          },
        }
      : {}),
  },
  // Source verification (optional): `hardhat verify --network target <address> <constructor args>`.
  // One Etherscan API key covers every Etherscan-family explorer, Basescan included (Etherscan API v2).
  etherscan: {
    apiKey: process.env.ETHERSCAN_API_KEY ?? "",
  },
  sourcify: { enabled: false },
};

export default config;
