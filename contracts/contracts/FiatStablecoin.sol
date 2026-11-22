// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import {ERC20Pausable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Pausable.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";

/**
 * @title FiatStablecoin
 * @notice A fiat-backed token in the FiatToken style: one duty per key, minters capped by an
 *         allowance, freeze / wipe controls for compliance, a pause switch, and a hard on-chain
 *         guard that supply can never be minted beyond the reserve figure last attested.
 *
 *         Not upgradeable. Six decimals, so one cent is 10_000 base units.
 */
contract FiatStablecoin is ERC20, ERC20Permit, ERC20Pausable, AccessControl {
    bytes32 public constant MASTER_MINTER_ROLE = keccak256("MASTER_MINTER_ROLE");
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");
    bytes32 public constant COMPLIANCE_ROLE = keccak256("COMPLIANCE_ROLE");
    bytes32 public constant ATTESTOR_ROLE = keccak256("ATTESTOR_ROLE");

    /// @notice Reserve figure last posted by the attestor, in token base units.
    uint256 public attestedReserves;
    /// @notice Block timestamp of the last attestation. Zero until the first one.
    uint256 public attestedAt;
    /// @notice Free-form reference of the last attestation (e.g. the bank statement it was read from).
    string public attestationRef;
    /// @notice Minting is refused once the last attestation is older than this many seconds.
    uint256 public attestationMaxAge = 24 hours;

    mapping(address account => bool) private _minters;
    mapping(address minter => uint256) private _minterAllowances;
    mapping(address account => bool) private _frozen;

    event MinterConfigured(address indexed minter, uint256 allowance);
    event MinterRemoved(address indexed minter);
    event Mint(address indexed minter, address indexed to, uint256 amount);
    event Burn(address indexed minter, uint256 amount);
    event ReservesAttested(address indexed attestor, uint256 amount, uint256 timestamp, string ref);
    event AttestationMaxAgeSet(uint256 previousMaxAge, uint256 newMaxAge);
    event Frozen(address indexed account);
    event Unfrozen(address indexed account);
    event FrozenFundsWiped(address indexed account, uint256 amount);

    error ZeroAddress();
    error ZeroAmount();
    error RoleAddressesNotDistinct();
    error NotMinter(address account);
    error MintAllowanceExceeded(address minter, uint256 allowance, uint256 amount);
    error ReservesExceeded(uint256 supplyAfterMint, uint256 attestedReserves);
    error AttestationStale(uint256 attestedAt, uint256 maxAge);
    error AccountFrozen(address account);
    error AccountNotFrozen(address account);
    error InvalidMaxAge();

    constructor(
        string memory name_,
        string memory symbol_,
        address admin,
        address masterMinter,
        address pauser,
        address compliance,
        address attestor
    ) ERC20(name_, symbol_) ERC20Permit(name_) {
        if (
            admin == address(0) ||
            masterMinter == address(0) ||
            pauser == address(0) ||
            compliance == address(0) ||
            attestor == address(0)
        ) revert ZeroAddress();

        // One key per duty: no two roles may start on the same address.
        if (
            admin == masterMinter ||
            admin == pauser ||
            admin == compliance ||
            admin == attestor ||
            masterMinter == pauser ||
            masterMinter == compliance ||
            masterMinter == attestor ||
            pauser == compliance ||
            pauser == attestor ||
            compliance == attestor
        ) revert RoleAddressesNotDistinct();

        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(MASTER_MINTER_ROLE, masterMinter);
        _grantRole(PAUSER_ROLE, pauser);
        _grantRole(COMPLIANCE_ROLE, compliance);
        _grantRole(ATTESTOR_ROLE, attestor);
    }

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    /* ───────────── Minters ───────────── */

    /// @notice Add a minter or reset an existing minter's remaining allowance.
    function configureMinter(address minter, uint256 allowance) external onlyRole(MASTER_MINTER_ROLE) {
        if (minter == address(0)) revert ZeroAddress();
        _minters[minter] = true;
        _minterAllowances[minter] = allowance;
        emit MinterConfigured(minter, allowance);
    }

    function removeMinter(address minter) external onlyRole(MASTER_MINTER_ROLE) {
        _minters[minter] = false;
        _minterAllowances[minter] = 0;
        emit MinterRemoved(minter);
    }

    function isMinter(address account) external view returns (bool) {
        return _minters[account];
    }

    function minterAllowance(address minter) external view returns (uint256) {
        return _minterAllowances[minter];
    }

    /**
     * @notice Mint `amount` to `to`. Refused when the token is paused, when the minter or the
     *         recipient is frozen, when supply would exceed the attested reserves, when the
     *         attestation is stale, or when the minter's remaining allowance is too small.
     */
    function mint(address to, uint256 amount) external {
        address minter = _msgSender();
        if (!_minters[minter]) revert NotMinter(minter);
        _requireNotPaused();
        if (to == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        if (_frozen[minter]) revert AccountFrozen(minter);
        if (_frozen[to]) revert AccountFrozen(to);

        uint256 supplyAfterMint = totalSupply() + amount;
        if (supplyAfterMint > attestedReserves) revert ReservesExceeded(supplyAfterMint, attestedReserves);
        if (attestedAt == 0 || block.timestamp > attestedAt + attestationMaxAge) {
            revert AttestationStale(attestedAt, attestationMaxAge);
        }

        uint256 remaining = _minterAllowances[minter];
        if (amount > remaining) revert MintAllowanceExceeded(minter, remaining, amount);
        unchecked {
            _minterAllowances[minter] = remaining - amount;
        }

        _mint(to, amount);
        emit Mint(minter, to, amount);
    }

    /// @notice A minter burns tokens from its own balance (the last on-chain step of a redemption).
    function burn(uint256 amount) external {
        address minter = _msgSender();
        if (!_minters[minter]) revert NotMinter(minter);
        if (amount == 0) revert ZeroAmount();
        _burn(minter, amount);
        emit Burn(minter, amount);
    }

    /* ───────────── Reserve attestation ───────────── */

    /**
     * @notice Post the reserve figure. It is a statement of fact, so it may be set below the
     *         current supply; in that case minting is simply blocked until reserves recover.
     */
    function attestReserves(uint256 amount, string calldata ref) external onlyRole(ATTESTOR_ROLE) {
        attestedReserves = amount;
        attestedAt = block.timestamp;
        attestationRef = ref;
        emit ReservesAttested(_msgSender(), amount, block.timestamp, ref);
    }

    function setAttestationMaxAge(uint256 newMaxAge) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (newMaxAge == 0) revert InvalidMaxAge();
        emit AttestationMaxAgeSet(attestationMaxAge, newMaxAge);
        attestationMaxAge = newMaxAge;
    }

    /* ───────────── Compliance ───────────── */

    function freeze(address account) external onlyRole(COMPLIANCE_ROLE) {
        if (account == address(0)) revert ZeroAddress();
        if (!_frozen[account]) {
            _frozen[account] = true;
            emit Frozen(account);
        }
    }

    function unfreeze(address account) external onlyRole(COMPLIANCE_ROLE) {
        if (_frozen[account]) {
            _frozen[account] = false;
            emit Unfrozen(account);
        }
    }

    function isFrozen(address account) external view returns (bool) {
        return _frozen[account];
    }

    /// @notice Burn the whole balance of a frozen account.
    function wipeFrozen(address account) external onlyRole(COMPLIANCE_ROLE) {
        if (!_frozen[account]) revert AccountNotFrozen(account);
        uint256 balance = balanceOf(account);
        // Goes straight to the parent implementation: the frozen check below would refuse it.
        super._update(account, address(0), balance);
        emit FrozenFundsWiped(account, balance);
    }

    /* ───────────── Pause ───────────── */

    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(PAUSER_ROLE) {
        _unpause();
    }

    /* ───────────── Transfer hooks ───────────── */

    /// @dev A frozen spender may not move other people's tokens either.
    function transferFrom(address from, address to, uint256 value) public override returns (bool) {
        address spender = _msgSender();
        if (_frozen[spender]) revert AccountFrozen(spender);
        return super.transferFrom(from, to, value);
    }

    /// @dev Every balance change passes through here: frozen accounts can neither send nor receive,
    ///      and ERC20Pausable refuses everything while paused.
    function _update(address from, address to, uint256 value) internal override(ERC20, ERC20Pausable) {
        if (from != address(0) && _frozen[from]) revert AccountFrozen(from);
        if (to != address(0) && _frozen[to]) revert AccountFrozen(to);
        super._update(from, to, value);
    }
}
