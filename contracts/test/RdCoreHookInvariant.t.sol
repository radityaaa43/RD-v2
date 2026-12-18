// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {RdCoreHook} from "../src/RdCoreHook.sol";
import {RdCoreHookBase} from "./RdCoreHookBase.sol";

/// Drives the hook the way the notary would, keeping an independent ledger of what was minted.
contract RdCoreHookHandler is Test {
    bytes4 constant NOTO_MINT = bytes4(keccak256("mint(bytes32,bytes32[],bytes,bytes)"));
    bytes4 constant NOTO_TRANSFER = bytes4(keccak256("transfer(bytes32,bytes32[],bytes32[],bytes,bytes)"));
    bytes4 constant NOTO_CREATE_LOCK = bytes4(keccak256("createLock(bytes,bytes32,bytes32,bytes)"));
    bytes4 constant NOTO_DELEGATE_LOCK = bytes4(keccak256("delegateLock(bytes32,bytes,address,bytes)"));

    RdCoreHook hook;
    address notary;
    address minter;
    address conversionRegistrar;
    address noto;
    address[] public wallets;
    uint256 keyCount;
    /// Keys already used or voided: no mint may ever succeed against them again.
    bytes32[] spentKeys;

    /// Amounts of registered references that were not voided: what Mock RTGS funded and may be minted.
    uint256 public sumOpenReferences;
    bool public refusedMintSucceeded;
    bool public forgedTransferSucceeded;

    constructor(RdCoreHook hook_, address[] memory wallets_) {
        hook = hook_;
        notary = hook_.notary();
        minter = hook_.minter();
        conversionRegistrar = hook_.conversionRegistrar();
        noto = hook_.noto();
        wallets = wallets_;
    }

    function walletCount() external view returns (uint256) {
        return wallets.length;
    }

    function _prepared(bytes4 selector) internal view returns (INotoHooks.PreparedTransaction memory) {
        return INotoHooks.PreparedTransaction({contractAddress: noto, encodedCall: abi.encodePacked(selector)});
    }

    function _mint(address sender, address to, uint256 amount, bytes32 key) internal returns (bool) {
        vm.prank(notary);
        try hook.onMint(sender, to, amount, abi.encode(key), _prepared(NOTO_MINT)) {
            return true;
        } catch {
            return false;
        }
    }

    function _newKey(address wallet, uint256 amount) internal returns (bytes32 key) {
        key = keccak256(abi.encode(keyCount++));
        vm.prank(conversionRegistrar);
        hook.registerConversionReference(
            key, RdCoreHook.ConversionType.ISSUANCE, wallet, amount, keccak256(abi.encode("rtgs", key))
        );
        sumOpenReferences += amount;
    }

    function issue(uint256 walletSeed, uint256 amount) external {
        address wallet = wallets[walletSeed % wallets.length];
        amount = bound(amount, 1, 1e22);
        bytes32 key = _newKey(wallet, amount);
        if (_mint(minter, wallet, amount, key)) spentKeys.push(key);
    }

    function voidThenMint(uint256 walletSeed, uint256 amount) external {
        address wallet = wallets[walletSeed % wallets.length];
        amount = bound(amount, 1, 1e22);
        bytes32 key = _newKey(wallet, amount);
        vm.prank(conversionRegistrar);
        hook.voidConversionReference(key);
        sumOpenReferences -= amount;
        spentKeys.push(key);
        if (_mint(minter, wallet, amount, key)) refusedMintSucceeded = true;
    }

    function reuseReference(uint256 keySeed, uint256 walletSeed, uint256 amount) external {
        if (spentKeys.length == 0) return;
        if (_mint(minter, wallets[walletSeed % wallets.length], amount, spentKeys[keySeed % spentKeys.length])) {
            refusedMintSucceeded = true;
        }
    }

    function mintAsAnotherIdentity(uint256 walletSeed, uint256 amount, address sender) external {
        if (sender == minter) return;
        address wallet = wallets[walletSeed % wallets.length];
        amount = bound(amount, 1, 1e22);
        bytes32 key = _newKey(wallet, amount);
        if (_mint(sender, wallet, amount, key)) refusedMintSucceeded = true;
        // Some refused references stay open: funded but never minted, so supply stays below the funded total.
        if (amount % 2 == 0) return;
        vm.prank(conversionRegistrar);
        hook.voidConversionReference(key);
        sumOpenReferences -= amount;
        spentKeys.push(key);
    }

    /// An RD Redemption run to its end: burn-lock, delegate to `bi.rd.redemption`, then the burn or the cancel.
    function redeem(uint256 walletSeed, uint256 amount, bool cancel) external {
        address wallet = wallets[walletSeed % wallets.length];
        if (hook.balanceOf(wallet) == 0) return;
        amount = bound(amount, 1, hook.balanceOf(wallet));
        bytes32 lockId = keccak256(abi.encode("burn", keyCount++));
        vm.startPrank(notary);
        hook.onCreateBurnLock(wallet, lockId, wallet, amount, "", _prepared(NOTO_CREATE_LOCK));
        hook.onDelegateLock(wallet, lockId, hook.redemptionDelegate(), _prepared(NOTO_DELEGATE_LOCK));
        INotoHooks.UnlockRecipient[] memory recipients = new INotoHooks.UnlockRecipient[](cancel ? 1 : 0);
        if (cancel) recipients[0] = INotoHooks.UnlockRecipient(wallet, amount);
        hook.handleDelegateUnlock(hook.redemptionDelegate(), lockId, recipients, "");
        vm.stopPrank();
    }

    function transfer(uint256 fromSeed, uint256 toSeed, uint256 amount, bool forged) external {
        address from = wallets[fromSeed % wallets.length];
        address to = wallets[toSeed % wallets.length];
        amount = bound(amount, 0, hook.balanceOf(from));
        address sender = forged ? wallets[(fromSeed + 1) % wallets.length] : from;
        vm.prank(notary);
        try hook.onTransfer(sender, from, to, amount, "", _prepared(NOTO_TRANSFER)) {
            if (forged) forgedTransferSucceeded = true;
        } catch {}
    }
}

contract RdCoreHookInvariantTest is RdCoreHookBase {
    RdCoreHookHandler handler;

    function setUp() public override {
        super.setUp();
        _deployActive();
        address[] memory wallets = new address[](4);
        wallets[0] = bri;
        wallets[1] = mandiri;
        wallets[2] = makeAddr("bca.rd.settlement");
        wallets[3] = makeAddr("bi.rd.treasury");

        handler = new RdCoreHookHandler(hook, wallets);
        // The handler acts as the notary, the minter and the conversion registrar through vm.prank.
        targetContract(address(handler));
    }

    function invariant_mirrorSupplyEqualsTheSumOfMirrorBalances() public view {
        uint256 sum;
        for (uint256 i; i < handler.walletCount(); i++) {
            sum += hook.balanceOf(handler.wallets(i));
        }
        assertEq(hook.totalSupply(), sum);
    }

    function invariant_mirrorSupplyNeverExceedsTheSumOfFundedReferences() public view {
        assertLe(hook.totalSupply(), handler.sumOpenReferences());
    }

    function invariant_mirrorSupplyNeverExceedsTheCirculationCap() public view {
        assertLe(hook.totalSupply(), hook.limits().totalCirculation);
    }

    function invariant_noRefusedMintOrForgedTransferEverSucceeds() public view {
        assertFalse(handler.refusedMintSucceeded());
        assertFalse(handler.forgedTransferSucceeded());
    }
}
