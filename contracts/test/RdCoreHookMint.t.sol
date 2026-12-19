// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {IPenteExternalCall} from "paladin/domains/interfaces/IPenteExternalCall.sol";
import {RdCoreHook} from "../src/RdCoreHook.sol";
import {RdCoreHookBase} from "./RdCoreHookBase.sol";

contract RdCoreHookMintTest is RdCoreHookBase {
    bytes32 constant REF = keccak256("conversion reference 1");
    uint256 constant RP_1M = 10_000_000_000; // Rp1,000,000 at ledger scale 4

    function setUp() public override {
        super.setUp();
        _deployActive();
    }

    function test_theMinterMintsAgainstARegisteredReference() public {
        _register(REF, bri, RP_1M);

        INotoHooks.PreparedTransaction memory prepared = _prepared(NOTO_MINT);
        vm.expectEmit(address(hook));
        emit IPenteExternalCall.PenteExternalCall(noto, prepared.encodedCall);
        _mint(minter, bri, RP_1M, REF);

        assertEq(hook.balanceOf(bri), RP_1M);
        assertEq(hook.totalSupply(), RP_1M);
        assertEq(uint8(hook.conversionReference(REF).status), uint8(RdCoreHook.ReferenceStatus.USED));
    }

    function test_onlyTheMinterMints() public {
        _register(REF, bri, RP_1M);
        address[3] memory others = [notary, deployer, bri];
        for (uint256 i; i < others.length; i++) {
            vm.expectRevert(RdCoreHook.Unauthorized.selector);
            _mint(others[i], bri, RP_1M, REF);
        }
    }

    function test_aMintWithoutARegisteredReferenceFails() public {
        vm.expectRevert(RdCoreHook.InvalidReference.selector);
        _mint(minter, bri, RP_1M, REF);
    }

    function test_aReferenceIsSingleUse() public {
        _register(REF, bri, RP_1M);
        _mint(minter, bri, RP_1M, REF);

        vm.expectRevert(RdCoreHook.InvalidReference.selector);
        _mint(minter, bri, RP_1M, REF);
    }

    function test_aReferenceNeverMintsToAnotherWallet() public {
        _register(REF, bri, RP_1M);
        vm.expectRevert(RdCoreHook.ReferenceMismatch.selector);
        _mint(minter, mandiri, RP_1M, REF);
    }

    function test_aReferenceNeverMintsAnotherAmount() public {
        _register(REF, bri, RP_1M);
        vm.expectRevert(RdCoreHook.ReferenceMismatch.selector);
        _mint(minter, bri, RP_1M + 100, REF);
        vm.expectRevert(RdCoreHook.ReferenceMismatch.selector);
        _mint(minter, bri, RP_1M - 100, REF);
    }

    function test_aUsedReferenceCannotBeReusedWithADifferentWalletOrAmount() public {
        _register(REF, bri, RP_1M);
        _mint(minter, bri, RP_1M, REF);

        vm.expectRevert(RdCoreHook.InvalidReference.selector);
        _mint(minter, mandiri, RP_1M, REF);
        vm.expectRevert(RdCoreHook.InvalidReference.selector);
        _mint(minter, bri, 2 * RP_1M, REF);
        vm.expectRevert(RdCoreHook.AlreadyRegistered.selector);
        _register(REF, mandiri, 2 * RP_1M);
    }

    function test_aVoidedReferenceMakesTheMintFail() public {
        _register(REF, bri, RP_1M);
        vm.prank(conversionRegistrar);
        hook.voidConversionReference(REF);

        vm.expectRevert(RdCoreHook.InvalidReference.selector);
        _mint(minter, bri, RP_1M, REF);
        assertEq(hook.totalSupply(), 0);
    }

    function test_aRedemptionReferenceNeverMints() public {
        vm.prank(conversionRegistrar);
        hook.registerConversionReference(
            REF, RdCoreHook.ConversionType.REDEMPTION, bri, RP_1M, keccak256(abi.encode("rtgs", REF))
        );

        vm.expectRevert(RdCoreHook.ReferenceMismatch.selector);
        _mint(minter, bri, RP_1M, REF);
    }

    function test_aUsedReferenceCannotBeVoided() public {
        _register(REF, bri, RP_1M);
        _mint(minter, bri, RP_1M, REF);

        vm.expectRevert(RdCoreHook.InvalidReference.selector);
        vm.prank(conversionRegistrar);
        hook.voidConversionReference(REF);
    }

    function test_onlyTheConversionRegistrarRegistersAndVoidsReferences() public {
        address[4] memory others = [minter, notary, deployer, policyAdmin];
        for (uint256 i; i < others.length; i++) {
            vm.expectRevert(RdCoreHook.Unauthorized.selector);
            vm.prank(others[i]);
            hook.registerConversionReference(REF, RdCoreHook.ConversionType.ISSUANCE, bri, RP_1M, keccak256("rtgs"));
        }

        _register(REF, bri, RP_1M);
        for (uint256 i; i < others.length; i++) {
            vm.expectRevert(RdCoreHook.Unauthorized.selector);
            vm.prank(others[i]);
            hook.voidConversionReference(REF);
        }
    }

    function test_noSigningIdentityIsAReferenceWallet() public {
        address[5] memory ids = [notary, minter, conversionRegistrar, policyAdmin, deployer];
        for (uint256 i; i < ids.length; i++) {
            vm.expectRevert(RdCoreHook.InvalidReference.selector);
            vm.prank(conversionRegistrar);
            hook.registerConversionReference(
                keccak256(abi.encode(i)), RdCoreHook.ConversionType.ISSUANCE, ids[i], RP_1M, keccak256("rtgs")
            );
        }
    }

    function test_theMinterCannotFundItsOwnMint() public {
        vm.expectRevert(RdCoreHook.Unauthorized.selector);
        vm.prank(minter);
        hook.registerConversionReference(REF, RdCoreHook.ConversionType.ISSUANCE, bri, RP_1M, keccak256("rtgs"));

        vm.expectRevert(RdCoreHook.InvalidReference.selector);
        _mint(minter, bri, RP_1M, REF);
        assertEq(hook.totalSupply(), 0);
    }

    function test_aReferenceNeedsAWalletAnAmountAndARtgsConfirmation() public {
        vm.startPrank(conversionRegistrar);
        vm.expectRevert(RdCoreHook.InvalidReference.selector);
        hook.registerConversionReference(REF, RdCoreHook.ConversionType.ISSUANCE, address(0), RP_1M, keccak256("rtgs"));
        vm.expectRevert(RdCoreHook.InvalidReference.selector);
        hook.registerConversionReference(REF, RdCoreHook.ConversionType.ISSUANCE, bri, 0, keccak256("rtgs"));
        vm.expectRevert(RdCoreHook.InvalidReference.selector);
        hook.registerConversionReference(REF, RdCoreHook.ConversionType.ISSUANCE, bri, RP_1M, bytes32(0));
        vm.stopPrank();
    }

    /// Checkpoint 2 (rd C8): sen precision is the hook's rule (spec §6.1 rule 8), at registration and at the mint.
    function test_aReferenceAndAMintAreWholeSen() public {
        vm.expectRevert(RdCoreHook.NotWholeSen.selector);
        vm.prank(conversionRegistrar);
        hook.registerConversionReference(REF, RdCoreHook.ConversionType.ISSUANCE, bri, RP_1M + 1, keccak256("rtgs"));

        _register(REF, bri, RP_1M);
        vm.expectRevert(RdCoreHook.NotWholeSen.selector);
        _mint(minter, bri, RP_1M + 1, REF);
    }

    function testFuzz_aReferenceMintsOnlyItsOwnWalletAndAmount(address to, uint256 amount) public {
        vm.assume(to != bri || amount != RP_1M);
        vm.assume(amount % 100 == 0);
        _register(REF, bri, RP_1M);

        vm.expectRevert(RdCoreHook.ReferenceMismatch.selector);
        _mint(minter, to, amount, REF);
    }

    function testFuzz_onlyTheMinterMints(address sender) public {
        vm.assume(sender != minter);
        _register(REF, bri, RP_1M);

        vm.expectRevert(RdCoreHook.Unauthorized.selector);
        _mint(sender, bri, RP_1M, REF);
    }

    function test_mintDataIsExactlyTheReferenceKey() public {
        _register(REF, bri, RP_1M);
        vm.expectRevert(RdCoreHook.InvalidReference.selector);
        vm.prank(notary);
        hook.onMint(minter, bri, RP_1M, abi.encode(REF, uint256(1)), _prepared(NOTO_MINT));
    }
}
