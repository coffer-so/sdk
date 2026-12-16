/**
 * Reads what a zap needs to know about the wallet in one request: its token
 * accounts, the mints behind them and the lookup tables.
 */
import { AddressLookupTableAccount, AddressLookupTableProgram, PublicKey } from "@solana/web3.js";
import type { AccountInfo } from "@solana/web3.js";
import { ACCOUNT_SIZE, ExtensionType, getAccountLen, getMemoTransfer, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, unpackAccount } from "@solana/spl-token";
import { selectEpochFee } from "../../math/transferFee";
import { poolNavBalances } from "../../math/lpPrice";
import { decodeMintAccount } from "../../parsers/mintAccount";
import type { PoolInfo } from "../../types/pool";
import { rentExemptLamports } from "../../utils/lpMetadata";
import { deriveAta } from "../../utils/pda";
import type { AccountReader } from "../../utils/transferProfile";
import { JupiterZapResult, JupiterZapSwap, ZapMintInfo, ZapTokenAccount, ZapTokenAccountState, ZapWallet, zapErr, zapOk } from "./types";

const U64_MAX = (1n << 64n) - 1n;
const ACCOUNTS_PER_REQUEST = 100;

const key = (k: PublicKey): string => k.toBase58();
export const tokenAccountOf = (owner: PublicKey, mint: PublicKey, tokenProgram: PublicKey): ZapTokenAccount => ({ address: deriveAta(owner, mint, tokenProgram), owner, mint, tokenProgram });

/** Slots that take part in deposits and withdrawals. */
export const liveSlots = (pool: PoolInfo): boolean[] => poolNavBalances(pool).map((nav) => nav > 0n);
export const lpAccountOf = (pool: PoolInfo, user: PublicKey): ZapTokenAccount => tokenAccountOf(user, pool.lpMint, pool.lpTokenProgram ?? TOKEN_PROGRAM_ID);

/** Size of an associated account, with the extensions Token-2022 adds when it opens one. */
function associatedAccountSize(tokenProgram: PublicKey, mintExtensions: readonly number[]): number {
  if (!tokenProgram.equals(TOKEN_2022_PROGRAM_ID)) return ACCOUNT_SIZE;
  const added: Array<[mint: ExtensionType, account: ExtensionType]> = [
    [ExtensionType.TransferFeeConfig, ExtensionType.TransferFeeAmount],
    [ExtensionType.NonTransferable, ExtensionType.NonTransferableAccount],
    [ExtensionType.TransferHook, ExtensionType.TransferHookAccount],
    [ExtensionType.PausableConfig, ExtensionType.PausableAccount],
  ];
  return getAccountLen([ExtensionType.ImmutableOwner, ...added.flatMap(([mint, account]) => (mintExtensions.includes(mint) ? [account] : []))]);
}

function readMint(mint: PublicKey, tokenProgram: PublicKey, info: AccountInfo<Buffer> | null, epoch: bigint): ZapMintInfo | null {
  if (!info || !info.owner.equals(tokenProgram)) return null;
  try {
    const decoded = decodeMintAccount(Buffer.from(info.data));
    return {
      mint, tokenProgram, decimals: decoded.decimals,
      transferFee: decoded.transferFeeConfig ? selectEpochFee(decoded.transferFeeConfig, epoch) : null,
      accountRentLamports: BigInt(rentExemptLamports(associatedAccountSize(tokenProgram, decoded.extensions))),
    };
  } catch {
    return null;
  }
}

/** Active tables only; a table that is gone or closing just does not shrink the transaction. */
function readLookupTable(address: PublicKey, info: AccountInfo<Buffer> | null): AddressLookupTableAccount | null {
  if (!info || !info.owner.equals(AddressLookupTableProgram.programId)) return null;
  try {
    const state = AddressLookupTableAccount.deserialize(info.data);
    return state.deactivationSlot === U64_MAX ? new AddressLookupTableAccount({ key: address, state }) : null;
  } catch {
    return null;
  }
}

/**
 * Load the wallet for `pool` and the given swaps. One
 * `getMultipleAccountsInfo` (one more per 100 accounts). `reader` can be a
 * `Connection`. `lookupTables`: tables of the app to use besides those of the
 * pool and of the swaps.
 */
export async function loadZapWallet(
  reader: Pick<AccountReader, "getMultipleAccountsInfo">,
  params: { pool: PoolInfo; user: PublicKey; swaps: JupiterZapSwap[]; lookupTables?: PublicKey[] }
): Promise<JupiterZapResult<ZapWallet>> {
  const { pool, user } = params, swaps = params.swaps.map(({ leg }) => leg);
  const live = liveSlots(pool);
  const accounts = [
    lpAccountOf(pool, user),
    ...pool.tokens.filter((_, i) => live[i]).map((t) => tokenAccountOf(user, t.mint, t.tokenProgram)),
    ...swaps.flatMap((leg) => [tokenAccountOf(user, leg.request.inputMint, leg.inputTokenProgram), tokenAccountOf(user, leg.request.outputMint, leg.outputTokenProgram), ...leg.tokenAccounts]),
  ];
  const byAddress = new Map(accounts.map((a) => [key(a.address), a]));
  const byMint = new Map(accounts.map((a) => [key(a.mint), a]));
  const poolTable = pool.lookupTable.equals(PublicKey.default) ? [] : [pool.lookupTable];
  const tables = new Map([...poolTable, ...(params.lookupTables ?? []), ...swaps.flatMap((leg) => leg.lookupTableAddresses)].map((k) => [key(k), k]));

  const keys = [user, ...[...byAddress.values()].map((a) => a.address), ...[...byMint.values()].map((a) => a.mint), ...tables.values()];
  const infos = new Map<string, AccountInfo<Buffer> | null>();
  try {
    const chunks = Array.from({ length: Math.ceil(keys.length / ACCOUNTS_PER_REQUEST) }, (_, i) => keys.slice(i * ACCOUNTS_PER_REQUEST, (i + 1) * ACCOUNTS_PER_REQUEST));
    const results = await Promise.all(chunks.map((chunk) => reader.getMultipleAccountsInfo(chunk, "confirmed")));
    chunks.forEach((chunk, c) => chunk.forEach((k, i) => infos.set(key(k), results[c][i] ?? null)));
  } catch (e) {
    return zapErr("rpc_failed", "Could not read the wallet", e);
  }

  const mints = new Map<string, ZapMintInfo>();
  for (const [address, a] of byMint) {
    const info = readMint(a.mint, a.tokenProgram, infos.get(address) ?? null, BigInt(pool.chainEpoch ?? 0));
    if (!info) return zapErr("token_unsupported", `Token ${address} could not be read`);
    mints.set(address, info);
  }

  const states = new Map<string, ZapTokenAccountState>(), memoAccounts = new Set<string>();
  for (const [address, a] of byAddress) {
    const rentLamports = mints.get(key(a.mint))!.accountRentLamports, info = infos.get(address) ?? null;
    // A wallet can be sent lamports at the address before the account exists; that is still "no account".
    if (!info || info.data.length === 0) {
      states.set(address, { ...a, exists: false, amount: 0n, canClose: true, rentLamports });
      continue;
    }
    try {
      const token = unpackAccount(a.address, info, a.tokenProgram);
      if (!token.isInitialized || token.isFrozen || !token.owner.equals(user) || !token.mint.equals(a.mint)) throw new Error("frozen or foreign token account");
      states.set(address, { ...a, exists: true, amount: token.amount, canClose: !token.closeAuthority || token.closeAuthority.equals(user), rentLamports });
      if (a.tokenProgram.equals(TOKEN_2022_PROGRAM_ID) && getMemoTransfer(token)?.requireIncomingTransferMemos) memoAccounts.add(address);
    } catch (e) {
      return zapErr("account_ineligible", `The wallet's account for token ${key(a.mint)} is frozen or not usable`, e);
    }
  }

  return zapOk({
    user,
    lamports: BigInt(infos.get(key(user))?.lamports ?? 0),
    accounts: states, mints, memoAccounts,
    lookupTables: [...tables.values()].flatMap((k) => readLookupTable(k, infos.get(key(k)) ?? null) ?? []),
  });
}
