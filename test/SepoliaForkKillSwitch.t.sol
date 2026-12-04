// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";
import {PoolModifyLiquidityTest} from "@uniswap/v4-core/src/test/PoolModifyLiquidityTest.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {ModifyLiquidityParams, SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {LPFeeLibrary} from "@uniswap/v4-core/src/libraries/LPFeeLibrary.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {HookMiner} from "@uniswap/v4-periphery/test/shared/HookMiner.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {FeePassHook} from "../src/FeePassHook.sol";
import {FeePassSubregistry} from "../src/FeePassSubregistry.sol";
import {FeePassTypes} from "../src/FeePassTypes.sol";
import {IEnsV2Registry} from "../src/interfaces/IEnsV2Registry.sol";

/// @title SepoliaForkKillSwitchTest
/// @notice Hour-1 Kill-Switch against live forked Sepolia Uniswap v4 PoolManager + Circle USDC + ENSv2.
///         Run with: `forge test --match-contract SepoliaForkKillSwitchTest --fork-url https://ethereum-sepolia-rpc.publicnode.com --fork-block-number 12269799 -vv`
contract SepoliaForkKillSwitchTest is Test {
    using PoolIdLibrary for PoolKey;

    address internal constant SEPOLIA_POOL_MANAGER = 0xE03A1074c86CFeDd5C142C4F04F1a1536e203543;
    address internal constant SEPOLIA_USDC = 0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238;
    address internal constant SEPOLIA_ETH_REGISTRY = 0xD4eBcbBdF463C9c45784603Db0dDD499BC44A8B4;
    address internal constant SEPOLIA_ENSV2_RESOLVER = 0x1cF3989ED3E5EC3cB1d731fC3777323813b61aCf;
    bytes32 internal constant ROOT_NODE = keccak256("feepass.eth");
    uint160 internal constant SQRT_PRICE_1_1 = 79228162514264337593543950336;

    uint256 internal constant AGENT_PK = 0xA11CE;
    uint256 internal constant HOLDER_PK = 0xB0B;

    receive() external payable {}

    function test_sepoliaForkHour1KillSwitch() public {
        // Skip automatically during offline local `forge test` (executes when `--fork-url` targets Sepolia)
        if (block.chainid != FeePassTypes.SEPOLIA_CHAIN_ID) return;

        // Mandatory fork setUp() sanity checks (atlas-contract_registry-s04)
        assertGt(SEPOLIA_POOL_MANAGER.code.length, 0, "Sepolia PoolManager missing");
        assertGt(SEPOLIA_USDC.code.length, 0, "Sepolia USDC missing");
        assertGt(SEPOLIA_ETH_REGISTRY.code.length, 0, "Sepolia ENSv2 ETHRegistry missing");

        // Verify live Sepolia ENSv2 ETHRegistry responds to hasRoles without reverting
        bool probe = IEnsV2Registry(SEPOLIA_ETH_REGISTRY).hasRoles(
            uint256(keccak256("feepass")), FeePassTypes.DEFAULT_VIP_ROLE, address(this)
        );
        assertFalse(probe);

        IPoolManager pm = IPoolManager(SEPOLIA_POOL_MANAGER);
        PoolSwapTest swapRouter = new PoolSwapTest(pm);
        PoolModifyLiquidityTest lpRouter = new PoolModifyLiquidityTest(pm);

        address agentSigner = vm.addr(AGENT_PK);
        address holder = vm.addr(HOLDER_PK);
        FeePassSubregistry ens =
            new FeePassSubregistry(address(this), address(this), SEPOLIA_ENSV2_RESOLVER);

        uint160 flags = uint160(Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_SWAP_FLAG);
        bytes memory ctorArgs = abi.encode(
            pm,
            address(this),
            agentSigner,
            IEnsV2Registry(address(ens)),
            ROOT_NODE,
            address(this),
            FeePassTypes.DEFAULT_VIP_ROLE,
            uint256(0.001 ether),
            uint256(1_000_000)
        );
        (address expectedHook, bytes32 salt) =
            HookMiner.find(address(this), flags, type(FeePassHook).creationCode, ctorArgs);

        FeePassHook hook = new FeePassHook{salt: salt}(
            pm,
            address(this),
            agentSigner,
            IEnsV2Registry(address(ens)),
            ROOT_NODE,
            address(this),
            FeePassTypes.DEFAULT_VIP_ROLE,
            0.001 ether,
            1_000_000
        );
        assertEq(address(hook), expectedHook);

        PoolKey memory poolKey = PoolKey({
            currency0: Currency.wrap(address(0)), // Native Sepolia ETH
            currency1: Currency.wrap(SEPOLIA_USDC), // Live Circle Sepolia USDC
            fee: LPFeeLibrary.DYNAMIC_FEE_FLAG,
            tickSpacing: 60,
            hooks: IHooks(address(hook))
        });
        pm.initialize(poolKey, SQRT_PRICE_1_1);

        // Deal native ETH + Circle Sepolia USDC to fund pool & test live 5 bps vs 30 bps swap delta
        vm.deal(address(this), 200 ether);
        deal(SEPOLIA_USDC, address(this), 200_000_000_000);
        IERC20(SEPOLIA_USDC).approve(address(lpRouter), type(uint256).max);
        IERC20(SEPOLIA_USDC).approve(address(swapRouter), type(uint256).max);

        lpRouter.modifyLiquidity{value: 10 ether}(
            poolKey,
            ModifyLiquidityParams({
                tickLower: -600,
                tickUpper: 600,
                liquidityDelta: 10_000_000_000,
                salt: bytes32(0)
            }),
            ""
        );

        uint64 nowTs = uint64(block.timestamp);
        uint64 expiry = nowTs + 585;
        ens.mintSlot("vip-1", holder, FeePassTypes.DEFAULT_VIP_ROLE, expiry);

        int256 swapIn = -100_000_000; // 100 USDC exactInput (token1 -> token0)
        uint256 snap = vm.snapshotState();

        // Standard 30 bps swap
        BalanceDelta pubDelta = swapRouter.swap(
            poolKey,
            SwapParams({
                zeroForOne: false,
                amountSpecified: swapIn,
                sqrtPriceLimitX96: TickMath.MAX_SQRT_PRICE - 1
            }),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            ""
        );

        vm.revertToState(snap);

        // Signed 5 bps VIP swap
        bytes32 slotHash = keccak256("vip-1");
        FeePassTypes.PassTicket memory ticket = FeePassTypes.PassTicket({
            poolId: PoolId.unwrap(poolKey.toId()),
            windowId: 1,
            slotId: 1,
            slotLabelHash: slotHash,
            holder: holder,
            maxNotional0: 10 ether,
            maxNotional1: 25_000e6,
            issuedAt: nowTs,
            expiry: expiry,
            feeBps: 500
        });
        bytes32 passDigest = FeePassTypes.toTypedDataHash(
            hook.DOMAIN_SEPARATOR(), FeePassTypes.hashPassTicket(ticket)
        );
        (uint8 av, bytes32 ar, bytes32 as_) = vm.sign(AGENT_PK, passDigest);

        bytes32 passNode = keccak256(abi.encodePacked(ROOT_NODE, slotHash));
        bytes32 holderDigest = FeePassTypes.toTypedDataHash(
            hook.DOMAIN_SEPARATOR(),
            FeePassTypes.hashHolderSwapAuth(passNode, false, swapIn, 1)
        );
        (uint8 hv, bytes32 hr, bytes32 hs) = vm.sign(HOLDER_PK, holderDigest);

        bytes memory vipData = bytes.concat(
            abi.encode(
                uint256(1), uint256(1), slotHash, uint256(uint160(holder)),
                uint256(10 ether), uint256(25_000e6), uint256(nowTs), uint256(expiry)
            ),
            abi.encode(
                uint256(500), uint256(1), ar, as_, uint256(av), hr, hs, uint256(hv)
            )
        );

        BalanceDelta vipDelta = swapRouter.swap(
            poolKey,
            SwapParams({
                zeroForOne: false,
                amountSpecified: swapIn,
                sqrtPriceLimitX96: TickMath.MAX_SQRT_PRICE - 1
            }),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            vipData
        );

        assertGt(vipDelta.amount0(), pubDelta.amount0(), "Forked Sepolia VIP 5 bps must beat 30 bps");
    }
}
