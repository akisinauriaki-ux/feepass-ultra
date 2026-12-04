// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {LPFeeLibrary} from "@uniswap/v4-core/src/libraries/LPFeeLibrary.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {Actions} from "@uniswap/v4-periphery/src/libraries/Actions.sol";
import {LiquidityAmounts} from "@uniswap/v4-periphery/src/libraries/LiquidityAmounts.sol";

interface IERC20Minimal {
    function approve(address spender, uint256 value) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

interface IPermit2Minimal {
    function approve(address token, address spender, uint160 amount, uint48 expiration) external;
}

interface IStateViewMinimal {
    function getSlot0(bytes32 poolId)
        external
        view
        returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee);
    function getLiquidity(bytes32 poolId) external view returns (uint128 liquidity);
}

interface IPositionManagerMinimal {
    function modifyLiquidities(bytes calldata unlockData, uint256 deadline) external payable;
    function nextTokenId() external view returns (uint256);
}

/// @title SeedLiquidity
/// @notice Seeds real ETH/USDC full-band concentrated liquidity into the live Sepolia FeePassHook pool
///         via canonical Uniswap v4 PositionManager + Permit2.
contract SeedLiquidity is Script {
    using PoolIdLibrary for PoolKey;

    // Canonical Sepolia Circle USDC (verified on-chain)
    address internal constant SEPOLIA_USDC = 0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238;

    // Canonical Sepolia Uniswap v4 Periphery (verified via code.length > 0 below)
    address internal constant SEPOLIA_POSITION_MANAGER = 0x429ba70129df741B2Ca2a85BC3A2a3328e5c09b4;
    address internal constant SEPOLIA_STATE_VIEW = 0xE1Dd9c3fA50EDB962E442f60DfBc432e24537E4C;

    // Symmetric range around tick -198080 (~2500 USDC/ETH), aligned to tickSpacing = 60 (~$1375 - $4550)
    int24 internal constant TICK_LOWER = -204120;
    int24 internal constant TICK_UPPER = -192060;

    // Canonical Universal Allowance Transfer contract (0x000000000022D473030F116dDEE9F6B43aC78BA3)
    address internal constant ALLOWANCE_TRANSFER = 0x000000000022D473030F116dDEE9F6B43aC78BA3;

    function run() external {
        require(SEPOLIA_POSITION_MANAGER.code.length > 0, "PositionManager missing");
        require(SEPOLIA_STATE_VIEW.code.length > 0, "StateView missing");
        require(ALLOWANCE_TRANSFER.code.length > 0, "AllowanceTransfer missing");
        require(SEPOLIA_USDC.code.length > 0, "USDC missing");

        uint256 deployerPk = vm.envUint("SEPOLIA_DEPLOYER_KEY");
        address deployer = vm.addr(deployerPk);
        address hookAddr = vm.envAddress("SEPOLIA_FEEPASS_HOOK");
        require(hookAddr.code.length > 0, "FeePassHook missing");

        uint128 amount0Max = uint128(vm.envOr("LP_SEED_ETH_WEI", uint256(0.006 ether)));
        uint128 amount1Max = uint128(vm.envOr("LP_SEED_USDC_RAW", uint256(15_000_000))); // 15 USDC

        PoolKey memory poolKey = PoolKey({
            currency0: Currency.wrap(address(0)),
            currency1: Currency.wrap(SEPOLIA_USDC),
            fee: LPFeeLibrary.DYNAMIC_FEE_FLAG,
            tickSpacing: 60,
            hooks: IHooks(hookAddr)
        });
        bytes32 poolId = PoolId.unwrap(poolKey.toId());

        (uint160 sqrtPriceX96, int24 currentTick,,) = IStateViewMinimal(SEPOLIA_STATE_VIEW).getSlot0(poolId);
        require(sqrtPriceX96 > 0, "Pool not initialized");

        uint160 sqrtPriceAX96 = TickMath.getSqrtPriceAtTick(TICK_LOWER);
        uint160 sqrtPriceBX96 = TickMath.getSqrtPriceAtTick(TICK_UPPER);
        uint128 liquidity = LiquidityAmounts.getLiquidityForAmounts(
            sqrtPriceX96, sqrtPriceAX96, sqrtPriceBX96, amount0Max, amount1Max
        );
        require(liquidity > 0, "Zero computed liquidity");

        uint256 nextId = IPositionManagerMinimal(SEPOLIA_POSITION_MANAGER).nextTokenId();
        uint256 deadline = block.timestamp + 600;

        bytes memory actions = abi.encodePacked(
            uint8(Actions.MINT_POSITION),
            uint8(Actions.SETTLE_PAIR),
            uint8(Actions.SWEEP)
        );
        bytes[] memory params = new bytes[](3);
        params[0] = abi.encode(
            poolKey,
            TICK_LOWER,
            TICK_UPPER,
            uint256(liquidity),
            amount0Max,
            amount1Max,
            deployer,
            bytes("")
        );
        params[1] = abi.encode(poolKey.currency0, poolKey.currency1);
        params[2] = abi.encode(poolKey.currency0, deployer);

        vm.startBroadcast(deployerPk);

        // 1. Approve AllowanceTransfer (Permit2) for USDC
        IERC20Minimal(SEPOLIA_USDC).approve(ALLOWANCE_TRANSFER, type(uint256).max);
        // 2. Grant AllowanceTransfer approval to PositionManager
        IPermit2Minimal(ALLOWANCE_TRANSFER).approve(
            SEPOLIA_USDC, SEPOLIA_POSITION_MANAGER, uint160(amount1Max), uint48(block.timestamp + 3600)
        );
        // 3. Mint LP NFT and settle native ETH + USDC, sweeping unspent ETH dust back to deployer
        IPositionManagerMinimal(SEPOLIA_POSITION_MANAGER).modifyLiquidities{value: amount0Max}(
            abi.encode(actions, params), deadline
        );

        vm.stopBroadcast();

        uint128 liqAfter = IStateViewMinimal(SEPOLIA_STATE_VIEW).getLiquidity(poolId);
        console2.log("=== Sepolia FeePassHook LP Seeded ===");
        console2.log("PoolId:");
        console2.logBytes32(poolId);
        console2.log("Tick:", currentTick);
        console2.log("Position NFT TokenId:", nextId);
        console2.log("Minted Liquidity:    ", uint256(liquidity));
        console2.log("Active Pool Liq:     ", uint256(liqAfter));
        console2.log("Remaining USDC:      ", IERC20Minimal(SEPOLIA_USDC).balanceOf(deployer));
    }
}
