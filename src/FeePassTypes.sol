// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";

/// @title FeePassTypes
/// @notice Canonical cross-chain EIP-712 domain and typed-data hashes shared identically
///         between `FeePassHook` (Sepolia 11155111), `HonestyBondVault` (Hedera 296),
///         and the TypeScript `viem` agent — enabling zero-bridge cryptographic slashing.
library FeePassTypes {
    /// @notice Fixed Sepolia chainId anchored in both contracts' EIP-712 domain separators.
    uint256 internal constant SEPOLIA_CHAIN_ID = 11155111;

    /// @notice ENSv2 EAC nybble-packed bitmask (`ALL_ROLES`: bit 0 of every 4-bit nybble).
    uint256 internal constant EAC_ALL_ROLES =
        0x1111111111111111111111111111111111111111111111111111111111111111;

    /// @notice Non-colliding custom ENSv2 VIP pass role (nybble 16 = bit 64).
    uint256 internal constant DEFAULT_VIP_ROLE = uint256(1) << 64;

    bytes32 internal constant DOMAIN_NAME_HASH = keccak256("FeePassUltra");
    bytes32 internal constant DOMAIN_VERSION_HASH = keccak256("1");

    bytes32 internal constant EIP712_DOMAIN_TYPEHASH = keccak256(
        "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
    );

    bytes32 internal constant PASS_TICKET_TYPEHASH = keccak256(
        "PassTicket(bytes32 poolId,uint64 windowId,uint8 slotId,bytes32 slotLabelHash,address holder,uint128 maxNotional0,uint128 maxNotional1,uint64 issuedAt,uint64 expiry,uint24 feeBps)"
    );

    bytes32 internal constant HOLDER_SWAP_AUTH_TYPEHASH = keccak256(
        "HolderSwapAuth(bytes32 passNode,bool zeroForOne,int256 amountSpecified,uint256 swapNonce)"
    );

    struct PassTicket {
        bytes32 poolId;
        uint64 windowId;
        uint8 slotId;
        bytes32 slotLabelHash;
        address holder;
        uint128 maxNotional0;
        uint128 maxNotional1;
        uint64 issuedAt;
        uint64 expiry;
        uint24 feeBps;
    }

    function computeDomainSeparator(uint256 targetChainId, address verifyingContract)
        internal
        pure
        returns (bytes32)
    {
        return keccak256(
            abi.encode(
                EIP712_DOMAIN_TYPEHASH,
                DOMAIN_NAME_HASH,
                DOMAIN_VERSION_HASH,
                targetChainId,
                verifyingContract
            )
        );
    }

    function hashPassTicket(PassTicket memory ticket) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(
                PASS_TICKET_TYPEHASH,
                ticket.poolId,
                ticket.windowId,
                ticket.slotId,
                ticket.slotLabelHash,
                ticket.holder,
                ticket.maxNotional0,
                ticket.maxNotional1,
                ticket.issuedAt,
                ticket.expiry,
                ticket.feeBps
            )
        );
    }

    function hashHolderSwapAuth(
        bytes32 passNode,
        bool zeroForOne,
        int256 amountSpecified,
        uint256 swapNonce
    ) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(
                HOLDER_SWAP_AUTH_TYPEHASH,
                passNode,
                zeroForOne,
                amountSpecified,
                swapNonce
            )
        );
    }

    function toTypedDataHash(bytes32 domainSeparator, bytes32 structHash)
        internal
        pure
        returns (bytes32)
    {
        return MessageHashUtils.toTypedDataHash(domainSeparator, structHash);
    }
}
