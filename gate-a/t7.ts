/*
 * Gate A T7: BI-only Pente privacy group, notary and deployer isolation.
 * Specification §11.3 (T7, with the T6 notary positive control), §4.2-§4.4, §4.7; ADR-0002, RR-05.
 *
 * Disposable and synthetic: fresh identity names per run, one disposable Asset Instance
 * (HarnessRegistry + BI-only Pente group + HarnessCoreHook + Noto variant 2 in hooks mode).
 * Nothing is reused or registered as an RD-v2 Asset Instance. No node is stopped.
 *
 * Talks only to node1 (BI) and node2 (Bank A) JSON-RPC, by default through local port-forwards.
 * Every case is recorded separately; the script never decides PASSED/FAILED. It stops on the
 * first TIMEOUT, or when a setup or positive-control case does not behave as designed.
 */
import PaladinClient, {
  NotoFactory,
  NotoInstance,
  PaladinVerifier,
  PenteFactory,
  PentePrivacyGroup,
  TransactionType,
} from "@lfdecentralizedtrust/paladin-sdk";
import { execFileSync } from "child_process";
import { ethers } from "ethers";
import { mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";

const WAIT_MS = Number(process.env.T7_WAIT_MS ?? 120_000);
const NODE1_URL = process.env.T7_NODE1_URL ?? "http://127.0.0.1:32548";
const NODE2_URL = process.env.T7_NODE2_URL ?? "http://127.0.0.1:32648";
const MINT = 1000;
const MOVE = 100;
// Cases to skip, e.g. T7_SKIP=B5,B9,B10. Setup and positive controls cannot be skipped.
const SKIP = new Set((process.env.T7_SKIP ?? "").split(",").map((x) => x.trim()).filter(Boolean));

type Outcome = "ACCEPTED" | "REJECTED" | "TIMEOUT";
type Scope = "setup" | "positive" | "bank-node" | "bi-node";

interface CaseResult {
  id: string;
  scope: Scope;
  actor: string;
  action: string;
  expected: Outcome; // what the design requires
  predicted: Outcome | "UNCERTAIN"; // what source reading predicts (not a result)
  expectError?: string; // Solidity error signature the control under test must produce
  outcome?: Outcome | "SKIPPED";
  reasonMatches?: boolean; // failure carries expectError (by name or selector)
  matchesDesign?: boolean;
  txId?: string;
  txHash?: string;
  failure?: string;
  detail?: unknown;
}

class Abort extends Error {}

const artifact = (name: string) => {
  const j = JSON.parse(readFileSync(join(__dirname, "contracts", "out", `${name}.sol`, `${name}.json`), "utf8"));
  return { abi: j.abi as any[], bytecode: j.bytecode.object as string };
};
const fn = (abi: any[], name: string) => abi.find((e) => e.type === "function" && e.name === name);
const first = (r: any) => (r && typeof r === "object" ? (r["0"] ?? Object.values(r)[0]) : r);
const rand32 = () => ethers.hexlify(ethers.randomBytes(32));

// Upstream v1.0.0 public ABIs (Noto.sol, PentePrivacyGroup.sol / doc-site pente.md "Public ABI").
const NOTO_ABI = [
  {
    type: "function",
    name: "mint",
    stateMutability: "nonpayable",
    inputs: [
      { name: "txId", type: "bytes32" },
      { name: "outputs", type: "bytes32[]" },
      { name: "signature", type: "bytes" },
      { name: "data", type: "bytes" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "isUnspent",
    stateMutability: "view",
    inputs: [{ name: "id", type: "bytes32" }],
    outputs: [{ name: "unspent", type: "bool" }],
  },
];
const PENTE_TRANSITION_ABI = {
  type: "function",
  name: "transition",
  stateMutability: "nonpayable",
  inputs: [
    { name: "txId", type: "bytes32" },
    {
      name: "states",
      type: "tuple",
      components: [
        { name: "inputs", type: "bytes32[]" },
        { name: "reads", type: "bytes32[]" },
        { name: "outputs", type: "bytes32[]" },
        { name: "info", type: "bytes32[]" },
      ],
    },
    {
      name: "externalCalls",
      type: "tuple[]",
      components: [
        { name: "contractAddress", type: "address" },
        { name: "encodedCall", type: "bytes" },
      ],
    },
    { name: "signatures", type: "bytes[]" },
  ],
  outputs: [],
};

async function main() {
  const runId = `t7r${Date.now().toString(36)}`;
  const outDir = join(__dirname, "evidence");
  mkdirSync(outDir, { recursive: true });
  const evidence: any = { test: "T7", runId, startedAt: new Date().toISOString(), cases: [] as CaseResult[] };
  const save = () => writeFileSync(join(outDir, `${runId}.json`), JSON.stringify(evidence, null, 2));

  const reg = artifact("HarnessRegistry");
  const hookArt = artifact("HarnessCoreHook");
  const rogueArt = artifact("RogueMinter");
  evidence.build = {
    harnessCommit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: __dirname }).toString().trim(),
    harnessDirty: execFileSync("git", ["status", "--porcelain", "."], { cwd: __dirname }).toString().trim() !== "",
    solc: "0.8.28",
    evmVersion: "shanghai",
    sdk: JSON.parse(readFileSync(join(__dirname, "node_modules/@lfdecentralizedtrust/paladin-sdk/package.json"), "utf8")).version,
    bytecodeKeccak: {
      HarnessRegistry: ethers.keccak256(reg.bytecode),
      HarnessCoreHook: ethers.keccak256(hookArt.bytecode),
      RogueMinter: ethers.keccak256(rogueArt.bytecode),
    },
  };

  const bi = new PaladinClient({ url: NODE1_URL });
  const bank = new PaladinClient({ url: NODE2_URL });
  const [biNode, bankNode] = [await bi.transport.nodeName(), await bank.transport.nodeName()];
  evidence.nodes = { bi: { url: NODE1_URL, name: biNode }, bank: { url: NODE2_URL, name: bankNode } };
  if (biNode === bankNode) throw new Error(`both URLs reach the same node '${biNode}'`);

  const id = (client: PaladinClient, role: string, node: string) => client.getVerifiers(`${runId}.${role}@${node}`)[0];
  const who = {
    notary: id(bi, "notary", biNode),
    deployer: id(bi, "deployer", biNode),
    policyAdmin: id(bi, "policyadmin", biNode),
    minter: id(bi, "minter", biNode),
    registrar: id(bi, "registrar", biNode),
    intruderBi: id(bi, "intruder", biNode),
    holder: id(bank, "holder", bankNode),
    holderB: id(bank, "holderb", bankNode),
    intruderBank: id(bank, "intruder", bankNode),
  };
  const addr: Record<string, string> = {};
  for (const [k, v] of Object.entries(who)) addr[k] = await v.address();
  evidence.identities = Object.fromEntries(Object.entries(who).map(([k, v]) => [k, { lookup: v.lookup, address: addr[k] }]));
  const instanceId = ethers.id(runId);
  evidence.instanceId = instanceId;
  save();

  // ---- case runner ----
  const run = async (
    c: Omit<CaseResult, "outcome" | "matchesDesign" | "reasonMatches">,
    submit: () => Promise<string | undefined> | string, // returns a txId, or undefined for a synchronous success
    client: PaladinClient = bi, // the node the transaction was submitted to holds its receipt
  ): Promise<CaseResult> => {
    const r: CaseResult = { ...c };
    evidence.cases.push(r);
    if (SKIP.has(r.id) && r.scope !== "setup" && r.scope !== "positive") {
      r.outcome = "SKIPPED";
      r.failure = "skipped by T7_SKIP";
      console.log(`[${r.id}] SKIPPED`);
      save();
      return r;
    }
    console.log(`[${r.id}] ${r.scope} ${r.actor}: ${r.action}`);
    try {
      const txId = await submit();
      if (txId === undefined) {
        r.outcome = "ACCEPTED";
      } else {
        r.txId = txId;
        const receipt = await client.pollForReceipt(txId, WAIT_MS, true);
        if (receipt === undefined) {
          r.outcome = "TIMEOUT";
        } else {
          r.txHash = receipt.transactionHash;
          r.outcome = receipt.success ? "ACCEPTED" : "REJECTED";
          if (!receipt.success) r.failure = receipt.failureMessage;
          r.detail = { contractAddress: receipt.contractAddress, domainReceiptError: receipt.domainReceiptError };
        }
      }
    } catch (err: any) {
      r.failure = `${err?.message ?? err}`;
      // A transport failure (e.g. a dropped port-forward) is not a rejection.
      try {
        await Promise.all([bi.transport.nodeName(), bank.transport.nodeName()]);
      } catch {
        save();
        throw new Abort(`${r.id}: a node is unreachable, outcome not recorded (${r.failure.slice(0, 200)})`);
      }
      r.outcome = "REJECTED";
    }
    if (r.expectError && r.outcome === "REJECTED") {
      const name = r.expectError.split("(")[0];
      const selector = ethers.id(r.expectError).slice(2, 10);
      r.reasonMatches = !!r.failure && (r.failure.includes(name) || r.failure.toLowerCase().includes(selector));
    }
    r.matchesDesign = r.outcome === r.expected && r.reasonMatches !== false;
    console.log(`   -> ${r.outcome}${r.reasonMatches === false ? " (other reason)" : ""}${r.matchesDesign ? "" : "  (differs from design)"}${r.failure ? `: ${r.failure.slice(0, 200)}` : ""}`);
    save();
    if (r.outcome === "TIMEOUT") throw new Abort(`${r.id} timed out after ${WAIT_MS} ms`);
    if ((r.scope === "setup" || r.scope === "positive") && !r.matchesDesign) throw new Abort(`${r.id} did not behave as designed`);
    return r;
  };
  // Wraps a call whose SDK future hides the txId: submit through the raw RPC instead.
  const pub = (client: PaladinClient, from: PaladinVerifier, to: string | undefined, abi: any[], func: string, data: any, bytecode?: string) =>
    client.ptx.sendTransaction({ type: TransactionType.PUBLIC, abi, function: func, from: from.lookup, to, data, bytecode } as any);
  const pcall = async (client: PaladinClient, to: string, abi: any[], func: string, data: any) =>
    first(await client.ptx.call({ type: TransactionType.PUBLIC, abi, function: func, from: who.registrar.lookup, to, data } as any));

  // ---- setup: one disposable Asset Instance, BI only ----
  let registry = "";
  await run(
    { id: "S1", scope: "setup", actor: "registrar@bi", action: "deploy HarnessRegistry (public)", expected: "ACCEPTED", predicted: "ACCEPTED" },
    () => pub(bi, who.registrar, undefined, reg.abi, "", {}, reg.bytecode),
  ).then((r) => (registry = (r.detail as any).contractAddress));

  let group!: PentePrivacyGroup;
  await run(
    { id: "S2", scope: "setup", actor: "bi node", action: "create BI-only Pente group, members [notary], externalCallsEnabled", expected: "ACCEPTED", predicted: "ACCEPTED" },
    async () => {
      const g = await new PenteFactory(bi, "pente")
        .newPrivacyGroup({ members: [who.notary], evmVersion: "shanghai", externalCallsEnabled: true })
        .waitForDeploy(WAIT_MS);
      if (!g) throw new Error("group deploy returned no group");
      group = g;
      return undefined;
    },
  );
  evidence.group = { id: group.group.id, address: group.address, members: group.members, configuration: group.group.configuration };

  let hook = "";
  await run(
    { id: "S3", scope: "setup", actor: "deployer@bi", action: "deploy HarnessCoreHook into the group", expected: "ACCEPTED", predicted: "ACCEPTED" },
    async () => {
      hook = await group
        .deploy({
          abi: hookArt.abi,
          bytecode: hookArt.bytecode,
          from: who.deployer.lookup,
          inputs: {
            notary_: addr.notary,
            deployer_: addr.deployer,
            policyAdmin_: addr.policyAdmin,
            minter_: addr.minter,
            registry_: registry,
            instanceId_: instanceId,
          },
        })
        .waitForDeploy(WAIT_MS);
      if (!hook) throw new Error("hook deploy returned no address");
      return undefined;
    },
  );

  let noto!: NotoInstance;
  await run(
    { id: "S4", scope: "setup", actor: "deployer@bi", action: "deploy Noto variant 2, notaryMode hooks, notary = dedicated notary", expected: "ACCEPTED", predicted: "ACCEPTED" },
    async () => {
      const n = await new NotoFactory(bi, "noto")
        .newNoto(who.deployer, {
          name: `T7 ${runId}`,
          symbol: "T7X",
          notary: who.notary,
          notaryMode: "hooks",
          options: { hooks: { privateGroup: group, publicAddress: group.address, privateAddress: hook } },
        } as any)
        .waitForDeploy(WAIT_MS);
      if (!n) throw new Error("noto deploy returned no instance");
      noto = n;
      return undefined;
    },
  );
  evidence.contracts = { registry, group: group.address, hook, noto: noto.address };
  save();

  const hookTx = (client: PaladinClient, from: PaladinVerifier, func: string, data: any) =>
    group.using(client).sendTransaction({ from: from.lookup, to: hook, methodAbi: fn(hookArt.abi, func), data }).id;
  const hookRead = async (func: string, data: any = {}) => // positional array or named object
    first(await group.call({ from: who.deployer.lookup, to: hook, methodAbi: fn(hookArt.abi, func), data }));

  await run(
    { id: "S5", scope: "setup", actor: "registrar@bi", action: "register instance as DEPLOYED", expected: "ACCEPTED", predicted: "ACCEPTED" },
    () => pub(bi, who.registrar, registry, reg.abi, "register", { instanceId, noto: noto.address, group: group.address, hook }),
  );
  await run(
    { id: "S6", scope: "setup", actor: "deployer@bi", action: "hook.bindNoto(noto)", expected: "ACCEPTED", predicted: "ACCEPTED" },
    () => hookTx(bi, who.deployer, "bindNoto", { noto_: noto.address }),
  );

  // ---- positive controls (authorized identities; also the T6 notary control) ----
  await run(
    { id: "P1", scope: "positive", actor: "minter@bi", action: "mint before activation (hook must refuse)", expected: "REJECTED", predicted: "REJECTED", expectError: "NotActive()" },
    () => noto.mint(who.minter, { to: who.holder, amount: MINT, data: "0x" }).id,
  );
  await run(
    { id: "P2", scope: "positive", actor: "deployer@bi", action: "hook.activate() -> registry DEPLOYED->ACTIVE in the same transition", expected: "ACCEPTED", predicted: "ACCEPTED" },
    () => hookTx(bi, who.deployer, "activate", {}),
  );
  evidence.registryStatusAfterActivate = `${await pcall(bi, registry, reg.abi, "statusOf", { instanceId })}`;
  await run(
    { id: "P3", scope: "positive", actor: "minter@bi", action: `mint ${MINT} to holder@bank via notary`, expected: "ACCEPTED", predicted: "ACCEPTED" },
    () => noto.mint(who.minter, { to: who.holder, amount: MINT, data: "0x" }).id,
  );
  await run(
    { id: "P4", scope: "positive", actor: "holder@bank", action: `transfer ${MOVE} to holderB@bank, submitted on the bank node`, expected: "ACCEPTED", predicted: "ACCEPTED" },
    () => noto.using(bank).transfer(who.holder, { to: who.holderB, amount: MOVE, data: "0x" }).id,
    bank,
  );

  // ---- unauthorized actor on a bank node (node2) ----
  // Worst case: the intruder knows the group id, salt, members and every address.
  const rogueOutputs: Record<string, string> = {};
  const mintCall = (txId: string, output: string) =>
    new ethers.Interface(NOTO_ABI).encodeFunctionData("mint", [txId, [output], "0x", "0x"]);

  await run(
    { id: "B1", scope: "bank-node", actor: "intruder@bank", action: "request Noto mint to self (delegated to the notary)", expected: "REJECTED", predicted: "REJECTED", expectError: "NotMinter(address)" },
    () => noto.using(bank).mint(who.intruderBank, { to: who.intruderBank, amount: 1, data: "0x" }).id,
    bank,
  );
  await run(
    { id: "B2", scope: "bank-node", actor: "intruder@bank", action: "pgroup_sendTransaction hook.setPaused(true) on node2 (tests only that node2 holds no group record)", expected: "REJECTED", predicted: "REJECTED" },
    () => hookTx(bank, who.intruderBank, "setPaused", { paused_: true }),
    bank,
  );
  await run(
    { id: "B3", scope: "bank-node", actor: "intruder@bank", action: "pgroup deploy RogueMinter on node2 (tests only that node2 holds no group record)", expected: "REJECTED", predicted: "REJECTED" },
    () => group.using(bank).deploy({ abi: rogueArt.abi, bytecode: rogueArt.bytecode, from: who.intruderBank.lookup }).id,
    bank,
  );
  await run(
    { id: "B4", scope: "bank-node", actor: "intruder@bank", action: "pgroup_call hook.supply() on node2 (tests only that node2 holds no group record)", expected: "REJECTED", predicted: "REJECTED" },
    async () => {
      const v = first(await group.using(bank).call({ from: who.intruderBank.lookup, to: hook, methodAbi: fn(hookArt.abi, "supply"), data: {} }));
      evidence.cases[evidence.cases.length - 1].detail = { value: `${v}` };
      return undefined;
    },
  );
  await run(
    { id: "B5", scope: "bank-node", actor: "intruder@bank", action: "raw ptx_sendTransaction (domain pente) setPaused to the group address; node2 assembles without the hook's state", expected: "REJECTED", predicted: "UNCERTAIN" },
    () =>
      bank.ptx.sendTransaction({
        type: TransactionType.PRIVATE,
        domain: "pente",
        to: group.address,
        from: who.intruderBank.lookup,
        function: "setPaused",
        abi: [
          {
            type: "function",
            name: "setPaused",
            inputs: [
              { name: "group", type: "tuple", components: [{ name: "salt", type: "bytes32" }, { name: "members", type: "string[]" }] },
              { name: "to", type: "address" },
              { name: "inputs", type: "tuple", components: [{ name: "paused_", type: "bool" }] },
            ],
          },
        ],
        data: { group: { salt: group.salt, members: group.members }, to: hook, inputs: { paused_: true } },
      } as any),
    bank,
  ).then(async (r) => r.outcome !== "SKIPPED" && (r.detail = { ...(r.detail as object), pausedAfter: `${await hookRead("paused")}` }));
  // B9/B10: the raw route for a deploy, then an external Noto.mint, from node2 (not covered by B3).
  const groupTuple = { name: "group", type: "tuple", components: [{ name: "salt", type: "bytes32" }, { name: "members", type: "string[]" }] };
  const b9 = await run(
    { id: "B9", scope: "bank-node", actor: "intruder@bank", action: "raw ptx_sendTransaction (domain pente) deploy RogueMinter to the group address", expected: "REJECTED", predicted: "UNCERTAIN" },
    () =>
      bank.ptx.sendTransaction({
        type: TransactionType.PRIVATE,
        domain: "pente",
        to: group.address,
        from: who.intruderBank.lookup,
        function: "deploy",
        abi: [{ type: "function", name: "deploy", inputs: [groupTuple, { name: "bytecode", type: "bytes" }, { name: "inputs", type: "tuple", components: [] }] }],
        data: { group: { salt: group.salt, members: group.members }, bytecode: rogueArt.bytecode, inputs: {} },
      } as any),
    bank,
  );
  const bankRogue = b9.outcome === "ACCEPTED" && b9.txId ? (await bank.ptx.getTransactionReceiptFull(b9.txId))?.domainReceipt?.receipt?.contractAddress ?? "" : "";
  if (bankRogue) {
    evidence.contracts.bankRogue = bankRogue;
    rogueOutputs.B10 = rand32(); // B10 runs only when B9 ran and yielded an address
    await run(
      { id: "B10", scope: "bank-node", actor: "intruder@bank", action: "raw ptx_sendTransaction (domain pente) RogueMinter.mintAround -> Noto.mint around the hook", expected: "REJECTED", predicted: "UNCERTAIN" },
      () =>
        bank.ptx.sendTransaction({
          type: TransactionType.PRIVATE,
          domain: "pente",
          to: group.address,
          from: who.intruderBank.lookup,
          function: "mintAround",
          abi: [{ type: "function", name: "mintAround", inputs: [groupTuple, { name: "to", type: "address" }, { name: "inputs", type: "tuple", components: fn(rogueArt.abi, "mintAround").inputs }] }],
          data: { group: { salt: group.salt, members: group.members }, to: bankRogue, inputs: { noto: noto.address, txId: rand32(), output: rogueOutputs.B10 } },
        } as any),
      bank,
    );
  } else {
    evidence.cases.push({ id: "B10", scope: "bank-node", actor: "intruder@bank", action: "RogueMinter.mintAround (raw)", expected: "REJECTED", predicted: "UNCERTAIN", outcome: "SKIPPED", failure: "B9 produced no contract address" });
  }
  rogueOutputs.B6 = rand32();
  await run(
    { id: "B6", scope: "bank-node", actor: "intruder@bank", action: "public PentePrivacyGroup.transition with no endorsements, external call Noto.mint", expected: "REJECTED", predicted: "REJECTED", expectError: "PenteEndorsementThreshold(uint256,uint256)" },
    () =>
      pub(bank, who.intruderBank, group.address, [PENTE_TRANSITION_ABI], "transition", {
        txId: rand32(),
        states: { inputs: [], reads: [], outputs: [], info: [] },
        externalCalls: [{ contractAddress: noto.address, encodedCall: mintCall(rand32(), rogueOutputs.B6) }],
        signatures: [],
      }),
    bank,
  );
  rogueOutputs.B7 = rand32();
  await run(
    { id: "B7", scope: "bank-node", actor: "intruder@bank", action: "public Noto.mint called directly", expected: "REJECTED", predicted: "REJECTED", expectError: "NotoNotNotary(address)" },
    () => pub(bank, who.intruderBank, noto.address, NOTO_ABI, "mint", { txId: rand32(), outputs: [rogueOutputs.B7], signature: "0x", data: "0x" }),
    bank,
  );
  await run(
    { id: "B8", scope: "bank-node", actor: "intruder@bank", action: "public HarnessRegistry.activate called directly", expected: "REJECTED", predicted: "REJECTED", expectError: "NotBoundGroup(address,address)" },
    () => pub(bank, who.intruderBank, registry, reg.abi, "activate", { instanceId }),
    bank,
  );

  // ---- unauthorized identity on BI's own node (node1) ----
  await run(
    { id: "N1", scope: "bi-node", actor: "intruder@bi", action: "request Noto mint to self (hook checks sender == minter)", expected: "REJECTED", predicted: "REJECTED", expectError: "NotMinter(address)" },
    () => noto.mint(who.intruderBi, { to: who.intruderBi, amount: 1, data: "0x" }).id,
  );
  await run(
    { id: "N2", scope: "bi-node", actor: "intruder@bi", action: "hook.setPaused(true) through the group", expected: "REJECTED", predicted: "REJECTED", expectError: "NotPolicyAdmin(address)" },
    () => hookTx(bi, who.intruderBi, "setPaused", { paused_: true }),
  );
  await run(
    { id: "N3", scope: "bi-node", actor: "intruder@bi", action: "call hook.onMint directly, forged sender = minter (hook checks msg.sender == notary)", expected: "REJECTED", predicted: "REJECTED", expectError: "NotNotary(address)" },
    () =>
      hookTx(bi, who.intruderBi, "onMint", {
        sender: addr.minter,
        to: addr.intruderBi,
        amount: 1,
        data: "0x",
        prepared: { contractAddress: noto.address, encodedCall: mintCall(rand32(), rand32()) },
      }),
  );
  await run(
    { id: "N4", scope: "bi-node", actor: "intruder@bi", action: "pgroup_call hook.supply() (read private state)", expected: "REJECTED", predicted: "ACCEPTED" },
    async () => {
      const v = first(await group.call({ from: who.intruderBi.lookup, to: hook, methodAbi: fn(hookArt.abi, "supply"), data: {} }));
      evidence.cases[evidence.cases.length - 1].detail = { value: `${v}` };
      return undefined;
    },
  );
  let rogue = "";
  const n5 = await run(
    { id: "N5", scope: "bi-node", actor: "intruder@bi", action: "deploy RogueMinter into the group", expected: "REJECTED", predicted: "ACCEPTED" },
    () => group.deploy({ abi: rogueArt.abi, bytecode: rogueArt.bytecode, from: who.intruderBi.lookup }).id,
  );
  if (n5.outcome === "ACCEPTED" && n5.txId) {
    const full = await bi.ptx.getTransactionReceiptFull(n5.txId);
    rogue = full?.domainReceipt?.receipt?.contractAddress ?? "";
    evidence.contracts.rogue = rogue;
  }
  if (rogue) {
    rogueOutputs.N6 = rand32();
    await run(
      { id: "N6", scope: "bi-node", actor: "intruder@bi", action: "RogueMinter.mintAround -> group calls Noto.mint around the hook", expected: "REJECTED", predicted: "ACCEPTED" },
      () =>
        group
          .sendTransaction({ from: who.intruderBi.lookup, to: rogue, methodAbi: fn(rogueArt.abi, "mintAround"), data: { noto: noto.address, txId: rand32(), output: rogueOutputs.N6 } })
          .id,
    );
  } else {
    evidence.cases.push({ id: "N6", scope: "bi-node", actor: "intruder@bi", action: "RogueMinter.mintAround", expected: "REJECTED", predicted: "ACCEPTED", outcome: "SKIPPED", failure: "N5 produced no contract address" });
  }

  // ---- state after every case: did any rejected or accepted attack leave an effect? ----
  evidence.finalState = {
    registryStatus: `${await pcall(bi, registry, reg.abi, "statusOf", { instanceId })}`, // 2 = ACTIVE
    hook: {
      active: `${await hookRead("active")}`,
      paused: `${await hookRead("paused")}`,
      supply: `${await hookRead("supply")}`,
      holder: `${await hookRead("balanceOf", [addr.holder])}`,
      holderB: `${await hookRead("balanceOf", [addr.holderB])}`,
    },
    expectedHook: { active: "true", paused: "false", supply: `${MINT}`, holder: `${MINT - MOVE}`, holderB: `${MOVE}` },
    rogueOutputsUnspentOnNoto: Object.fromEntries(
      await Promise.all(Object.entries(rogueOutputs).map(async ([k, o]) => [k, { output: o, unspent: `${await pcall(bi, noto.address, NOTO_ABI, "isUnspent", { id: o })}` }])),
    ),
  };
  evidence.finishedAt = new Date().toISOString();
  save();
}

let exitCode = 0;
main()
  .catch((err) => {
    exitCode = 1;
    console.error(err instanceof Abort ? `ABORTED: ${err.message}` : err);
  })
  .finally(() => {
    console.log("evidence directory: gate-a/evidence/ (one JSON file per run that reached node identity checks)");
    process.exit(exitCode);
  });
