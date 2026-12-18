// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {IPenteExternalCall} from "paladin/domains/interfaces/IPenteExternalCall.sol";
import {RdCoreHook} from "../src/RdCoreHook.sol";
import {RdCoreHookBase} from "./RdCoreHookBase.sol";

/// Transfer and the negative hook suite (T31 subset, spec §4.7).
contract RdCoreHookSecurityTest is RdCoreHookBase {
    bytes32 constant REF = keccak256("conversion reference 1");
    uint256 constant AMOUNT = 10_000_000_000;

    function setUp() public override {
        super.setUp();
        _deployActive();
        _register(REF, bri, AMOUNT);
        _mint(minter, bri, AMOUNT, REF);
    }

    function test_aWalletTransfersItsOwnRd() public {
        INotoHooks.PreparedTransaction memory prepared = _prepared(NOTO_TRANSFER);
        vm.expectEmit(address(hook));
        emit IPenteExternalCall.PenteExternalCall(noto, prepared.encodedCall);
        _transfer(bri, bri, mandiri, 3_000_000_000);

        assertEq(hook.balanceOf(bri), 7_000_000_000);
        assertEq(hook.balanceOf(mandiri), 3_000_000_000);
        assertEq(hook.totalSupply(), AMOUNT);
    }

    function test_noSigningIdentityReceivesRd() public {
        address[5] memory ids = [notary, minter, conversionRegistrar, policyAdmin, deployer];
        for (uint256 i; i < ids.length; i++) {
            vm.expectRevert(RdCoreHook.InvalidRecipient.selector);
            _transfer(bri, bri, ids[i], 1);
        }
    }

    function test_aForgedSenderCannotTransfer() public {
        vm.expectRevert(RdCoreHook.Unauthorized.selector);
        _transfer(mandiri, bri, mandiri, 1);
        vm.expectRevert(RdCoreHook.Unauthorized.selector);
        _transfer(minter, bri, mandiri, 1);
    }

    function test_aDirectCallByANonNotaryIsRefused() public {
        address[4] memory callers = [minter, deployer, bri, group];
        for (uint256 i; i < callers.length; i++) {
            vm.startPrank(callers[i]);
            vm.expectRevert(RdCoreHook.Unauthorized.selector);
            hook.onMint(minter, bri, AMOUNT, abi.encode(REF), _prepared(NOTO_MINT));
            vm.expectRevert(RdCoreHook.Unauthorized.selector);
            hook.onTransfer(bri, bri, mandiri, 1, "", _prepared(NOTO_TRANSFER));
            vm.stopPrank();
        }
    }

    function test_aCallFromASecondNotoPointingAtTheHookIsRefused() public {
        bytes32 ref2 = keccak256("conversion reference 2");
        _register(ref2, bri, AMOUNT);
        INotoHooks.PreparedTransaction memory rogue = INotoHooks.PreparedTransaction({
            contractAddress: makeAddr("second noto"), encodedCall: abi.encodePacked(NOTO_MINT)
        });

        vm.startPrank(notary);
        vm.expectRevert(RdCoreHook.WrongNoto.selector);
        hook.onMint(minter, bri, AMOUNT, abi.encode(ref2), rogue);
        rogue.encodedCall = abi.encodePacked(NOTO_TRANSFER);
        vm.expectRevert(RdCoreHook.WrongNoto.selector);
        hook.onTransfer(bri, bri, mandiri, 1, "", rogue);
        vm.stopPrank();
    }

    function test_onlyTheExpectedNotoCallIsPassedOn() public {
        bytes32 ref2 = keccak256("conversion reference 2");
        _register(ref2, bri, AMOUNT);
        bytes4 upgrade = bytes4(keccak256("upgradeToAndCall(address,bytes)"));

        vm.expectRevert(RdCoreHook.WrongNotoCall.selector);
        vm.prank(notary);
        hook.onMint(minter, bri, AMOUNT, abi.encode(ref2), _prepared(upgrade));

        vm.expectRevert(RdCoreHook.WrongNotoCall.selector);
        vm.prank(notary);
        hook.onTransfer(bri, bri, mandiri, 1, "", _prepared(NOTO_MINT));

        vm.expectRevert(RdCoreHook.WrongNotoCall.selector);
        vm.prank(notary);
        hook.onMint(minter, bri, AMOUNT, abi.encode(ref2), _prepared(NOTO_TRANSFER));
    }

    function test_undeliveredHookPathsAreRefused() public {
        INotoHooks.UnlockRecipient[] memory recipients = new INotoHooks.UnlockRecipient[](0);
        INotoHooks.PreparedTransaction memory p = _prepared(NOTO_TRANSFER);
        bytes32 lockId = keccak256("lock");

        vm.startPrank(notary);
        vm.expectRevert(RdCoreHook.Unsupported.selector);
        hook.onBurn(bri, bri, 1, "", p);
        vm.expectRevert(RdCoreHook.Unsupported.selector);
        hook.onLock(bri, lockId, bri, 1, "", p);
        vm.expectRevert(RdCoreHook.Unsupported.selector);
        hook.onPrepareMintUnlock(minter, lockId, recipients, "", p);
        vm.expectRevert(RdCoreHook.Unsupported.selector);
        hook.onPrepareBurnUnlock(bri, lockId, bri, 1, "", p);
        vm.expectRevert(RdCoreHook.Unsupported.selector);
        hook.onUnlock(bri, lockId, recipients, "", p);
        vm.expectRevert(RdCoreHook.Unsupported.selector);
        hook.onCreateTransferLock(bri, lockId, bri, 1, recipients, "", p);
        vm.expectRevert(RdCoreHook.Unsupported.selector);
        hook.onCreateMintLock(minter, lockId, recipients, "", p);
        vm.expectRevert(RdCoreHook.Unsupported.selector);
        hook.onCreateBurnLock(bri, lockId, bri, 1, "", p);
        vm.expectRevert(RdCoreHook.Unsupported.selector);
        hook.onPrepareUnlock(bri, lockId, recipients, "", p);
        vm.expectRevert(RdCoreHook.Unsupported.selector);
        hook.onDelegateLock(bri, lockId, mandiri, p);
        vm.expectRevert(RdCoreHook.Unsupported.selector);
        hook.handleDelegateUnlock(bri, lockId, recipients, "");
        vm.stopPrank();
    }

    function test_undeliveredHookPathsStillRequireTheNotary() public {
        INotoHooks.UnlockRecipient[] memory recipients = new INotoHooks.UnlockRecipient[](0);
        vm.startPrank(bri);
        vm.expectRevert(RdCoreHook.Unauthorized.selector);
        hook.onBurn(bri, bri, 1, "", _prepared(NOTO_TRANSFER));
        vm.expectRevert(RdCoreHook.Unauthorized.selector);
        hook.handleDelegateUnlock(bri, keccak256("lock"), recipients, "");
        vm.stopPrank();
    }

    function test_theHookHasNoGenericCallOrUpstreamLockMutators() public view {
        bytes4[6] memory absent = [
            bytes4(keccak256("execute(address,bytes)")),
            bytes4(keccak256("call(address,bytes)")),
            bytes4(keccak256("onLock(bytes32,address,uint256)")),
            bytes4(keccak256("onUnlock(bytes32,(address,uint256)[])")),
            bytes4(keccak256("onPrepareUnlock(bytes32,(address,uint256)[])")),
            bytes4(keccak256("handleDelegateUnlock(bytes32,(address,uint256)[])"))
        ];
        for (uint256 i; i < absent.length; i++) {
            (bool ok,) = address(hook).staticcall(abi.encodePacked(absent[i]));
            assertFalse(ok);
        }
    }
}
