// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

import {FeePassTypes} from "./FeePassTypes.sol";

/// @title HonestyBondVault
/// @notice Bridge-free cryptographic slashing vault deployed on Hedera EVM (chainId 296).
///         Locks native HBAR with persistent ReentrancyGuard (never EIP-1153 on Hedera),
///         tinybar-aligned accounting (1 tinybar = 1e10 weibars), permanent in-vault burn
///         accounting (avoids Hedera 0x...dEaD auto-create reverts), and pull-fallback
///         whistleblower bounties (20% bounty / 80% permanently burned).
contract HonestyBondVault is Ownable2Step, ReentrancyGuard {
    // -------------------------------------------------------------------------
    // Constants
    // -------------------------------------------------------------------------
    uint256 public constant BPS_DENOM = 10_000;
    uint256 public constant BOUNTY_BPS = 2_000; // 20% to whistleblower, 80% burned
    uint8 public constant MAX_SLOTS = 10;
    uint64 public constant MAX_TTL = 600;
    uint24 public constant REQUIRED_VIP_FEE = 500;

    // -------------------------------------------------------------------------
    // Immutables (Zero retroactive admin rug)
    // -------------------------------------------------------------------------
    /// @notice Minimum aligned value unit: `1` tinybar on Hedera EVM (295/296, where msg.value
    ///         is already in 8-decimal tinybars) and `1e10` wei on 18-decimal EVMs.
    uint256 public immutable MIN_UNIT;
    address public immutable PASS_SIGNER;
    address public immutable TARGET_HOOK;
    bytes32 public immutable TARGET_DOMAIN_SEPARATOR;
    bytes32 public immutable TARGET_POOL_ID;
    uint128 public immutable MAX_NOTIONAL_0;
    uint128 public immutable MAX_NOTIONAL_1;
    uint64 public immutable UNBOND_DELAY;
    uint256 public immutable SLASH_BPS;

    // -------------------------------------------------------------------------
    // Accounting State (Invariant: balance >= activeBond + totalPermanentlyBurned + totalClaimableBounties)
    // -------------------------------------------------------------------------
    uint256 public activeBond;
    uint256 public totalPermanentlyBurned;
    uint256 public totalClaimableBounties;
    mapping(address challenger => uint256 amount) public claimableBounty;

    uint256 public pendingWithdrawAmount;
    uint64 public withdrawUnlockTime;

    mapping(bytes32 proofId => bool used) public slashedProofs;

    // -------------------------------------------------------------------------
    // Errors
    // -------------------------------------------------------------------------
    error ZeroAddress();
    error InvalidConfig();
    error NotTinybarAligned();
    error InvalidSignature();
    error NotEquivocation();
    error NotIllegalSlot();
    error NotCapBreach();
    error NotBadTerms();
    error ProofAlreadySlashed();
    error InsufficientBondToSlash();
    error WithdrawExceedsBond();
    error NoPendingWithdraw();
    error UnbondNotReady();
    error NothingToClaim();
    error TransferFailed();

    // -------------------------------------------------------------------------
    // Events
    // -------------------------------------------------------------------------
    event BondDeposited(address indexed sender, uint256 amount);
    event BondSlashed(
        bytes32 indexed proofId,
        address indexed challenger,
        uint8 crimeCode,
        uint256 burnedAmount,
        uint256 bountyAmount
    );
    event BountyCreditedForPull(address indexed challenger, uint256 amount);
    event BountyClaimed(address indexed challenger, uint256 amount);
    event WithdrawRequested(uint256 amount, uint64 unlockTime);
    event WithdrawCompleted(address indexed to, uint256 amount);

    constructor(
        address _owner,
        address _passSigner,
        address _targetHook,
        bytes32 _targetPoolId,
        uint128 _maxNotional0,
        uint128 _maxNotional1,
        uint64 _unbondDelay,
        uint256 _slashBps
    ) Ownable(_owner) {
        if (_owner == address(0) || _passSigner == address(0) || _targetHook == address(0)) {
            revert ZeroAddress();
        }
        if (
            _maxNotional0 == 0 || _maxNotional1 == 0 || _slashBps < 1_000 || _slashBps > BPS_DENOM
        ) {
            revert InvalidConfig();
        }

        MIN_UNIT = (block.chainid == 295 || block.chainid == 296) ? 1 : 1e10;
        PASS_SIGNER = _passSigner;
        TARGET_HOOK = _targetHook;
        TARGET_DOMAIN_SEPARATOR =
            FeePassTypes.computeDomainSeparator(FeePassTypes.SEPOLIA_CHAIN_ID, _targetHook);
        TARGET_POOL_ID = _targetPoolId;
        MAX_NOTIONAL_0 = _maxNotional0;
        MAX_NOTIONAL_1 = _maxNotional1;
        UNBOND_DELAY = _unbondDelay;
        SLASH_BPS = _slashBps;
    }

    // -------------------------------------------------------------------------
    // Funding
    // -------------------------------------------------------------------------

    function depositBond() external payable {
        _recordDeposit(msg.sender, msg.value);
    }

    receive() external payable {
        _recordDeposit(msg.sender, msg.value);
    }

    function _recordDeposit(address sender, uint256 amount) internal {
        if (amount < MIN_UNIT || amount % MIN_UNIT != 0) revert NotTinybarAligned();
        activeBond += amount;
        emit BondDeposited(sender, amount);
    }

    // -------------------------------------------------------------------------
    // 4 Bridge-Free Provable Slashing Crimes
    // -------------------------------------------------------------------------

    /// @notice Crime 1: Double-signing the same (windowId, slotId) for two distinct passes/holders.
    ///         Uses canonical sorted tuple `(lo, hi)` so `(A, B)` and `(B, A)` map to the exact same proofId.
    function slashEquivocation(
        FeePassTypes.PassTicket calldata ticketA,
        bytes calldata sigA,
        FeePassTypes.PassTicket calldata ticketB,
        bytes calldata sigB
    ) external {
        bytes32 digestA = _verifyAgentTicket(ticketA, sigA);
        bytes32 digestB = _verifyAgentTicket(ticketB, sigB);

        if (
            digestA == digestB || ticketA.windowId != ticketB.windowId
                || ticketA.slotId != ticketB.slotId
                || (ticketA.holder == ticketB.holder && ticketA.slotLabelHash == ticketB.slotLabelHash)
        ) {
            revert NotEquivocation();
        }

        (bytes32 lo, bytes32 hi) = digestA < digestB ? (digestA, digestB) : (digestB, digestA);
        bytes32 proofId = keccak256(abi.encode("EQUIVOCATION", lo, hi));
        _executeSlash(proofId, msg.sender, 1);
    }

    /// @notice Crime 2: Signing an out-of-range slotId (slotId == 0 or slotId > 10).
    function slashIllegalSlot(FeePassTypes.PassTicket calldata ticket, bytes calldata sig)
        external
    {
        bytes32 digest = _verifyAgentTicket(ticket, sig);
        if (ticket.slotId >= 1 && ticket.slotId <= MAX_SLOTS) revert NotIllegalSlot();

        bytes32 proofId = keccak256(abi.encode("ILLEGAL_SLOT", digest));
        _executeSlash(proofId, msg.sender, 2);
    }

    /// @notice Crime 3: Signing zero or above-cap notional limits.
    function slashCapBreach(FeePassTypes.PassTicket calldata ticket, bytes calldata sig)
        external
    {
        bytes32 digest = _verifyAgentTicket(ticket, sig);
        bool breached = ticket.maxNotional0 == 0 || ticket.maxNotional0 > MAX_NOTIONAL_0
            || ticket.maxNotional1 == 0 || ticket.maxNotional1 > MAX_NOTIONAL_1;
        if (!breached) revert NotCapBreach();

        bytes32 proofId = keccak256(abi.encode("CAP_BREACH", digest));
        _executeSlash(proofId, msg.sender, 3);
    }

    /// @notice Crime 4: Signing invalid TTL (>600s or <=0), wrong VIP fee (!=500), or wrong poolId.
    function slashBadTerms(FeePassTypes.PassTicket calldata ticket, bytes calldata sig)
        external
    {
        bytes32 digest = _verifyAgentTicket(ticket, sig);
        bool bad = ticket.expiry <= ticket.issuedAt
            || (ticket.expiry - ticket.issuedAt) > MAX_TTL
            || ticket.feeBps != REQUIRED_VIP_FEE
            || ticket.poolId != TARGET_POOL_ID;
        if (!bad) revert NotBadTerms();

        bytes32 proofId = keccak256(abi.encode("BAD_TERMS", digest));
        _executeSlash(proofId, msg.sender, 4);
    }

    // -------------------------------------------------------------------------
    // Pull-Fallback Whistleblower Bounty Claim
    // -------------------------------------------------------------------------

    function claimBounty() external nonReentrant {
        uint256 amt = claimableBounty[msg.sender];
        if (amt == 0) revert NothingToClaim();

        claimableBounty[msg.sender] = 0;
        totalClaimableBounties -= amt;
        emit BountyClaimed(msg.sender, amt);

        (bool ok,) = payable(msg.sender).call{value: amt}("");
        if (!ok) revert TransferFailed();
    }

    // -------------------------------------------------------------------------
    // Owner Unbonding Withdrawal (Never touches burned or claimable funds)
    // -------------------------------------------------------------------------

    function requestWithdraw(uint256 amount) external onlyOwner {
        if (amount < MIN_UNIT || amount % MIN_UNIT != 0) revert NotTinybarAligned();
        if (amount > activeBond) revert WithdrawExceedsBond();

        pendingWithdrawAmount = amount;
        // forge-lint: disable-next-line(unsafe-typecast)
        withdrawUnlockTime = uint64(block.timestamp) + UNBOND_DELAY;
        emit WithdrawRequested(amount, withdrawUnlockTime);
    }

    function completeWithdraw(address payable to) external nonReentrant onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        if (pendingWithdrawAmount == 0) revert NoPendingWithdraw();
        if (block.timestamp < withdrawUnlockTime) revert UnbondNotReady();

        uint256 amt = pendingWithdrawAmount <= activeBond ? pendingWithdrawAmount : activeBond;
        amt = _alignTinybar(amt);

        pendingWithdrawAmount = 0;
        withdrawUnlockTime = 0;
        if (amt == 0) revert NoPendingWithdraw();

        activeBond -= amt;
        emit WithdrawCompleted(to, amt);

        (bool ok,) = to.call{value: amt}("");
        if (!ok) revert TransferFailed();
    }

    // -------------------------------------------------------------------------
    // Internal Verification & Slashing
    // -------------------------------------------------------------------------

    function ticketDigest(FeePassTypes.PassTicket calldata ticket) public view returns (bytes32) {
        return FeePassTypes.toTypedDataHash(
            TARGET_DOMAIN_SEPARATOR, FeePassTypes.hashPassTicket(ticket)
        );
    }

    function _verifyAgentTicket(FeePassTypes.PassTicket calldata ticket, bytes calldata sig)
        internal
        view
        returns (bytes32 digest)
    {
        digest = ticketDigest(ticket);
        (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecover(digest, sig);
        if (err != ECDSA.RecoverError.NoError || recovered != PASS_SIGNER) {
            revert InvalidSignature();
        }
    }

    function _executeSlash(bytes32 proofId, address challenger, uint8 crimeCode) internal nonReentrant {
        if (slashedProofs[proofId]) revert ProofAlreadySlashed();

        uint256 totalSlash = _alignTinybar((activeBond * SLASH_BPS) / BPS_DENOM);
        if (totalSlash < MIN_UNIT && activeBond >= MIN_UNIT) {
            totalSlash = _alignTinybar(activeBond);
        }
        if (totalSlash < MIN_UNIT) revert InsufficientBondToSlash();

        uint256 bounty = _alignTinybar((totalSlash * BOUNTY_BPS) / BPS_DENOM);
        uint256 burnAmt = totalSlash - bounty;

        // Strict CEI: commit all accounting & emit primary slash event before external bounty call
        slashedProofs[proofId] = true;
        activeBond -= totalSlash;
        if (pendingWithdrawAmount > activeBond) {
            pendingWithdrawAmount = activeBond;
        }
        totalPermanentlyBurned += burnAmt;
        emit BondSlashed(proofId, challenger, crimeCode, burnAmt, bounty);

        if (bounty > 0) {
            (bool ok,) = payable(challenger).call{value: bounty}("");
            if (!ok) {
                claimableBounty[challenger] += bounty;
                totalClaimableBounties += bounty;
                emit BountyCreditedForPull(challenger, bounty);
            }
        }
    }

    function _alignTinybar(uint256 amt) internal view returns (uint256) {
        return amt - (amt % MIN_UNIT);
    }
}
