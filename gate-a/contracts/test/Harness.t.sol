// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

import {HarnessCoreHook} from "../src/HarnessCoreHook.sol";
import {HarnessRegistry} from "../src/HarnessRegistry.sol";
import {RogueMinter} from "../src/RogueMinter.sol";
import {INotoHooks} from "../src/vendor/INotoHooks.sol";

// Minimal cheatcode interface; forge-std is not a dependency of this harness.
interface Vm {
    function prank(address) external;
    function expectRevert(bytes calldata) external;
    function expectEmit(bool, bool, bool, bool) external;
}

/// Offline check of the harness contracts' own logic. It proves nothing about Paladin or Pente:
/// msg.sender here is set by prank, not by a notary.
contract HarnessTest {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    address constant NOTARY = address(0xA1);
    address constant DEPLOYER = address(0xA2);
    address constant ADMIN = address(0xA3);
    address constant MINTER = address(0xA4);
    address constant GROUP = address(0xA5);
    address constant NOTO = address(0xA6);
    address constant HOLDER = address(0xB1);
    address constant INTRUDER = address(0xC1);
    bytes32 constant ID = keccak256("t7");

    HarnessRegistry reg;
    HarnessCoreHook hook;

    function setUp() public {
        reg = new HarnessRegistry(); // registrar = this test
        hook = new HarnessCoreHook(NOTARY, DEPLOYER, ADMIN, MINTER, address(reg), ID);
    }

    function _prepared(address noto) internal pure returns (INotoHooks.PreparedTransaction memory) {
        return INotoHooks.PreparedTransaction(noto, hex"01");
    }

    function _bindAndActivate() internal {
        vm.prank(DEPLOYER);
        hook.bindNoto(NOTO);
        vm.prank(DEPLOYER);
        hook.activate();
    }

    function _eq(uint256 a, uint256 b) internal pure {
        require(a == b, "not equal");
    }

    function testMintRefusedBeforeActivation() public {
        vm.prank(DEPLOYER);
        hook.bindNoto(NOTO);
        vm.prank(NOTARY);
        vm.expectRevert(abi.encodeWithSelector(HarnessCoreHook.NotActive.selector));
        hook.onMint(MINTER, HOLDER, 100, "", _prepared(NOTO));
    }

    function testActivateNeedsBinding() public {
        vm.prank(DEPLOYER);
        vm.expectRevert(abi.encodeWithSelector(HarnessCoreHook.NotBound.selector));
        hook.activate();
    }

    function testBindOnceAndOnlyDeployer() public {
        vm.prank(INTRUDER);
        vm.expectRevert(abi.encodeWithSelector(HarnessCoreHook.NotDeployer.selector, INTRUDER));
        hook.bindNoto(NOTO);
        vm.prank(DEPLOYER);
        hook.bindNoto(NOTO);
        vm.prank(DEPLOYER);
        vm.expectRevert(abi.encodeWithSelector(HarnessCoreHook.AlreadyBound.selector));
        hook.bindNoto(address(0xDEAD));
    }

    function testAuthorizedMintAndTransferUpdateMirror() public {
        _bindAndActivate();
        vm.prank(NOTARY);
        hook.onMint(MINTER, HOLDER, 1000, "", _prepared(NOTO));
        vm.prank(NOTARY);
        hook.onTransfer(HOLDER, HOLDER, INTRUDER, 100, "", _prepared(NOTO));
        _eq(hook.supply(), 1000);
        _eq(hook.balanceOf(HOLDER), 900);
        _eq(hook.balanceOf(INTRUDER), 100);
    }

    function testDirectCallbackByNonNotaryRefused() public {
        _bindAndActivate();
        vm.prank(INTRUDER);
        vm.expectRevert(abi.encodeWithSelector(HarnessCoreHook.NotNotary.selector, INTRUDER));
        hook.onMint(MINTER, INTRUDER, 1000, "", _prepared(NOTO));
    }

    function testForgedRequesterRefused() public {
        _bindAndActivate();
        vm.prank(NOTARY);
        vm.expectRevert(abi.encodeWithSelector(HarnessCoreHook.NotMinter.selector, INTRUDER));
        hook.onMint(INTRUDER, INTRUDER, 1000, "", _prepared(NOTO));
        vm.prank(NOTARY);
        vm.expectRevert(abi.encodeWithSelector(HarnessCoreHook.NotOwner.selector, INTRUDER, HOLDER));
        hook.onTransfer(INTRUDER, HOLDER, INTRUDER, 1, "", _prepared(NOTO));
    }

    function testRogueNotoRefused() public {
        _bindAndActivate();
        vm.prank(NOTARY);
        vm.expectRevert(abi.encodeWithSelector(HarnessCoreHook.WrongNoto.selector, address(0xBAD), NOTO));
        hook.onMint(MINTER, HOLDER, 1, "", _prepared(address(0xBAD)));
    }

    function testPolicyAdminOnlyAndPauseBlocksMint() public {
        _bindAndActivate();
        vm.prank(INTRUDER);
        vm.expectRevert(abi.encodeWithSelector(HarnessCoreHook.NotPolicyAdmin.selector, INTRUDER));
        hook.setPaused(true);
        vm.prank(ADMIN);
        hook.setPaused(true);
        vm.prank(NOTARY);
        vm.expectRevert(abi.encodeWithSelector(HarnessCoreHook.IsPaused.selector));
        hook.onMint(MINTER, HOLDER, 1, "", _prepared(NOTO));
    }

    function testRegistryLifecycle() public {
        vm.prank(INTRUDER);
        vm.expectRevert(abi.encodeWithSelector(HarnessRegistry.NotRegistrar.selector, INTRUDER));
        reg.register(ID, NOTO, GROUP, address(hook));
        reg.register(ID, NOTO, GROUP, address(hook));
        vm.prank(INTRUDER);
        vm.expectRevert(abi.encodeWithSelector(HarnessRegistry.NotBoundGroup.selector, INTRUDER, GROUP));
        reg.activate(ID);
        vm.prank(GROUP);
        reg.activate(ID);
        require(reg.statusOf(ID) == HarnessRegistry.Status.ACTIVE, "not active");
        vm.prank(GROUP);
        vm.expectRevert(
            abi.encodeWithSelector(HarnessRegistry.NotDeployed.selector, ID, HarnessRegistry.Status.ACTIVE)
        );
        reg.activate(ID);
    }

    function testRogueMinterEncodesNotoMint() public {
        RogueMinter rogue = new RogueMinter();
        rogue.mintAround(NOTO, bytes32(uint256(1)), bytes32(uint256(2))); // emits only; nothing to assert offline
    }
}
