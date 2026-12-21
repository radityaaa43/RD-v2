// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {ISSUANCE} from "../src/RdKinds.sol";
import {RdPolicy} from "../src/RdPolicy.sol";
import {RdCoreHookBase} from "./RdCoreHookBase.sol";

/// Random mints, transfers, redemptions, DvP legs and forgeries, with an independent ledger of what was funded. The test
/// contract is its own handler: only the functions listed in `setUp` run.
contract RdCoreHookInvariantTest is RdCoreHookBase {
    address[4] wallets;
    /// Keys already used or voided: no mint may ever succeed against them again.
    bytes32[] spentKeys;
    uint256 nextId;
    /// Amounts of registered references that were not voided: what Mock RTGS funded and may be minted.
    uint256 funded;
    bool forged;

    function setUp() public override {
        super.setUp();
        _deployActive();
        _setEligible(treasury, true);
        wallets = [bri, mandiri, bca, treasury];
        bytes4[] memory selectors = new bytes4[](6);
        selectors[0] = this.issue.selector;
        selectors[1] = this.mintForged.selector;
        selectors[2] = this.pay.selector;
        selectors[3] = this.redeem.selector;
        selectors[4] = this.settleLeg.selector;
        selectors[5] = this.payForged.selector;
        targetContract(address(this));
        targetSelector(FuzzSelector(address(this), selectors));
    }

    function _try(bytes memory call) internal returns (bool ok) {
        try this.transitionThroughPente(address(hook), notary, call) {
            return true;
        } catch {
            return false;
        }
    }

    function _wallet(uint256 seed) internal view returns (address) {
        return wallets[seed % wallets.length];
    }

    function _sen(uint256 amount, uint256 max) internal pure returns (uint256) {
        return bound(amount, 1, max / SEN) * SEN;
    }

    function _newKey(address wallet, uint256 amount) internal returns (bytes32 key) {
        key = keccak256(abi.encode("key", nextId++));
        _register(key, ISSUANCE, wallet, amount, 0);
        funded += amount;
    }

    function issue(uint256 seed, uint256 amount) external {
        amount = _sen(amount, RP_10_TRILIUN / 5);
        bytes32 key = _newKey(_wallet(seed), amount);
        if (_try(_mintCall(minter, _wallet(seed), amount, key))) spentKeys.push(key);
    }

    function mintForged(uint256 seed, uint256 amount, uint256 keySeed, bool otherSender) external {
        address wallet = _wallet(seed);
        amount = _sen(amount, RP_10_TRILIUN / 5);
        if (otherSender) {
            if (_try(_mintCall(wallet, wallet, amount, _newKey(wallet, amount)))) forged = true;
        } else if (spentKeys.length > 0) {
            if (_try(_mintCall(minter, wallet, amount, spentKeys[keySeed % spentKeys.length]))) forged = true;
        }
    }

    function pay(uint256 from, uint256 to, uint256 amount) external {
        uint256 balance = hook.balanceOf(_wallet(from));
        if (balance == 0) return;
        _try(_transferCall(_wallet(from), _wallet(from), _wallet(to), _sen(amount, balance), ""));
    }

    function payForged(uint256 seed, uint256 amount) external {
        (address from, address other) = (_wallet(seed), _wallet(seed + 1));
        uint256 balance = hook.balanceOf(from);
        if (balance == 0) return;
        bytes memory entry = abi.encode(nextId);
        if (_try(_transferCall(other, from, other, _sen(amount, balance), entry))) forged = true;
        if (_try(_transferCall(operator, from, other, _sen(amount, balance), entry))) forged = true;
        if (_try(_burnCall(operator, from, _sen(amount, balance), entry))) forged = true;
    }

    /// A redemption, left open now and then.
    function redeem(uint256 seed, uint256 amount, uint8 outcome) external {
        address wallet = _wallet(seed);
        uint256 balance = hook.balanceOf(wallet);
        if (balance == 0) return;
        amount = _sen(amount, balance);
        bytes32 id = keccak256(abi.encode("burn", nextId++));
        if (!_try(_burnLockCall(id, wallet, amount))) return;
        if (outcome % 3 == 0) return;
        _onNoto(id, true);
        _transition(notary, _delegateCall(wallet, id, redemptionDelegate));
        _onNoto(id, false);
        _transition(
            notary, _settledCall(id, outcome % 3 == 1 ? _to(wallet, amount) : new INotoHooks.UnlockRecipient[](0))
        );
    }

    /// A leg of a DvP, left open now and then.
    function settleLeg(uint256 from, uint256 to, uint256 amount, uint8 outcome) external {
        (address payer, address payee) = (_wallet(from), _wallet(to));
        uint256 balance = hook.balanceOf(payer);
        if (balance == 0) return;
        amount = _sen(amount, balance);
        bytes32 id = keccak256(abi.encode("leg", nextId++));
        if (!_try(_lockCall(id, payer, payee, amount, _accepted(payer, payee, amount)))) return;
        if (outcome % 3 == 0) return;
        _onNoto(id, true);
        _transition(notary, _delegateCall(payer, id, atom));
        _settle(id, outcome % 3 == 1 ? payee : payer, amount);
    }

    function invariant_theSupplyIsWhatTheWalletsHoldFreeAndLocked() public view {
        uint256 sum;
        for (uint256 i; i < wallets.length; i++) {
            sum += hook.balanceOf(wallets[i]) + hook.lockedBalanceOf(wallets[i]);
        }
        assertEq(hook.totalSupply(), sum);
    }

    function invariant_whatIsIncomingOrToBeBurnedIsLocked() public view {
        uint256 incoming;
        uint256 locked;
        for (uint256 i; i < wallets.length; i++) {
            incoming += hook.incomingOf(wallets[i]);
            locked += hook.lockedBalanceOf(wallets[i]);
        }
        assertEq(incoming + hook.pendingBurn(), locked);
    }

    function invariant_theSupplyNeverExceedsWhatWasFundedNorTheCap() public view {
        assertLe(hook.totalSupply(), funded);
        assertLe(hook.totalSupply(), policy.limitOf(address(0), RdPolicy.LimitType.CIRCULATION).max);
    }

    function invariant_nothingForgedEverSucceeds() public view {
        assertFalse(forged);
    }
}
