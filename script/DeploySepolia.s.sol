// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {LPFeeLibrary} from "@uniswap/v4-core/src/libraries/LPFeeLibrary.sol";
import {HookMiner} from "@uniswap/v4-periphery/test/shared/HookMiner.sol";

import {FeePassHook} from "../src/FeePassHook.sol";
import {FeePassSubregistry} from "../src/FeePassSubregistry.sol";
import {FeePassTypes} from "../src/FeePassTypes.sol";
import {IEnsV2Registry} from "../src/interfaces/IEnsV2Registry.sol";

/// @title DeploySepolia
/// @notice Mines CREATE2 salt via Foundry's deterministic CREATE2_DEPLOYER, deploys
///         `FeePassSubregistry` + `FeePassHook` against canonical Sepolia Uniswap v4 PoolManager,
///         and initializes the dynamic-fee (0x800000) ETH/USDC pool.
contract DeploySepolia is Script {
    using PoolIdLibrary for PoolKey;

    address internal constant SEPOLIA_POOL_MANAGER = 0xE03A1074c86CFeDd5C142C4F04F1a1536e203543;
    address internal constant SEPOLIA_USDC = 0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238;
    address internal constant SEPOLIA_ENSV2_RESOLVER = 0x1cF3989ED3E5EC3cB1d731fC3777323813b61aCf;
    address internal constant CREATE2_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;

    // Initial sqrtPriceX96 for ~2,500 USDC (6 dec) per 1 ETH (18 dec): sqrt(2500 * 1e6 / 1e18) * 2^96
    // = 5e-5 * 79228162514264337593543950336 = 3961408125713216879677197
    uint160 internal constant INITIAL_SQRT_PRICE_X96 = 3961408125713216879677197;

    function run() external {
        require(SEPOLIA_POOL_MANAGER.code.length > 0, "PoolManager missing on target RPC");
        require(SEPOLIA_USDC.code.length > 0, "Sepolia USDC missing on target RPC");

        uint256 deployerPk = vm.envUint("SEPOLIA_DEPLOYER_KEY");
        address deployer = vm.addr(deployerPk);
        address passSigner = vm.envAddress("PASS_SIGNER_ADDRESS");
        address ensOperator = vm.envOr("ENS_OPERATOR_ADDRESS", deployer);
        bytes32 rootNode = vm.envOr("FEEPASS_ROOT_NODE", keccak256("feepass.eth"));

        // Max single LP micro-donation cap (anti-JIT): 0.001 ETH / 1 USDC
        uint256 maxDonate0 = 0.001 ether;
        uint256 maxDonate1 = 1_000_000;

        vm.startBroadcast(deployerPk);

        // 1. Deploy ENSv2-standard FeePassSubregistry
        FeePassSubregistry subregistry =
            new FeePassSubregistry(deployer, ensOperator, SEPOLIA_ENSV2_RESOLVER);

        // 2. Mine CREATE2 salt for BEFORE_INITIALIZE_FLAG | BEFORE_SWAP_FLAG
        uint160 flags = uint160(Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_SWAP_FLAG);
        bytes memory ctorArgs = abi.encode(
            IPoolManager(SEPOLIA_POOL_MANAGER),
            deployer,
            passSigner,
            IEnsV2Registry(address(subregistry)),
            rootNode,
            deployer,
            FeePassTypes.DEFAULT_VIP_ROLE,
            maxDonate0,
            maxDonate1
        );
        (address expectedHook, bytes32 salt) =
            HookMiner.find(CREATE2_DEPLOYER, flags, type(FeePassHook).creationCode, ctorArgs);

        FeePassHook hook = new FeePassHook{salt: salt}(
            IPoolManager(SEPOLIA_POOL_MANAGER),
            deployer,
            passSigner,
            IEnsV2Registry(address(subregistry)),
            rootNode,
            deployer,
            FeePassTypes.DEFAULT_VIP_ROLE,
            maxDonate0,
            maxDonate1
        );
        require(address(hook) == expectedHook, "Hook CREATE2 mismatch");

        // 3. Initialize canonical ETH (currency0 = address(0)) / Sepolia USDC (currency1) dynamic-fee pool
        PoolKey memory poolKey = PoolKey({
            currency0: Currency.wrap(address(0)),
            currency1: Currency.wrap(SEPOLIA_USDC),
            fee: LPFeeLibrary.DYNAMIC_FEE_FLAG,
            tickSpacing: 60,
            hooks: IHooks(address(hook))
        });
        int24 initTick = IPoolManager(SEPOLIA_POOL_MANAGER).initialize(poolKey, INITIAL_SQRT_PRICE_X96);
        PoolId poolId = poolKey.toId();

        vm.stopBroadcast();

        console2.log("=== FeePass Ultra Sepolia Deployment ===");
        console2.log("FeePassSubregistry:", address(subregistry));
        console2.log("FeePassHook:       ", address(hook));
        console2.logBytes32(salt);
        console2.log("PoolId:");
        console2.logBytes32(PoolId.unwrap(poolId));
        console2.log("Initial Tick:      ", initTick);
        console2.log("Domain Separator:");
        console2.logBytes32(hook.DOMAIN_SEPARATOR());
    }
}
