// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {HonestyBondVault} from "../src/HonestyBondVault.sol";

/// @title DeployHedera
/// @notice Deploys `HonestyBondVault` on Hedera Testnet (chainId 296) using Shanghai EVM profile
///         (zero EIP-1153 transient storage opcodes), anchored to the Sepolia `FeePassHook` address
///         and `TARGET_POOL_ID`, and optionally funds the initial HBAR honesty bond.
contract DeployHedera is Script {
    function run() external {
        uint256 deployerPk = vm.envUint("HEDERA_DEPLOYER_KEY");
        address deployer = vm.addr(deployerPk);
        address passSigner = vm.envAddress("PASS_SIGNER_ADDRESS");
        address targetHook = vm.envAddress("SEPOLIA_FEEPASS_HOOK");
        bytes32 targetPoolId = vm.envBytes32("SEPOLIA_POOL_ID");

        uint128 maxNotional0 = uint128(vm.envOr("MAX_NOTIONAL_0", uint256(10 ether)));
        uint128 maxNotional1 = uint128(vm.envOr("MAX_NOTIONAL_1", uint256(25_000e6)));
        uint64 unbondDelay = uint64(vm.envOr("UNBOND_DELAY_SEC", uint256(3 days)));
        uint256 slashBps = vm.envOr("SLASH_BPS", uint256(5_000)); // 50% per proven crime
        uint256 initialBondWei = vm.envOr("INITIAL_BOND_WEI", uint256(0));

        vm.startBroadcast(deployerPk);

        HonestyBondVault vault = new HonestyBondVault(
            deployer,
            passSigner,
            targetHook,
            targetPoolId,
            maxNotional0,
            maxNotional1,
            unbondDelay,
            slashBps
        );

        if (initialBondWei > 0) {
            // Note: Inside Hedera EVM simulation, deploy only; fund via separate tx (--slow)
            vault.depositBond{value: initialBondWei}();
        }

        vm.stopBroadcast();

        console2.log("=== FeePass Ultra Hedera Testnet (296) Deployment ===");
        console2.log("HonestyBondVault:       ", address(vault));
        console2.log("TARGET_DOMAIN_SEPARATOR:");
        console2.logBytes32(vault.TARGET_DOMAIN_SEPARATOR());
        console2.log("Initial activeBond wei: ", vault.activeBond());
    }
}
