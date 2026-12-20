// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {AssetRegistry} from "../src/AssetRegistry.sol";

contract AssetRegistryTest is Test {
    address registrar = makeAddr("bi.asset.registrar");
    address group = makeAddr("rd group");
    bytes32 constant RD = keccak256("rd");

    AssetRegistry registry;

    function setUp() public {
        registry = new AssetRegistry(registrar);
    }

    function _registration() internal returns (AssetRegistry.Registration memory) {
        return AssetRegistry.Registration({
            seriesCode: "RD",
            termsVersion: "1",
            termsManifestCid: "bafyrdterms",
            moduleVersion: "rd-core-hook/1.0.0",
            noto: makeAddr("noto"),
            group: group,
            hook: makeAddr("hook")
        });
    }

    function _register() internal {
        vm.prank(registrar);
        registry.register(RD, _registration());
    }

    function test_registrarRegistersAnInstanceAsDeployed() public {
        _register();

        AssetRegistry.AssetInstance memory instance = registry.instance(RD);
        assertEq(instance.registration.seriesCode, "RD");
        assertEq(instance.registration.termsVersion, "1");
        assertEq(instance.registration.termsManifestCid, "bafyrdterms");
        assertEq(instance.registration.moduleVersion, "rd-core-hook/1.0.0");
        assertEq(instance.registration.noto, makeAddr("noto"));
        assertEq(instance.registration.group, group);
        assertEq(instance.registration.hook, makeAddr("hook"));
        assertEq(uint8(instance.status), uint8(AssetRegistry.Status.DEPLOYED));
    }

    function test_onlyTheRegistrarRegisters() public {
        vm.expectRevert(AssetRegistry.Unauthorized.selector);
        vm.prank(makeAddr("bi.policy.admin"));
        registry.register(RD, _registration());
    }

    function test_anInstanceIdIsRegisteredOnce() public {
        _register();
        vm.expectRevert(AssetRegistry.AlreadyRegistered.selector);
        vm.prank(registrar);
        registry.register(RD, _registration());
    }

    function test_aSeriesHasOneLiveInstance() public {
        _register();
        vm.expectRevert(AssetRegistry.SeriesHasLiveInstance.selector);
        vm.prank(registrar);
        registry.register(keccak256("rd-2"), _registration());
    }

    /// Active, then through the Series lifecycle (spec §5.11) up to `to`.
    function _walkTo(AssetRegistry.Status to) internal {
        _register();
        vm.prank(group);
        registry.activate(RD);
        for (uint8 s = uint8(AssetRegistry.Status.TRADING_CLOSED); s <= uint8(to); s++) {
            vm.prank(registrar);
            registry.setStatus(RD, AssetRegistry.Status(s));
        }
    }

    function test_aSeriesMayGetANewInstanceOnceTheLastIsRetired() public {
        _walkTo(AssetRegistry.Status.RETIRED);

        vm.prank(registrar);
        registry.register(keccak256("rd-2"), _registration());
    }

    function test_aSeriesGetsNoNewInstanceWhileTheLastIsOnlyClosedOrMatured() public {
        _walkTo(AssetRegistry.Status.ACTIVE);
        AssetRegistry.Status[2] memory notFinal = [AssetRegistry.Status.TRADING_CLOSED, AssetRegistry.Status.MATURED];
        for (uint256 i; i < notFinal.length; i++) {
            vm.prank(registrar);
            registry.setStatus(RD, notFinal[i]);
            vm.expectRevert(AssetRegistry.SeriesHasLiveInstance.selector);
            vm.prank(registrar);
            registry.register(keccak256("rd-2"), _registration());
        }
    }

    function test_aSeriesMayGetANewInstanceOnceTheLastIsCompromised() public {
        _register();
        vm.prank(registrar);
        registry.setStatus(RD, AssetRegistry.Status.COMPROMISED);

        vm.prank(registrar);
        registry.register(keccak256("rd-2"), _registration());
    }

    function test_aCompromisedInstanceOnlyRetires() public {
        _register();
        vm.prank(registrar);
        registry.setStatus(RD, AssetRegistry.Status.COMPROMISED);
        vm.prank(registrar);
        registry.register(keccak256("rd-2"), _registration());

        AssetRegistry.Status[2] memory revival = [AssetRegistry.Status.TRADING_CLOSED, AssetRegistry.Status.MATURED];
        for (uint256 i; i < revival.length; i++) {
            vm.expectRevert(AssetRegistry.InvalidStatus.selector);
            vm.prank(registrar);
            registry.setStatus(RD, revival[i]);
        }

        vm.prank(registrar);
        registry.setStatus(RD, AssetRegistry.Status.RETIRED);
        assertEq(uint8(registry.instance(RD).status), uint8(AssetRegistry.Status.RETIRED));
    }

    function test_retiredIsFinal() public {
        _walkTo(AssetRegistry.Status.RETIRED);

        vm.expectRevert(AssetRegistry.InvalidStatus.selector);
        vm.prank(registrar);
        registry.setStatus(RD, AssetRegistry.Status.TRADING_CLOSED);
    }

    function test_theBoundGroupActivatesItsDeployedInstance() public {
        _register();

        vm.prank(group);
        registry.activate(RD);

        assertEq(uint8(registry.instance(RD).status), uint8(AssetRegistry.Status.ACTIVE));
    }

    function test_nobodyButTheBoundGroupActivates() public {
        _register();
        address[2] memory others = [registrar, makeAddr("other group")];
        for (uint256 i; i < others.length; i++) {
            vm.expectRevert(AssetRegistry.Unauthorized.selector);
            vm.prank(others[i]);
            registry.activate(RD);
        }
    }

    function test_activationOnlyMovesDeployedToActive() public {
        _register();
        vm.prank(group);
        registry.activate(RD);

        vm.expectRevert(AssetRegistry.InvalidStatus.selector);
        vm.prank(group);
        registry.activate(RD);
    }

    function test_theRegistrarMakesAuthorizedStatusChanges() public {
        _walkTo(AssetRegistry.Status.ACTIVE);
        AssetRegistry.Status[4] memory allowed = [
            AssetRegistry.Status.TRADING_CLOSED,
            AssetRegistry.Status.MATURED,
            AssetRegistry.Status.COMPROMISED,
            AssetRegistry.Status.RETIRED
        ];
        for (uint256 i; i < allowed.length; i++) {
            vm.prank(registrar);
            registry.setStatus(RD, allowed[i]);
            assertEq(uint8(registry.instance(RD).status), uint8(allowed[i]));
        }
    }

    function test_theRegistrarCannotActivateOrRedeploy() public {
        _register();
        AssetRegistry.Status[3] memory refused =
            [AssetRegistry.Status.ACTIVE, AssetRegistry.Status.DEPLOYED, AssetRegistry.Status.NONE];
        for (uint256 i; i < refused.length; i++) {
            vm.expectRevert(AssetRegistry.InvalidStatus.selector);
            vm.prank(registrar);
            registry.setStatus(RD, refused[i]);
        }
    }

    function test_onlyTheRegistrarChangesStatus() public {
        _register();
        vm.expectRevert(AssetRegistry.Unauthorized.selector);
        vm.prank(group);
        registry.setStatus(RD, AssetRegistry.Status.COMPROMISED);
    }

    function _metadata() internal pure returns (AssetRegistry.Metadata memory) {
        return AssetRegistry.Metadata({
            tradingCutoff: 1_900_000_000,
            maturityDate: 1_900_086_400,
            freezeWindowStart: 1_850_000_000,
            freezeWindowEnd: 1_850_259_200,
            paused: true
        });
    }

    function test_theRegistrarUpdatesMetadata() public {
        _register();

        vm.prank(registrar);
        registry.updateMetadata(RD, _metadata());

        AssetRegistry.Metadata memory m = registry.instance(RD).metadata;
        assertEq(m.tradingCutoff, 1_900_000_000);
        assertEq(m.maturityDate, 1_900_086_400);
        assertEq(m.freezeWindowStart, 1_850_000_000);
        assertEq(m.freezeWindowEnd, 1_850_259_200);
        assertTrue(m.paused);
    }

    function test_aMetadataUpdateNeverChangesTheImmutableBindingOrStatus() public {
        _register();
        vm.prank(group);
        registry.activate(RD);
        bytes memory before = abi.encode(registry.instance(RD).registration);

        vm.prank(registrar);
        registry.updateMetadata(RD, _metadata());

        assertEq(abi.encode(registry.instance(RD).registration), before);
        assertEq(uint8(registry.instance(RD).status), uint8(AssetRegistry.Status.ACTIVE));
    }

    function test_onlyTheRegistrarUpdatesMetadata() public {
        _register();
        address[2] memory others = [group, makeAddr("bi.policy.admin")];
        for (uint256 i; i < others.length; i++) {
            vm.expectRevert(AssetRegistry.Unauthorized.selector);
            vm.prank(others[i]);
            registry.updateMetadata(RD, _metadata());
        }
    }

    function test_aFreezeWindowStartsBeforeItEnds() public {
        _register();
        AssetRegistry.Metadata memory m = _metadata();
        m.freezeWindowEnd = m.freezeWindowStart;
        vm.expectRevert(AssetRegistry.InvalidMetadata.selector);
        vm.prank(registrar);
        registry.updateMetadata(RD, m);

        m.freezeWindowStart = 0;
        vm.expectRevert(AssetRegistry.InvalidMetadata.selector);
        vm.prank(registrar);
        registry.updateMetadata(RD, m);
    }

    function test_noMetadataUpdateForAnUnregisteredOrRetiredInstance() public {
        vm.expectRevert(AssetRegistry.NotRegistered.selector);
        vm.prank(registrar);
        registry.updateMetadata(RD, _metadata());

        _walkTo(AssetRegistry.Status.RETIRED);
        vm.expectRevert(AssetRegistry.InvalidStatus.selector);
        vm.prank(registrar);
        registry.updateMetadata(RD, _metadata());
    }

    function test_statusOfAnUnregisteredInstanceCannotChange() public {
        vm.expectRevert(AssetRegistry.NotRegistered.selector);
        vm.prank(registrar);
        registry.setStatus(RD, AssetRegistry.Status.COMPROMISED);
    }

    function test_theRegistrarAdmitsAndWithdrawsASettlementFactory() public {
        Factory first = new Factory(makeAddr("atom 1"));
        Factory second = new Factory(makeAddr("atom 2"));
        vm.startPrank(registrar);
        registry.setSettlementFactory(address(first), true);
        registry.setSettlementFactory(address(second), true);
        vm.stopPrank();
        registry.requireSettlementContract(makeAddr("atom 1"));
        registry.requireSettlementContract(makeAddr("atom 2"));
        _refusedSettlementContract(makeAddr("wallet"));

        vm.prank(registrar);
        registry.setSettlementFactory(address(first), false);
        _refusedSettlementContract(makeAddr("atom 1"));
        registry.requireSettlementContract(makeAddr("atom 2"));
    }

    function test_withNoFactoryAdmittedNothingIsASettlementContract() public {
        _refusedSettlementContract(makeAddr("atom 1"));
    }

    function test_onlyTheRegistrarAdmitsAFactoryAndOnlyAContractOnce() public {
        address factory = address(new Factory(makeAddr("atom 1")));
        vm.expectRevert(AssetRegistry.Unauthorized.selector);
        registry.setSettlementFactory(factory, true);

        vm.startPrank(registrar);
        vm.expectRevert(AssetRegistry.InvalidFactory.selector);
        registry.setSettlementFactory(makeAddr("not a contract"), true);
        vm.expectRevert(AssetRegistry.InvalidFactory.selector);
        registry.setSettlementFactory(factory, false);
        registry.setSettlementFactory(factory, true);
        vm.expectRevert(AssetRegistry.InvalidFactory.selector);
        registry.setSettlementFactory(factory, true);
        vm.stopPrank();
    }

    function _refusedSettlementContract(address account) internal {
        vm.expectRevert(abi.encodeWithSelector(AssetRegistry.UnknownSettlementContract.selector, account));
        registry.requireSettlementContract(account);
    }
}

/// Knows one atom of its own.
contract Factory {
    address immutable atom;

    constructor(address atom_) {
        atom = atom_;
    }

    function isAtom(address account) external view returns (bool) {
        return account == atom;
    }
}
