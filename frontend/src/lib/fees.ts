// The platform fee on commercial payments, and where it goes. All amounts are whole numbers of MRD wei, so nothing is
// ever rounded by a decimal calculation. Payments between people, links and test money have no platform fee.
import { ZeroAddress, getAddress } from "ethers";

const BPS = 10_000n;
/** A wrong setting must never take more than this. 10%. */
const MAX_BPS = 1_000;

export interface FeeSplit { grossAmount: bigint; feeAmount: bigint; netAmount: bigint }

/** Rounds the fee down, so the parts always add up to the whole. */
export function splitFee(grossAmount: bigint, feeBps: number | bigint): FeeSplit {
  const bps = BigInt(feeBps);
  if (grossAmount < 0n || bps < 0n || bps > BPS) throw new RangeError("The fee or the amount is out of range.");
  const feeAmount = (grossAmount * bps) / BPS;
  return { grossAmount, feeAmount, netAmount: grossAmount - feeAmount };
}

export interface SaleSplit extends FeeSplit {
  /** What goes through PaymentRouter: the price without the platform fee. */
  routed: bigint;
  /** The coin's own fee, taken by PaymentRouter. Half of it is burned. */
  coinFee: bigint;
}

/** A sale has two fees: the platform's on the whole price, then the coin's on the rest. `netAmount` is what the seller gets. */
export function splitSale(price: bigint, platformBps: number | bigint, coinBps: number | bigint): SaleSplit {
  const platform = splitFee(price, platformBps), coin = splitFee(platform.netAmount, coinBps);
  return { ...platform, routed: platform.netAmount, coinFee: coin.feeAmount, netAmount: coin.netAmount };
}

/** 100 becomes "1.0%" and 25 becomes "0.25%". */
export function percent(bps: number | bigint): string {
  const hundredths = (Number(bps) % 100).toString().padStart(2, "0").replace(/0$/, "");
  return `${Math.floor(Number(bps) / 100)}.${hundredths}%`;
}

/** The fee that is set for this build, or zero if the setting is missing or wrong. */
export function platformBps(text = process.env.NEXT_PUBLIC_PLATFORM_FEE_BPS): number {
  return /^\d{1,4}$/.test(text ?? "") && Number(text) <= MAX_BPS ? Number(text) : 0;
}

/**
 * Where the fee goes. Throws when the settings are missing or wrong, so that a sale stops instead of sending the fee to
 * the wrong place. Next.js fills these names in while it builds, so they must be written out in full.
 */
export function platformFee(
  address = process.env.NEXT_PUBLIC_TREASURY_ADDRESS, text = process.env.NEXT_PUBLIC_PLATFORM_FEE_BPS,
): { treasury: string; bps: number } {
  const bps = platformBps(text);
  let treasury = "";
  try {
    treasury = getAddress(address ?? "");
  } catch { /* reported below */ }
  if (!treasury || treasury === ZeroAddress || String(bps) !== text) throw new Error("Shop payments are not set up on this site yet.");
  return { treasury, bps };
}

/** The fee settings in the form that the 0x Swap API takes them, for when the app has swaps. `token` is what the fee is paid in. */
export function swapFeeParams(token: string, fee = platformFee()) {
  return { swapFeeRecipient: fee.treasury, swapFeeBps: String(fee.bps), swapFeeToken: getAddress(token) };
}
