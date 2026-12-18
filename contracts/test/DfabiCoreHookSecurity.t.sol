// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {AssetRegistry} from "../src/AssetRegistry.sol";
import {DfabiCoreHook} from "../src/DfabiCoreHook.sol";
import {DfabiCoreHookBase} from "./DfabiCoreHookBase.sol";

/// The negative hook suite for a discount Series (T31 subset, spec §4.7), no forced burn (AC-11.1 at S2) and the
/// immutable ledger scale and Denomination (AC-13.2).
contract DfabiCoreHookSecurityTest is DfabiCoreHookBase {
    bytes32 constant TRANCHE = keccak256("SRBI-2027-01/T1");
    uint256 constant AWARDED = 10 * DENOMINATION;

    INotoHooks.UnlockRecipient[] none;

    function setUp() public override {
        super.setUp();
        vm.warp(500_000);
        _deployTradable(TRANCHE, AWARDED);
        _mint(minter, custodian, AWARDED, TRANCHE);
        _transfer(custodian, custodian, bri, 4 * DENOMINATION);
    }

    function test_aDirectCallByANonNotaryIsRefused() public {
        address[6] memory callers = [minter, deployer, policyAdmin, custodian, bri, group];
        for (uint256 i; i < callers.length; i++) {
            vm.startPrank(callers[i]);
            vm.expectRevert(DfabiCoreHook.Unauthorized.selector);
            hook.onMint(minter, custodian, AWARDED, abi.encode(TRANCHE), _prepared(NOTO_MINT));
            vm.expectRevert(DfabiCoreHook.Unauthorized.selector);
            hook.onTransfer(bri, bri, mandiri, DENOMINATION, "", _prepared(NOTO_TRANSFER));
            vm.expectRevert(DfabiCoreHook.Unauthorized.selector);
            hook.onBurn(bri, bri, DENOMINATION, "", _prepared(NOTO_BURN));
            vm.expectRevert(DfabiCoreHook.Unauthorized.selector);
            hook.handleDelegateUnlock(bri, bytes32(0), none, "");
            vm.stopPrank();
        }
    }

    function test_aCallFromAWrongNotoIsRefused() public {
        INotoHooks.PreparedTransaction memory rogue = INotoHooks.PreparedTransaction({
            contractAddress: makeAddr("second noto"), encodedCall: abi.encodePacked(NOTO_TRANSFER)
        });
        vm.startPrank(notary);
        vm.expectRevert(DfabiCoreHook.WrongNoto.selector);
        hook.onTransfer(bri, bri, mandiri, DENOMINATION, "", rogue);
        rogue.encodedCall = abi.encodePacked(NOTO_MINT);
        vm.expectRevert(DfabiCoreHook.WrongNoto.selector);
        hook.onMint(minter, custodian, AWARDED, abi.encode(TRANCHE), rogue);
        vm.expectRevert(DfabiCoreHook.WrongNoto.selector);
        hook.onBurn(bri, bri, DENOMINATION, "", rogue);
        vm.stopPrank();
    }

    function test_onlyTheExpectedNotoCallIsPassedOn() public {
        bytes4 upgrade = bytes4(keccak256("upgradeToAndCall(address,bytes)"));
        vm.startPrank(notary);
        vm.expectRevert(DfabiCoreHook.WrongNotoCall.selector);
        hook.onTransfer(bri, bri, mandiri, DENOMINATION, "", _prepared(upgrade));
        vm.expectRevert(DfabiCoreHook.WrongNotoCall.selector);
        hook.onTransfer(bri, bri, mandiri, DENOMINATION, "", _prepared(NOTO_MINT));
        vm.stopPrank();
    }

    /// AC-11.1 at S2: nothing burns or locks a bank's holding but the bank's own Signing Identity.
    function test_noForcedBurnOrForcedLockOfABanksHolding() public {
        address[5] memory others = [minter, custodian, policyAdmin, notary, mandiri];
        vm.startPrank(notary);
        for (uint256 i; i < others.length; i++) {
            vm.expectRevert(DfabiCoreHook.Unauthorized.selector);
            hook.onBurn(others[i], bri, DENOMINATION, "", _prepared(NOTO_BURN));
            vm.expectRevert(DfabiCoreHook.Unauthorized.selector);
            hook.onCreateBurnLock(others[i], keccak256("lock"), bri, DENOMINATION, "", _prepared(NOTO_BURN));
            vm.expectRevert(DfabiCoreHook.Unauthorized.selector);
            hook.onLock(others[i], keccak256("lock"), bri, DENOMINATION, "", _prepared(NOTO_BURN));
            vm.expectRevert(DfabiCoreHook.Unauthorized.selector);
            hook.onCreateTransferLock(others[i], keccak256("lock"), bri, DENOMINATION, none, "", _prepared(NOTO_BURN));
        }
        vm.stopPrank();
        assertEq(hook.balanceOf(bri), 4 * DENOMINATION);
    }

    /// Burn and lock paths are refused until their tickets deliver them, even for the holder itself.
    function test_burnAndLockPathsAreNotYetOpen() public {
        vm.startPrank(notary);
        vm.expectRevert(DfabiCoreHook.Unsupported.selector);
        hook.onBurn(bri, bri, DENOMINATION, "", _prepared(NOTO_BURN));
        vm.expectRevert(DfabiCoreHook.Unsupported.selector);
        hook.onCreateMintLock(minter, keccak256("lock"), none, "", _prepared(NOTO_MINT));
        vm.expectRevert(DfabiCoreHook.Unsupported.selector);
        hook.handleDelegateUnlock(bri, keccak256("lock"), none, "");
        vm.stopPrank();
    }

    /// AC-13.2: no policy function changes the ledger scale or the Denomination.
    function test_noPolicyFunctionChangesTheLedgerScaleOrTheDenomination() public {
        vm.startPrank(policyAdmin);
        hook.approveTranche(keccak256("SRBI-2027-01/T2"), 2 * DENOMINATION, 20 * DENOMINATION);
        hook.authorizeMint(keccak256("SRBI-2027-01/T2"), DENOMINATION);
        hook.setEligible(bri, false);
        hook.setFrozen(mandiri, true);
        hook.setPaused(true);
        hook.setMarketOpen(false);
        hook.setStatus(AssetRegistry.Status.TRADING_CLOSED);
        vm.stopPrank();

        assertEq(hook.LEDGER_SCALE(), 4);
        assertEq(hook.denomination(), 1_000_000_000 * 10_000);
    }
}
