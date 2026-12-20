// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {AssetRegistry} from "../src/AssetRegistry.sol";
import {KeyRing} from "../src/KeyRing.sol";
import {RdCoreHook} from "../src/RdCoreHook.sol";
import {RdCoreHookBase} from "./RdCoreHookBase.sol";

contract RdCoreHookActivationTest is RdCoreHookBase {
    /// Deployer, notary, minter, conversion registrar, policy admin, redemption delegate, coupon servicer and recovery
    /// identity are eight distinct Signing Identities; the Treasury Wallet is none of them.
    function test_everySigningIdentityIsDistinct() public {
        address[9] memory ids = [
            deployer,
            notary,
            minter,
            conversionRegistrar,
            policyAdmin,
            redemptionDelegate,
            couponServicer,
            recovery,
            treasury
        ];
        for (uint256 i; i < ids.length; i++) {
            for (uint256 j; j < ids.length; j++) {
                if (i == j) continue;
                address[9] memory cfg = ids;
                cfg[j] = cfg[i];
                vm.expectRevert(RdCoreHook.InvalidConfiguration.selector);
                vm.prank(cfg[0]);
                new RdCoreHook(
                    cfg[1],
                    cfg[2],
                    cfg[3],
                    cfg[4],
                    cfg[5],
                    cfg[6],
                    cfg[7],
                    cfg[8],
                    address(registry),
                    address(lease),
                    RD,
                    chainId
                );
            }
        }
    }

    function test_noSigningIdentityIsZero() public {
        vm.startPrank(deployer);
        vm.expectRevert(RdCoreHook.InvalidConfiguration.selector);
        new RdCoreHook(
            address(0),
            minter,
            conversionRegistrar,
            policyAdmin,
            redemptionDelegate,
            couponServicer,
            recovery,
            treasury,
            address(registry),
            address(lease),
            RD,
            chainId
        );
        vm.expectRevert(RdCoreHook.InvalidConfiguration.selector);
        new RdCoreHook(
            notary,
            address(0),
            conversionRegistrar,
            policyAdmin,
            redemptionDelegate,
            couponServicer,
            recovery,
            treasury,
            address(registry),
            address(lease),
            RD,
            chainId
        );
        vm.expectRevert(RdCoreHook.InvalidConfiguration.selector);
        new RdCoreHook(
            notary,
            minter,
            address(0),
            policyAdmin,
            redemptionDelegate,
            couponServicer,
            recovery,
            treasury,
            address(registry),
            address(lease),
            RD,
            chainId
        );
        vm.expectRevert(RdCoreHook.InvalidConfiguration.selector);
        new RdCoreHook(
            notary,
            minter,
            conversionRegistrar,
            address(0),
            redemptionDelegate,
            couponServicer,
            recovery,
            treasury,
            address(registry),
            address(lease),
            RD,
            chainId
        );
        vm.expectRevert(RdCoreHook.InvalidConfiguration.selector);
        new RdCoreHook(
            notary,
            minter,
            conversionRegistrar,
            policyAdmin,
            address(0),
            couponServicer,
            recovery,
            treasury,
            address(registry),
            address(lease),
            RD,
            chainId
        );
        vm.expectRevert(RdCoreHook.InvalidConfiguration.selector);
        new RdCoreHook(
            notary,
            minter,
            conversionRegistrar,
            policyAdmin,
            redemptionDelegate,
            address(0),
            recovery,
            treasury,
            address(registry),
            address(lease),
            RD,
            chainId
        );
        vm.expectRevert(RdCoreHook.InvalidConfiguration.selector);
        new RdCoreHook(
            notary,
            minter,
            conversionRegistrar,
            policyAdmin,
            redemptionDelegate,
            couponServicer,
            address(0),
            treasury,
            address(registry),
            address(lease),
            RD,
            chainId
        );
        vm.expectRevert(RdCoreHook.InvalidConfiguration.selector);
        new RdCoreHook(
            notary,
            minter,
            conversionRegistrar,
            policyAdmin,
            redemptionDelegate,
            couponServicer,
            recovery,
            treasury,
            address(registry),
            address(0),
            RD,
            chainId
        );
        vm.stopPrank();
    }

    function test_activationFailsClosedUntilPolicyIsInitialized() public {
        _bindAndRegister();

        vm.expectRevert(RdCoreHook.PolicyNotInitialized.selector);
        vm.prank(deployer);
        hook.activate();

        _initializePolicy();
        _activate();
        assertTrue(hook.active());
    }

    function test_onlyThePolicyAdminInitializesPolicy() public {
        address[5] memory others = [deployer, notary, minter, conversionRegistrar, registrar];
        for (uint256 i; i < others.length; i++) {
            vm.expectRevert(RdCoreHook.Unauthorized.selector);
            vm.prank(others[i]);
            hook.initializePolicy(1, _defaultLimits());
        }
    }

    function test_policyIsInitializedOnceWithANonZeroVersion() public {
        vm.expectRevert(RdCoreHook.InvalidConfiguration.selector);
        vm.prank(policyAdmin);
        hook.initializePolicy(0, _defaultLimits());

        _initializePolicy();
        assertEq(hook.policyVersion(), 1);

        vm.expectRevert(RdCoreHook.AlreadyInitialized.selector);
        vm.prank(policyAdmin);
        hook.initializePolicy(2, _defaultLimits());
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
        _initializePolicy();

        _activate();

        assertTrue(hook.active());
        assertEq(uint8(registry.instance(RD).status), uint8(AssetRegistry.Status.ACTIVE));
    }

    function test_activationFailsWholeWhenTheRegistryRefuses() public {
        vm.prank(deployer);
        hook.bindNoto(noto); // not registered: the registry refuses DEPLOYED → ACTIVE
        _initializePolicy();

        vm.expectRevert(KeyRing.Unauthorized.selector);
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
