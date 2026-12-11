import {
  decodeSmartDraftDatum,
  getBundledValidators,
  hasBundledBlueprint,
} from "./contract.js";
import {
  createGiftCardContractFromEnv,
  createWalletFromEnv,
  DEPLOYMENT_FILE,
  type GiftCardEnv,
  loadDeployment,
  loadEnv,
  resolveNetwork,
  saveDeployment,
  topupOnDevnet,
  waitForTx,
  waitUntil,
} from "./node.js";
import { launchSettings } from "./settings.js";

async function printStatus(): Promise<void> {
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled. Build on-chain first: just build-on-chain");
    return;
  }

  const { giftCard, redeem } = getBundledValidators();
  console.log("SmartDraft on-chain blueprint ready:");
  console.log(`  mint policy:      ${giftCard.length} hex chars`);
  console.log(`  spend validator:  ${redeem.length} hex chars`);
  console.log("");

  const env = loadEnv();
  if (!env.ok) {
    console.log("To submit transactions, set the following (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
    return;
  }

  const deployment = loadDeployment();
  if (deployment === null) {
    console.log("Environment ready. Launch Settings with:");
    console.log("  npx tsx src/cli.ts settings-init");
    return;
  }
  const { settings } = await createGiftCardContractFromEnv({ env: env.env, deployment });
  try {
    const state = await settings.read();
    console.log(`Settings: pause_protocol = ${state.paused}`);
  } catch (err) {
    console.log(err instanceof Error ? err.message : String(err));
  }
}

function requireEnv(): GiftCardEnv {
  if (!hasBundledBlueprint()) {
    throw new Error("No blueprint bundled. Build on-chain first.");
  }
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(`Missing configuration: ${env.missing.join(", ")}`);
  }
  return env.env;
}

async function connect() {
  const env = requireEnv();
  const deployment = loadDeployment();
  if (deployment === null) {
    throw new Error(`Missing ${DEPLOYMENT_FILE}. Run settings-init first.`);
  }
  return createGiftCardContractFromEnv({ env, deployment });
}

async function settingsInit(applyDelay: number): Promise<void> {
  const env = requireEnv();
  const { wallet, provider } = await createWalletFromEnv(env);
  const address = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, address, "10000")) {
    console.log(`Funded ${address.slice(0, 20)}… from devnet faucet.`);
  }

  const { built, deployment } = await launchSettings({
    provider,
    wallet,
    network: await resolveNetwork(env, provider),
    applyDelay,
  });
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash, address);
  saveDeployment(deployment);

  console.log("Settings launched with pause_protocol = false.");
  console.log(`  tx: ${built.txHash}`);
}

async function setPaused(paused: boolean): Promise<void> {
  const { settings, provider, wallet } = await connect();
  const address = await wallet.getChangeAddress();
  const state = await settings.read();
  if (state.paused === paused && state.pending === null) {
    console.log(`Already pause_protocol = ${paused}`);
    return;
  }

  let applyAfter: number;
  if (state.pending?.paused === paused) {
    applyAfter = state.pending.applyAfter;
  } else {
    const proposal = await settings.proposePaused(paused);
    await proposal.built.sign();
    await proposal.built.submit();
    await waitForTx(provider, proposal.built.txHash, address);
    applyAfter = proposal.applyAfter;
  }

  await waitUntil(provider, applyAfter);
  const apply = await settings.apply();
  await apply.sign();
  await apply.submit();
  await waitForTx(provider, apply.txHash, address);
  console.log(`Applied: pause_protocol = ${paused}`);
}

async function create(
  tokenName: string,
  lovelace: string,
  validMinutes = "60",
  beneficiaryAddress?: string,
): Promise<void> {
  const { contract, wallet, provider } = await connect();
  const address = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, address, "10000")) {
    console.log(`Funded ${address.slice(0, 20)}… from devnet faucet.`);
  }

  const now = Date.now();
  const durationMs = Number(validMinutes) * 60_000;
  const authCode = `SD-${now.toString(36).toUpperCase()}`;

  const built = await contract.createSmartDraft({
    tokenName,
    amountLovelace: BigInt(lovelace),
    beneficiaryAddress,
    startTimeMs: now - 30_000,
    expirationTimeMs: now + durationMs,
    authCode,
    issuedCount: 0,
  });

  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash, address);

  console.log(`SmartDraft "${tokenName}" (${authCode}) creado con éxito.`);
  console.log(`  tx: ${built.txHash}`);
  console.log(`  Cobrar con:    npx tsx src/cli.ts claim ${built.txHash}`);
  console.log(`  Recuperar con: npx tsx src/cli.ts reclaim ${built.txHash}`);
}

async function claim(createTxHash: string): Promise<void> {
  const { contract, provider, wallet } = await connect();
  const utxo = await contract.getGiftCardUtxo(createTxHash);
  if (!utxo) throw new Error(`No SmartDraft found in tx ${createTxHash}`);

  const decoded = decodeSmartDraftDatum(utxo.output.plutusData!);
  console.log(`Cobrando SmartDraft "${decoded.tokenName}"...`);

  const built = await contract.claimSmartDraft(utxo);
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash, await wallet.getChangeAddress());
  console.log(`SmartDraft cobrado. tx: ${built.txHash}`);
}

async function reclaim(createTxHash: string): Promise<void> {
  const { contract, provider, wallet } = await connect();
  const utxo = await contract.getGiftCardUtxo(createTxHash);
  if (!utxo) throw new Error(`No SmartDraft found in tx ${createTxHash}`);

  const built = await contract.reclaimSmartDraft(utxo);
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash, await wallet.getChangeAddress());
  console.log(`Fondos recuperados por el emisor. tx: ${built.txHash}`);
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  switch (command) {
    case undefined:
    case "status":
      await printStatus();
      break;
    case "settings-init":
      await settingsInit(Number(args[0] ?? "0"));
      break;
    case "pause":
      await setPaused(true);
      break;
    case "unpause":
      await setPaused(false);
      break;
    case "create":
      if (args.length < 2) {
        throw new Error("usage: create <tokenName> <lovelace> [validMinutes] [beneficiaryAddress]");
      }
      await create(args[0]!, args[1]!, args[2], args[3]);
      break;
    case "claim":
    case "redeem":
      if (args.length < 1) throw new Error("usage: claim <createTxHash>");
      await claim(args[0]!);
      break;
    case "reclaim":
      if (args.length < 1) throw new Error("usage: reclaim <createTxHash>");
      await reclaim(args[0]!);
      break;
    default:
      throw new Error(`Unknown command "${command}".`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
