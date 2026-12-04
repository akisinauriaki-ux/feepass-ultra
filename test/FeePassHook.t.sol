// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {PoolManager} from "@uniswap/v4-core/src/PoolManager.sol";
import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";
import {PoolModifyLiquidityTest} from "@uniswap/v4-core/src/test/PoolModifyLiquidityTest.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {BeforeSwapDelta} from "@uniswap/v4-core/src/types/BeforeSwapDelta.sol";
import {ModifyLiquidityParams, SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {LPFeeLibrary} from "@uniswap/v4-core/src/libraries/LPFeeLibrary.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {HookMiner} from "@uniswap/v4-periphery/test/shared/HookMiner.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

import {FeePassHook} from "../src/FeePassHook.sol";
import {FeePassSubregistry} from "../src/FeePassSubregistry.sol";
import {FeePassTypes} from "../src/FeePassTypes.sol";
import {IEnsV2Registry} from "../src/interfaces/IEnsV2Registry.sol";

contract MockToken is ERC20 {
    uint8 private immutable _dec;

    constructor(string memory name_, string memory symbol_, uint8 dec_) ERC20(name_, symbol_) {
        _dec = dec_;
    }

    function decimals() public view override returns (uint8) {
        return _dec;
    }

    function mint(address to, uint256 amt) external {
        _mint(to, amt);
    }
}

contract GasBombEnsMock is IEnsV2Registry {
    function hasRoles(uint256, uint256, address) external pure override returns (bool) {
        uint256 x;
        for (uint256 i = 0; i < 10_000; i++) {
            x += uint256(keccak256(abi.encodePacked(i, x)));
        }
        return x > 0;
    }

    function getExpiry(uint256) external pure override returns (uint64) {
        revert("ENS down");
    }
}

contract FeePassHookTest is Test {
    using PoolIdLibrary for PoolKey;

    address internal constant CREATE2_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    uint160 internal constant SQRT_PRICE_1_1 = 79228162514264337593543950336;
    bytes32 internal constant ROOT_NODE = keccak256("feepass.eth");

    uint256 internal constant AGENT_PK = 0xA11CE;
    uint256 internal constant HOLDER_PK = 0xB0B;
    address internal agentSigner;
    address internal holder;

    PoolManager internal manager;
    PoolSwapTest internal swapRouter;
    PoolModifyLiquidityTest internal lpRouter;
    MockToken internal token0;
    MockToken internal token1;
    FeePassSubregistry internal ens;
    FeePassHook internal hook;
    PoolKey internal poolKey;
    PoolId internal poolId;

    function setUp() public {
        vm.warp(1_765_000_000);
        agentSigner = vm.addr(AGENT_PK);
        holder = vm.addr(HOLDER_PK);

        manager = new PoolManager(address(this));
        swapRouter = new PoolSwapTest(manager);
        lpRouter = new PoolModifyLiquidityTest(manager);

        MockToken a = new MockToken("Mock WETH", "mWETH", 18);
        MockToken b = new MockToken("Mock USDC", "mUSDC", 6);
        if (address(a) < address(b)) {
            token0 = a;
            token1 = b;
        } else {
            token0 = b;
            token1 = a;
        }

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
        (address expectedHook, bytes32 salt) =
            HookMiner.find(address(this), flags, type(FeePassHook).creationCode, ctorArgs);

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
        assertEq(address(hook), expectedHook, "CREATE2 hook address mismatch");

        poolKey = PoolKey({
            currency0: Currency.wrap(address(token0)),
            currency1: Currency.wrap(address(token1)),
            fee: LPFeeLibrary.DYNAMIC_FEE_FLAG,
            tickSpacing: 60,
            hooks: IHooks(address(hook))
        });
        poolId = poolKey.toId();
        manager.initialize(poolKey, SQRT_PRICE_1_1);

        // Mint & add liquidity
        token0.mint(address(this), 1_000_000 ether);
        token1.mint(address(this), 1_000_000 ether);
        token0.approve(address(lpRouter), type(uint256).max);
        token1.approve(address(lpRouter), type(uint256).max);
        token0.approve(address(swapRouter), type(uint256).max);
        token1.approve(address(swapRouter), type(uint256).max);
        token0.approve(address(hook), type(uint256).max);
        token1.approve(address(hook), type(uint256).max);

        lpRouter.modifyLiquidity(
            poolKey,
            ModifyLiquidityParams({
                tickLower: -600,
                tickUpper: 600,
                liquidityDelta: 100_000 ether,
                salt: bytes32(0)
            }),
            ""
        );
    }

    function _buildSignedHookData(
        uint64 windowId,
        uint8 slotId,
        string memory label,
        address passHolder,
        uint256 holderPk,
        uint128 maxN0,
        uint128 maxN1,
        uint64 issuedAt,
        uint64 expiry,
        uint24 feeBps,
        bool zeroForOne,
        int256 amountSpecified,
        uint256 swapNonce
    ) internal view returns (bytes memory, bytes32 passDigest) {
        bytes32 slotLabelHash = keccak256(bytes(label));
        FeePassTypes.PassTicket memory ticket = FeePassTypes.PassTicket({
            poolId: PoolId.unwrap(poolId),
            windowId: windowId,
            slotId: slotId,
            slotLabelHash: slotLabelHash,
            holder: passHolder,
            maxNotional0: maxN0,
            maxNotional1: maxN1,
            issuedAt: issuedAt,
            expiry: expiry,
            feeBps: feeBps
        });
        passDigest = FeePassTypes.toTypedDataHash(
            hook.DOMAIN_SEPARATOR(), FeePassTypes.hashPassTicket(ticket)
        );
        (uint8 av, bytes32 ar, bytes32 as_) = vm.sign(AGENT_PK, passDigest);

        bytes32 passNode = keccak256(abi.encodePacked(ROOT_NODE, slotLabelHash));
        bytes32 holderDigest = FeePassTypes.toTypedDataHash(
            hook.DOMAIN_SEPARATOR(),
            FeePassTypes.hashHolderSwapAuth(passNode, zeroForOne, amountSpecified, swapNonce)
        );
        (uint8 hv, bytes32 hr, bytes32 hs) = vm.sign(holderPk, holderDigest);

        bytes memory raw = bytes.concat(
            abi.encode(
                uint256(windowId),
                uint256(slotId),
                slotLabelHash,
                uint256(uint160(passHolder)),
                uint256(maxN0),
                uint256(maxN1),
                uint256(issuedAt),
                uint256(expiry)
            ),
            abi.encode(
                uint256(feeBps),
                swapNonce,
                ar,
                as_,
                uint256(av),
                hr,
                hs,
                uint256(hv)
            )
        );
        assertEq(raw.length, 512, "hookData must be exact 512B");
        return (raw, passDigest);
    }

    /// @notice Hour-1 Kill-Switch Proof: 5 bps VIP swap beats 30 bps public swap on real Uniswap v4 PoolManager.
    function test_hour1KillSwitch_vip5bpsBeatsPublic30bpsAndSurge80bps() public {
        uint64 nowTs = uint64(block.timestamp);
        uint64 expiry = nowTs + 585;
        ens.mintSlot("vip-1", holder, FeePassTypes.DEFAULT_VIP_ROLE, expiry);

        int256 swapIn = -100 ether; // exactInput
        uint256 snap = vm.snapshotState();

        // 1. Public swap (0.30% = 30 bps)
        BalanceDelta pubDelta = swapRouter.swap(
            poolKey,
            SwapParams({
                zeroForOne: true,
                amountSpecified: swapIn,
                sqrtPriceLimitX96: TickMath.MIN_SQRT_PRICE + 1
            }),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            ""
        );
        int128 publicOut = pubDelta.amount1();

        // Revert to identical pool state and run VIP swap (0.05% = 5 bps)
        vm.revertToState(snap);
        (bytes memory vipData, bytes32 passDigest) = _buildSignedHookData(
            1, 1, "vip-1", holder, HOLDER_PK, 1_000 ether, 1_000 ether, nowTs, expiry, 500, true, swapIn, 77
        );
        BalanceDelta vipDelta = swapRouter.swap(
            poolKey,
            SwapParams({
                zeroForOne: true,
                amountSpecified: swapIn,
                sqrtPriceLimitX96: TickMath.MIN_SQRT_PRICE + 1
            }),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            vipData
        );
        int128 vipOut = vipDelta.amount1();

        // VIP must receive strictly more output (~0.25% of 100 ether ~= 0.249 ether savings!)
        assertGt(vipOut, publicOut, "VIP 5 bps output must exceed public 30 bps output");
        uint256 savings = uint256(int256(vipOut - publicOut));
        assertGt(savings, 0.2 ether, "Expected ~0.25 ether fee savings on 100 ether swap");
        assertTrue(hook.usedSwapNonce(holder, 77), "Nonce must be consumed");
        assertEq(hook.usedBudget18(passDigest), 0.1e18, "Budget should be 10% (100/1000)");

        // 2. Surge regime (0.80% = 80 bps) makes non-VIP pay strictly more than 30 bps
        vm.revertToState(snap);
        hook.setDynamicPublicFee(8_000);
        BalanceDelta surgeDelta = swapRouter.swap(
            poolKey,
            SwapParams({
                zeroForOne: true,
                amountSpecified: swapIn,
                sqrtPriceLimitX96: TickMath.MIN_SQRT_PRICE + 1
            }),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            ""
        );
        assertLt(surgeDelta.amount1(), publicOut, "Surge 80 bps output must be lower than 30 bps");
    }

    function test_onlyPoolManagerGuardReverts() public {
        vm.expectRevert(FeePassHook.NotPoolManager.selector);
        hook.beforeInitialize(address(this), poolKey, SQRT_PRICE_1_1);

        vm.expectRevert(FeePassHook.NotPoolManager.selector);
        hook.beforeSwap(
            address(this),
            poolKey,
            SwapParams({zeroForOne: true, amountSpecified: -1e18, sqrtPriceLimitX96: TickMath.MIN_SQRT_PRICE + 1}),
            ""
        );

        vm.expectRevert(FeePassHook.NotPoolManager.selector);
        hook.unlockCallback("");
    }

    function test_roguePoolAndStaticFeeRejected() public {
        // Static fee pool rejected on fresh hook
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
        (, bytes32 salt2) = HookMiner.find(address(this), flags, type(FeePassHook).creationCode, ctorArgs);
        FeePassHook freshHook = new FeePassHook{salt: salt2}(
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

        PoolKey memory staticKey = PoolKey({
            currency0: Currency.wrap(address(token0)),
            currency1: Currency.wrap(address(token1)),
            fee: 3000, // NOT DYNAMIC_FEE_FLAG
            tickSpacing: 60,
            hooks: IHooks(address(freshHook))
        });
        vm.expectRevert();
        manager.initialize(staticKey, SQRT_PRICE_1_1);

        // Unauthorized initializer rejected
        PoolKey memory dynKey = PoolKey({
            currency0: Currency.wrap(address(token0)),
            currency1: Currency.wrap(address(token1)),
            fee: LPFeeLibrary.DYNAMIC_FEE_FLAG,
            tickSpacing: 60,
            hooks: IHooks(address(freshHook))
        });
        vm.prank(address(0xBAD));
        vm.expectRevert();
        manager.initialize(dynKey, SQRT_PRICE_1_1);

        // Second pool on already-locked hook rejected
        PoolKey memory secondPool = PoolKey({
            currency0: Currency.wrap(address(token0)),
            currency1: Currency.wrap(address(token1)),
            fee: LPFeeLibrary.DYNAMIC_FEE_FLAG,
            tickSpacing: 120,
            hooks: IHooks(address(hook))
        });
        vm.expectRevert();
        manager.initialize(secondPool, SQRT_PRICE_1_1);
    }

    function test_dirtyBitsIn512ByteHookDataNeverRevert() public {
        bytes memory dirty = new bytes(512);
        // Put garbage in upper bits of every word (would revert abi.decode!)
        for (uint256 i = 0; i < 512; i++) {
            dirty[i] = 0xFF;
        }
        vm.prank(address(manager));
        (bytes4 sel, BeforeSwapDelta delta, uint24 fee) = hook.beforeSwap(
            address(swapRouter),
            poolKey,
            SwapParams({zeroForOne: true, amountSpecified: -1e18, sqrtPriceLimitX96: TickMath.MIN_SQRT_PRICE + 1}),
            dirty
        );
        assertEq(sel, IHooks.beforeSwap.selector);
        assertEq(BeforeSwapDelta.unwrap(delta), 0);
        assertEq(fee, 3000 | LPFeeLibrary.OVERRIDE_FEE_FLAG);
    }

    function test_exactOutputAndInt256MinFallbackToPublicFee() public {
        uint64 nowTs = uint64(block.timestamp);
        uint64 expiry = nowTs + 585;
        ens.mintSlot("vip-2", holder, FeePassTypes.DEFAULT_VIP_ROLE, expiry);

        (bytes memory exactOutData,) = _buildSignedHookData(
            1, 2, "vip-2", holder, HOLDER_PK, 1_000 ether, 1_000 ether, nowTs, expiry, 500, true, 10 ether, 1
        );
        vm.prank(address(manager));
        (,, uint24 feeOut) = hook.beforeSwap(
            address(swapRouter),
            poolKey,
            SwapParams({zeroForOne: true, amountSpecified: 10 ether, sqrtPriceLimitX96: TickMath.MIN_SQRT_PRICE + 1}),
            exactOutData
        );
        assertEq(feeOut, 3000 | LPFeeLibrary.OVERRIDE_FEE_FLAG, "exactOutput must NEVER get VIP fee");

        vm.prank(address(manager));
        (,, uint24 feeMin) = hook.beforeSwap(
            address(swapRouter),
            poolKey,
            SwapParams({
                zeroForOne: true,
                amountSpecified: type(int256).min,
                sqrtPriceLimitX96: TickMath.MIN_SQRT_PRICE + 1
            }),
            exactOutData
        );
        assertEq(feeMin, 3000 | LPFeeLibrary.OVERRIDE_FEE_FLAG, "int256.min must safely fallback");
    }

    function test_readFirstZeroDirtyStateWhenEnsPrunedOrGasBombed() public {
        uint64 nowTs = uint64(block.timestamp);
        uint64 expiry = nowTs + 585;
        ens.mintSlot("vip-3", holder, FeePassTypes.DEFAULT_VIP_ROLE, expiry);
        // Prune slot immediately before swap
        ens.pruneSlot("vip-3");

        (bytes memory data, bytes32 passDigest) = _buildSignedHookData(
            1, 3, "vip-3", holder, HOLDER_PK, 1_000 ether, 1_000 ether, nowTs, expiry, 500, true, -10 ether, 99
        );

        vm.prank(address(manager));
        (,, uint24 fee) = hook.beforeSwap(
            address(swapRouter),
            poolKey,
            SwapParams({zeroForOne: true, amountSpecified: -10 ether, sqrtPriceLimitX96: TickMath.MIN_SQRT_PRICE + 1}),
            data
        );
        assertEq(fee, 3000 | LPFeeLibrary.OVERRIDE_FEE_FLAG);
        // Critical: failed VIP check must leave ZERO dirty state!
        assertFalse(hook.usedSwapNonce(holder, 99), "Failed VIP swap must NOT burn swapNonce");
        assertEq(hook.usedBudget18(passDigest), 0, "Failed VIP swap must NOT burn budget");

        // Now test gas-bombing ENS mock: must still cleanly fallback within gas cap!
        GasBombEnsMock bomb = new GasBombEnsMock();
        uint160 flags = uint160(Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_SWAP_FLAG);
        bytes memory ctorArgs = abi.encode(
            IPoolManager(address(manager)),
            address(this),
            agentSigner,
            IEnsV2Registry(address(bomb)),
            ROOT_NODE,
            address(this),
            FeePassTypes.DEFAULT_VIP_ROLE,
            uint256(1e18),
            uint256(1e6)
        );
        (, bytes32 saltBomb) = HookMiner.find(address(this), flags, type(FeePassHook).creationCode, ctorArgs);
        FeePassHook bombHook = new FeePassHook{salt: saltBomb}(
            IPoolManager(address(manager)),
            address(this),
            agentSigner,
            IEnsV2Registry(address(bomb)),
            ROOT_NODE,
            address(this),
            FeePassTypes.DEFAULT_VIP_ROLE,
            1e18,
            1e6
        );
        PoolKey memory bombKey = PoolKey({
            currency0: Currency.wrap(address(token0)),
            currency1: Currency.wrap(address(token1)),
            fee: LPFeeLibrary.DYNAMIC_FEE_FLAG,
            tickSpacing: 60,
            hooks: IHooks(address(bombHook))
        });
        manager.initialize(bombKey, SQRT_PRICE_1_1);

        // Sign valid ticket against bombHook
        bytes32 slotHash = keccak256("vip-1");
        FeePassTypes.PassTicket memory t = FeePassTypes.PassTicket({
            poolId: PoolId.unwrap(bombKey.toId()),
            windowId: 1,
            slotId: 1,
            slotLabelHash: slotHash,
            holder: holder,
            maxNotional0: 1_000 ether,
            maxNotional1: 1_000 ether,
            issuedAt: nowTs,
            expiry: expiry,
            feeBps: 500
        });
        bytes32 pd = FeePassTypes.toTypedDataHash(bombHook.DOMAIN_SEPARATOR(), FeePassTypes.hashPassTicket(t));
        (uint8 av, bytes32 ar, bytes32 as_) = vm.sign(AGENT_PK, pd);
        bytes32 pn = keccak256(abi.encodePacked(ROOT_NODE, slotHash));
        bytes32 hd = FeePassTypes.toTypedDataHash(
            bombHook.DOMAIN_SEPARATOR(), FeePassTypes.hashHolderSwapAuth(pn, true, -10 ether, 5)
        );
        (uint8 hv, bytes32 hr, bytes32 hs) = vm.sign(HOLDER_PK, hd);
        bytes memory bombData = bytes.concat(
            abi.encode(
                uint256(1), uint256(1), slotHash, uint256(uint160(holder)),
                uint256(1_000 ether), uint256(1_000 ether), uint256(nowTs), uint256(expiry)
            ),
            abi.encode(
                uint256(500), uint256(5), ar, as_, uint256(av), hr, hs, uint256(hv)
            )
        );
        vm.prank(address(manager));
        (,, uint24 bombFee) = bombHook.beforeSwap(
            address(swapRouter),
            bombKey,
            SwapParams({zeroForOne: true, amountSpecified: -10 ether, sqrtPriceLimitX96: TickMath.MIN_SQRT_PRICE + 1}),
            bombData
        );
        assertEq(bombFee, 3000 | LPFeeLibrary.OVERRIDE_FEE_FLAG, "Gas-bombed ENS must cleanly fallback");
    }

    function test_ceilingRoundingBlocks1WeiDustBypassAndEnforcesDualDirectionBudget() public {
        uint64 nowTs = uint64(block.timestamp);
        uint64 expiry = nowTs + 585;
        ens.mintSlot("vip-4", holder, FeePassTypes.DEFAULT_VIP_ROLE, expiry);

        // 1 wei out of 1e30 maxNotional0 -> floor would be 0, ceil MUST be 1!
        uint128 hugeMax0 = 1e30;
        uint128 max1 = 1_000e6;
        (bytes memory d1, bytes32 passDigest) = _buildSignedHookData(
            1, 4, "vip-4", holder, HOLDER_PK, hugeMax0, max1, nowTs, expiry, 500, true, -1, 10
        );
        vm.prank(address(manager));
        (,, uint24 f1) = hook.beforeSwap(
            address(swapRouter),
            poolKey,
            SwapParams({zeroForOne: true, amountSpecified: -1, sqrtPriceLimitX96: TickMath.MIN_SQRT_PRICE + 1}),
            d1
        );
        assertEq(f1, 500 | LPFeeLibrary.OVERRIDE_FEE_FLAG);
        assertEq(hook.usedBudget18(passDigest), 1, "Ceil rounding must charge at least 1 unit on 1-wei swap");

        // Now try swapping full max1 in opposite direction (zeroForOne = false) -> 1 + 1e18 > 1e18 -> MUST fallback!
        (bytes memory d2,) = _buildSignedHookData(
            1, 4, "vip-4", holder, HOLDER_PK, hugeMax0, max1, nowTs, expiry, 500, false, -int256(uint256(max1)), 11
        );
        vm.prank(address(manager));
        (,, uint24 f2) = hook.beforeSwap(
            address(swapRouter),
            poolKey,
            SwapParams({
                zeroForOne: false,
                amountSpecified: -int256(uint256(max1)),
                sqrtPriceLimitX96: TickMath.MAX_SQRT_PRICE - 1
            }),
            d2
        );
        assertEq(f2, 3000 | LPFeeLibrary.OVERRIDE_FEE_FLAG, "Exceeding 1e18 normalized budget must fallback");
        assertFalse(hook.usedSwapNonce(holder, 11), "Fallback must not consume nonce");
    }

    function test_donateProfitToLPsAndCaps() public {
        // Exceeding anti-JIT cap reverts
        vm.expectRevert(FeePassHook.DonateExceedsCap.selector);
        hook.donateProfitToLPs(poolKey, 2e18, 0);

        // Zero donation reverts
        vm.expectRevert(FeePassHook.ZeroDonation.selector);
        hook.donateProfitToLPs(poolKey, 0, 0);

        // Valid micro LP donation succeeds and settles cleanly
        uint256 balBefore = token1.balanceOf(address(manager));
        hook.donateProfitToLPs(poolKey, 0, 500_000);
        assertEq(token1.balanceOf(address(manager)) - balBefore, 500_000);
    }

    function test_create2DeployerHookMinerCompatibility() public view {
        uint160 flags = uint160(Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_SWAP_FLAG);
        bytes memory ctorArgs = abi.encode(
            IPoolManager(0xE03A1074c86CFeDd5C142C4F04F1a1536e203543),
            address(this),
            agentSigner,
            IEnsV2Registry(0xD4eBcbBdF463C9c45784603Db0dDD499BC44A8B4),
            ROOT_NODE,
            address(this),
            FeePassTypes.DEFAULT_VIP_ROLE,
            uint256(1e18),
            uint256(1e6)
        );
        (address mined,) = HookMiner.find(CREATE2_DEPLOYER, flags, type(FeePassHook).creationCode, ctorArgs);
        assertEq(uint160(mined) & Hooks.ALL_HOOK_MASK, flags, "Mined address bits must match exactly");
    }
}
