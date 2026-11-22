import fs from "node:fs";
import path from "node:path";
import { expect } from "chai";
import hre from "hardhat";
import { BaseError, ContractFunctionRevertedError, getAddress, keccak256, toHex, zeroAddress } from "viem";

const tokenConfig = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../config/token.json"), "utf8")) as {
  name: string;
  symbol: string;
};

const UNIT = 10n ** 6n; // one whole token (S$1)
const sgd = (n: number | bigint) => BigInt(n) * UNIT;
const DAY = 24 * 60 * 60;

const ROLE = {
  admin: `0x${"00".repeat(32)}` as `0x${string}`,
  masterMinter: keccak256(toHex("MASTER_MINTER_ROLE")),
  pauser: keccak256(toHex("PAUSER_ROLE")),
  compliance: keccak256(toHex("COMPLIANCE_ROLE")),
  attestor: keccak256(toHex("ATTESTOR_ROLE")),
};

/** Asserts that the promise rejects with the given Solidity custom error; returns the decoded args. */
async function expectRevert(promise: Promise<unknown>, errorName: string): Promise<readonly unknown[] | undefined> {
  let error: unknown;
  try {
    await promise;
  } catch (e) {
    error = e;
  }
  if (error === undefined) expect.fail(`expected revert with ${errorName}, but the call succeeded`);
  if (error instanceof BaseError) {
    const revert = error.walk((e) => e instanceof ContractFunctionRevertedError);
    if (revert instanceof ContractFunctionRevertedError && revert.data) {
      expect(revert.data.errorName).to.equal(errorName);
      return revert.data.args;
    }
  }
  expect(String((error as Error).message)).to.contain(errorName);
  return undefined;
}

async function increaseTime(seconds: number) {
  await hre.network.provider.send("evm_increaseTime", [seconds]);
  await hre.network.provider.send("evm_mine");
}

async function deploy() {
  const [admin, masterMinter, minter, pauser, compliance, attestor, alice, bob, carol] =
    await hre.viem.getWalletClients();
  const publicClient = await hre.viem.getPublicClient();

  const token = await hre.viem.deployContract("FiatStablecoin", [
    tokenConfig.name,
    tokenConfig.symbol,
    admin.account.address,
    masterMinter.account.address,
    pauser.account.address,
    compliance.account.address,
    attestor.account.address,
  ]);

  return { token, publicClient, admin, masterMinter, minter, pauser, compliance, attestor, alice, bob, carol };
}

type Ctx = Awaited<ReturnType<typeof deploy>>;

/** Deployed, minter configured with S$5m allowance, S$1m of reserves attested. */
async function deployReady() {
  const ctx = await deploy();
  await ctx.token.write.configureMinter([ctx.minter.account.address, sgd(5_000_000)], {
    account: ctx.masterMinter.account,
  });
  await ctx.token.write.attestReserves([sgd(1_000_000), "bank statement #1"], { account: ctx.attestor.account });
  return ctx;
}

describe("FiatStablecoin", () => {
  describe("deployment", () => {
    it("takes name and symbol from config/token.json and has 6 decimals", async () => {
      const { token } = await deploy();
      expect(await token.read.name()).to.equal(tokenConfig.name);
      expect(await token.read.symbol()).to.equal(tokenConfig.symbol);
      expect(await token.read.decimals()).to.equal(6);
      expect(await token.read.totalSupply()).to.equal(0n);
      expect(await token.read.attestationMaxAge()).to.equal(BigInt(DAY));
    });

    it("gives each role to its own address and nothing else", async () => {
      const { token, admin, masterMinter, pauser, compliance, attestor } = await deploy();
      const holders = {
        admin: admin.account.address,
        masterMinter: masterMinter.account.address,
        pauser: pauser.account.address,
        compliance: compliance.account.address,
        attestor: attestor.account.address,
      };
      for (const [roleName, role] of Object.entries(ROLE)) {
        for (const [holderName, holder] of Object.entries(holders)) {
          expect(await token.read.hasRole([role, holder]), `${holderName} has ${roleName}`).to.equal(
            roleName === holderName,
          );
        }
      }
    });

    it("refuses to deploy with two roles on the same address or a zero address", async () => {
      const [a, b, c, d] = await hre.viem.getWalletClients();
      await expectRevert(
        hre.viem.deployContract("FiatStablecoin", [
          "X",
          "X",
          a.account.address,
          b.account.address,
          c.account.address,
          d.account.address,
          a.account.address,
        ]),
        "RoleAddressesNotDistinct",
      );
      await expectRevert(
        hre.viem.deployContract("FiatStablecoin", [
          "X",
          "X",
          a.account.address,
          b.account.address,
          c.account.address,
          d.account.address,
          zeroAddress,
        ]),
        "ZeroAddress",
      );
    });
  });

  describe("minting", () => {
    it("mints within allowance and attested reserves, decrementing the allowance", async () => {
      const { token, minter, alice } = await deployReady();
      await token.write.mint([alice.account.address, sgd(250_000)], { account: minter.account });

      expect(await token.read.balanceOf([alice.account.address])).to.equal(sgd(250_000));
      expect(await token.read.totalSupply()).to.equal(sgd(250_000));
      expect(await token.read.minterAllowance([minter.account.address])).to.equal(sgd(4_750_000));

      const events = await token.getEvents.Mint();
      expect(events).to.have.lengthOf(1);
      expect(getAddress(events[0].args.minter!)).to.equal(getAddress(minter.account.address));
      expect(getAddress(events[0].args.to!)).to.equal(getAddress(alice.account.address));
      expect(events[0].args.amount).to.equal(sgd(250_000));
    });

    it("mints exactly up to the attested reserves, and not one unit more", async () => {
      const { token, minter, alice } = await deployReady();
      await token.write.mint([alice.account.address, sgd(1_000_000)], { account: minter.account });
      expect(await token.read.totalSupply()).to.equal(sgd(1_000_000));
      const args = await expectRevert(
        token.write.mint([alice.account.address, 1n], { account: minter.account }),
        "ReservesExceeded",
      );
      if (args) expect(args).to.deep.equal([sgd(1_000_000) + 1n, sgd(1_000_000)]);
    });

    it("reverts beyond attested reserves", async () => {
      const { token, minter, alice } = await deployReady();
      await expectRevert(
        token.write.mint([alice.account.address, sgd(1_000_001)], { account: minter.account }),
        "ReservesExceeded",
      );
      expect(await token.read.totalSupply()).to.equal(0n);
    });

    it("reverts beyond the minter's allowance", async () => {
      const { token, masterMinter, minter, alice } = await deployReady();
      await token.write.configureMinter([minter.account.address, sgd(100)], { account: masterMinter.account });
      await expectRevert(
        token.write.mint([alice.account.address, sgd(101)], { account: minter.account }),
        "MintAllowanceExceeded",
      );
      await token.write.mint([alice.account.address, sgd(100)], { account: minter.account });
      expect(await token.read.minterAllowance([minter.account.address])).to.equal(0n);
      await expectRevert(
        token.write.mint([alice.account.address, 1n], { account: minter.account }),
        "MintAllowanceExceeded",
      );
    });

    it("reverts for a non-minter, including a removed minter", async () => {
      const { token, masterMinter, minter, alice, bob } = await deployReady();
      await expectRevert(token.write.mint([alice.account.address, sgd(1)], { account: bob.account }), "NotMinter");

      expect(await token.read.isMinter([minter.account.address])).to.equal(true);
      await token.write.removeMinter([minter.account.address], { account: masterMinter.account });
      expect(await token.read.isMinter([minter.account.address])).to.equal(false);
      expect(await token.read.minterAllowance([minter.account.address])).to.equal(0n);
      await expectRevert(token.write.mint([alice.account.address, sgd(1)], { account: minter.account }), "NotMinter");
    });

    it("reverts when nothing has been attested yet", async () => {
      const { token, masterMinter, minter, alice } = await deploy();
      await token.write.configureMinter([minter.account.address, sgd(1000)], { account: masterMinter.account });
      await expectRevert(
        token.write.mint([alice.account.address, sgd(1)], { account: minter.account }),
        "ReservesExceeded",
      );
    });

    it("reverts when the attestation is stale, and works again after a fresh one", async () => {
      const { token, minter, attestor, alice } = await deployReady();
      await increaseTime(DAY + 1);
      await expectRevert(
        token.write.mint([alice.account.address, sgd(10)], { account: minter.account }),
        "AttestationStale",
      );

      await token.write.attestReserves([sgd(1_000_000), "bank statement #2"], { account: attestor.account });
      await token.write.mint([alice.account.address, sgd(10)], { account: minter.account });
      expect(await token.read.balanceOf([alice.account.address])).to.equal(sgd(10));
    });

    it("lets the admin change the attestation max age", async () => {
      const { token, admin, minter, alice } = await deployReady();
      await token.write.setAttestationMaxAge([60n], { account: admin.account });
      expect(await token.read.attestationMaxAge()).to.equal(60n);
      await increaseTime(61);
      await expectRevert(
        token.write.mint([alice.account.address, sgd(10)], { account: minter.account }),
        "AttestationStale",
      );
      await expectRevert(token.write.setAttestationMaxAge([0n], { account: admin.account }), "InvalidMaxAge");
    });

    it("reverts while paused and resumes after unpause", async () => {
      const { token, minter, pauser, alice, bob } = await deployReady();
      await token.write.mint([alice.account.address, sgd(100)], { account: minter.account });

      await token.write.pause({ account: pauser.account });
      expect(await token.read.paused()).to.equal(true);
      await expectRevert(token.write.mint([alice.account.address, sgd(1)], { account: minter.account }), "EnforcedPause");
      await expectRevert(token.write.transfer([bob.account.address, sgd(1)], { account: alice.account }), "EnforcedPause");

      await token.write.unpause({ account: pauser.account });
      await token.write.mint([alice.account.address, sgd(1)], { account: minter.account });
      await token.write.transfer([bob.account.address, sgd(1)], { account: alice.account });
      expect(await token.read.balanceOf([bob.account.address])).to.equal(sgd(1));
    });
  });

  describe("reserve attestation", () => {
    it("stores amount, timestamp and reference and emits ReservesAttested", async () => {
      const { token, attestor, publicClient } = await deploy();
      const hash = await token.write.attestReserves([sgd(42), "ref-42"], { account: attestor.account });
      const receipt = await publicClient.getTransactionReceipt({ hash });
      const block = await publicClient.getBlock({ blockNumber: receipt.blockNumber });

      expect(await token.read.attestedReserves()).to.equal(sgd(42));
      expect(await token.read.attestedAt()).to.equal(block.timestamp);
      expect(await token.read.attestationRef()).to.equal("ref-42");

      const events = await token.getEvents.ReservesAttested();
      expect(events).to.have.lengthOf(1);
      expect(events[0].args.amount).to.equal(sgd(42));
      expect(events[0].args.ref).to.equal("ref-42");
    });

    it("may be set below total supply; minting is then simply blocked", async () => {
      const { token, minter, attestor, alice, bob } = await deployReady();
      await token.write.mint([alice.account.address, sgd(500_000)], { account: minter.account });

      await token.write.attestReserves([sgd(400_000), "reserves fell"], { account: attestor.account });
      expect(await token.read.attestedReserves()).to.equal(sgd(400_000));
      expect(await token.read.totalSupply()).to.equal(sgd(500_000));

      await expectRevert(
        token.write.mint([alice.account.address, 1n], { account: minter.account }),
        "ReservesExceeded",
      );
      // Existing holders are unaffected.
      await token.write.transfer([bob.account.address, sgd(5)], { account: alice.account });
      expect(await token.read.balanceOf([bob.account.address])).to.equal(sgd(5));
    });
  });

  describe("freezing", () => {
    it("a frozen sender cannot transfer; unfreezing restores it", async () => {
      const { token, minter, compliance, alice, bob } = await deployReady();
      await token.write.mint([alice.account.address, sgd(100)], { account: minter.account });

      await token.write.freeze([alice.account.address], { account: compliance.account });
      expect(await token.read.isFrozen([alice.account.address])).to.equal(true);
      const args = await expectRevert(
        token.write.transfer([bob.account.address, sgd(1)], { account: alice.account }),
        "AccountFrozen",
      );
      if (args) expect(getAddress(args[0] as string)).to.equal(getAddress(alice.account.address));

      await token.write.unfreeze([alice.account.address], { account: compliance.account });
      expect(await token.read.isFrozen([alice.account.address])).to.equal(false);
      await token.write.transfer([bob.account.address, sgd(1)], { account: alice.account });
      expect(await token.read.balanceOf([bob.account.address])).to.equal(sgd(1));
    });

    it("a frozen receiver cannot receive transfers or mints", async () => {
      const { token, minter, compliance, alice, bob } = await deployReady();
      await token.write.mint([alice.account.address, sgd(100)], { account: minter.account });
      await token.write.freeze([bob.account.address], { account: compliance.account });

      await expectRevert(
        token.write.transfer([bob.account.address, sgd(1)], { account: alice.account }),
        "AccountFrozen",
      );
      await expectRevert(token.write.mint([bob.account.address, sgd(1)], { account: minter.account }), "AccountFrozen");
      expect(await token.read.balanceOf([bob.account.address])).to.equal(0n);
    });

    it("a frozen owner's tokens cannot be pulled with transferFrom, and a frozen spender cannot pull", async () => {
      const { token, minter, compliance, alice, bob, carol } = await deployReady();
      await token.write.mint([alice.account.address, sgd(100)], { account: minter.account });
      await token.write.approve([bob.account.address, sgd(50)], { account: alice.account });

      await token.write.freeze([alice.account.address], { account: compliance.account });
      await expectRevert(
        token.write.transferFrom([alice.account.address, carol.account.address, sgd(10)], { account: bob.account }),
        "AccountFrozen",
      );
      await token.write.unfreeze([alice.account.address], { account: compliance.account });

      await token.write.freeze([bob.account.address], { account: compliance.account });
      await expectRevert(
        token.write.transferFrom([alice.account.address, carol.account.address, sgd(10)], { account: bob.account }),
        "AccountFrozen",
      );
      await token.write.unfreeze([bob.account.address], { account: compliance.account });

      await token.write.transferFrom([alice.account.address, carol.account.address, sgd(10)], { account: bob.account });
      expect(await token.read.balanceOf([carol.account.address])).to.equal(sgd(10));
    });

    it("a frozen minter can neither mint nor burn", async () => {
      const { token, minter, compliance, alice } = await deployReady();
      await token.write.mint([minter.account.address, sgd(10)], { account: minter.account });
      await token.write.freeze([minter.account.address], { account: compliance.account });
      await expectRevert(token.write.mint([alice.account.address, sgd(1)], { account: minter.account }), "AccountFrozen");
      await expectRevert(token.write.burn([sgd(1)], { account: minter.account }), "AccountFrozen");
    });

    it("wipeFrozen burns the whole balance of a frozen account and emits FrozenFundsWiped", async () => {
      const { token, minter, compliance, alice } = await deployReady();
      await token.write.mint([alice.account.address, sgd(700)], { account: minter.account });

      await expectRevert(
        token.write.wipeFrozen([alice.account.address], { account: compliance.account }),
        "AccountNotFrozen",
      );

      await token.write.freeze([alice.account.address], { account: compliance.account });
      await token.write.wipeFrozen([alice.account.address], { account: compliance.account });

      expect(await token.read.balanceOf([alice.account.address])).to.equal(0n);
      expect(await token.read.totalSupply()).to.equal(0n);
      expect(await token.read.isFrozen([alice.account.address])).to.equal(true);

      const events = await token.getEvents.FrozenFundsWiped();
      expect(events).to.have.lengthOf(1);
      expect(getAddress(events[0].args.account!)).to.equal(getAddress(alice.account.address));
      expect(events[0].args.amount).to.equal(sgd(700));
    });
  });

  describe("permit (EIP-2612)", () => {
    async function signPermit(ctx: Ctx, value: bigint, deadline: bigint) {
      const { token, alice, minter, publicClient } = ctx;
      const nonce = await token.read.nonces([alice.account.address]);
      const signature = await alice.signTypedData({
        account: alice.account,
        domain: {
          name: tokenConfig.name,
          version: "1",
          chainId: await publicClient.getChainId(),
          verifyingContract: token.address,
        },
        types: {
          Permit: [
            { name: "owner", type: "address" },
            { name: "spender", type: "address" },
            { name: "value", type: "uint256" },
            { name: "nonce", type: "uint256" },
            { name: "deadline", type: "uint256" },
          ],
        },
        primaryType: "Permit",
        message: {
          owner: alice.account.address,
          spender: minter.account.address,
          value,
          nonce,
          deadline,
        },
      });
      const r = `0x${signature.slice(2, 66)}` as `0x${string}`;
      const s = `0x${signature.slice(66, 130)}` as `0x${string}`;
      const v = Number(`0x${signature.slice(130, 132)}`);
      return { r, s, v };
    }

    it("permit + transferFrom moves tokens without the owner sending a transaction", async () => {
      const ctx = await deployReady();
      const { token, minter, alice, publicClient } = ctx;
      await token.write.mint([alice.account.address, sgd(100)], { account: minter.account });

      const block = await publicClient.getBlock();
      const deadline = block.timestamp + 3600n;
      const { v, r, s } = await signPermit(ctx, sgd(40), deadline);

      // Submitted by the minter (spender), not by alice.
      await token.write.permit([alice.account.address, minter.account.address, sgd(40), deadline, v, r, s], {
        account: minter.account,
      });
      expect(await token.read.allowance([alice.account.address, minter.account.address])).to.equal(sgd(40));
      expect(await token.read.nonces([alice.account.address])).to.equal(1n);

      await token.write.transferFrom([alice.account.address, minter.account.address, sgd(40)], {
        account: minter.account,
      });
      expect(await token.read.balanceOf([alice.account.address])).to.equal(sgd(60));
      expect(await token.read.balanceOf([minter.account.address])).to.equal(sgd(40));

      // The same signature cannot be replayed.
      await expectRevert(
        token.write.permit([alice.account.address, minter.account.address, sgd(40), deadline, v, r, s], {
          account: minter.account,
        }),
        "ERC2612InvalidSigner",
      );
    });

    it("rejects an expired permit", async () => {
      const ctx = await deployReady();
      const { token, minter, alice, publicClient } = ctx;
      const block = await publicClient.getBlock();
      const deadline = block.timestamp - 1n;
      const { v, r, s } = await signPermit(ctx, sgd(1), deadline);
      await expectRevert(
        token.write.permit([alice.account.address, minter.account.address, sgd(1), deadline, v, r, s], {
          account: minter.account,
        }),
        "ERC2612ExpiredSignature",
      );
    });
  });

  describe("burning", () => {
    it("a minter burns from its own balance, reducing supply, and Burn is emitted", async () => {
      const { token, minter, alice } = await deployReady();
      await token.write.mint([alice.account.address, sgd(100)], { account: minter.account });
      await token.write.transfer([minter.account.address, sgd(30)], { account: alice.account });

      await token.write.burn([sgd(30)], { account: minter.account });
      expect(await token.read.balanceOf([minter.account.address])).to.equal(0n);
      expect(await token.read.totalSupply()).to.equal(sgd(70));
      // Burning does not hand allowance back.
      expect(await token.read.minterAllowance([minter.account.address])).to.equal(sgd(4_999_900));

      const events = await token.getEvents.Burn();
      expect(events).to.have.lengthOf(1);
      expect(getAddress(events[0].args.minter!)).to.equal(getAddress(minter.account.address));
      expect(events[0].args.amount).to.equal(sgd(30));
    });

    it("a non-minter cannot burn, and a minter cannot burn more than it holds", async () => {
      const { token, minter, alice } = await deployReady();
      await token.write.mint([alice.account.address, sgd(100)], { account: minter.account });
      await expectRevert(token.write.burn([sgd(1)], { account: alice.account }), "NotMinter");
      await expectRevert(token.write.burn([sgd(1)], { account: minter.account }), "ERC20InsufficientBalance");
    });
  });

  describe("separation of duties", () => {
    it("no role can do another role's job", async () => {
      const ctx = await deployReady();
      const { token, admin, masterMinter, minter, pauser, compliance, attestor, alice } = ctx;
      await token.write.mint([alice.account.address, sgd(100)], { account: minter.account });
      await token.write.freeze([alice.account.address], { account: compliance.account });

      const actors = { admin, masterMinter, minter, pauser, compliance, attestor, outsider: alice };
      type Actor = keyof typeof actors;

      const duties: { name: string; owner: Actor; error: string; call: (a: Actor) => Promise<unknown> }[] = [
        {
          name: "configureMinter",
          owner: "masterMinter",
          error: "AccessControlUnauthorizedAccount",
          call: (a) => token.simulate.configureMinter([alice.account.address, 1n], { account: actors[a].account.address }),
        },
        {
          name: "removeMinter",
          owner: "masterMinter",
          error: "AccessControlUnauthorizedAccount",
          call: (a) => token.simulate.removeMinter([minter.account.address], { account: actors[a].account.address }),
        },
        {
          name: "mint",
          owner: "minter",
          error: "NotMinter",
          call: (a) => token.simulate.mint([actors.pauser.account.address, 1n], { account: actors[a].account.address }),
        },
        {
          name: "burn",
          owner: "minter",
          error: "NotMinter",
          call: (a) => token.simulate.burn([1n], { account: actors[a].account.address }),
        },
        {
          name: "pause",
          owner: "pauser",
          error: "AccessControlUnauthorizedAccount",
          call: (a) => token.simulate.pause({ account: actors[a].account.address }),
        },
        {
          name: "freeze",
          owner: "compliance",
          error: "AccessControlUnauthorizedAccount",
          call: (a) => token.simulate.freeze([actors.pauser.account.address], { account: actors[a].account.address }),
        },
        {
          name: "unfreeze",
          owner: "compliance",
          error: "AccessControlUnauthorizedAccount",
          call: (a) => token.simulate.unfreeze([alice.account.address], { account: actors[a].account.address }),
        },
        {
          name: "wipeFrozen",
          owner: "compliance",
          error: "AccessControlUnauthorizedAccount",
          call: (a) => token.simulate.wipeFrozen([alice.account.address], { account: actors[a].account.address }),
        },
        {
          name: "attestReserves",
          owner: "attestor",
          error: "AccessControlUnauthorizedAccount",
          call: (a) => token.simulate.attestReserves([1n, "x"], { account: actors[a].account.address }),
        },
        {
          name: "setAttestationMaxAge",
          owner: "admin",
          error: "AccessControlUnauthorizedAccount",
          call: (a) => token.simulate.setAttestationMaxAge([1n], { account: actors[a].account.address }),
        },
        {
          name: "grantRole",
          owner: "admin",
          error: "AccessControlUnauthorizedAccount",
          call: (a) => token.simulate.grantRole([ROLE.pauser, alice.account.address], { account: actors[a].account.address }),
        },
      ];

      let refused = 0;
      for (const duty of duties) {
        for (const actor of Object.keys(actors) as Actor[]) {
          if (actor === duty.owner) {
            // The rightful owner's call must not be refused for authorisation reasons.
            if (duty.name === "burn") continue; // minter holds no tokens here; covered in "burning"
            await duty.call(actor);
          } else {
            await expectRevert(duty.call(actor), duty.error);
            refused++;
          }
        }
      }
      expect(refused).to.equal(duties.length * (Object.keys(actors).length - 1));
    });

    it("unpause is reserved to the pauser as well", async () => {
      const { token, admin, masterMinter, minter, pauser, compliance, attestor } = await deployReady();
      await token.write.pause({ account: pauser.account });
      for (const actor of [admin, masterMinter, minter, compliance, attestor]) {
        await expectRevert(token.simulate.unpause({ account: actor.account.address }), "AccessControlUnauthorizedAccount");
      }
      await token.write.unpause({ account: pauser.account });
      expect(await token.read.paused()).to.equal(false);
    });
  });
});
