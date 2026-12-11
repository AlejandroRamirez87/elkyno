import { describe, expect, it } from "vitest";

import {
  calculateEmissionFee,
  FEE_PROMO_LOVELACE,
  FEE_STANDARD_LOVELACE,
  getBundledValidators,
  GiftCardContract,
  hasBundledBlueprint,
  type SettingsRef,
} from "./contract.js";
import { settingsRefFor } from "./settings.js";

const bundled = hasBundledBlueprint();

const SEED_UTXO = {
  txHash: "0000000000000000000000000000000000000000000000000000000000000000",
  outputIndex: 0,
};

const TEST_TREASURY_PKH =
  "cccccccccccccccccccccccccccccccccccccccccccccccccccccccc";

function settingsRef(outputIndex: number): SettingsRef {
  return settingsRefFor(
    {
      seedUtxo: { ...SEED_UTXO, outputIndex },
      authKeyHash: "00000000000000000000000000000000000000000000000000000000",
      applyDelay: 0,
    },
    0,
  );
}

function offlineContract(settings: SettingsRef): GiftCardContract {
  return new GiftCardContract({
    provider: undefined as never,
    wallet: undefined as never,
    network: "preview",
    settings,
  });
}

describe("SmartDraft off-chain", () => {
  it.runIf(bundled)("bundles both validators from the blueprint", () => {
    const { giftCard, redeem } = getBundledValidators();
    expect(giftCard.length).toBeGreaterThan(0);
    expect(redeem.length).toBeGreaterThan(0);
  });

  it("applies promotional fee for first 100 SmartDrafts and standard fee afterwards", () => {
    expect(calculateEmissionFee(0)).toBe(FEE_PROMO_LOVELACE);
    expect(calculateEmissionFee(99)).toBe(FEE_PROMO_LOVELACE);
    expect(calculateEmissionFee(100)).toBe(FEE_STANDARD_LOVELACE);
  });

  it.runIf(bundled)(
    "derives a policy id and redeem address from the bundled blueprint",
    () => {
      const scripts = offlineContract(settingsRef(0)).getScripts(
        "hello world",
        SEED_UTXO,
        TEST_TREASURY_PKH,
        FEE_PROMO_LOVELACE,
      );

      expect(scripts.policyId).toMatch(/^[0-9a-f]{56}$/);
      expect(scripts.redeemAddress.startsWith("addr_test")).toBe(true);
      expect(scripts.unit).toBe(scripts.policyId + "68656c6c6f20776f726c64");
    },
  );

  it.runIf(bundled)("binds the redeem address to the Settings instance", () => {
    const a = offlineContract(settingsRef(0)).getScripts(
      "hello world",
      SEED_UTXO,
      TEST_TREASURY_PKH,
      FEE_PROMO_LOVELACE,
    );
    const b = offlineContract(settingsRef(1)).getScripts(
      "hello world",
      SEED_UTXO,
      TEST_TREASURY_PKH,
      FEE_PROMO_LOVELACE,
    );
    expect(b.policyId).toBe(a.policyId);
    expect(b.redeemAddress).not.toBe(a.redeemAddress);
  });
});
