# SmartDraft (elkyno)

Sistema de giros y pagarés digitales programables en **Cardano (Plutus V3 / Aiken + MeshJS)** con garantía real de fondos: bloquea el monto exacto en el contrato inteligente al momento de emitir y evita cheques sin fondos.

## Modelo de Negocio y Tarifas
* **Garantía total de fondos:** Cada emisión bloquea los ADA en un UTxO único del validador hasta su cobro (`Claim`) o recuperación por vencimiento (`Reclaim`).
* **Comisión automática de protocolo:** Se transfiere a la billetera de tesorería (`treasury_pkh`) en cada emisión:
  * **Tarifa promocional:** `0.05 ADA` (`50_000 lovelace`) para los primeros **100** SmartDrafts emitidos.
  * **Tarifa estándar:** `0.15 ADA` (`150_000 lovelace`) a partir de la emisión **101**.

## Arquitectura del Proyecto

```text
elkyno/
├── Justfile                    # Orquestación de comandos (build, test, web)
├── on-chain/                   # Contrato inteligente en Aiken (Plutus V3)
│   └── validators/giftcard.ak  # Política de emisión y validador Claim / Reclaim
├── off-chain/                  # Librería TypeScript (@meshsdk/core 2.x), CLI y Web UI
│   ├── src/                    # contract.ts, node.ts, cli.ts, web.ts y tests
│   └── public/index.html       # Interfaz web visual en http://localhost:3000
├── devnet/                     # Entorno local Yaci DevKit para pruebas de integración
├── blueprint/                  # Interfaz CIP-57 compilada (plutus.json)
└── spec/                       # Especificación del protocolo
```

## Inicio Rápido

### 1. Compilar y ejecutar pruebas
```bash
just build-on-chain   # Compila el validador Aiken y genera blueprint/plutus.json
just test-on-chain    # Ejecuta las 7 pruebas unitarias on-chain
just test-off-chain   # Ejecuta las 10 pruebas unitarias off-chain
```

### 2. Iniciar la Interfaz Web (SmartDraft UI)
Configurá tus credenciales en `off-chain/.env.local` (`CARDANO_NETWORK=preprod`, `DEMETER_API_KEY` y `MNEMONIC` con fondos tADA) y ejecutá desde la raíz:

```bash
just web
```
Abrí **`http://localhost:3000`** en tu navegador para emitir giros (nominativos o al portador), cobrar dentro de la ventana de vigencia o recuperar fondos vencidos.

## Despliegue Verificado en Preprod
* **Red:** Cardano `preprod` (Demeter Blockfrost).
* **Instancia Settings:** Desplegada y vinculada en `off-chain/settings.json` (`pause_protocol = false`).
* **Transacciones reales confirmadas en Preprod:**
  * Emisión inicial (`create`): `1f437d0aa410399089754a2c5774f8e23c62139801a70df8d9b9cffbe95248cb`
  * Cobro (`claim`): `dbd4f08eda0f8280b03c0028afc8929db9c04b019c0d5fcc2349f2fdaa3458da`
