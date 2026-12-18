// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {AssetRegistry} from "../src/AssetRegistry.sol";
import {RdCoreHook} from "../src/RdCoreHook.sol";
import {RdCoreHookBase} from "./RdCoreHookBase.sol";

contract RdCoreHookActivationTest is RdCoreHookBase {
    function test_theDeployerCannotBeTheNotary() public {
        vm.expectRevert(RdCoreHook.InvalidConfiguration.selector);
        vm.prank(notary);
        new RdCoreHook(notary, minter, address(registry), RD);
    }

    function test_theNotaryIsNeverTheMinter() public {
        vm.expectRevert(RdCoreHook.InvalidConfiguration.selector);
        vm.prank(deployer);
        new RdCoreHook(notary, notary, address(registry), RD);
    }

    function test_theDeployerIsNeverTheMinter() public {
        vm.expectRevert(RdCoreHook.InvalidConfiguration.selector);
        vm.prank(minter);
        new RdCoreHook(notary, minter, address(registry), RD);
    }

    function test_notoIsBoundOnce() public {
        vm.prank(deployer);
        hook.bindNoto(noto);
        assertEq(hook.noto(), noto);

        vm.expectRevert(RdCoreHook.AlreadyBound.selector);
        vm.prank(deployer);
        hook.bindNoto(makeAddr("second noto"));
    }

    function test_onlyTheDeployerBindsAndActivates() public {
        vm.expectRevert(RdCoreHook.Unauthorized.selector);
        vm.prank(notary);
        hook.bindNoto(noto);

        _bindAndRegister();
        vm.expectRevert(RdCoreHook.Unauthorized.selector);
        vm.prank(notary);
        hook.activate();
    }

    function test_activationNeedsABoundNoto() public {
        vm.expectRevert(RdCoreHook.NotoNotBound.selector);
        vm.prank(deployer);
        hook.activate();
    }

    function test_activationMovesTheRegistryToActiveInTheSameTransition() public {
        _bindAndRegister();

        _activate();

        assertTrue(hook.active());
        assertEq(uint8(registry.instance(RD).status), uint8(AssetRegistry.Status.ACTIVE));
    }

    function test_activationFailsWholeWhenTheRegistryRefuses() public {
        vm.prank(deployer);
        hook.bindNoto(noto); // not registered: the registry refuses DEPLOYED → ACTIVE

        vm.expectRevert(AssetRegistry.Unauthorized.selector);
        this.activateThroughPente();

        assertFalse(hook.active());
    }

    function activateThroughPente() external {
        _activate();
    }

    function test_activationHappensOnce() public {
        _deployActive();
        vm.expectRevert(RdCoreHook.AlreadyActive.selector);
        vm.prank(deployer);
        hook.activate();
    }

    function test_aRegistryStatusChangeAloneNeverActivatesTheHook() public {
        _bindAndRegister();
        vm.prank(group);
        registry.activate(RD);

        assertFalse(hook.active());
        vm.expectRevert(RdCoreHook.NotActive.selector);
        _mint(minter, bri, 1, keccak256("ref"));
    }

    function test_theHookRefusesEveryOperationUntilActivated() public {
        _bindAndRegister();

        vm.expectRevert(RdCoreHook.NotActive.selector);
        _register(keccak256("ref"), bri, 1);
        vm.expectRevert(RdCoreHook.NotActive.selector);
        _mint(minter, bri, 1, keccak256("ref"));
        vm.expectRevert(RdCoreHook.NotActive.selector);
        _transfer(bri, bri, mandiri, 1);
    }
}
