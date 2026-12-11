use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use aiken/interval.{Finite}
use cardano/address.{VerificationKey}
use cardano/assets.{AssetName, PolicyId, from_asset, lovelace_of}
use cardano/transaction.{
  Output, OutputReference, Transaction, ValidityRange, placeholder,
}
use helpers.{
  mock_input, mock_output_reference, test_policy_id, test_settings_policy,
  test_settings_token_name, test_token_name, with_settings,
}
use protocol_settings

// ============================================================================
// SMARTDRAFT - Contrato Inteligente de Giros Digitales Programables
// ============================================================================

/// Ficha técnica almacenada dentro de cada SmartDraft bloqueado en el contrato.
pub type SmartDraftDatum {
  /// Nombre del token único del SmartDraft.
  token_name: ByteArray,
  /// Hash de la transacción semilla (para reconstruir la política al quemar).
  seed_tx_hash: ByteArray,
  /// Índice de salida de la transacción semilla.
  seed_output_index: Int,
  /// Firma (clave pública) del emisor que creó el SmartDraft.
  issuer: VerificationKeyHash,
  /// Beneficiario opcional. Si es Some(pkh), solo esa persona puede cobrar.
  /// Si es None, es al portador (cobra quien posea y queme el token).
  beneficiary: Option<VerificationKeyHash>,
  /// Fecha/hora (POSIX ms) desde la cual se habilita el cobro.
  start_time: Int,
  /// Fecha/hora (POSIX ms) de vencimiento. Luego de esta fecha el emisor puede recuperar los fondos.
  expiration_time: Int,
  /// Código único de autenticación del SmartDraft.
  auth_code: ByteArray,
  /// Dirección de tesorería que recibió la comisión de emisión.
  treasury_pkh: VerificationKeyHash,
  /// Comisión pagada al emitir (tarifa promocional primeros 100 o estándar).
  fee_lovelace: Int,
}

pub type MintAction {
  Mint
  Burn
}

pub type SpendAction {
  Claim
  Reclaim
}

fn is_signed_by(tx: Transaction, pkh: VerificationKeyHash) -> Bool {
  list.has(tx.extra_signatories, pkh) || list.any(
    tx.inputs,
    fn(input) {
      when input.output.address.payment_credential is {
        VerificationKey(input_pkh) -> input_pkh == pkh
        _ -> False
      }
    },
  )
}

fn is_after(range: ValidityRange, timestamp: Int) -> Bool {
  when range.lower_bound.bound_type is {
    Finite(start) -> start >= timestamp
    _ -> False
  }
}

fn is_before(range: ValidityRange, timestamp: Int) -> Bool {
  when range.upper_bound.bound_type is {
    Finite(end) -> end <= timestamp
    _ -> False
  }
}

fn fee_paid(
  outputs: List<Output>,
  treasury_pkh: VerificationKeyHash,
  min_fee: Int,
) -> Bool {
  list.any(
    outputs,
    fn(output) {
      when output.address.payment_credential is {
        VerificationKey(pkh) ->
          pkh == treasury_pkh && lovelace_of(output.value) >= min_fee
        _ -> False
      }
    },
  )
}

// --------------------------- MINT POLICY --------------------------------------

validator gift_card(
  token_name: ByteArray,
  utxo_ref: OutputReference,
  treasury_pkh: VerificationKeyHash,
  fee_lovelace: Int,
) {
  mint(rdmr: MintAction, policy_id: PolicyId, tx: Transaction) {
    let Transaction { inputs, outputs, mint, .. } = tx
    expect [Pair(asset_name, amount)] =
      mint
        |> assets.tokens(policy_id)
        |> dict.to_pairs()
    when rdmr is {
      Mint -> {
        expect Some(_input) =
          list.find(inputs, fn(input) { input.output_reference == utxo_ref })
        amount == 1 && asset_name == token_name && fee_paid(
          outputs,
          treasury_pkh,
          fee_lovelace,
        )
      }
      Burn -> amount == -1 && asset_name == token_name
    }
  }

  else(_) {
    fail
  }
}

// ------------------------ REDEEM (SPEND) VALIDATOR ----------------------------

validator redeem(
  token_name: ByteArray,
  policy_id: ByteArray,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) {
  spend(
    datum: Option<SmartDraftDatum>,
    redeemer: SpendAction,
    _input: OutputReference,
    tx: Transaction,
  ) {
    expect Some(draft) = datum
    let settings =
      protocol_settings.read(tx, settings_policy, settings_token_name)
    let Transaction { mint, validity_range, .. } = tx

    expect [Pair(asset_name, amount)] =
      mint
        |> assets.tokens(policy_id)
        |> dict.to_pairs()
    let token_burned = amount == -1 && asset_name == token_name

    expect !settings.pause_protocol && token_burned

    when redeemer is {
      Claim -> {
        let valid_window =
          is_after(validity_range, draft.start_time) && is_before(
            validity_range,
            draft.expiration_time,
          )
        let authorized_claimant =
          when draft.beneficiary is {
            Some(beneficiary_pkh) -> is_signed_by(tx, beneficiary_pkh)
            None -> True
          }
        valid_window && authorized_claimant
      }
      Reclaim -> {
        let expired = is_after(validity_range, draft.expiration_time + 1)
        let signed_by_issuer = is_signed_by(tx, draft.issuer)
        expired && signed_by_issuer
      }
    }
  }

  else(_) {
    fail
  }
}

// --------------------------------- TESTS --------------------------------------

const test_issuer =
  #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const test_beneficiary =
  #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const test_treasury =
  #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

const test_fee = 50_000

fn sample_datum(beneficiary: Option<VerificationKeyHash>) -> SmartDraftDatum {
  SmartDraftDatum {
    token_name: test_token_name,
    seed_tx_hash: #"0000000000000000000000000000000000000000000000000000000000000000",
    seed_output_index: 0,
    issuer: test_issuer,
    beneficiary,
    start_time: 1_000,
    expiration_time: 5_000,
    auth_code: "SD-001",
    treasury_pkh: test_treasury,
    fee_lovelace: test_fee,
  }
}

fn valid_range_between(low: Int, high: Int) -> ValidityRange {
  interval.between(low, high)
}

fn treasury_output(lovelace: Int) -> Output {
  Output {
    address: address.from_verification_key(test_treasury),
    value: assets.from_lovelace(lovelace),
    datum: transaction.NoDatum,
    reference_script: None,
  }
}

test success_mint_with_fee() {
  let utxo_ref = mock_output_reference(0)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mock_input(utxo_ref)],
      outputs: [treasury_output(test_fee)],
      mint: from_asset(test_policy_id, test_token_name, 1),
    }
  gift_card.mint(
    test_token_name,
    utxo_ref,
    test_treasury,
    test_fee,
    Mint,
    test_policy_id,
    tx,
  )
}

test fail_mint_without_fee() fail {
  let utxo_ref = mock_output_reference(0)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mock_input(utxo_ref)],
      outputs: [],
      mint: from_asset(test_policy_id, test_token_name, 1),
    }
  gift_card.mint(
    test_token_name,
    utxo_ref,
    test_treasury,
    test_fee,
    Mint,
    test_policy_id,
    tx,
  )
}

test success_claim_nominative_by_beneficiary() {
  let tx =
    Transaction {
      ..placeholder,
      mint: from_asset(test_policy_id, test_token_name, -1),
      extra_signatories: [test_beneficiary],
      validity_range: valid_range_between(1_500, 4_000),
    }
      |> with_settings(False)
  redeem.spend(
    test_token_name,
    test_policy_id,
    test_settings_policy,
    test_settings_token_name,
    Some(sample_datum(Some(test_beneficiary))),
    Claim,
    mock_output_reference(0),
    tx,
  )
}

test fail_claim_before_start_time() fail {
  let tx =
    Transaction {
      ..placeholder,
      mint: from_asset(test_policy_id, test_token_name, -1),
      extra_signatories: [test_beneficiary],
      validity_range: valid_range_between(500, 900),
    }
      |> with_settings(False)
  redeem.spend(
    test_token_name,
    test_policy_id,
    test_settings_policy,
    test_settings_token_name,
    Some(sample_datum(Some(test_beneficiary))),
    Claim,
    mock_output_reference(0),
    tx,
  )
}

test fail_claim_by_wrong_person() fail {
  let tx =
    Transaction {
      ..placeholder,
      mint: from_asset(test_policy_id, test_token_name, -1),
      extra_signatories: [test_issuer],
      validity_range: valid_range_between(1_500, 4_000),
    }
      |> with_settings(False)
  redeem.spend(
    test_token_name,
    test_policy_id,
    test_settings_policy,
    test_settings_token_name,
    Some(sample_datum(Some(test_beneficiary))),
    Claim,
    mock_output_reference(0),
    tx,
  )
}

test success_reclaim_by_issuer_after_expiration() {
  let tx =
    Transaction {
      ..placeholder,
      mint: from_asset(test_policy_id, test_token_name, -1),
      extra_signatories: [test_issuer],
      validity_range: valid_range_between(5_500, 6_000),
    }
      |> with_settings(False)
  redeem.spend(
    test_token_name,
    test_policy_id,
    test_settings_policy,
    test_settings_token_name,
    Some(sample_datum(Some(test_beneficiary))),
    Reclaim,
    mock_output_reference(0),
    tx,
  )
}

test fail_reclaim_before_expiration() fail {
  let tx =
    Transaction {
      ..placeholder,
      mint: from_asset(test_policy_id, test_token_name, -1),
      extra_signatories: [test_issuer],
      validity_range: valid_range_between(2_000, 3_000),
    }
      |> with_settings(False)
  redeem.spend(
    test_token_name,
    test_policy_id,
    test_settings_policy,
    test_settings_token_name,
    Some(sample_datum(Some(test_beneficiary))),
    Reclaim,
    mock_output_reference(0),
    tx,
  )
}
