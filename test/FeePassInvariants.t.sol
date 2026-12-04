// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {PoolManager} from "@uniswap/v4-core/src/PoolManager.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {BeforeSwapDelta} from "@uniswap/v4-core/src/types/BeforeSwapDelta.sol";
import {SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {LPFeeLibrary} from "@uniswap/v4-core/src/libraries/LPFeeLibrary.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {HookMiner} from "@uniswap/v4-periphery/test/shared/HookMiner.sol";

import {FeePassHook} from "../src/FeePassHook.sol";
import {FeePassSubregistry} from "../src/FeePassSubregistry.sol";
import {HonestyBondVault} from "../src/HonestyBondVault.sol";
import {FeePassTypes} from "../src/FeePassTypes.sol";
import {IEnsV2Registry} from "../src/interfaces/IEnsV2Registry.sol";

contract FeePassInvariantHandler is Test {
    using PoolIdLibrary for PoolKey;

    uint256 internal constant AGENT_PK = 0xA11CE;
    uint256 internal constant HOLDER_PK = 0xB0B;
    bytes32 internal constant ROOT_NODE = keccak256("feepass.eth");
    uint128 internal constant MAX_N0 = 10 ether;
    uint128 internal constant MAX_N1 = 25_000e6;

    PoolManager public manager;
    FeePassHook public hook;
    FeePassSubregistry public ens;
    HonestyBondVault public vault;
    PoolKey public poolKey;
    PoolId public poolId;

    address public holder;
    bytes32 public activePassDigest;
    uint256 public ghostPrevBurned;
    bool public ghostSwapEverReverted;
    bool public ghostSwappedPairReplayed;
    uint256 public nextNonce = 1;
    uint64 public nextWindow = 1;

    constructor() {
        vm.warp(1_765_000_000);
        address agentSigner = vm.addr(AGENT_PK);
        holder = vm.addr(HOLDER_PK);

        manager = new PoolManager(address(this));
        ens = new FeePassSubregistry(address(this), address(this), address(0));

        uint160 flags = uint160(Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_SWAP_FLAG);
        bytes memory ctorArgs = abi.encode(
            IPoolManager(address(manager)),
            address(this),
            agentSigner,
            IEnsV2Registry(address(ens)),
            ROOT_NODE,
            address(this),
            FeePassTypes.DEFAULT_VIP_ROLE,
            uint256(1e18),
            uint256(1e6)
        );
        (, bytes32 salt) = HookMiner.find(address(this), flags, type(FeePassHook).creationCode, ctorArgs);
        hook = new FeePassHook{salt: salt}(
            IPoolManager(address(manager)),
            address(this),
            agentSigner,
            IEnsV2Registry(address(ens)),
            ROOT_NODE,
            address(this),
            FeePassTypes.DEFAULT_VIP_ROLE,
            1e18,
            1e6
        );

        poolKey = PoolKey({
            currency0: Currency.wrap(address(0x1000)),
            currency1: Currency.wrap(address(0x2000)),
            fee: LPFeeLibrary.DYNAMIC_FEE_FLAG,
            tickSpacing: 60,
            hooks: IHooks(address(hook))
        });
        poolId = poolKey.toId();
        manager.initialize(poolKey, 79228162514264337593543950336);

        uint64 nowTs = uint64(block.timestamp);
        ens.mintSlot("vip-1", holder, FeePassTypes.DEFAULT_VIP_ROLE, nowTs + 585);
        FeePassTypes.PassTicket memory ticket = FeePassTypes.PassTicket({
            poolId: PoolId.unwrap(poolId),
            windowId: 1,
            slotId: 1,
            slotLabelHash: keccak256("vip-1"),
            holder: holder,
            maxNotional0: MAX_N0,
            maxNotional1: MAX_N1,
            issuedAt: nowTs,
            expiry: nowTs + 585,
            feeBps: 500
        });
        activePassDigest =
            FeePassTypes.toTypedDataHash(hook.DOMAIN_SEPARATOR(), FeePassTypes.hashPassTicket(ticket));

        vault = new HonestyBondVault(
            address(this), agentSigner, address(hook), PoolId.unwrap(poolId), MAX_N0, MAX_N1, 1 days, 2_500
        );
        vm.deal(address(this), 1_000 ether);
        vault.depositBond{value: 50 ether}();
    }

    function actionSetPublicFee(uint24 fee) external {
        fee = uint24(bound(fee, hook.MIN_PUBLIC_FEE(), hook.MAX_PUBLIC_FEE()));
        hook.setDynamicPublicFee(fee);
    }

    function actionFuzzedBeforeSwapRaw(bytes calldata arbitraryHookData, int256 amount, bool zeroForOne)
        external
    {
        vm.prank(address(manager));
        try hook.beforeSwap(
            address(this),
            poolKey,
            SwapParams({
                zeroForOne: zeroForOne,
                amountSpecified: amount,
                sqrtPriceLimitX96: zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
            }),
            arbitraryHookData
        ) returns (bytes4, BeforeSwapDelta, uint24) {} catch {
            ghostSwapEverReverted = true;
        }
    }

    function actionValidVipSwap(uint128 amtIn, bool zeroForOne) external {
        uint256 cap = zeroForOne ? uint256(MAX_N0) : uint256(MAX_N1);
        uint256 bounded = bound(uint256(amtIn), 1, cap);
        int256 amountSpecified = -int256(bounded);

        uint64 nowTs = 1_765_000_000;
        uint64 expiry = nowTs + 585;
        bytes32 slotLabelHash = keccak256("vip-1");
        uint256 nonce = nextNonce++;

        (uint8 av, bytes32 ar, bytes32 as_) = vm.sign(AGENT_PK, activePassDigest);
        bytes32 passNode = keccak256(abi.encodePacked(ROOT_NODE, slotLabelHash));
        bytes32 holderDigest = FeePassTypes.toTypedDataHash(
            hook.DOMAIN_SEPARATOR(),
            FeePassTypes.hashHolderSwapAuth(passNode, zeroForOne, amountSpecified, nonce)
        );
        (uint8 hv, bytes32 hr, bytes32 hs) = vm.sign(HOLDER_PK, holderDigest);

        bytes memory raw = bytes.concat(
            abi.encode(
                uint256(1), uint256(1), slotLabelHash, uint256(uint160(holder)),
                uint256(MAX_N0), uint256(MAX_N1), uint256(nowTs), uint256(expiry)
            ),
            abi.encode(
                uint256(500), nonce, ar, as_, uint256(av), hr, hs, uint256(hv)
            )
        );

        vm.prank(address(manager));
        try hook.beforeSwap(
            address(this),
            poolKey,
            SwapParams({
                zeroForOne: zeroForOne,
                amountSpecified: amountSpecified,
                sqrtPriceLimitX96: zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
            }),
            raw
        ) returns (bytes4, BeforeSwapDelta, uint24) {} catch {
            ghostSwapEverReverted = true;
        }
    }

    function actionDepositBond(uint256 tinybars) external {
        tinybars = bound(tinybars, 1, 10e8); // 1 tinybar to 10 HBAR
        uint256 weiAmt = tinybars * vault.TINYBAR_WEI();
        vm.deal(address(this), address(this).balance + weiAmt);
        vault.depositBond{value: weiAmt}();
    }

    function actionSlashEquivocationAndTrySwappedReplay() external {
        if (vault.activeBond() < vault.TINYBAR_WEI()) return;
        uint64 win = nextWindow++;
        uint64 nowTs = uint64(block.timestamp);

        FeePassTypes.PassTicket memory a = FeePassTypes.PassTicket({
            poolId: PoolId.unwrap(poolId),
            windowId: win,
            slotId: 4,
            slotLabelHash: keccak256("vip-4"),
            holder: address(0xAAA1),
            maxNotional0: MAX_N0,
            maxNotional1: MAX_N1,
            issuedAt: nowTs,
            expiry: nowTs + 585,
            feeBps: 500
        });
        FeePassTypes.PassTicket memory b = FeePassTypes.PassTicket({
            poolId: PoolId.unwrap(poolId),
            windowId: win,
            slotId: 4,
            slotLabelHash: keccak256("vip-4"),
            holder: address(0xAAA2),
            maxNotional0: MAX_N0,
            maxNotional1: MAX_N1,
            issuedAt: nowTs,
            expiry: nowTs + 585,
            feeBps: 500
        });

        (uint8 va, bytes32 ra, bytes32 sa) = vm.sign(AGENT_PK, vault.ticketDigest(a));
        (uint8 vb, bytes32 rb, bytes32 sb) = vm.sign(AGENT_PK, vault.ticketDigest(b));
        bytes memory sigA = abi.encodePacked(ra, sa, va);
        bytes memory sigB = abi.encodePacked(rb, sb, vb);

        ghostPrevBurned = vault.totalPermanentlyBurned();
        vm.prank(address(0xBEEF));
        vault.slashEquivocation(a, sigA, b, sigB);

        // Attempt swapped-order replay (B, A) — MUST revert!
        vm.prank(address(0xBEEF));
        try vault.slashEquivocation(b, sigB, a, sigA) {
            ghostSwappedPairReplayed = true;
        } catch {}
    }

    function actionOwnerUnbondCycle(uint256 fractionBps) external {
        uint256 active = vault.activeBond();
        if (active < vault.TINYBAR_WEI()) return;
        fractionBps = bound(fractionBps, 100, 10_000);
        uint256 amt = (((active * fractionBps) / 10_000) / vault.TINYBAR_WEI()) * vault.TINYBAR_WEI();
        if (amt < vault.TINYBAR_WEI()) return;

        vault.requestWithdraw(amt);
        vm.warp(block.timestamp + 1 days);
        if (vault.pendingWithdrawAmount() > 0 && vault.activeBond() >= vault.TINYBAR_WEI()) {
            vault.completeWithdraw(payable(address(0xD00D)));
        }
    }
}

contract FeePassInvariantsTest is StdInvariant, Test {
    FeePassInvariantHandler internal handler;

    function setUp() public {
        handler = new FeePassInvariantHandler();
        targetContract(address(handler));
    }

    function invariant_hookOnlyCallableByPoolManager() public {
        FeePassHook hook = handler.hook();
        vm.prank(address(0xBAD));
        vm.expectRevert(FeePassHook.NotPoolManager.selector);
        hook.beforeSwap(
            address(this),
            PoolKey({
                currency0: Currency.wrap(address(0x1000)),
                currency1: Currency.wrap(address(0x2000)),
                fee: LPFeeLibrary.DYNAMIC_FEE_FLAG,
                tickSpacing: 60,
                hooks: IHooks(address(hook))
            }),
            SwapParams({zeroForOne: true, amountSpecified: -1e18, sqrtPriceLimitX96: TickMath.MIN_SQRT_PRICE + 1}),
            ""
        );
    }

    function invariant_hookNeverBricksValidSwap() public view {
        assertFalse(handler.ghostSwapEverReverted(), "beforeSwap must NEVER revert on valid or malformed hookData");
        uint24 fee = handler.hook().publicDynamicFee();
        assertGe(fee, handler.hook().MIN_PUBLIC_FEE());
        assertLe(fee, handler.hook().MAX_PUBLIC_FEE());
    }

    function invariant_normalizedDualDirectionCeilBudgetNeverExceeds1e18() public view {
        assertLe(
            handler.hook().usedBudget18(handler.activePassDigest()),
            handler.hook().BUDGET_SCALE(),
            "Normalized VIP budget must never exceed 1e18"
        );
    }

    function invariant_burnedHbarStrictlyMonotonicAndUnwithdrawable() public view {
        HonestyBondVault v = handler.vault();
        assertGe(v.totalPermanentlyBurned(), handler.ghostPrevBurned(), "Burned HBAR must be monotonic");
        assertEq(v.totalPermanentlyBurned() % v.TINYBAR_WEI(), 0, "Burned HBAR must stay tinybar-aligned");
        assertGe(
            address(v).balance,
            v.activeBond() + v.totalPermanentlyBurned() + v.totalClaimableBounties(),
            "Vault must stay strictly solvent"
        );
    }

    function invariant_equivocationOrderInvariantCannotReplaySwappedPair() public view {
        assertFalse(
            handler.ghostSwappedPairReplayed(),
            "Swapped (B,A) equivocation replay must never succeed"
        );
    }
}
