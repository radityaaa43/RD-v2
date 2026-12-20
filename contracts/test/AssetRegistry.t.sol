// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {AssetRegistry} from "../src/AssetRegistry.sol";
import {KeyRing} from "../src/KeyRing.sol";
import {LeaseGuard} from "../src/LeaseGuard.sol";
import {RegistryFixture} from "./RegistryFixture.sol";

contract AssetRegistryTest is RegistryFixture {
    address group = makeAddr("rd group");
    bytes32 constant RD = keccak256("rd");

    AssetRegistry registry;

    function setUp() public {
        registry = _newRegistry();
    }

    function _registration() internal returns (AssetRegistry.Registration memory) {
        return AssetRegistry.Registration({
            seriesCode: "RD",
            assetType: "RD",
            isin: "",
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
        vm.expectRevert(KeyRing.Unauthorized.selector);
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

    function _suspend() internal {
        AssetRegistry.Metadata memory metadata;
        metadata.suspended = true;
        vm.prank(registrar);
        registry.updateMetadata(RD, metadata);
    }

    function _compromise() internal {
        _suspend();
        vm.prank(approver);
        registry.setStatus(RD, AssetRegistry.Status.COMPROMISED);
    }

    /// `COMPROMISED` is for good: the registrar stops the instance alone, and only the approver can end it.
    function test_compromisedNeedsTheRegistrarsSuspensionAndTheApproversKey() public {
        _register();
        vm.prank(approver);
        vm.expectRevert(AssetRegistry.InvalidStatus.selector);
        registry.setStatus(RD, AssetRegistry.Status.COMPROMISED);
        _suspend();
        vm.prank(registrar);
        vm.expectRevert(KeyRing.Unauthorized.selector);
        registry.setStatus(RD, AssetRegistry.Status.COMPROMISED);
        vm.prank(approver);
        registry.setStatus(RD, AssetRegistry.Status.COMPROMISED);
        vm.prank(registrar);
        vm.expectRevert(KeyRing.Unauthorized.selector);
        registry.setStatus(RD, AssetRegistry.Status.RETIRED);
    }

    /// Active, then through the Series lifecycle (spec §5.11) up to `to`.
    function _walkTo(AssetRegistry.Status to) internal {
        _register();
        vm.prank(group);
        registry.activate(RD);
        for (uint8 s = uint8(AssetRegistry.Status.TRADING_CLOSED); s <= uint8(to); s++) {
            if (AssetRegistry.Status(s) == AssetRegistry.Status.RETIRED) {
                vm.prank(group);
                registry.retire(RD);
                continue;
            }
            vm.prank(registrar);
            registry.setStatus(RD, AssetRegistry.Status(s));
        }
    }

    /// Retiring an instance ends every redemption, so no key of BI does it: only the hook that found no unit left.
    function test_onlyTheInstancesOwnGroupRetiresIt() public {
        _walkTo(AssetRegistry.Status.TRADING_CLOSED);
        vm.prank(group);
        vm.expectRevert(AssetRegistry.InvalidStatus.selector);
        registry.retire(RD);
        vm.prank(registrar);
        registry.setStatus(RD, AssetRegistry.Status.MATURED);

        vm.prank(registrar);
        vm.expectRevert(KeyRing.Unauthorized.selector);
        registry.setStatus(RD, AssetRegistry.Status.RETIRED);
        vm.prank(approver);
        vm.expectRevert(AssetRegistry.InvalidStatus.selector);
        registry.setStatus(RD, AssetRegistry.Status.RETIRED);
        address[2] memory keys = [registrar, approver];
        for (uint256 i; i < 2; i++) {
            vm.prank(keys[i]);
            vm.expectRevert(KeyRing.Unauthorized.selector);
            registry.retire(RD);
        }
        vm.prank(group);
        registry.retire(RD);
        assertEq(uint8(registry.instance(RD).status), uint8(AssetRegistry.Status.RETIRED));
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
        _compromise();

        vm.prank(registrar);
        registry.register(keccak256("rd-2"), _registration());
    }

    function test_aCompromisedInstanceOnlyRetires() public {
        _register();
        _compromise();
        vm.prank(registrar);
        registry.register(keccak256("rd-2"), _registration());

        AssetRegistry.Status[2] memory revival = [AssetRegistry.Status.TRADING_CLOSED, AssetRegistry.Status.MATURED];
        for (uint256 i; i < revival.length; i++) {
            vm.expectRevert(AssetRegistry.InvalidStatus.selector);
            vm.prank(registrar);
            registry.setStatus(RD, revival[i]);
        }

        vm.prank(approver);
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
            vm.expectRevert(KeyRing.Unauthorized.selector);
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
        AssetRegistry.Status[2] memory allowed = [AssetRegistry.Status.TRADING_CLOSED, AssetRegistry.Status.MATURED];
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
        vm.expectRevert(KeyRing.Unauthorized.selector);
        vm.prank(group);
        registry.setStatus(RD, AssetRegistry.Status.COMPROMISED);
    }

    function _metadata() internal pure returns (AssetRegistry.Metadata memory) {
        return AssetRegistry.Metadata({
            tradingCutoff: 1_900_000_000,
            maturityDate: 1_900_086_400,
            freezeWindowStart: 1_850_000_000,
            freezeWindowEnd: 1_850_259_200,
            suspended: true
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
        assertTrue(m.suspended);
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
            vm.expectRevert(KeyRing.Unauthorized.selector);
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
        registry.setStatus(RD, AssetRegistry.Status.TRADING_CLOSED);
    }

    function test_aFactoryIsAdmittedByTwoKeysAndWithdrawnByTheRegistrarAlone() public {
        Factory first = new Factory(makeAddr("atom 1"));
        Factory second = new Factory(makeAddr("atom 2"));
        vm.prank(registrar);
        registry.proposeSettlementFactory(address(first), "instruction");
        _refusedSettlementContract(makeAddr("atom 1")); // proposed is not admitted
        vm.prank(approver);
        registry.confirmSettlementFactory(address(first));
        _admit(registry, address(second));
        registry.requireSettlementContract(makeAddr("atom 1"));
        registry.requireSettlementContract(makeAddr("atom 2"));
        _refusedSettlementContract(makeAddr("wallet"));

        vm.prank(registrar);
        registry.withdrawSettlementFactory(address(second));
        _refusedSettlementContract(makeAddr("atom 2"));
        registry.requireSettlementContract(makeAddr("atom 1"));

        vm.expectRevert(AssetRegistry.InvalidFactory.selector); // admitting it again takes a new proposal
        vm.prank(approver);
        registry.confirmSettlementFactory(address(second));
        _admit(registry, address(second));
        registry.requireSettlementContract(makeAddr("atom 2"));
    }

    function test_aTradeContractSettlesTradesOfThatVerySeries() public {
        address atom = makeAddr("atom");
        _admit(registry, address(new Factory(atom)));
        registry.requireTradeContract(atom, keccak256("series"));
        vm.expectRevert(abi.encodeWithSelector(AssetRegistry.NotATradeContract.selector, atom));
        registry.requireTradeContract(atom, "another series");
        vm.expectRevert(abi.encodeWithSelector(AssetRegistry.NotATradeContract.selector, makeAddr("wallet")));
        registry.requireTradeContract(makeAddr("wallet"), keccak256("series"));
    }

    function test_withNoFactoryAdmittedNothingIsASettlementContract() public {
        _refusedSettlementContract(makeAddr("atom 1"));
    }

    function test_noKeyAdmitsAFactoryAlone() public {
        address factory = address(new Factory(makeAddr("atom 1")));
        address[4] memory notRegistrar = [approver, keyRecovery, leaseKeeper, group];
        for (uint256 i; i < 4; i++) {
            vm.startPrank(notRegistrar[i]);
            vm.expectRevert(KeyRing.Unauthorized.selector);
            registry.proposeSettlementFactory(factory, "instruction");
            vm.expectRevert(KeyRing.Unauthorized.selector);
            registry.withdrawSettlementFactory(factory);
            vm.stopPrank();
        }
        vm.prank(registrar);
        registry.proposeSettlementFactory(factory, "instruction");
        address[3] memory notApprover = [registrar, keyRecovery, leaseKeeper];
        for (uint256 i; i < 3; i++) {
            vm.expectRevert(KeyRing.Unauthorized.selector);
            vm.prank(notApprover[i]);
            registry.confirmSettlementFactory(factory);
        }
    }

    function test_aReplacedProposalIsNotConfirmed() public {
        address first = address(new Factory(makeAddr("atom 1")));
        address second = address(new Factory(makeAddr("atom 2")));
        vm.startPrank(registrar);
        registry.proposeSettlementFactory(first, "instruction 1");
        registry.proposeSettlementFactory(second, "instruction 2");
        vm.stopPrank();
        vm.startPrank(approver);
        vm.expectRevert(AssetRegistry.InvalidFactory.selector);
        registry.confirmSettlementFactory(first);
        registry.confirmSettlementFactory(second);
        vm.expectRevert(AssetRegistry.InvalidFactory.selector); // nothing waits any more
        registry.confirmSettlementFactory(address(0));
        vm.stopPrank();
    }

    function test_onlyAContractIsAdmittedAndOnlyOnce() public {
        address factory = address(new Factory(makeAddr("atom 1")));
        vm.startPrank(registrar);
        vm.expectRevert(AssetRegistry.InvalidFactory.selector);
        registry.proposeSettlementFactory(makeAddr("not a contract"), "instruction");
        vm.expectRevert(AssetRegistry.InvalidFactory.selector);
        registry.withdrawSettlementFactory(factory);
        vm.stopPrank();
        _admit(registry, factory);
        vm.expectRevert(AssetRegistry.InvalidFactory.selector);
        vm.prank(registrar);
        registry.proposeSettlementFactory(factory, "instruction");
    }

    // ---- KeyRing: two of the three governing keys replace any key, and the new key takes the role itself. ----

    function _agree(address by, bytes32 role, address next) internal {
        vm.prank(by);
        registry.agreeKey(role, next);
    }

    function _accept(address next, bytes32 role, bool works) internal {
        if (!works) vm.expectRevert(KeyRing.NotAgreed.selector);
        vm.prank(next);
        registry.acceptKey(role);
    }

    function test_eachPairOfGoverningKeysReplacesEachKey() public {
        address[3] memory keys = [registrar, approver, keyRecovery];
        bytes32[4] memory roles =
            [registry.REGISTRAR(), registry.APPROVER(), registry.KEY_RECOVERY(), registry.LEASE_KEEPER()];
        address next = makeAddr("new key");
        uint256 start = vm.snapshotState();
        for (uint256 r; r < 4; r++) {
            for (uint256 out; out < 3; out++) {
                address from = registry.keyOf(roles[r]);
                _agree(keys[(out + 1) % 3], roles[r], next);
                _accept(next, roles[r], false); // one key alone
                _agree(keys[(out + 1) % 3], roles[r], next);
                _accept(next, roles[r], false); // the same key twice
                _agree(keys[(out + 2) % 3], roles[r], next);
                assertEq(registry.keyOf(roles[r]), from); // not before the new key accepts
                _accept(makeAddr("another key"), roles[r], false);
                _accept(next, roles[r], true);
                assertEq(registry.keyOf(roles[r]), next);
                vm.revertToState(start);
            }
        }
    }

    function test_aReplacedRegistrarWritesNoMoreAndNeverHoldsARoleAgain() public {
        bytes32 role = registry.REGISTRAR();
        address next = makeAddr("new key");
        _agree(approver, role, next);
        _agree(keyRecovery, role, next);
        _accept(next, role, true);

        vm.startPrank(registrar);
        vm.expectRevert(KeyRing.Unauthorized.selector);
        registry.register(RD, _registration());
        vm.expectRevert(KeyRing.Unauthorized.selector);
        registry.agreeKey(role, registrar);
        vm.stopPrank();
        vm.prank(next);
        registry.register(RD, _registration());

        _agree(approver, role, registrar);
        _agree(keyRecovery, role, registrar);
        vm.expectRevert(KeyRing.InvalidKey.selector);
        vm.prank(registrar);
        registry.acceptKey(role);
    }

    function test_aLeakedGoverningKeyCannotBlockItsReplacement() public {
        bytes32 role = registry.REGISTRAR();
        address next = makeAddr("new key");
        _agree(approver, role, next);
        _agree(keyRecovery, role, next);
        _agree(registrar, role, makeAddr("thief"));
        _accept(makeAddr("thief"), role, false);
        _accept(next, role, true);
    }

    function test_anAgreementIsUsedOnceAndCanBeWithdrawn() public {
        bytes32 role = registry.LEASE_KEEPER();
        (address first, address second) = (makeAddr("first"), makeAddr("second"));
        _agree(approver, role, first);
        _agree(keyRecovery, role, first);
        _agree(keyRecovery, role, address(0));
        _accept(first, role, false);
        _agree(keyRecovery, role, first);
        _accept(first, role, true);
        _agree(registrar, role, second); // the two earlier agreements no longer count
        _accept(second, role, false);
    }

    function test_onlyGoverningKeysAgreeAndOnlyOnAKnownRole() public {
        bytes32 role = registry.REGISTRAR();
        address[2] memory others = [leaseKeeper, group];
        for (uint256 i; i < 2; i++) {
            vm.expectRevert(KeyRing.Unauthorized.selector);
            _agree(others[i], role, makeAddr("new key"));
        }
        vm.expectRevert(KeyRing.InvalidKey.selector);
        _agree(registrar, "unknown role", makeAddr("new key"));
    }

    function test_oneKeyNeverHoldsTwoRoles() public {
        vm.expectRevert(KeyRing.InvalidKey.selector);
        new AssetRegistry(registrar, registrar, keyRecovery, leaseKeeper);
        vm.expectRevert(KeyRing.InvalidKey.selector);
        new AssetRegistry(registrar, approver, address(0), leaseKeeper);

        bytes32 role = registry.REGISTRAR();
        _agree(registrar, role, approver);
        _agree(keyRecovery, role, approver);
        vm.expectRevert(KeyRing.InvalidKey.selector);
        vm.prank(approver);
        registry.acceptKey(role);
    }

    function test_aNewLeaseKeeperRenewsEveryGuardAndTheOldOneNone() public {
        LeaseGuard lease = new LeaseGuard(registry);
        bytes32 role = registry.LEASE_KEEPER();
        address next = makeAddr("new key");
        _agree(registrar, role, next);
        _agree(approver, role, next);
        _accept(next, role, true);
        vm.expectRevert(LeaseGuard.Unauthorized.selector);
        vm.prank(leaseKeeper);
        lease.renew(600);
        vm.prank(next);
        lease.renew(600);
    }

    function _refusedSettlementContract(address account) internal {
        vm.expectRevert(abi.encodeWithSelector(AssetRegistry.UnknownSettlementContract.selector, account));
        registry.requireSettlementContract(account);
    }
}

/// Knows one atom of its own, for trades of one Series.
contract Factory {
    address immutable atom;

    constructor(address atom_) {
        atom = atom_;
    }

    function isAtom(address account) external view returns (bool) {
        return account == atom;
    }

    function tradeOf(address account) external view returns (bytes32) {
        return account == atom ? keccak256("series") : bytes32(0);
    }
}
