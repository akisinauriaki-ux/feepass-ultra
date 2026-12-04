// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {PoolManager} from "@uniswap/v4-core/src/PoolManager.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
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

/// @title FeePassSymbolicTest
/// @notice Halmos-compatible `check_*` symbolic property proofs (also executable via `forge test`).
contract FeePassSymbolicTest is Test {
    using PoolIdLibrary for PoolKey;

    uint256 internal constant AGENT_PK = 0xA11CE;
    bytes32 internal constant ROOT_NODE = keccak256("feepass.eth");

    PoolManager internal manager;
    FeePassHook internal hook;
    FeePassSubregistry internal ens;
    HonestyBondVault internal vault;
    PoolKey internal poolKey;

    function setUp() public {
        vm.warp(1_765_000_000);
        address agentSigner = vm.addr(AGENT_PK);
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
        manager.initialize(poolKey, 79228162514264337593543950336);

        vault = new HonestyBondVault(
            address(this),
            agentSigner,
            address(hook),
            PoolId.unwrap(poolKey.toId()),
            10 ether,
            25_000e6,
            1 days,
            5_000
        );
        vm.deal(address(this), 100 ether);
        vault.depositBond{value: 10 ether}();
    }

    /// @notice Symbolic Proof 1: Public fee is always strictly clamped to [3000, 8000] (0.30%-0.80%).
    function check_publicFeeAlwaysClamped30To80Bps(uint24 candidateFee) public {
        if (candidateFee < hook.MIN_PUBLIC_FEE() || candidateFee > hook.MAX_PUBLIC_FEE()) {
            vm.expectRevert(FeePassHook.FeeOutOfBounds.selector);
            hook.setDynamicPublicFee(candidateFee);
        } else {
            hook.setDynamicPublicFee(candidateFee);
            assertEq(hook.publicDynamicFee(), candidateFee);
        }
        uint24 current = hook.publicDynamicFee();
        assertTrue(current >= 3_000 && current <= 8_000);
    }

    /// @notice Symbolic Proof 2: exactOutput (`amountSpecified >= 0`) NEVER receives VIP discount.
    function check_exactOutputNeverReceivesVipDiscount(int256 amountSpecified, bool zeroForOne) public {
        vm.assume(amountSpecified >= 0);
        vm.prank(address(manager));
        (,, uint24 returnedFee) = hook.beforeSwap(
            address(this),
            poolKey,
            SwapParams({
                zeroForOne: zeroForOne,
                amountSpecified: amountSpecified,
                sqrtPriceLimitX96: zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
            }),
            ""
        );
        uint24 rawFee = returnedFee & LPFeeLibrary.REMOVE_OVERRIDE_MASK;
        assertTrue(rawFee >= 3_000 && rawFee <= 8_000);
        assertTrue(rawFee != hook.VIP_FEE());
    }

    /// @notice Symbolic Proof 3: Double-sign always slashes tinybar-aligned amounts with 80/20 solvency.
    function check_doubleSignAlwaysSlashesAndRespectsTinybarAlignment(uint64 windowId, uint8 slotId) public {
        slotId = uint8(bound(slotId, 1, 10));
        uint64 nowTs = uint64(block.timestamp);

        FeePassTypes.PassTicket memory a = FeePassTypes.PassTicket({
            poolId: PoolId.unwrap(poolKey.toId()),
            windowId: windowId,
            slotId: slotId,
            slotLabelHash: keccak256("vip-1"),
            holder: address(0x1111),
            maxNotional0: 10 ether,
            maxNotional1: 25_000e6,
            issuedAt: nowTs,
            expiry: nowTs + 585,
            feeBps: 500
        });
        FeePassTypes.PassTicket memory b = FeePassTypes.PassTicket({
            poolId: PoolId.unwrap(poolKey.toId()),
            windowId: windowId,
            slotId: slotId,
            slotLabelHash: keccak256("vip-1"),
            holder: address(0x2222),
            maxNotional0: 10 ether,
            maxNotional1: 25_000e6,
            issuedAt: nowTs,
            expiry: nowTs + 585,
            feeBps: 500
        });

        (uint8 va, bytes32 ra, bytes32 sa) = vm.sign(AGENT_PK, vault.ticketDigest(a));
        (uint8 vb, bytes32 rb, bytes32 sb) = vm.sign(AGENT_PK, vault.ticketDigest(b));

        uint256 beforeActive = vault.activeBond();
        vm.prank(address(0xC4A11E));
        vault.slashEquivocation(a, abi.encodePacked(ra, sa, va), b, abi.encodePacked(rb, sb, vb));

        assertTrue(vault.activeBond() < beforeActive);
        assertEq(vault.totalPermanentlyBurned() % vault.TINYBAR_WEI(), 0);
        assertTrue(
            address(vault).balance >= vault.activeBond() + vault.totalPermanentlyBurned() + vault.totalClaimableBounties()
        );
    }

    /// @notice Symbolic Proof 4: Ceiling-rounded budget increment is ALWAYS >= 1 for any positive swap amount.
    function check_ceilRoundingNeverZeroForPositiveAmount(uint128 absAmount, uint128 maxDir) public pure {
        vm.assume(absAmount > 0 && maxDir > 0 && absAmount <= maxDir);
        uint256 delta = Math.mulDiv(uint256(absAmount), 1e18, uint256(maxDir), Math.Rounding.Ceil);
        assertTrue(delta >= 1 && delta <= 1e18);
    }

    // Foundry fuzz wrappers around the Halmos check_* entrypoints
    function testFuzz_check_publicFeeAlwaysClamped30To80Bps(uint24 candidateFee) public {
        check_publicFeeAlwaysClamped30To80Bps(candidateFee);
    }

    function testFuzz_check_exactOutputNeverReceivesVipDiscount(int256 amountSpecified, bool zeroForOne) public {
        check_exactOutputNeverReceivesVipDiscount(amountSpecified, zeroForOne);
    }

    function testFuzz_check_doubleSignAlwaysSlashesAndRespectsTinybarAlignment(uint64 windowId, uint8 slotId) public {
        check_doubleSignAlwaysSlashesAndRespectsTinybarAlignment(windowId, slotId);
    }

    function testFuzz_check_ceilRoundingNeverZeroForPositiveAmount(uint128 absAmount, uint128 maxDir) public pure {
        check_ceilRoundingNeverZeroForPositiveAmount(absAmount, maxDir);
    }
}
