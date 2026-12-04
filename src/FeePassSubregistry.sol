// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IEnsV2Registry} from "./interfaces/IEnsV2Registry.sol";
import {FeePassTypes} from "./FeePassTypes.sol";

/// @title FeePassSubregistry
/// @notice ENSv2-standard `PermissionedRegistry`-compatible subregistry for `vip-1..10.feepass.eth`.
///         Implements `IEnsV2Registry` (`hasRoles(anyId, roleBitmap, account)` + `getExpiry(anyId)`)
///         and ENSv2 resolution hooks (`getResolver(string)` / `getSubregistry(string)`) with
///         versioned EAC revocation and instant expiry invalidation.
contract FeePassSubregistry is IEnsV2Registry, Ownable2Step {
    struct SlotEntry {
        address holder;
        address resolver;
        uint64 expiry;
        uint32 eacVersionId;
        uint256 roleBitmap;
    }

    address public operator;
    address public defaultResolver;
    mapping(uint256 labelHash => SlotEntry entry) private _entries;

    error ZeroAddress();
    error UnauthorizedOperator();
    error InvalidRoleBitmap();
    error InvalidExpiry();

    event OperatorUpdated(address indexed oldOperator, address indexed newOperator);
    event DefaultResolverUpdated(address indexed oldResolver, address indexed newResolver);
    event SubnameMinted(
        string label,
        uint256 indexed labelHash,
        address indexed holder,
        uint256 roleBitmap,
        uint64 expiry,
        uint32 eacVersionId
    );
    event SubnamePruned(string label, uint256 indexed labelHash, uint32 newEacVersionId);

    modifier onlyOperatorOrOwner() {
        if (msg.sender != operator && msg.sender != owner()) revert UnauthorizedOperator();
        _;
    }

    constructor(address _owner, address _operator, address _defaultResolver) Ownable(_owner) {
        if (_owner == address(0) || _operator == address(0)) revert ZeroAddress();
        operator = _operator;
        defaultResolver = _defaultResolver;
    }

    function setOperator(address newOperator) external onlyOwner {
        if (newOperator == address(0)) revert ZeroAddress();
        address old = operator;
        operator = newOperator;
        emit OperatorUpdated(old, newOperator);
    }

    function setDefaultResolver(address newResolver) external onlyOwner {
        address old = defaultResolver;
        defaultResolver = newResolver;
        emit DefaultResolverUpdated(old, newResolver);
    }

    /// @notice Registers/updates a VIP subname label (e.g. "vip-1") and grants its EAC role bitmap.
    function mintSlot(string calldata label, address holder, uint256 roleBitmap, uint64 expiry)
        external
        onlyOperatorOrOwner
        returns (uint256 labelHash)
    {
        if (holder == address(0)) revert ZeroAddress();
        if (roleBitmap == 0 || (roleBitmap & FeePassTypes.EAC_ALL_ROLES) != roleBitmap) {
            revert InvalidRoleBitmap();
        }
        if (expiry <= block.timestamp) revert InvalidExpiry();

        labelHash = uint256(keccak256(bytes(label)));
        SlotEntry storage e = _entries[labelHash];
        uint32 nextVer = e.eacVersionId + 1;
        e.holder = holder;
        e.resolver = defaultResolver;
        e.expiry = expiry;
        e.eacVersionId = nextVer;
        e.roleBitmap = roleBitmap;

        emit SubnameMinted(label, labelHash, holder, roleBitmap, expiry, nextVer);
    }

    /// @notice Immediately prunes an active or expired subname label, bumping `eacVersionId` in O(1).
    function pruneSlot(string calldata label) external onlyOperatorOrOwner {
        uint256 labelHash = uint256(keccak256(bytes(label)));
        SlotEntry storage e = _entries[labelHash];
        uint32 nextVer = e.eacVersionId + 1;
        e.holder = address(0);
        e.expiry = uint64(block.timestamp);
        e.eacVersionId = nextVer;
        e.roleBitmap = 0;

        emit SubnamePruned(label, labelHash, nextVer);
    }

    // -------------------------------------------------------------------------
    // ENSv2 PermissionedRegistry / IRegistry View Compatibility
    // -------------------------------------------------------------------------

    /// @inheritdoc IEnsV2Registry
    function hasRoles(uint256 anyId, uint256 roleBitmap, address account)
        external
        view
        override
        returns (bool)
    {
        SlotEntry storage e = _entries[anyId];
        if (account == address(0) || e.holder != account || block.timestamp > e.expiry) {
            return false;
        }
        return (e.roleBitmap & roleBitmap) == roleBitmap;
    }

    /// @inheritdoc IEnsV2Registry
    function getExpiry(uint256 anyId) external view override returns (uint64) {
        return _entries[anyId].expiry;
    }

    function getOwner(uint256 anyId) external view returns (address) {
        SlotEntry storage e = _entries[anyId];
        return block.timestamp > e.expiry ? address(0) : e.holder;
    }

    function getResolver(string calldata label) external view returns (address) {
        SlotEntry storage e = _entries[uint256(keccak256(bytes(label)))];
        return block.timestamp > e.expiry ? address(0) : e.resolver;
    }

    function getSubregistry(string calldata) external pure returns (address) {
        return address(0);
    }
}
