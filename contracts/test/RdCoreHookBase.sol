// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test, Vm} from "forge-std/Test.sol";
import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {IPenteExternalCall} from "paladin/domains/interfaces/IPenteExternalCall.sol";
import {AssetRegistry} from "../src/AssetRegistry.sol";
import {LeaseGuard} from "../src/LeaseGuard.sol";
import {RdCoreHook} from "../src/RdCoreHook.sol";

/// Shared fixture. `_transition` stands in for Pente: it runs one private call and replays every
/// `PenteExternalCall` the hook emits as a base-ledger call from the group address; a failed external
/// call reverts the whole transition, as Pente does.
abstract contract RdCoreHookBase is Test {
    bytes32 constant RD = keccak256("rd");
    bytes4 constant NOTO_MINT = bytes4(keccak256("mint(bytes32,bytes32[],bytes,bytes)"));
    bytes4 constant NOTO_TRANSFER = bytes4(keccak256("transfer(bytes32,bytes32[],bytes32[],bytes,bytes)"));
    bytes4 constant NOTO_CREATE_LOCK = bytes4(keccak256("createLock(bytes,bytes32,bytes32,bytes)"));
    bytes4 constant NOTO_UPDATE_LOCK = bytes4(keccak256("updateLock(bytes32,bytes,bytes32,bytes32,bytes)"));
    bytes4 constant NOTO_DELEGATE_LOCK = bytes4(keccak256("delegateLock(bytes32,bytes,address,bytes)"));

    address deployer = makeAddr("deployment identity");
    address notary = makeAddr("rd.notary");
    address minter = makeAddr("bi.rd.minter");
    address conversionRegistrar = makeAddr("bi.rd.conversion.registrar");
    address policyAdmin = makeAddr("bi.policy.admin");
    address redemptionDelegate = makeAddr("bi.rd.redemption");
    address couponServicer = makeAddr("bi.coupon.servicer");
    address recovery = makeAddr("bi.recovery");
    address treasury = makeAddr("bi.rd.treasury");
    address registrar = makeAddr("bi.asset.registrar");
    address leaseKeeper = makeAddr("bi.lease.keeper");
    address group = makeAddr("rd group");
    address noto = makeAddr("rd noto");
    address bri = makeAddr("bri.rd.settlement");
    address mandiri = makeAddr("mandiri.rd.settlement");

    AssetRegistry registry;
    LeaseGuard lease;
    RdCoreHook hook;
    /// The configured `CHAIN_ID` (spec §2.8): the sandbox's, as in the shared commitment vectors.
    uint256 chainId = 1337;

    function setUp() public virtual {
        registry = new AssetRegistry(registrar);
        lease = new LeaseGuard(leaseKeeper);
        vm.prank(leaseKeeper);
        lease.renew(600);
        vm.prank(deployer);
        hook = new RdCoreHook(
            notary,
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
    }

    function _bindAndRegister() internal {
        vm.prank(deployer);
        hook.bindNoto(noto);
        vm.prank(registrar);
        registry.register(
            RD,
            AssetRegistry.Registration({
                seriesCode: "RD",
                termsVersion: "1",
                termsManifestCid: "bafyrdterms",
                moduleVersion: "rd-core-hook/1.0.0",
                noto: noto,
                group: group,
                hook: address(hook)
            })
        );
    }

    /// Spec §6.2 defaults: only the circulation cap is active, Rp10 triliun at ledger scale 4.
    uint256 constant RP_10_TRILIUN = 10_000_000_000_000 * 10_000;

    function _defaultLimits() internal pure returns (RdCoreHook.Limits memory) {
        return RdCoreHook.Limits({
            totalCirculation: RP_10_TRILIUN,
            perIssuance: 0,
            perRedemption: 0,
            perTransfer: 0,
            maximumBalance: 0,
            minimumBalance: 0
        });
    }

    function _initializePolicy() internal {
        vm.prank(policyAdmin);
        hook.initializePolicy(1, _defaultLimits());
    }

    function _activate() internal {
        _transition(deployer, abi.encodeCall(RdCoreHook.activate, ()));
    }

    /// An active instance whose banks' RD Settlement Wallets Bank BRI and Bank Mandiri are eligible (policy versions 2, 3).
    function _deployActive() internal {
        _bindAndRegister();
        _initializePolicy();
        _activate();
        _makeEligible(bri);
        _makeEligible(mandiri);
    }

    function _makeEligible(address wallet) internal {
        uint256 next = hook.policyVersion() + 1;
        vm.prank(policyAdmin);
        hook.setEligible(next, wallet, true);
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

    /// `_transition` as an external call, so `vm.expectRevert` sees a revert of any of its external calls.
    function transitionThroughPente(address caller, bytes memory privateCall) external {
        _transition(caller, privateCall);
    }

    function _bubble(bytes memory ret) internal pure {
        assembly {
            revert(add(ret, 32), mload(ret))
        }
    }

    function _prepared(bytes4 selector) internal view returns (INotoHooks.PreparedTransaction memory) {
        return INotoHooks.PreparedTransaction({contractAddress: noto, encodedCall: abi.encodePacked(selector, "args")});
    }

    function _register(bytes32 ref, address wallet, uint256 amount) internal {
        vm.prank(conversionRegistrar);
        hook.registerConversionReference(
            ref, RdCoreHook.ConversionType.ISSUANCE, wallet, amount, keccak256(abi.encode("rtgs", ref))
        );
    }

    function _mint(address sender, address to, uint256 amount, bytes32 ref) internal {
        vm.prank(notary);
        hook.onMint(sender, to, amount, abi.encode(ref), _prepared(NOTO_MINT));
    }

    function _transfer(address sender, address from, address to, uint256 amount) internal {
        vm.prank(notary);
        hook.onTransfer(sender, from, to, amount, "", _prepared(NOTO_TRANSFER));
    }
}
