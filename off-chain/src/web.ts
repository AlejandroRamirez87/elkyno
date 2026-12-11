import { createServer } from "node:http";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import {
  calculateEmissionFee,
  decodeSmartDraftDatum,
  FEE_PROMO_LOVELACE,
  FEE_STANDARD_LOVELACE,
  PROMO_LIMIT,
} from "./contract.js";
import {
  createGiftCardContractFromEnv,
  DEPLOYMENT_FILE,
  loadDeployment,
  loadEnv,
  waitForTx,
} from "./node.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const HISTORY_FILE = join(__dirname, "..", "smartdraft-history.json");
const HTML_FILE = join(__dirname, "..", "public", "index.html");

type HistoryRecord = {
  txHash: string;
  claimTxHash?: string;
  tokenName: string;
  authCode: string;
  amountAda: number;
  issuerAddress: string;
  beneficiaryAddress: string;
  startTimeMs: number;
  expirationTimeMs: number;
  feeAda: number;
  status: "Disponible" | "Programado" | "Cobrado" | "Recuperado";
  createdAt: string;
  updatedAt?: string;
};

function loadHistory(): HistoryRecord[] {
  if (!existsSync(HISTORY_FILE)) return [];
  try {
    return JSON.parse(readFileSync(HISTORY_FILE, "utf-8")) as HistoryRecord[];
  } catch {
    return [];
  }
}

function saveHistory(records: HistoryRecord[]): void {
  writeFileSync(HISTORY_FILE, JSON.stringify(records, null, 2));
}

async function getContext() {
  const envRes = loadEnv();
  if (!envRes.ok) throw new Error(`Falta configuración: ${envRes.missing.join(", ")}`);
  const deployment = loadDeployment();
  if (!deployment) throw new Error(`Falta ${DEPLOYMENT_FILE}. Ejecuta settings-init primero.`);
  return createGiftCardContractFromEnv({ env: envRes.env, deployment });
}
const server = createServer(async (req, res) => {
  const url = req.url ?? "/";

  if (req.method === "GET" && url === "/") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(readFileSync(HTML_FILE, "utf-8"));
    return;
  }

  if (req.method === "GET" && url === "/api/status") {
    try {
      const { wallet, settings } = await getContext();
      const address = await wallet.getChangeAddress();
      const state = await settings.read();
      const history = loadHistory();
      const issuedCount = history.length;
      const currentFee = calculateEmissionFee(issuedCount);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          network: "preprod",
          walletAddress: address,
          paused: state.paused,
          issuedCount,
          promoRemaining: Math.max(0, PROMO_LIMIT - issuedCount),
          currentFeeAda: Number(currentFee) / 1_000_000,
          promoFeeAda: Number(FEE_PROMO_LOVELACE) / 1_000_000,
          standardFeeAda: Number(FEE_STANDARD_LOVELACE) / 1_000_000,
          history,
        }),
      );
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    }
    return;
  }

  if (req.method === "POST" && url === "/api/create") {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      try {
        const data = JSON.parse(body);
        const { contract, wallet, provider } = await getContext();
        const address = await wallet.getChangeAddress();
        const history = loadHistory();
        const issuedCount = history.length;

        const now = Date.now();
        const startOffsetMin = Number(data.startOffsetMinutes ?? 0);
        const durationMin = Math.max(2, Number(data.durationMinutes ?? 60));
        const startTimeMs = now + startOffsetMin * 60_000;
        const expirationTimeMs = startTimeMs + durationMin * 60_000;
        const amountAda = Number(data.amountAda ?? 5);
        const amountLovelace = BigInt(Math.round(amountAda * 1_000_000));
        const tokenName = String(data.tokenName || `SmartDraft${issuedCount + 1}`).slice(0, 30);
        const authCode = `SD-${Date.now().toString(36).toUpperCase()}`;
        const beneficiaryAddress = data.beneficiaryAddress?.trim() || undefined;

        const built = await contract.createSmartDraft({
          tokenName,
          amountLovelace,
          beneficiaryAddress,
          startTimeMs,
          expirationTimeMs,
          authCode,
          issuedCount,
        });

        await built.sign();
        await built.submit();
        await waitForTx(provider, built.txHash, address);

        const feeAda = Number(calculateEmissionFee(issuedCount)) / 1_000_000;
        const record: HistoryRecord = {
          txHash: built.txHash,
          tokenName,
          authCode,
          amountAda,
          issuerAddress: address,
          beneficiaryAddress: beneficiaryAddress ?? "Al portador (cualquier billetera)",
          startTimeMs,
          expirationTimeMs,
          feeAda,
          status: startOffsetMin > 0 ? "Programado" : "Disponible",
          createdAt: new Date().toISOString(),
        };
        history.unshift(record);
        saveHistory(history);

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, record }));
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
      }
    });
    return;
  }
  if (req.method === "POST" && (url === "/api/claim" || url === "/api/reclaim")) {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      try {
        const { txHash } = JSON.parse(body);
        const { contract, wallet, provider } = await getContext();
        const address = await wallet.getChangeAddress();

        const utxo = await contract.getGiftCardUtxo(txHash);
        if (!utxo) throw new Error("Este SmartDraft ya fue cobrado/recuperado o no existe en la red.");

        const decoded = decodeSmartDraftDatum(utxo.output.plutusData!);
        const built =
          url === "/api/claim"
            ? await contract.claimSmartDraft(utxo)
            : await contract.reclaimSmartDraft(utxo);

        await built.sign();
        await built.submit();
        await waitForTx(provider, built.txHash, address);

        const history = loadHistory();
        const idx = history.findIndex((h) => h.txHash === txHash);
        const newStatus = url === "/api/claim" ? "Cobrado" : "Recuperado";
        if (idx >= 0) {
          history[idx]!.status = newStatus;
          history[idx]!.claimTxHash = built.txHash;
          history[idx]!.updatedAt = new Date().toISOString();
        } else {
          history.unshift({
            txHash,
            claimTxHash: built.txHash,
            tokenName: decoded.tokenName,
            authCode: Buffer.from(decoded.authCodeHex, "hex").toString("utf8"),
            amountAda: Number(utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? 0) / 1_000_000,
            issuerAddress: decoded.issuerPkh,
            beneficiaryAddress: decoded.beneficiaryPkh ?? "Al portador",
            startTimeMs: decoded.startTimeMs,
            expirationTimeMs: decoded.expirationTimeMs,
            feeAda: Number(decoded.feeLovelace) / 1_000_000,
            status: newStatus,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          });
        }
        saveHistory(history);

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            actionTxHash: built.txHash,
            status: newStatus,
            message: `${decoded.tokenName} ${newStatus.toLowerCase()} correctamente en Cardano preprod.`,
          }),
        );
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
      }
    });
    return;
  }

  res.writeHead(404);
  res.end("Not found");
});

const PORT = 3000;
server.listen(PORT, () => {
  console.log(`\n🚀 SmartDraft Web UI activa en: http://localhost:${PORT}\n`);
});