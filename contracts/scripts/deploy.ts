import fs from "node:fs";
import path from "node:path";
import hre from "hardhat";
import { createPublicClient, createWalletClient, defineChain, http } from "viem";
import type { Hex } from "viem";
import { loadRoleAccounts, ROLE_NAMES } from "./roleKeys";

/** S$5,000,000 with 6 decimals. */
const INITIAL_MINTER_ALLOWANCE = 5_000_000n * 10n ** 6n;

async function main() {
  const networkConfig = hre.network.config as { url?: string };
  if (!networkConfig.url) {
    throw new Error("Deploy against a running node: use --network localhost (local Hardhat node) or --network target.");
  }
  const rpcUrl = networkConfig.url;

  const tokenConfigPath = path.resolve(__dirname, "../../config/token.json");
  const tokenConfig = JSON.parse(fs.readFileSync(tokenConfigPath, "utf8")) as {
    name: string;
    symbol: string;
    decimals: number;
  };
  if (tokenConfig.decimals !== 6) throw new Error("config/token.json: decimals must be 6 (the contract is fixed at 6).");

  const probe = createPublicClient({ transport: http(rpcUrl) });
  const chainId = await probe.getChainId();
  const expected = hre.network.config.chainId;
  if (expected !== undefined && expected !== chainId) {
    throw new Error(`RPC at ${rpcUrl} reports chain ${chainId}, but network "${hre.network.name}" is configured for ${expected}.`);
  }

  const chain = defineChain({
    id: chainId,
    name: hre.network.name,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  });
  const publicClient = createPublicClient({ chain, transport: http(rpcUrl), pollingInterval: 250 });

  // Refuses dev keys off the local chain.
  const accounts = loadRoleAccounts(chainId);
  const roles = Object.fromEntries(ROLE_NAMES.map((r) => [r, accounts[r].address])) as Record<
    (typeof ROLE_NAMES)[number],
    Hex
  >;

  const artifact = await hre.artifacts.readArtifact("FiatStablecoin");

  const admin = createWalletClient({ account: accounts.admin, chain, transport: http(rpcUrl) });
  const masterMinter = createWalletClient({ account: accounts.masterMinter, chain, transport: http(rpcUrl) });

  // Off the local chain, wait for two blocks on top of each transaction before relying on it.
  const confirmations = chainId === 31337 ? 1 : Number(process.env.CONFIRMATIONS ?? 2);
  const constructorArgs = [
    tokenConfig.name,
    tokenConfig.symbol,
    roles.admin,
    roles.masterMinter,
    roles.pauser,
    roles.compliance,
    roles.attestor,
  ] as const;

  console.log(`Deploying ${tokenConfig.name} (${tokenConfig.symbol}) to chain ${chainId} from ${roles.admin} ...`);
  const deployHash = await admin.deployContract({
    abi: artifact.abi,
    bytecode: artifact.bytecode as Hex,
    args: [...constructorArgs],
  });
  const deployReceipt = await publicClient.waitForTransactionReceipt({ hash: deployHash, confirmations, timeout: 300_000 });
  if (deployReceipt.status !== "success" || !deployReceipt.contractAddress) {
    throw new Error(`Deployment transaction ${deployHash} failed.`);
  }
  const address = deployReceipt.contractAddress;
  console.log(`Deployed at ${address} in block ${deployReceipt.blockNumber} (tx ${deployHash}).`);

  const configureHash = await masterMinter.writeContract({
    address,
    abi: artifact.abi,
    functionName: "configureMinter",
    args: [roles.minter, INITIAL_MINTER_ALLOWANCE],
  });
  const configureReceipt = await publicClient.waitForTransactionReceipt({ hash: configureHash, confirmations, timeout: 300_000 });
  if (configureReceipt.status !== "success") throw new Error(`configureMinter transaction ${configureHash} failed.`);
  console.log(`Minter ${roles.minter} configured with allowance ${INITIAL_MINTER_ALLOWANCE} base units (tx ${configureHash}).`);

  const deployment = {
    chainId,
    network: hre.network.name,
    contract: "FiatStablecoin",
    address,
    deploymentBlock: Number(deployReceipt.blockNumber),
    deployTxHash: deployHash,
    configureMinterTxHash: configureHash,
    initialMinterAllowance: INITIAL_MINTER_ALLOWANCE.toString(),
    token: { name: tokenConfig.name, symbol: tokenConfig.symbol, decimals: 6 },
    roles,
    constructorArgs,
    deployedAt: new Date().toISOString(),
    abi: artifact.abi,
  };

  const outDir = path.resolve(__dirname, "../deployments");
  fs.mkdirSync(outDir, { recursive: true });
  // DEPLOYMENT_FILE: where to write the record instead (the laptop's own test-chain contract, say).
  const outFile = process.env.DEPLOYMENT_FILE ? path.resolve(process.env.DEPLOYMENT_FILE) : path.join(outDir, `${chainId}.json`);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(deployment, null, 2) + "\n");
  console.log(`Wrote ${outFile}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
