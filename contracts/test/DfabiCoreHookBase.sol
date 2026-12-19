// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test, Vm} from "forge-std/Test.sol";
import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {IPenteExternalCall} from "paladin/domains/interfaces/IPenteExternalCall.sol";
import {AssetRegistry} from "../src/AssetRegistry.sol";
import {DfabiCoreHook} from "../src/DfabiCoreHook.sol";
import {DiscountModule} from "../src/DiscountModule.sol";
import {LeaseGuard} from "../src/LeaseGuard.sol";
import {SettlementDeadlineGuard} from "../src/SettlementDeadlineGuard.sol";
import {TrancheModule} from "../src/TrancheModule.sol";

/// An SRBI Series at S2: registry, public settlement guard, Discount Module and DFABI core hook.
/// `_transition` stands in for Pente: it runs one private call and replays every `PenteExternalCall`
/// the hook emits as a base-ledger call from the group address; a failed external call reverts the
/// whole transition, as Pente does. The Noto token is not modelled, so calls to it are skipped.
abstract contract DfabiCoreHookBase is Test {
    bytes32 constant SERIES = keccak256("srbi-2027-01");
    bytes4 constant NOTO_MINT = bytes4(keccak256("mint(bytes32,bytes32[],bytes,bytes)"));
    bytes4 constant NOTO_TRANSFER = bytes4(keccak256("transfer(bytes32,bytes32[],bytes32[],bytes,bytes)"));
    bytes4 constant NOTO_BURN = bytes4(keccak256("burn(bytes32,bytes32[],bytes32,bytes,bytes)"));

    /// Rp1.000.000.000 at ledger scale 4 (the SRBI default Denomination).
    uint256 constant DENOMINATION = 1_000_000_000 * 10_000;
    /// The cumulative Series cap, fixed at deployment: no reopening raises it.
    uint256 constant SERIES_CAP = 20 * DENOMINATION;
    uint64 constant FREEZE_START = 1_000_000;
    uint64 constant FREEZE_END = 1_100_000;
    uint64 constant CUTOFF = 2_000_000;
    uint64 constant MATURITY = 3_000_000;

    address deployer = makeAddr("deployment identity");
    address notary = makeAddr("srbi-2027-01.notary");
    address minter = makeAddr("bi.dfabi.minter");
    address custodian = makeAddr("bi.custodian");
    address policyAdmin = makeAddr("bi.policy.admin");
    address couponServicer = makeAddr("bi.coupon.servicer");
    address recovery = makeAddr("bi.recovery");
    address registrar = makeAddr("bi.asset.registrar");
    address leaseKeeper = makeAddr("bi.lease.keeper");
    address group = makeAddr("srbi-2027-01 group");
    address noto = makeAddr("srbi-2027-01 noto");
    address bri = makeAddr("bri.dfabi.holding");
    address mandiri = makeAddr("mandiri.dfabi.holding");

    AssetRegistry registry;
    SettlementDeadlineGuard guard;
    LeaseGuard lease;
    TrancheModule module;
    DfabiCoreHook hook;

    function setUp() public virtual {
        registry = new AssetRegistry(registrar);
        guard = new SettlementDeadlineGuard(registry);
        lease = new LeaseGuard(leaseKeeper);
        // Suites move Besu time across the Series' calendar; a lapsed lease is tested on its own.
        vm.prank(leaseKeeper);
        lease.renew(1_000_000_000);
        vm.startPrank(deployer);
        module = _newModule();
        hook = new DfabiCoreHook(_configuration());
        module.bindHook(address(hook));
        vm.stopPrank();
    }

    /// The Series' Contract Module: the Discount Module of an SRBI Series unless a suite deploys another.
    function _newModule() internal virtual returns (TrancheModule) {
        return new DiscountModule();
    }

    function _configuration() internal view virtual returns (DfabiCoreHook.Configuration memory) {
        return DfabiCoreHook.Configuration({
            notary: notary,
            minter: minter,
            custodian: custodian,
            policyAdmin: policyAdmin,
            couponServicer: couponServicer,
            recovery: recovery,
            registry: address(registry),
            guard: address(guard),
            leaseGuard: address(lease),
            instanceId: SERIES,
            module: address(module),
            denomination: DENOMINATION
        });
    }

    function _bindAndRegister() internal {
        vm.prank(deployer);
        hook.bindNoto(noto);
        vm.startPrank(registrar);
        registry.register(
            SERIES,
            AssetRegistry.Registration({
                seriesCode: "SRBI-2027-01",
                termsVersion: "1",
                termsManifestCid: "bafyterms",
                moduleVersion: module.VERSION(),
                noto: noto,
                group: group,
                hook: address(hook)
            })
        );
        registry.updateMetadata(
            SERIES,
            AssetRegistry.Metadata({
                tradingCutoff: CUTOFF,
                maturityDate: MATURITY,
                freezeWindowStart: FREEZE_START,
                freezeWindowEnd: FREEZE_END,
                paused: false
            })
        );
        vm.stopPrank();
    }

    function _initializePolicy() internal {
        vm.prank(policyAdmin);
        hook.initializePolicy(1);
    }

    function _activate() internal {
        _transition(deployer, abi.encodeCall(DfabiCoreHook.activate, ()));
    }

    function _deployActive() internal {
        _bindAndRegister();
        _initializePolicy();
        _activate();
    }

    /// An active Series whose Tranche `ref` is approved and authorized for `amount`, the two banks eligible and the
    /// market open.
    function _deployTradable(bytes32 ref, uint256 amount) internal {
        _deployActive();
        vm.startPrank(policyAdmin);
        hook.approveTranche(_v(), ref, amount, SERIES_CAP);
        hook.authorizeMint(_v(), ref, amount);
        hook.setEligible(_v(), custodian, true);
        hook.setEligible(_v(), bri, true);
        hook.setEligible(_v(), mandiri, true);
        hook.setMarketOpen(_v(), true);
        vm.stopPrank();
    }

    /// The whole transition as one call, so `vm.expectRevert` sees a revert from a replayed external call too.
    function transition(address caller, bytes memory privateCall) external {
        _transition(caller, privateCall);
    }

    function _transition(address caller, bytes memory privateCall) internal {
        vm.recordLogs();
        vm.prank(caller);
        (bool ok, bytes memory ret) = address(hook).call(privateCall);
        if (!ok) _bubble(ret);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].emitter != address(hook) || logs[i].topics[0] != IPenteExternalCall.PenteExternalCall.selector)
            {
                continue;
            }
            address target = address(uint160(uint256(logs[i].topics[1])));
            bytes memory encodedCall = abi.decode(logs[i].data, (bytes));
            if (target.code.length == 0) continue; // the Noto token is not modelled at S2
            vm.prank(group);
            (ok, ret) = target.call(encodedCall);
            if (!ok) _bubble(ret);
        }
    }

    function _bubble(bytes memory ret) internal pure {
        assembly {
            revert(add(ret, 32), mload(ret))
        }
    }

    function _prepared(bytes4 selector) internal view returns (INotoHooks.PreparedTransaction memory) {
        return INotoHooks.PreparedTransaction({contractAddress: noto, encodedCall: abi.encodePacked(selector, "args")});
    }

    function _mint(address sender, address to, uint256 amount, bytes32 ref) internal {
        this.transition(
            notary, abi.encodeCall(DfabiCoreHook.onMint, (sender, to, amount, abi.encode(ref), _prepared(NOTO_MINT)))
        );
    }

    /// The next `policyVersion` (storage slot 1), read without a call so a pending `vm.prank` still reaches the change.
    function _v() internal view returns (uint256) {
        return uint256(vm.load(address(hook), bytes32(uint256(1)))) + 1;
    }

    address awardAtom = makeAddr("award atom");
    uint256 internal _awards;

    /// Distribution as a Primary Award settles it (spec §5.6): `bi.custodian`'s leg is locked, prepared to the bank,
    /// delegated to the Award's atom and spent. The custodian never sends with a plain transfer.
    function _distribute(address to, uint256 amount) internal {
        bytes32 lockId = keccak256(abi.encode("award", _awards++));
        INotoHooks.UnlockRecipient[] memory r = new INotoHooks.UnlockRecipient[](1);
        r[0] = INotoHooks.UnlockRecipient(to, amount);
        INotoHooks.PreparedTransaction memory p =
            _prepared(bytes4(keccak256("createLock(bytes,bytes32,bytes32,bytes)")));
        vm.startPrank(notary);
        hook.onLock(custodian, lockId, custodian, amount, "", p);
        p = _prepared(bytes4(keccak256("updateLock(bytes32,bytes,bytes32,bytes32,bytes)")));
        hook.onPrepareUnlock(custodian, lockId, r, "", p);
        p = _prepared(bytes4(keccak256("delegateLock(bytes32,bytes,address,bytes)")));
        hook.onDelegateLock(custodian, lockId, awardAtom, p);
        hook.handleDelegateUnlock(awardAtom, lockId, r, "");
        vm.stopPrank();
    }

    function _transfer(address sender, address from, address to, uint256 amount) internal {
        this.transition(
            notary, abi.encodeCall(DfabiCoreHook.onTransfer, (sender, from, to, amount, "", _prepared(NOTO_TRANSFER)))
        );
    }
}
