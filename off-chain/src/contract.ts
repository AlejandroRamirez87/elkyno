import {
  applyParamsToScript,
  BuiltinByteString,
  BuiltTx,
  ConStr,
  deserializeDatum,
  IFetcher,
  Integer,
  ISubmitter,
  mConStr0,
  mConStr1,
  mOption,
  mOutputReference,
  mint,
  NetworkInput,
  output,
  pubKeyAddress,
  referenceInput,
  resolvePaymentKeyHash,
  resolveScriptHash,
  serializeAddressObj,
  spend,
  stringToHex,
  TxBuilder,
  TxWallet,
  UTxO,
  validity,
} from "@meshsdk/core";

import { bundledBlueprint } from "./blueprint.generated.js";

export const LANGUAGE_VERSION = "V3" as const;

export const PROMO_LIMIT = 100;
export const FEE_PROMO_LOVELACE = 50_000n;
export const FEE_STANDARD_LOVELACE = 150_000n;

export function calculateEmissionFee(issuedCount: number): bigint {
  return issuedCount < PROMO_LIMIT ? FEE_PROMO_LOVELACE : FEE_STANDARD_LOVELACE;
}

export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

export type GiftCardValidators = {
  giftCard: string;
  redeem: string;
};

export type SeedUtxo = {
  txHash: string;
  outputIndex: number;
};

export type SettingsRef = {
  policyId: string;
  tokenName: string;
  address: string;
};

export type GiftCardScripts = {
  giftCardScript: string;
  policyId: string;
  redeemScript: string;
  redeemAddress: string;
  unit: string;
};

export type SmartDraftParams = {
  tokenName: string;
  amountLovelace: bigint;
  beneficiaryAddress?: string;
  startTimeMs: number;
  expirationTimeMs: number;
  authCode: string;
  issuedCount?: number;
};

export type DecodedSmartDraft = {
  tokenNameHex: string;
  tokenName: string;
  seedTxHash: string;
  seedOutputIndex: number;
  issuerPkh: string;
  beneficiaryPkh: string | null;
  startTimeMs: number;
  expirationTimeMs: number;
  authCodeHex: string;
  treasuryPkh: string;
  feeLovelace: bigint;
};
export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(
      `Validator "${suffix}" not found in blueprint. Available: ${known}`,
    );
  }
  return validator.compiledCode;
}

export function getGiftCardValidators(blueprint: Blueprint): GiftCardValidators {
  return {
    giftCard: findValidator(blueprint, "gift_card.mint"),
    redeem: findValidator(blueprint, "redeem.spend"),
  };
}

export { bundledBlueprint };

export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

export function getBundledValidators(): GiftCardValidators {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component first.",
    );
  }
  return getGiftCardValidators(bundledBlueprint);
}

export type GiftCardProvider = IFetcher & ISubmitter;

export async function findSettingsUtxo(
  fetcher: IFetcher,
  settings: SettingsRef,
): Promise<UTxO | undefined> {
  const utxos = await fetcher.fetchAddressUTxOs(
    settings.address,
    settings.policyId + settings.tokenName,
  );
  return utxos.find((u) => u.output.plutusData !== undefined);
}

export type GiftValue = { lovelace?: bigint } & Record<string, bigint>;

export type GiftCardContractInput = {
  provider: GiftCardProvider;
  network: NetworkInput;
  wallet: TxWallet;
  settings: SettingsRef;
  treasuryAddress?: string;
};

export function decodeSmartDraftDatum(plutusData: string): DecodedSmartDraft {
  const constr = deserializeDatum<ConStr>(plutusData);
  const f = constr.fields;
  const tokenNameHex = (f[0] as BuiltinByteString).bytes;
  const seedTxHash = (f[1] as BuiltinByteString).bytes;
  const seedOutputIndex = Number((f[2] as Integer).int);
  const issuerPkh = (f[3] as BuiltinByteString).bytes;
  const beneficiaryConstr = f[4] as ConStr;
  const beneficiaryPkh =
    beneficiaryConstr.constructor === 0 && beneficiaryConstr.fields.length > 0
      ? (beneficiaryConstr.fields[0] as BuiltinByteString).bytes
      : null;
  const startTimeMs = Number((f[5] as Integer).int);
  const expirationTimeMs = Number((f[6] as Integer).int);
  const authCodeHex = (f[7] as BuiltinByteString).bytes;
  const treasuryPkh = (f[8] as BuiltinByteString).bytes;
  const feeLovelace = BigInt((f[9] as Integer).int);

  return {
    tokenNameHex,
    tokenName: Buffer.from(tokenNameHex, "hex").toString("utf8"),
    seedTxHash,
    seedOutputIndex,
    issuerPkh,
    beneficiaryPkh,
    startTimeMs,
    expirationTimeMs,
    authCodeHex,
    treasuryPkh,
    feeLovelace,
  };
}
export class GiftCardContract {
  private readonly provider: GiftCardProvider;
  private readonly wallet: TxWallet;
  private readonly settings: SettingsRef;
  private readonly network: NetworkInput;
  private readonly builder: TxBuilder;
  private readonly giftCardCompiledCode: string;
  private readonly redeemCompiledCode: string;
  private readonly treasuryAddressOverride?: string;

  constructor(input: GiftCardContractInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.settings = input.settings;
    this.network = input.network;
    this.treasuryAddressOverride = input.treasuryAddress;
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    const validators = getBundledValidators();
    this.giftCardCompiledCode = validators.giftCard;
    this.redeemCompiledCode = validators.redeem;
  }

  private getNetworkId(): 0 | 1 {
    return this.network === "mainnet" ? 1 : 0;
  }

  private async getCurrentChainSlot(): Promise<{ slot: number; timeMs: number }> {
  const block = await this.provider.get("blocks/latest");
  return { slot: Number(block.slot), timeMs: Number(block.time) * 1000 };
}

  private giftCardCbor(
    tokenNameHex: string,
    utxoTxHash: string,
    utxoTxId: number,
    treasuryPkh: string,
    feeLovelace: bigint,
  ): string {
    return applyParamsToScript(this.giftCardCompiledCode, [
      tokenNameHex,
      mOutputReference(utxoTxHash, utxoTxId),
      treasuryPkh,
      Number(feeLovelace),
    ]);
  }

  private redeemCbor(tokenNameHex: string, policyId: string): string {
    return applyParamsToScript(this.redeemCompiledCode, [
      tokenNameHex,
      policyId,
      this.settings.policyId,
      this.settings.tokenName,
    ]);
  }

  getScripts(
    tokenName: string,
    seedUtxo: SeedUtxo,
    treasuryPkh: string,
    feeLovelace: bigint,
  ): GiftCardScripts {
    const tokenNameHex = stringToHex(tokenName);
    const giftCardScript = this.giftCardCbor(
      tokenNameHex,
      seedUtxo.txHash,
      seedUtxo.outputIndex,
      treasuryPkh,
      feeLovelace,
    );
    const policyId = resolveScriptHash(giftCardScript, LANGUAGE_VERSION);
    const redeemScript = this.redeemCbor(tokenNameHex, policyId);
    return {
      giftCardScript,
      policyId,
      redeemScript,
      redeemAddress: this.builder.scriptAddress({
        code: redeemScript,
        version: LANGUAGE_VERSION,
      }),
      unit: policyId + tokenNameHex,
    };
  }

  createSmartDraft = async (params: SmartDraftParams): Promise<BuiltTx> => {
    const { utxos } = await this.builder.readPayer(this.wallet);
    const seed = utxos[0];
    if (seed === undefined) throw new Error("No UTxOs found in wallet");

    const payerAddress = await this.wallet.getChangeAddress();
    const issuerPkh = resolvePaymentKeyHash(payerAddress);
    const treasuryAddr = this.treasuryAddressOverride ?? payerAddress;
    const treasuryPkh = resolvePaymentKeyHash(treasuryAddr);

    const beneficiaryPkh = params.beneficiaryAddress
      ? resolvePaymentKeyHash(params.beneficiaryAddress)
      : undefined;

    const feeLovelace = calculateEmissionFee(params.issuedCount ?? 0);
    const tokenNameHex = stringToHex(params.tokenName);
    const authCodeHex = stringToHex(params.authCode);

    const { giftCardScript, redeemAddress, unit } = this.getScripts(
      params.tokenName,
      seed,
      treasuryPkh,
      feeLovelace,
    );

    const treasuryPayment =
      feeLovelace < 1_000_000n ? 1_000_000n + feeLovelace : feeLovelace;
    const treasuryBech32 = serializeAddressObj(
      pubKeyAddress(treasuryPkh),
      this.getNetworkId(),
    );
const chain = await this.getCurrentChainSlot();
const durationMs = Math.max(60_000, params.expirationTimeMs - params.startTimeMs);
const syncedStartMs = chain.timeMs - 30_000;
const syncedExpMs = chain.timeMs + durationMs;

    const datumData = mConStr0([
      tokenNameHex,
      seed.txHash,
      seed.outputIndex,
      issuerPkh,
      mOption(beneficiaryPkh),
      syncedStartMs,
      syncedExpMs,
      authCodeHex,
      treasuryPkh,
      Number(feeLovelace),
    ]);

    return this.builder.build(
      [
        spend.pubKey({ utxo: seed, label: "seed" }),
        mint.plutus({
          script: { code: giftCardScript, version: LANGUAGE_VERSION },
          redeemer: { data: mConStr0([]) },
          assets: { [tokenNameHex]: 1n },
        }),
        output({
          address: redeemAddress,
          value: { lovelace: params.amountLovelace, [unit]: 1n },
          datum: { type: "inline", data: datumData },
          label: "smartDraft",
        }),
        output({
          address: treasuryBech32,
          value: { lovelace: treasuryPayment },
          label: "treasuryFee",
        }),
      ],
      { payer: this.wallet },
    );
  };
    claimSmartDraft = async (
    smartDraftUtxo: UTxO,
    _nowMs = Date.now(),
  ): Promise<BuiltTx> => {
    const settingsUtxo = await findSettingsUtxo(this.provider, this.settings);
    if (settingsUtxo === undefined) {
      throw new Error(
        `Settings UTxO not found at ${this.settings.address}. Run settings-init first.`,
      );
    }

    const { utxos } = await this.builder.readPayer(this.wallet);
    const signerUtxo = utxos[0];
    if (signerUtxo === undefined) throw new Error("No UTxOs found in wallet");

    const draft = decodeSmartDraftDatum(smartDraftUtxo.output.plutusData!);
    const giftCardScript = this.giftCardCbor(
      draft.tokenNameHex,
      draft.seedTxHash,
      draft.seedOutputIndex,
      draft.treasuryPkh,
      draft.feeLovelace,
    );
    const policyId = resolveScriptHash(giftCardScript, LANGUAGE_VERSION);
    const redeemScript = this.redeemCbor(draft.tokenNameHex, policyId);

    const chain = await this.getCurrentChainSlot();
    const minValidSlot = chain.slot - Math.floor((chain.timeMs - draft.startTimeMs) / 1000) + 5;
    const maxValidSlot = chain.slot + Math.floor((draft.expirationTimeMs - chain.timeMs) / 1000) - 5;
    const validFromSlot = Math.max(minValidSlot, chain.slot - 30);
    const validUntilSlot = Math.min(maxValidSlot, chain.slot + 180);

    return this.builder.build(
      [
        spend.pubKey({ utxo: signerUtxo, label: "signer" }),
        spend.plutus({
          utxo: smartDraftUtxo,
          script: { code: redeemScript, version: LANGUAGE_VERSION },
          redeemer: { data: mConStr0([]) },
          label: "smartDraft",
        }),
        mint.plutus({
          script: { code: giftCardScript, version: LANGUAGE_VERSION },
          redeemer: { data: mConStr1([]) },
          assets: { [draft.tokenNameHex]: -1n },
        }),
        referenceInput({ utxo: settingsUtxo, label: "settings" }),
        validity({ invalidBefore: validFromSlot, invalidHereafter: validUntilSlot }),
      ],
      { payer: this.wallet },
    );
  };

  reclaimSmartDraft = async (
    smartDraftUtxo: UTxO,
    _nowMs = Date.now(),
  ): Promise<BuiltTx> => {
    const settingsUtxo = await findSettingsUtxo(this.provider, this.settings);
    if (settingsUtxo === undefined) {
      throw new Error(
        `Settings UTxO not found at ${this.settings.address}. Run settings-init first.`,
      );
    }

    const { utxos } = await this.builder.readPayer(this.wallet);
    const signerUtxo = utxos[0];
    if (signerUtxo === undefined) throw new Error("No UTxOs found in wallet");

    const draft = decodeSmartDraftDatum(smartDraftUtxo.output.plutusData!);
    const giftCardScript = this.giftCardCbor(
      draft.tokenNameHex,
      draft.seedTxHash,
      draft.seedOutputIndex,
      draft.treasuryPkh,
      draft.feeLovelace,
    );
    const policyId = resolveScriptHash(giftCardScript, LANGUAGE_VERSION);
    const redeemScript = this.redeemCbor(draft.tokenNameHex, policyId);

    const chain = await this.getCurrentChainSlot();
    const expSlot = chain.slot + Math.floor((draft.expirationTimeMs - chain.timeMs) / 1000) + 10;
    const validFromSlot = Math.max(expSlot, chain.slot - 10);
    const validUntilSlot = validFromSlot + 300;

    return this.builder.build(
      [
        spend.pubKey({ utxo: signerUtxo, label: "signer" }),
        spend.plutus({
          utxo: smartDraftUtxo,
          script: { code: redeemScript, version: LANGUAGE_VERSION },
          redeemer: { data: mConStr1([]) },
          label: "smartDraft",
        }),
        mint.plutus({
          script: { code: giftCardScript, version: LANGUAGE_VERSION },
          redeemer: { data: mConStr1([]) },
          assets: { [draft.tokenNameHex]: -1n },
        }),
        referenceInput({ utxo: settingsUtxo, label: "settings" }),
        validity({ invalidBefore: validFromSlot, invalidHereafter: validUntilSlot }),
      ],
      { payer: this.wallet },
    );
  };

  getGiftCardUtxo = async (txHash: string): Promise<UTxO | undefined> => {
    const utxos = await this.provider.fetchUTxOs(txHash);
    return utxos.find((u) => u.output.plutusData !== undefined);
  };
}
