// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {BeforeSwapDelta, BeforeSwapDeltaLibrary} from "@uniswap/v4-core/src/types/BeforeSwapDelta.sol";
import {ModifyLiquidityParams, SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {LPFeeLibrary} from "@uniswap/v4-core/src/libraries/LPFeeLibrary.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import {IEnsV2Registry} from "./interfaces/IEnsV2Registry.sol";
import {FeePassTypes} from "./FeePassTypes.sol";

/// @title FeePassHook
/// @notice Uniswap v4 dynamic-fee tollbooth & ENSv2 VIP-pass verifier.
///         Non-VIP traffic pays a bounded dynamic fee (0.30% - 0.80%).
///         Holders of 1 of 10 scarce live ENSv2 VIP passes pay 0.05% (6x-16x discount).
///         Strictly enables ONLY `BEFORE_INITIALIZE_FLAG | BEFORE_SWAP_FLAG` (zero delta flags).
contract FeePassHook is IHooks, IUnlockCallback, Ownable2Step, ReentrancyGuardTransient {
    using PoolIdLibrary for PoolKey;
    using LPFeeLibrary for uint24;
    using SafeERC20 for IERC20;

    // -------------------------------------------------------------------------
    // Constants
    // -------------------------------------------------------------------------
    uint24 public constant MIN_PUBLIC_FEE = 3_000; // 0.30%
    uint24 public constant MAX_PUBLIC_FEE = 8_000; // 0.80%
    uint24 public constant VIP_FEE = 500; // 0.05%
    uint8 public constant MAX_SLOTS = 10;
    uint64 public constant MAX_TTL = 600; // 10 minutes
    uint256 public constant BUDGET_SCALE = 1e18;
    uint256 public constant ENS_CALL_GAS = 40_000;

    // -------------------------------------------------------------------------
    // Immutables (saves cold SLOAD gas on every swap)
    // -------------------------------------------------------------------------
    IPoolManager public immutable poolManager;
    address public immutable PASS_SIGNER;
    IEnsV2Registry public immutable ENS_REGISTRY;
    bytes32 public immutable FEEPASS_ROOT_NODE;
    address public immutable AUTHORIZED_INITIALIZER;
    uint256 public immutable VIP_ROLE;
    uint256 public immutable MAX_SINGLE_DONATE_0;
    uint256 public immutable MAX_SINGLE_DONATE_1;
    bytes32 public immutable DOMAIN_SEPARATOR;

    // -------------------------------------------------------------------------
    // Mutable Storage (Slot 0 tightly packed)
    // -------------------------------------------------------------------------
    uint24 public publicDynamicFee;
    bool public poolLocked;
    PoolId public authorizedPoolId;

    mapping(address holder => mapping(uint256 nonce => bool used)) public usedSwapNonce;
    mapping(bytes32 passDigest => uint256 used18) public usedBudget18;

    // -------------------------------------------------------------------------
    // Errors
    // -------------------------------------------------------------------------
    error NotPoolManager();
    error HookNotImplemented();
    error ZeroAddress();
    error InvalidRoleBitmap();
    error InvalidDonateCap();
    error PoolMustUseDynamicFee();
    error PoolAlreadyLocked();
    error UnauthorizedInitializer();
    error FeeOutOfBounds();
    error UnauthorizedPool();
    error ZeroDonation();
    error DonateExceedsCap();
    error ZeroInRangeLiquidity();
    error InsufficientNativeValue();
    error RefundFailed();

    // -------------------------------------------------------------------------
    // Events
    // -------------------------------------------------------------------------
    event PoolAuthorized(PoolId indexed poolId);
    event DynamicPublicFeeUpdated(uint24 oldFee, uint24 newFee);
    event VipSwapExecuted(
        bytes32 indexed passNode,
        address indexed holder,
        uint8 slotId,
        uint256 absAmount,
        uint256 budgetUsed18
    );
    event ProfitDonatedToLPs(uint256 amount0, uint256 amount1);

    // -------------------------------------------------------------------------
    // Internal decode struct (zero abi.decode revert surface)
    // -------------------------------------------------------------------------
    struct DecodedHookData {
        uint64 windowId;
        uint8 slotId;
        bytes32 slotLabelHash;
        address holder;
        uint128 maxNotional0;
        uint128 maxNotional1;
        uint64 issuedAt;
        uint64 expiry;
        uint24 feeBps;
        uint256 swapNonce;
        bytes32 agentR;
        bytes32 agentS;
        uint8 agentV;
        bytes32 holderR;
        bytes32 holderS;
        uint8 holderV;
    }

    modifier onlyPoolManager() {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        _;
    }

    constructor(
        IPoolManager _poolManager,
        address _owner,
        address _passSigner,
        IEnsV2Registry _ensRegistry,
        bytes32 _feepassRootNode,
        address _authorizedInitializer,
        uint256 _vipRole,
        uint256 _maxSingleDonate0,
        uint256 _maxSingleDonate1
    ) Ownable(_owner) {
        if (
            address(_poolManager) == address(0) || _owner == address(0) || _passSigner == address(0)
                || address(_ensRegistry) == address(0) || _authorizedInitializer == address(0)
        ) revert ZeroAddress();
        if (_vipRole == 0 || (_vipRole & FeePassTypes.EAC_ALL_ROLES) != _vipRole) {
            revert InvalidRoleBitmap();
        }
        if (_maxSingleDonate0 == 0 || _maxSingleDonate1 == 0) revert InvalidDonateCap();

        poolManager = _poolManager;
        PASS_SIGNER = _passSigner;
        ENS_REGISTRY = _ensRegistry;
        FEEPASS_ROOT_NODE = _feepassRootNode;
        AUTHORIZED_INITIALIZER = _authorizedInitializer;
        VIP_ROLE = _vipRole;
        MAX_SINGLE_DONATE_0 = _maxSingleDonate0;
        MAX_SINGLE_DONATE_1 = _maxSingleDonate1;
        publicDynamicFee = MIN_PUBLIC_FEE;
        DOMAIN_SEPARATOR =
            FeePassTypes.computeDomainSeparator(FeePassTypes.SEPOLIA_CHAIN_ID, address(this));

        Hooks.validateHookPermissions(this, getHookPermissions());
    }

    function getHookPermissions() public pure returns (Hooks.Permissions memory) {
        return Hooks.Permissions({
            beforeInitialize: true,
            afterInitialize: false,
            beforeAddLiquidity: false,
            afterAddLiquidity: false,
            beforeRemoveLiquidity: false,
            afterRemoveLiquidity: false,
            beforeSwap: true,
            afterSwap: false,
            beforeDonate: false,
            afterDonate: false,
            beforeSwapReturnDelta: false,
            afterSwapReturnDelta: false,
            afterAddLiquidityReturnDelta: false,
            afterRemoveLiquidityReturnDelta: false
        });
    }

    /// @notice Updates the fallback dynamic public fee within [3000, 8000] (0.30% - 0.80%).
    function setDynamicPublicFee(uint24 newFee) external onlyOwner {
        if (newFee < MIN_PUBLIC_FEE || newFee > MAX_PUBLIC_FEE) revert FeeOutOfBounds();
        uint24 oldFee = publicDynamicFee;
        publicDynamicFee = newFee;
        emit DynamicPublicFeeUpdated(oldFee, newFee);
    }

    // -------------------------------------------------------------------------
    // Uniswap v4 Hook Callbacks
    // -------------------------------------------------------------------------

    /// @inheritdoc IHooks
    function beforeInitialize(address sender, PoolKey calldata key, uint160)
        external
        override
        onlyPoolManager
        returns (bytes4)
    {
        if (!key.fee.isDynamicFee()) revert PoolMustUseDynamicFee();
        if (poolLocked) revert PoolAlreadyLocked();
        if (sender != AUTHORIZED_INITIALIZER) revert UnauthorizedInitializer();

        authorizedPoolId = key.toId();
        poolLocked = true;
        emit PoolAuthorized(authorizedPoolId);
        return IHooks.beforeInitialize.selector;
    }

    /// @inheritdoc IHooks
    /// @dev 100% non-bricking read-first VIP verification. Any invalid, malformed, expired,
    ///      un-minted, over-budget, or exactOutput swap cleanly falls back to `clampedPublicFee`
    ///      with zero dirty storage writes.
    function beforeSwap(
        address,
        PoolKey calldata key,
        SwapParams calldata params,
        bytes calldata hookData
    ) external override onlyPoolManager returns (bytes4, BeforeSwapDelta, uint24) {
        uint24 fallbackFee = _clampedPublicFee() | LPFeeLibrary.OVERRIDE_FEE_FLAG;

        // 1. Authorized pool & exactInput-only guard (no int256.min overflow)
        if (!poolLocked || PoolId.unwrap(key.toId()) != PoolId.unwrap(authorizedPoolId)) {
            return (IHooks.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, fallbackFee);
        }
        if (params.amountSpecified >= 0 || params.amountSpecified == type(int256).min) {
            return (IHooks.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, fallbackFee);
        }

        // 2. Dirty-bit-proof 512-byte raw calldataload decode (zero abi.decode reverts)
        (bool ok, DecodedHookData memory d) = _decodeHookData(hookData);
        if (!ok) {
            return (IHooks.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, fallbackFee);
        }

        // 3. Directional notional bound (prevents 18-dec vs 6-dec mismatch & div-by-zero)
        uint256 absAmount = uint256(-params.amountSpecified);
        uint256 maxDir = params.zeroForOne ? uint256(d.maxNotional0) : uint256(d.maxNotional1);
        if (absAmount > maxDir) {
            return (IHooks.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, fallbackFee);
        }

        // 4. Read-only nonce check BEFORE mutating any state
        if (usedSwapNonce[d.holder][d.swapNonce]) {
            return (IHooks.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, fallbackFee);
        }

        // 5. Dual EIP-712 verification (agent ticket + holder per-swap auth) via non-reverting tryRecover
        bytes32 passDigest = FeePassTypes.toTypedDataHash(
            DOMAIN_SEPARATOR,
            FeePassTypes.hashPassTicket(
                FeePassTypes.PassTicket({
                    poolId: PoolId.unwrap(authorizedPoolId),
                    windowId: d.windowId,
                    slotId: d.slotId,
                    slotLabelHash: d.slotLabelHash,
                    holder: d.holder,
                    maxNotional0: d.maxNotional0,
                    maxNotional1: d.maxNotional1,
                    issuedAt: d.issuedAt,
                    expiry: d.expiry,
                    feeBps: d.feeBps
                })
            )
        );

        (address recoveredAgent, ECDSA.RecoverError errAgent,) =
            ECDSA.tryRecover(passDigest, d.agentV, d.agentR, d.agentS);
        if (errAgent != ECDSA.RecoverError.NoError || recoveredAgent != PASS_SIGNER) {
            return (IHooks.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, fallbackFee);
        }

        bytes32 passNode = keccak256(abi.encodePacked(FEEPASS_ROOT_NODE, d.slotLabelHash));
        bytes32 holderDigest = FeePassTypes.toTypedDataHash(
            DOMAIN_SEPARATOR,
            FeePassTypes.hashHolderSwapAuth(passNode, params.zeroForOne, params.amountSpecified, d.swapNonce)
        );
        (address recoveredHolder, ECDSA.RecoverError errHolder,) =
            ECDSA.tryRecover(holderDigest, d.holderV, d.holderR, d.holderS);
        if (errHolder != ECDSA.RecoverError.NoError || recoveredHolder != d.holder) {
            return (IHooks.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, fallbackFee);
        }

        // 6. Gas-capped live ENSv2 PermissionedRegistry EAC check
        try ENS_REGISTRY.hasRoles{gas: ENS_CALL_GAS}(uint256(d.slotLabelHash), VIP_ROLE, d.holder) returns (
            bool active
        ) {
            if (!active) {
                return (IHooks.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, fallbackFee);
            }
        } catch {
            return (IHooks.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, fallbackFee);
        }

        // 7. Ceiling-rounded normalized dual-direction budget check (blocks 1-wei dust bypass)
        uint256 deltaBps18 = Math.mulDiv(absAmount, BUDGET_SCALE, maxDir, Math.Rounding.Ceil);
        uint256 newUsed = usedBudget18[passDigest] + deltaBps18;
        if (newUsed > BUDGET_SCALE) {
            return (IHooks.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, fallbackFee);
        }

        // 8. Atomic state commit strictly AFTER all read-only checks succeed
        usedSwapNonce[d.holder][d.swapNonce] = true;
        usedBudget18[passDigest] = newUsed;

        emit VipSwapExecuted(passNode, d.holder, d.slotId, absAmount, newUsed);
        return (IHooks.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, VIP_FEE | LPFeeLibrary.OVERRIDE_FEE_FLAG);
    }

    // -------------------------------------------------------------------------
    // Micro LP Revenue Share (Anti-JIT Capped + Liquidity Checked + Unlock Settle)
    // -------------------------------------------------------------------------

    /// @notice Donates capped micro-revenue to in-range LPs of the authorized pool.
    function donateProfitToLPs(PoolKey calldata key, uint256 amount0, uint256 amount1)
        external
        payable
        nonReentrant
    {
        if (!poolLocked || PoolId.unwrap(key.toId()) != PoolId.unwrap(authorizedPoolId)) {
            revert UnauthorizedPool();
        }
        if (amount0 == 0 && amount1 == 0) revert ZeroDonation();
        if (amount0 > MAX_SINGLE_DONATE_0 || amount1 > MAX_SINGLE_DONATE_1) {
            revert DonateExceedsCap();
        }
        if (StateLibrary.getLiquidity(poolManager, authorizedPoolId) == 0) {
            revert ZeroInRangeLiquidity();
        }

        uint256 nativeNeeded = key.currency0.isAddressZero() ? amount0 : 0;
        if (msg.value < nativeNeeded) revert InsufficientNativeValue();

        if (!key.currency0.isAddressZero() && amount0 > 0) {
            IERC20(Currency.unwrap(key.currency0)).safeTransferFrom(msg.sender, address(this), amount0);
        }
        if (amount1 > 0) {
            IERC20(Currency.unwrap(key.currency1)).safeTransferFrom(msg.sender, address(this), amount1);
        }

        poolManager.unlock(abi.encode(key, amount0, amount1));

        uint256 refund = msg.value - nativeNeeded;
        if (refund > 0) {
            (bool sent,) = payable(msg.sender).call{value: refund}("");
            if (!sent) revert RefundFailed();
        }

        emit ProfitDonatedToLPs(amount0, amount1);
    }

    /// @inheritdoc IUnlockCallback
    function unlockCallback(bytes calldata data) external override onlyPoolManager returns (bytes memory) {
        (PoolKey memory key, uint256 amount0, uint256 amount1) =
            abi.decode(data, (PoolKey, uint256, uint256));

        poolManager.donate(key, amount0, amount1, "");

        if (amount0 > 0) {
            if (key.currency0.isAddressZero()) {
                poolManager.settle{value: amount0}();
            } else {
                poolManager.sync(key.currency0);
                IERC20(Currency.unwrap(key.currency0)).safeTransfer(address(poolManager), amount0);
                poolManager.settle();
            }
        }
        if (amount1 > 0) {
            poolManager.sync(key.currency1);
            IERC20(Currency.unwrap(key.currency1)).safeTransfer(address(poolManager), amount1);
            poolManager.settle();
        }
        return "";
    }

    // -------------------------------------------------------------------------
    // Internal Helpers
    // -------------------------------------------------------------------------

    function _clampedPublicFee() internal view returns (uint24 fee) {
        fee = publicDynamicFee;
        if (fee < MIN_PUBLIC_FEE) return MIN_PUBLIC_FEE;
        if (fee > MAX_PUBLIC_FEE) return MAX_PUBLIC_FEE;
    }

    function _decodeHookData(bytes calldata hookData)
        internal
        view
        returns (bool ok, DecodedHookData memory d)
    {
        if (hookData.length != 512) return (false, d);

        uint256 w0;
        uint256 w1;
        uint256 w2;
        uint256 w3;
        uint256 w4;
        uint256 w5;
        uint256 w6;
        uint256 w7;
        uint256 w8;
        uint256 w9;
        uint256 w10;
        uint256 w11;
        uint256 w12;
        uint256 w13;
        uint256 w14;
        uint256 w15;

        assembly {
            let base := hookData.offset
            w0 := calldataload(base)
            w1 := calldataload(add(base, 0x20))
            w2 := calldataload(add(base, 0x40))
            w3 := calldataload(add(base, 0x60))
            w4 := calldataload(add(base, 0x80))
            w5 := calldataload(add(base, 0xa0))
            w6 := calldataload(add(base, 0xc0))
            w7 := calldataload(add(base, 0xe0))
            w8 := calldataload(add(base, 0x100))
            w9 := calldataload(add(base, 0x120))
            w10 := calldataload(add(base, 0x140))
            w11 := calldataload(add(base, 0x160))
            w12 := calldataload(add(base, 0x180))
            w13 := calldataload(add(base, 0x1a0))
            w14 := calldataload(add(base, 0x1c0))
            w15 := calldataload(add(base, 0x1e0))
        }

        if (w0 >> 64 != 0) return (false, d);
        if (w1 == 0 || w1 > MAX_SLOTS) return (false, d);
        if (w3 == 0 || w3 >> 160 != 0) return (false, d);
        if (w4 == 0 || w4 >> 128 != 0) return (false, d);
        if (w5 == 0 || w5 >> 128 != 0) return (false, d);
        if (w6 >> 64 != 0 || w7 >> 64 != 0) return (false, d);
        if (w7 <= w6 || (w7 - w6) > MAX_TTL || block.timestamp > w7) return (false, d);
        if (w8 != VIP_FEE) return (false, d);
        if (w12 != 27 && w12 != 28) return (false, d);
        if (w15 != 27 && w15 != 28) return (false, d);

        d.windowId = uint64(w0);
        d.slotId = uint8(w1);
        d.slotLabelHash = bytes32(w2);
        d.holder = address(uint160(w3));
        d.maxNotional0 = uint128(w4);
        d.maxNotional1 = uint128(w5);
        d.issuedAt = uint64(w6);
        d.expiry = uint64(w7);
        d.feeBps = uint24(w8);
        d.swapNonce = w9;
        d.agentR = bytes32(w10);
        d.agentS = bytes32(w11);
        d.agentV = uint8(w12);
        d.holderR = bytes32(w13);
        d.holderS = bytes32(w14);
        d.holderV = uint8(w15);
        return (true, d);
    }

    // -------------------------------------------------------------------------
    // Unused IHooks entrypoints (never enabled in CREATE2 permission bits)
    // -------------------------------------------------------------------------

    function afterInitialize(address, PoolKey calldata, uint160, int24)
        external
        view
        override
        onlyPoolManager
        returns (bytes4)
    {
        revert HookNotImplemented();
    }

    function beforeAddLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata)
        external
        view
        override
        onlyPoolManager
        returns (bytes4)
    {
        revert HookNotImplemented();
    }

    function afterAddLiquidity(
        address,
        PoolKey calldata,
        ModifyLiquidityParams calldata,
        BalanceDelta,
        BalanceDelta,
        bytes calldata
    ) external view override onlyPoolManager returns (bytes4, BalanceDelta) {
        revert HookNotImplemented();
    }

    function beforeRemoveLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata)
        external
        view
        override
        onlyPoolManager
        returns (bytes4)
    {
        revert HookNotImplemented();
    }

    function afterRemoveLiquidity(
        address,
        PoolKey calldata,
        ModifyLiquidityParams calldata,
        BalanceDelta,
        BalanceDelta,
        bytes calldata
    ) external view override onlyPoolManager returns (bytes4, BalanceDelta) {
        revert HookNotImplemented();
    }

    function afterSwap(address, PoolKey calldata, SwapParams calldata, BalanceDelta, bytes calldata)
        external
        view
        override
        onlyPoolManager
        returns (bytes4, int128)
    {
        revert HookNotImplemented();
    }

    function beforeDonate(address, PoolKey calldata, uint256, uint256, bytes calldata)
        external
        view
        override
        onlyPoolManager
        returns (bytes4)
    {
        revert HookNotImplemented();
    }

    function afterDonate(address, PoolKey calldata, uint256, uint256, bytes calldata)
        external
        view
        override
        onlyPoolManager
        returns (bytes4)
    {
        revert HookNotImplemented();
    }
}
