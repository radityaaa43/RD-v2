// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {AssetRegistry} from "../src/AssetRegistry.sol";
import {KeyRing} from "../src/KeyRing.sol";
import {RdCoreHook} from "../src/RdCoreHook.sol";
import {RdModule} from "../src/RdModule.sol";
import {RdPolicy} from "../src/RdPolicy.sol";
import {RdCoreHookBase} from "./RdCoreHookBase.sol";

/// Deployment and activation of RD, and the keys and entry points it answers to (spec §4.7, §5.1, AC-02.5).
contract RdCoreHookDeploymentTest is RdCoreHookBase {
    /// Deploys with one identity of the configuration replaced: positions 0 to 9 are its Signing Identities.
    function _deployWith(uint256 position, address identity, bytes4 err) internal {
        RdCoreHook.Configuration memory c = _configuration();
        assembly {
            mstore(add(c, mul(position, 32)), identity)
        }
        vm.expectRevert(err);
        vm.prank(deployer);
        new RdCoreHook(c);
    }

    function test_everySigningIdentityIsItsOwnKeyAndNoneIsZero() public {
        address[10] memory ids = [
            notary,
            policyAdmin,
            approver,
            keyRecovery,
            minter,
            conversionRegistrar,
            redemptionDelegate,
            servicer,
            operator,
            recovery
        ];
        for (uint256 i; i < ids.length; i++) {
            _deployWith(i, address(0), KeyRing.InvalidKey.selector);
            _deployWith(i, ids[(i + 1) % ids.length], KeyRing.InvalidKey.selector);
            _deployWith(i, deployer, KeyRing.InvalidKey.selector);
        }
        for (uint256 i = 10; i < 14; i++) {
            _deployWith(i, address(0), RdCoreHook.InvalidConfiguration.selector); // the contracts on Besu
        }
    }

    function test_activationNeedsNotoModulesAndPolicy() public {
        bytes memory activate = abi.encodeCall(RdCoreHook.activate, ());
        _refused(deployer, activate, _err(RdCoreHook.NotReady.selector));
        vm.prank(deployer);
        hook.bindNoto(noto);
        _refused(deployer, activate, _err(RdCoreHook.NotReady.selector));
        vm.prank(deployer);
        hook.installModules(address(policy), address(obligations), address(servicing));
        _refused(deployer, activate, _err(RdCoreHook.NotReady.selector));
        _initializePolicy();
        // Not in the registry: the whole activation reverts.
        _refused(deployer, activate, _err(KeyRing.Unauthorized.selector));
        assertFalse(hook.active());
    }

    function test_activationMovesTheRegistryInTheSameTransitionAndHappensOnce() public {
        _deployActive();
        assertEq(uint8(registry.instance(RD).status), uint8(AssetRegistry.Status.ACTIVE));
        _refused(deployer, abi.encodeCall(RdCoreHook.activate, ()), _err(RdCoreHook.AlreadyActive.selector));
    }

    function test_notoAndTheFirstModulesAreSetOnceByTheDeployer() public {
        vm.startPrank(policyAdmin);
        vm.expectRevert(KeyRing.Unauthorized.selector);
        hook.bindNoto(noto);
        vm.expectRevert(KeyRing.Unauthorized.selector);
        hook.installModules(address(policy), address(obligations), address(servicing));
        vm.expectRevert(KeyRing.Unauthorized.selector);
        hook.activate();
        vm.stopPrank();

        vm.prank(deployer);
        vm.expectRevert(RdCoreHook.InvalidModule.selector);
        hook.installModules(makeAddr("not a contract"), address(obligations), address(servicing));
        _bindAndRegister();
        vm.startPrank(deployer);
        vm.expectRevert(RdCoreHook.AlreadyBound.selector);
        hook.bindNoto(noto);
        vm.expectRevert(RdCoreHook.AlreadyBound.selector);
        hook.installModules(address(policy), address(obligations), address(servicing));
        vm.stopPrank();
    }

    function test_theHookRefusesEveryOperationUntilActivated() public {
        _bindAndRegister();
        _initializePolicy();
        bytes memory inactive = _err(RdCoreHook.NotActive.selector);
        _refused(notary, _mintCall(minter, bri, SEN, "key"), inactive);
        _refused(notary, _transferCall(bri, bri, mandiri, SEN, ""), inactive);
        _refused(notary, _settledCall(LOCK, _to(bri, SEN)), inactive);
        vm.prank(conversionRegistrar);
        vm.expectRevert(inactive);
        hook.voidConversionReference("key");
    }

    function test_onlyTheNotaryAndOnlyForTheBoundNoto() public {
        _deployActive();
        _fund(bri, RP);
        bytes[7] memory calls = [
            _mintCall(minter, bri, SEN, "key"),
            _transferCall(bri, bri, mandiri, SEN, ""),
            _burnCall(bri, bri, SEN, ""),
            _lockCall(LOCK, bri, mandiri, SEN, ""),
            _burnLockCall(LOCK, bri, SEN),
            _backCall(bri, LOCK, bri, SEN),
            _delegateCall(bri, LOCK, atom)
        ];
        address other = makeAddr("second noto");
        for (uint256 i; i < calls.length; i++) {
            _refused(bri, calls[i], _err(KeyRing.Unauthorized.selector));
            bytes memory fromOther = _replace(calls[i], noto, other);
            _refused(notary, fromOther, _err(RdCoreHook.WrongNoto.selector));
        }
        _refused(bri, _settledCall(LOCK, _to(bri, SEN)), _err(KeyRing.Unauthorized.selector));
    }

    /// The same call with one address in it replaced.
    function _replace(bytes memory data, address from, address to) internal pure returns (bytes memory) {
        for (uint256 i = 36; i <= data.length; i += 32) {
            uint256 word;
            assembly {
                word := mload(add(data, i))
            }
            if (word != uint160(from)) continue;
            assembly {
                mstore(add(data, i), to)
            }
        }
        return data;
    }

    function test_onlyTheExpectedNotoCallIsPassedOn() public {
        _deployActive();
        _fund(bri, RP);
        INotoHooks.PreparedTransaction memory wrong = _prepared(0xdeadbeef);
        bytes memory err = _err(RdCoreHook.WrongNotoCall.selector);
        _refused(notary, abi.encodeCall(RdCoreHook.onTransfer, (bri, bri, mandiri, SEN, "", wrong)), err);
        _refused(
            notary,
            abi.encodeCall(RdCoreHook.onCreateTransferLock, (bri, LOCK, bri, SEN, _to(mandiri, SEN), "", wrong)),
            err
        );
        _refused(notary, abi.encodeCall(RdCoreHook.onCreateBurnLock, (bri, LOCK, bri, SEN, "", wrong)), err);
        _transition(notary, _lockCall(LOCK, bri, mandiri, SEN, ""));
        _refused(notary, abi.encodeCall(RdCoreHook.onPrepareUnlock, (bri, LOCK, _to(bri, SEN), "", wrong)), err);
        _refused(notary, abi.encodeCall(RdCoreHook.onDelegateLock, (bri, LOCK, atom, wrong)), err);
    }

    function test_thePathsRdDoesNotUseAreRefused() public {
        _deployActive();
        INotoHooks.PreparedTransaction memory p = _prepared(NOTO_CREATE_LOCK);
        INotoHooks.UnlockRecipient[] memory to = _to(bri, SEN);
        bytes memory err = _err(RdCoreHook.Unsupported.selector);
        _refused(notary, abi.encodeCall(RdCoreHook.onLock, (bri, LOCK, bri, SEN, "", p)), err);
        _refused(notary, abi.encodeCall(RdCoreHook.onUnlock, (bri, LOCK, to, "", p)), err);
        _refused(notary, abi.encodeCall(RdCoreHook.onPrepareMintUnlock, (bri, LOCK, to, "", p)), err);
        _refused(notary, abi.encodeCall(RdCoreHook.onPrepareBurnUnlock, (bri, LOCK, bri, SEN, "", p)), err);
        _refused(notary, abi.encodeCall(RdCoreHook.onCreateMintLock, (minter, LOCK, to, "", p)), err);
    }

    function test_aReplacedKeyLosesItsRoleAndNeverReceivesRd() public {
        _deployActive();
        address next = makeAddr("new minter");
        bytes32 role = hook.MINTER();
        vm.prank(policyAdmin);
        hook.agreeKey(role, next);
        vm.prank(approver);
        hook.agreeKey(role, next);
        vm.prank(next);
        hook.acceptKey(role);

        _register("key", "ISSUANCE", bri, RP, 0);
        _refused(notary, _mintCall(minter, bri, RP, "key"), _err(KeyRing.Unauthorized.selector));
        _transition(notary, _mintCall(next, bri, RP, "key"));
        bytes memory err = _err(RdCoreHook.InvalidRecipient.selector);
        _refused(notary, _transferCall(bri, bri, minter, SEN, ""), err);
        _refused(notary, _transferCall(bri, bri, next, SEN, ""), err);
    }

    function test_theNotaryAndTheDeployerAreNotReplacedHere() public {
        vm.prank(policyAdmin);
        vm.expectRevert(KeyRing.InvalidKey.selector);
        hook.agreeKey("notary", makeAddr("new notary"));
    }

    function test_aModuleAnswersOnlyItsHook() public {
        vm.expectRevert(RdModule.Unauthorized.selector);
        policy.takeOver(address(0));
        vm.prank(policyAdmin);
        vm.expectRevert(RdModule.NotInstalled.selector); // not before the hook uses it
        policy.setPaused(1, INSTRUCTION, true);
        _bindAndRegister();
        vm.prank(policyAdmin);
        vm.expectRevert(RdPolicy.PolicyNotInitialized.selector);
        policy.setPaused(1, INSTRUCTION, true);
    }
}
