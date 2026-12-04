// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

/// @title IEnsV2Registry
/// @notice Minimal interface matching live Sepolia ENSv2 `PermissionedRegistry`
///         (e.g. `ETHRegistry` at `0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4`
///         and subregistries inheriting `EnhancedAccessControl`).
interface IEnsV2Registry {
    /// @notice Returns true if `account` holds every role bit in `roleBitmap`
    ///         on the resource derived from `anyId` (labelhash, tokenId, or resource).
    function hasRoles(uint256 anyId, uint256 roleBitmap, address account) external view returns (bool);

    /// @notice Returns the expiry timestamp for `anyId`.
    function getExpiry(uint256 anyId) external view returns (uint64);
}
