// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {AssetRegistry} from "../src/AssetRegistry.sol";
import {DfabiCoreHook} from "../src/DfabiCoreHook.sol";
import {DiscountModule} from "../src/DiscountModule.sol";
import {TrancheModule} from "../src/TrancheModule.sol";
import {DfabiCoreHookBase} from "./DfabiCoreHookBase.sol";

/// Deployment, module binding and activation of a discount Series (spec §4.2, §4.8, §5.1).
contract DfabiCoreHookActivationTest is DfabiCoreHookBase {
    function test_activationMovesTheHookAndTheRegistryToActive() public {
        _deployActive();
        assertEq(uint8(hook.status()), uint8(AssetRegistry.Status.ACTIVE));
        assertEq(uint8(registry.instance(SERIES).status), uint8(AssetRegistry.Status.ACTIVE));
    }

    function test_activationFailsClosedUntilNotoIsBoundAndPolicyIsInitialized() public {
        vm.expectRevert(DfabiCoreHook.NotoNotBound.selector);
        vm.prank(deployer);
        hook.activate();

        _bindAndRegister();
        vm.expectRevert(DfabiCoreHook.PolicyNotInitialized.selector);
        vm.prank(deployer);
        hook.activate();
    }

    function test_theHookRefusesEveryOperationUntilActivated() public {
        _bindAndRegister();
        _initializePolicy();
        vm.expectRevert(DfabiCoreHook.NotActive.selector);
        _mint(minter, custodian, DENOMINATION, keccak256("tranche 1"));
    }

    function test_theMinterCustodianAndOtherSigningIdentitiesAreDistinct() public {
        address[7] memory ids = [deployer, notary, minter, custodian, policyAdmin, couponServicer, recovery];
        for (uint256 i; i < ids.length; i++) {
            for (uint256 j = 1; j < ids.length; j++) {
                if (i == j) continue;
                address[7] memory cfg = ids;
                cfg[j] = cfg[i];
                DfabiCoreHook.Configuration memory c = _configuration();
                (c.notary, c.minter, c.custodian, c.policyAdmin, c.couponServicer, c.recovery) =
                (cfg[1], cfg[2], cfg[3], cfg[4], cfg[5], cfg[6]);
                vm.expectRevert(DfabiCoreHook.InvalidConfiguration.selector);
                vm.prank(cfg[0]);
                new DfabiCoreHook(c);
            }
        }
    }

    function test_aZeroDenominationInstanceIdOrMissingAddressIsRefused() public {
        DfabiCoreHook.Configuration memory c = _configuration();
        c.denomination = 0;
        vm.expectRevert(DfabiCoreHook.InvalidConfiguration.selector);
        new DfabiCoreHook(c);
        c = _configuration();
        c.module = address(0);
        vm.expectRevert(DfabiCoreHook.InvalidConfiguration.selector);
        new DfabiCoreHook(c);
        c = _configuration();
        c.guard = address(0);
        vm.expectRevert(DfabiCoreHook.InvalidConfiguration.selector);
        new DfabiCoreHook(c);
        c = _configuration();
        c.instanceId = bytes32(0);
        vm.expectRevert(DfabiCoreHook.InvalidConfiguration.selector);
        new DfabiCoreHook(c);
    }

    /// The module is traceable by version and artifact hash: every Series deployed from the same module version has
    /// the same runtime code hash, which the saga checks against the approved artifact (spec §4.2).
    function test_theModuleIsTraceableByVersionAndArtifactHash() public {
        vm.prank(deployer);
        DiscountModule other = new DiscountModule();
        assertEq(hook.moduleCodehash(), address(module).codehash);
        assertEq(address(other).codehash, address(module).codehash);
        assertEq(hook.moduleVersion(), "discount-module/1.0.0");
        assertEq(address(hook.module()), address(module));
    }

    function test_theModuleIsBoundToOneHookOnceAndNeverSwapped() public {
        vm.expectRevert(TrancheModule.AlreadyBound.selector);
        vm.prank(deployer);
        module.bindHook(makeAddr("another hook"));
        assertEq(module.hook(), address(hook));
    }

    function test_onlyTheDeploymentIdentityBindsTheModule() public {
        vm.prank(deployer);
        DiscountModule fresh = new DiscountModule();
        vm.expectRevert(TrancheModule.Unauthorized.selector);
        vm.prank(policyAdmin);
        fresh.bindHook(address(hook));
    }

    function test_activationFailsClosedWhenTheModuleIsBoundToAnotherHook() public {
        vm.startPrank(deployer);
        DiscountModule stray = new DiscountModule();
        DfabiCoreHook.Configuration memory c = _configuration();
        c.module = address(stray);
        hook = new DfabiCoreHook(c);
        stray.bindHook(makeAddr("another hook"));
        vm.stopPrank();
        _bindAndRegister();
        _initializePolicy();

        vm.expectRevert(DfabiCoreHook.ModuleNotBound.selector);
        vm.prank(deployer);
        hook.activate();
    }

    function test_theModuleCannotBeCalledToBypassTheHook() public {
        _deployActive();
        address[5] memory callers = [deployer, notary, minter, policyAdmin, group];
        for (uint256 i; i < callers.length; i++) {
            vm.startPrank(callers[i]);
            vm.expectRevert(TrancheModule.Unauthorized.selector);
            module.approveTranche(keccak256("t"), DENOMINATION, SERIES_CAP);
            vm.expectRevert(TrancheModule.Unauthorized.selector);
            module.authorizeMint(keccak256("t"), DENOMINATION);
            vm.expectRevert(TrancheModule.Unauthorized.selector);
            module.issue(keccak256("t"), DENOMINATION);
            vm.stopPrank();
        }
    }
}
