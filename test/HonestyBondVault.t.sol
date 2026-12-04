// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {HonestyBondVault} from "../src/HonestyBondVault.sol";
import {FeePassTypes} from "../src/FeePassTypes.sol";

contract RevertingChallenger {
    function triggerSlash(
        HonestyBondVault vault,
        FeePassTypes.PassTicket calldata a,
        bytes calldata sigA,
        FeePassTypes.PassTicket calldata b,
        bytes calldata sigB
    ) external {
        vault.slashEquivocation(a, sigA, b, sigB);
    }

    receive() external payable {
        revert("I refuse direct HBAR push");
    }
}

contract HonestyBondVaultTest is Test {
    uint256 internal constant AGENT_PK = 0xA11CE;
    address internal agentSigner;
    address internal constant MOCK_HOOK = address(0x0000000000000000000000000000000000002080);
    bytes32 internal constant TARGET_POOL_ID = keccak256("ETH_USDC_FEEPASS_POOL");
    uint128 internal constant MAX_N0 = 10 ether;
    uint128 internal constant MAX_N1 = 25_000e6;
    uint64 internal constant UNBOND_DELAY = 3 days;

    HonestyBondVault internal vault;
    address internal challenger = address(0xC4A11E);

    function setUp() public {
        vm.warp(1_765_000_000);
        agentSigner = vm.addr(AGENT_PK);
        vault = new HonestyBondVault(
            address(this),
            agentSigner,
            MOCK_HOOK,
            TARGET_POOL_ID,
            MAX_N0,
            MAX_N1,
            UNBOND_DELAY,
            5_000 // 50% slash per proven crime
        );
        vm.deal(address(this), 100 ether);
        vault.depositBond{value: 10 ether}();
    }

    function _signTicket(FeePassTypes.PassTicket memory t) internal view returns (bytes memory) {
        bytes32 digest = vault.ticketDigest(t);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(AGENT_PK, digest);
        return abi.encodePacked(r, s, v);
    }

    function _validTicket(uint8 slotId, address holder)
        internal
        view
        returns (FeePassTypes.PassTicket memory)
    {
        uint64 nowTs = uint64(block.timestamp);
        return FeePassTypes.PassTicket({
            poolId: TARGET_POOL_ID,
            windowId: 42,
            slotId: slotId,
            slotLabelHash: keccak256("vip-4"),
            holder: holder,
            maxNotional0: MAX_N0,
            maxNotional1: MAX_N1,
            issuedAt: nowTs,
            expiry: nowTs + 585,
            feeBps: 500
        });
    }

    function test_slashEquivocationAndCanonicalOrderPreventsDoubleReplay() public {
        FeePassTypes.PassTicket memory a = _validTicket(4, address(0x1111));
        FeePassTypes.PassTicket memory b = _validTicket(4, address(0x2222));
        bytes memory sigA = _signTicket(a);
        bytes memory sigB = _signTicket(b);

        uint256 chBefore = challenger.balance;
        vm.prank(challenger);
        vault.slashEquivocation(a, sigA, b, sigB);

        // 50% of 10 ether = 5 ether total slash -> 1 ether bounty (20%) + 4 ether permanently burned (80%)
        assertEq(vault.activeBond(), 5 ether);
        assertEq(vault.totalPermanentlyBurned(), 4 ether);
        assertEq(challenger.balance - chBefore, 1 ether);
        assertEq(vault.totalPermanentlyBurned() % vault.MIN_UNIT(), 0);

        // Swapped order (B, A) MUST revert with ProofAlreadySlashed!
        vm.prank(challenger);
        vm.expectRevert(HonestyBondVault.ProofAlreadySlashed.selector);
        vault.slashEquivocation(b, sigB, a, sigA);
    }

    function test_slashIllegalSlotCapBreachAndBadTerms() public {
        // Crime 2: Slot #11
        FeePassTypes.PassTicket memory s11 = _validTicket(11, address(0x1111));
        vm.prank(challenger);
        vault.slashIllegalSlot(s11, _signTicket(s11));
        assertEq(vault.activeBond(), 5 ether);

        // Crime 3: Cap breach (maxNotional0 > MAX_N0)
        FeePassTypes.PassTicket memory cap = _validTicket(2, address(0x1111));
        cap.maxNotional0 = MAX_N0 + 1;
        vm.prank(challenger);
        vault.slashCapBreach(cap, _signTicket(cap));
        assertEq(vault.activeBond(), 2.5 ether);

        // Crime 4: Bad terms (TTL > 600s)
        FeePassTypes.PassTicket memory bad = _validTicket(3, address(0x1111));
        bad.expiry = bad.issuedAt + 601;
        vm.prank(challenger);
        vault.slashBadTerms(bad, _signTicket(bad));
        assertEq(vault.activeBond(), 1.25 ether);

        // Solvency invariant holds strictly
        assertGe(
            address(vault).balance,
            vault.activeBond() + vault.totalPermanentlyBurned() + vault.totalClaimableBounties()
        );
    }

    function test_revertingChallengerCannotDoSSlashingPullFallbackWorks() public {
        RevertingChallenger evil = new RevertingChallenger();
        FeePassTypes.PassTicket memory a = _validTicket(4, address(0xAAA1));
        FeePassTypes.PassTicket memory b = _validTicket(4, address(0xAAA2));

        // Even though `evil` reverts on receive(), slashing STILL succeeds and credits pull balance!
        evil.triggerSlash(vault, a, _signTicket(a), b, _signTicket(b));

        assertEq(vault.activeBond(), 5 ether);
        assertEq(vault.totalPermanentlyBurned(), 4 ether);
        assertEq(vault.claimableBounty(address(evil)), 1 ether);
        assertEq(vault.totalClaimableBounties(), 1 ether);
    }

    function test_unbondCooldownClampsWithdrawalIfSlashedMidUnbond() public {
        // Owner requests withdrawal of full 10 ether activeBond
        vault.requestWithdraw(10 ether);

        // Before cooldown ends, cannot withdraw
        vm.expectRevert(HonestyBondVault.UnbondNotReady.selector);
        vault.completeWithdraw(payable(address(0xD00D)));

        // Owner cheats during cooldown -> gets slashed 50% (activeBond drops to 5 ether, 4 ether burned)
        FeePassTypes.PassTicket memory bad = _validTicket(11, address(0x1234));
        bytes memory badSig = _signTicket(bad);
        vm.prank(challenger);
        vault.slashIllegalSlot(bad, badSig);
        assertEq(vault.pendingWithdrawAmount(), 5 ether, "Pending withdraw must clamp to activeBond");

        // Cooldown expires -> owner can ONLY withdraw remaining 5 ether, NEVER burned 4 ether!
        vm.warp(block.timestamp + UNBOND_DELAY);
        address payable dest = payable(address(0xD00D));
        vault.completeWithdraw(dest);
        assertEq(dest.balance, 5 ether);
        assertEq(vault.activeBond(), 0);
        assertEq(vault.totalPermanentlyBurned(), 4 ether);
        assertEq(address(vault).balance, 4 ether, "Burned HBAR permanently locked in vault");
    }

    function test_tinybarAlignmentEnforced() public {
        vm.expectRevert(HonestyBondVault.NotTinybarAligned.selector);
        vault.depositBond{value: 1e10 + 1}();
    }

    function test_hederaChainId296NativeTinybarDepositAndSlash() public {
        vm.chainId(296);
        HonestyBondVault hederaVault = new HonestyBondVault(
            address(this), agentSigner, MOCK_HOOK, TARGET_POOL_ID, MAX_N0, MAX_N1, UNBOND_DELAY, 5_000
        );
        assertEq(hederaVault.MIN_UNIT(), 1, "Hedera EVM msg.value is already 8-dec tinybars");
        // 5 HBAR = 500_000_000 tinybars inside Hedera EVM!
        hederaVault.depositBond{value: 500_000_000}();
        assertEq(hederaVault.activeBond(), 500_000_000);

        FeePassTypes.PassTicket memory bad = _validTicket(11, address(0x1234));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(AGENT_PK, hederaVault.ticketDigest(bad));
        vm.prank(challenger);
        hederaVault.slashIllegalSlot(bad, abi.encodePacked(r, s, v));
        assertEq(hederaVault.activeBond(), 250_000_000);
        assertEq(hederaVault.totalPermanentlyBurned(), 200_000_000);
    }

    /// @notice Cross-checks Solidity EIP-712 digest against exact `cast wallet sign --data` fixture.
    function test_castWalletSignEip712CrossParity() public view {
        FeePassTypes.PassTicket memory t = FeePassTypes.PassTicket({
            poolId: bytes32(uint256(0x1111111111111111111111111111111111111111111111111111111111111111)),
            windowId: 42,
            slotId: 1,
            slotLabelHash: bytes32(uint256(0x2222222222222222222222222222222222222222222222222222222222222222)),
            holder: address(0x000000000000000000000000000000000000b0b0),
            maxNotional0: 10 ether,
            maxNotional1: 25_000e6,
            issuedAt: 1_765_000_000,
            expiry: 1_765_000_585,
            feeBps: 500
        });
        bytes memory castSig =
            hex"55eed4af55b6a61c9fd4ed4fbcb00073d6d81104a03b668ac6d4a7290e35ebca5789999e572a0d71d5d0617d7a4b89bcc25bb3a2f249a20a2ad0e4c48a1816401b";
        bytes32 digest = vault.ticketDigest(t);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(AGENT_PK, digest);
        assertEq(abi.encodePacked(r, s, v), castSig, "Solidity EIP-712 must match cast wallet sign --data");
    }
}
