// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {IPenteExternalCall} from "paladin/domains/interfaces/IPenteExternalCall.sol";
import {AssetRegistry} from "../src/AssetRegistry.sol";
import {DfabiCoreHook} from "../src/DfabiCoreHook.sol";
import {LeaseGuard} from "../src/LeaseGuard.sol";
import {DfabiCoreHookBase} from "./DfabiCoreHookBase.sol";

/// Unsold inventory (spec §5.6, #94): once distribution is terminal BI burns what `bi.custodian` still holds, as a burn
/// its own Signing Identity authorizes. Noto v1.0.0 submits a burn as its base-ledger `transfer` with no output for the
/// burned amount. Nothing ever burns a bank's holding.
contract DfabiCoreHookInventoryBurnTest is DfabiCoreHookBase {
    bytes32 constant TRANCHE = keccak256("SRBI-2027-01/T1");
    uint256 constant AWARDED = 10 * DENOMINATION;
    uint256 constant SOLD = 4 * DENOMINATION;

    function setUp() public override {
        super.setUp();
        _deployTradable(TRANCHE, AWARDED);
        _mint(minter, custodian, AWARDED, TRANCHE);
        _distribute(bri, SOLD);
    }

    function _burn(address sender, address from, uint256 amount) internal {
        this.transition(
            notary, abi.encodeCall(DfabiCoreHook.onBurn, (sender, from, amount, "", _prepared(NOTO_TRANSFER)))
        );
    }

    function test_theCustodianBurnsItsUnsoldInventory() public {
        INotoHooks.PreparedTransaction memory prepared = _prepared(NOTO_TRANSFER);
        vm.expectEmit(address(hook));
        emit IPenteExternalCall.PenteExternalCall(noto, prepared.encodedCall);
        _burn(custodian, custodian, AWARDED - SOLD);

        // M = N_s + N_b: minted 10, settled 4, burned 6; what is left is circulating supply only.
        assertEq(hook.custodianInventory(), 0);
        assertEq(hook.totalSupply(), SOLD);
        assertEq(hook.circulatingSupply(), SOLD);
        assertEq(hook.balanceOf(bri), SOLD);
    }

    function test_onlyTheCustodiansOwnSigningIdentityBurnsIts() public {
        address[4] memory others = [minter, policyAdmin, notary, bri];
        for (uint256 i; i < others.length; i++) {
            vm.expectRevert(DfabiCoreHook.Unauthorized.selector);
            _burn(others[i], custodian, DENOMINATION);
        }
    }

    /// No forced burn (spec §5.6, §9.1): not even the custodian burns a bank's holding, and a bank's own burn is the
    /// Redemption's, not open yet.
    function test_aBanksHoldingIsNeverBurnedHere() public {
        vm.expectRevert(DfabiCoreHook.Unauthorized.selector);
        _burn(custodian, bri, DENOMINATION);
        vm.expectRevert(DfabiCoreHook.Unsupported.selector);
        _burn(bri, bri, DENOMINATION);
        assertEq(hook.balanceOf(bri), SOLD);
    }

    function test_aBurnIsWithinTheSpendableInventoryInDenominationMultiples() public {
        vm.expectRevert(DfabiCoreHook.InsufficientBalance.selector);
        _burn(custodian, custodian, AWARDED - SOLD + DENOMINATION);
        vm.expectRevert(DfabiCoreHook.NotDenominationMultiple.selector);
        _burn(custodian, custodian, DENOMINATION + 1);
        vm.expectRevert(DfabiCoreHook.NotDenominationMultiple.selector);
        _burn(custodian, custodian, 0);
    }

    /// Inventory locked for an Award in flight is not spendable: it is never burned under a live lock.
    function test_lockedInventoryIsNotBurned() public {
        INotoHooks.PreparedTransaction memory lock = INotoHooks.PreparedTransaction({
            contractAddress: noto,
            encodedCall: abi.encodePacked(bytes4(keccak256("createLock(bytes,bytes32,bytes32,bytes)")))
        });
        this.transition(
            notary,
            abi.encodeCall(DfabiCoreHook.onLock, (custodian, keccak256("award"), custodian, AWARDED - SOLD, "", lock))
        );
        vm.expectRevert(DfabiCoreHook.InsufficientBalance.selector);
        _burn(custodian, custodian, DENOMINATION);
    }

    function test_onlyTheNotoTransferCallIsPassedOn() public {
        vm.prank(notary);
        vm.expectRevert(DfabiCoreHook.WrongNotoCall.selector);
        hook.onBurn(custodian, custodian, DENOMINATION, "", _prepared(NOTO_MINT));
    }

    function test_notOnceTheSeriesIsNoLongerActive() public {
        vm.prank(policyAdmin);
        hook.setStatus(AssetRegistry.Status.COMPROMISED);
        vm.expectRevert(DfabiCoreHook.StatusForbids.selector);
        _burn(custodian, custodian, DENOMINATION);
    }

    /// A new operation (spec §9.6): the lease guard is checked before the Noto call.
    function test_theBurnChecksTheLease() public {
        vm.warp(block.timestamp + 2_000_000_000);
        vm.expectRevert(LeaseGuard.LeaseLapsed.selector);
        _burn(custodian, custodian, DENOMINATION);
    }

    /// Final review (final-spec-dfabi-primary (a)3): no inventory is burned while an Award leg is still open, since
    /// distribution is not terminal until every Award settled or ended (spec §4.3, §5.6).
    function test_noInventoryIsBurnedWhileAnAwardLegIsOpen() public {
        INotoHooks.PreparedTransaction memory lock = INotoHooks.PreparedTransaction({
            contractAddress: noto,
            encodedCall: abi.encodePacked(bytes4(keccak256("createLock(bytes,bytes32,bytes32,bytes)")))
        });
        this.transition(
            notary,
            abi.encodeCall(DfabiCoreHook.onLock, (custodian, keccak256("award"), custodian, DENOMINATION, "", lock))
        );
        vm.expectRevert(DfabiCoreHook.AwardOutstanding.selector);
        _burn(custodian, custodian, DENOMINATION);
    }
}
