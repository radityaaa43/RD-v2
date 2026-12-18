// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {AssetRegistry} from "../src/AssetRegistry.sol";
import {DfabiCoreHook} from "../src/DfabiCoreHook.sol";
import {SettlementDeadlineGuard} from "../src/SettlementDeadlineGuard.sol";
import {DfabiCoreHookBase} from "./DfabiCoreHookBase.sol";

/// The Series lifecycle and Retirement at S2 (spec §5.11, FR-12, AC-12.1): `ACTIVE → TRADING_CLOSED → MATURED → RETIRED`
/// in the hook's private state and, by the same rule, in the registry; `COMPROMISED` from any live status, then only
/// `RETIRED`. Retirement needs the hook's mirror supply at zero and is final. The public settlement guard enforces the
/// trading cutoff and Maturity on Besu time, whatever status BI's scheduler has set.
contract SeriesLifecycleTest is DfabiCoreHookBase {
    bytes4 constant NOTO_CREATE_LOCK = bytes4(keccak256("createLock(bytes,bytes32,bytes32,bytes)"));
    bytes4 constant NOTO_DELEGATE_LOCK = bytes4(keccak256("delegateLock(bytes32,bytes,address,bytes)"));
    bytes32 constant TRANCHE = keccak256("SRBI-2027-01/T1");
    bytes32 constant LOCK = keccak256("burn lock");
    uint256 constant AWARDED = 10 * DENOMINATION;
    uint256 constant HELD = 4 * DENOMINATION;
    address atom = makeAddr("redemption atom");

    AssetRegistry.Status constant ACTIVE = AssetRegistry.Status.ACTIVE;
    AssetRegistry.Status constant TRADING_CLOSED = AssetRegistry.Status.TRADING_CLOSED;
    AssetRegistry.Status constant MATURED = AssetRegistry.Status.MATURED;
    AssetRegistry.Status constant RETIRED = AssetRegistry.Status.RETIRED;
    AssetRegistry.Status constant COMPROMISED = AssetRegistry.Status.COMPROMISED;

    function _hookTo(AssetRegistry.Status to) internal {
        vm.prank(policyAdmin);
        hook.setStatus(to);
    }

    function _registryTo(AssetRegistry.Status to) internal {
        vm.prank(registrar);
        registry.setStatus(SERIES, to);
    }

    function _refusedEverywhere(AssetRegistry.Status to) internal {
        vm.expectRevert(DfabiCoreHook.InvalidStatus.selector);
        vm.prank(policyAdmin);
        hook.setStatus(to);
        vm.expectRevert(AssetRegistry.InvalidStatus.selector);
        vm.prank(registrar);
        registry.setStatus(SERIES, to);
    }

    function _to(AssetRegistry.Status to) internal {
        _hookTo(to);
        _registryTo(to);
        assertEq(uint8(hook.status()), uint8(to));
        assertEq(uint8(registry.instance(SERIES).status), uint8(to));
    }

    /// An active Series: Bank BRI holds HELD, the rest of the Award is burned from the custodian's inventory.
    function _issuedAndDistributed() internal {
        _deployTradable(TRANCHE, AWARDED);
        _mint(minter, custodian, AWARDED, TRANCHE);
        _transfer(custodian, custodian, bri, HELD);
        this.transition(
            notary,
            abi.encodeCall(DfabiCoreHook.onBurn, (custodian, custodian, AWARDED - HELD, "", _prepared(NOTO_TRANSFER)))
        );
    }

    /// BRI's holding redeemed: burn-locked, delegated to the atom and burned by its spend.
    function _redeemed() internal {
        vm.startPrank(notary);
        hook.onCreateBurnLock(bri, LOCK, bri, HELD, "", _prepared(NOTO_CREATE_LOCK));
        hook.onDelegateLock(bri, LOCK, atom, _prepared(NOTO_DELEGATE_LOCK));
        hook.handleDelegateUnlock(atom, LOCK, new INotoHooks.UnlockRecipient[](0), "");
        vm.stopPrank();
    }

    function test_theLifecycleRunsInOrderInTheHookAndTheRegistry() public {
        _deployActive();
        assertEq(uint8(registry.instance(SERIES).status), uint8(ACTIVE));
        _to(TRADING_CLOSED);
        _to(MATURED);
        _to(RETIRED);
    }

    function test_noStatusIsSkippedAndNoneIsTakenBack() public {
        _deployActive();
        _refusedEverywhere(MATURED);
        _refusedEverywhere(RETIRED);
        _to(TRADING_CLOSED);
        _refusedEverywhere(ACTIVE);
        _refusedEverywhere(RETIRED);
        _to(MATURED);
        _refusedEverywhere(TRADING_CLOSED);
        _refusedEverywhere(ACTIVE);
    }

    function test_aRetiredSeriesNeverReturnsToAnyStatus() public {
        _deployActive();
        _to(TRADING_CLOSED);
        _to(MATURED);
        _to(RETIRED);
        AssetRegistry.Status[5] memory all = [ACTIVE, TRADING_CLOSED, MATURED, RETIRED, COMPROMISED];
        for (uint256 i; i < all.length; i++) {
            _refusedEverywhere(all[i]);
        }
    }

    /// `COMPROMISED` from any live status, then only `RETIRED` (once supply is proven zero).
    function test_aCompromisedSeriesOnlyRetires() public {
        _deployActive();
        _to(TRADING_CLOSED);
        _to(COMPROMISED);
        _refusedEverywhere(MATURED);
        _refusedEverywhere(COMPROMISED);
        _to(RETIRED);
    }

    /// AC-12.1 at the hook: zero supply is necessary (the backend checks the rest); retirement is refused while the
    /// mirror holds any DFABI, spendable, locked or inventory.
    function test_retirementIsRefusedWhileTheMirrorHoldsSupply() public {
        _issuedAndDistributed();
        _hookTo(TRADING_CLOSED);
        _hookTo(MATURED);
        vm.expectRevert(DfabiCoreHook.SupplyOutstanding.selector);
        _hookTo(RETIRED);

        _redeemed();
        assertEq(hook.totalSupply(), 0);
        _hookTo(RETIRED);
        assertEq(uint8(hook.status()), uint8(RETIRED));
    }

    function test_aCompromisedSeriesRetiresOnlyWithZeroSupply() public {
        _issuedAndDistributed();
        _hookTo(COMPROMISED);
        vm.expectRevert(DfabiCoreHook.SupplyOutstanding.selector);
        _hookTo(RETIRED);
    }

    /// The §5.11 table: `RETIRED` allows nothing.
    function test_aRetiredSeriesRefusesEveryBusinessOperation() public {
        _issuedAndDistributed();
        _hookTo(TRADING_CLOSED);
        _hookTo(MATURED);
        _redeemed();
        _hookTo(RETIRED);

        vm.startPrank(notary);
        vm.expectRevert(DfabiCoreHook.StatusForbids.selector);
        hook.onMint(minter, custodian, DENOMINATION, abi.encode(TRANCHE), _prepared(NOTO_MINT));
        vm.expectRevert(DfabiCoreHook.StatusForbids.selector);
        hook.onTransfer(bri, bri, mandiri, DENOMINATION, "", _prepared(NOTO_TRANSFER));
        vm.expectRevert(DfabiCoreHook.StatusForbids.selector);
        hook.onBurn(custodian, custodian, DENOMINATION, "", _prepared(NOTO_TRANSFER));
        vm.expectRevert(DfabiCoreHook.StatusForbids.selector);
        hook.onLock(bri, keccak256("lock"), bri, DENOMINATION, "", _prepared(NOTO_CREATE_LOCK));
        vm.expectRevert(DfabiCoreHook.StatusForbids.selector);
        hook.onCreateBurnLock(bri, keccak256("burn"), bri, DENOMINATION, "", _prepared(NOTO_CREATE_LOCK));
        vm.stopPrank();
        vm.expectRevert(DfabiCoreHook.StatusForbids.selector);
        vm.prank(couponServicer);
        hook.recordEntitlementPayment(keccak256("event"), keccak256("entitlement"));
    }

    /// BI's scheduler has not closed trading yet: the hook is still `ACTIVE`, but Besu time is past the trading cutoff,
    /// so the public settlement guard refuses the FoP in the same transaction.
    function test_theGuardEnforcesTheTradingCutoffWhileTheHookIsStillActive() public {
        _deployTradable(TRANCHE, AWARDED);
        _mint(minter, custodian, AWARDED, TRANCHE);
        _transfer(custodian, custodian, bri, HELD);
        vm.warp(CUTOFF);
        assertEq(uint8(hook.status()), uint8(ACTIVE));
        vm.expectRevert(SettlementDeadlineGuard.TradingCutoffPassed.selector);
        _transfer(bri, bri, mandiri, DENOMINATION);
    }

    /// Maturity on Besu time, whatever the hook says: a Redemption atom is refused before the maturity date even once BI
    /// moved the hook to `MATURED`, and runs from it even while the hook is still `TRADING_CLOSED`.
    function test_theGuardEnforcesMaturityIndependentlyOfTheHookStatus() public {
        _deployActive();
        vm.prank(registrar);
        registry.register(
            keccak256("rd"),
            AssetRegistry.Registration(
                "RD", "1", "bafyrd", "rd/1.0.0", makeAddr("rd noto"), makeAddr("rd group"), makeAddr("rd hook")
            )
        );
        _hookTo(TRADING_CLOSED);
        vm.warp(MATURITY);
        guard.checkAtom(SettlementDeadlineGuard.Kind.REDEMPTION, SERIES, keccak256("rd"), MATURITY + 1 days, MATURITY);

        _hookTo(MATURED);
        vm.warp(MATURITY - 1);
        vm.expectRevert(SettlementDeadlineGuard.NotMatured.selector);
        guard.checkAtom(
            SettlementDeadlineGuard.Kind.REDEMPTION, SERIES, keccak256("rd"), MATURITY + 1 days, MATURITY - 1
        );
    }
}

