// The wallet key is a passkey. The phone or password manager holds it, signs only after Face ID, a fingerprint or the
// screen lock, and syncs it to the owner's other devices. The same passkey always opens the same wallet, in a browser
// and in the Home Screen app. This browser remembers only public details, so clearing its data loses nothing.
import { getBytes, hexlify, isHexString } from "ethers";
import {
  canSync, commonKey, encodeAssertion, personChecked, possibleKeys, readPublicKey, type Assertion, type PublicPoint,
} from "./passkey-data";

export interface Signer extends PublicPoint {
  sign(hash: string): Promise<string>;
}

export interface Saved extends PublicPoint {
  /** The passkey's public id, in hex. */
  id: string;
  synced: boolean;
}

export interface Passkey extends Saved, Signer {}

/** One answer fits two keys, and neither has a wallet yet. The person has to confirm once more. */
export interface Unclear { id: string; synced: boolean; keys: PublicPoint[] }

const SLOT = "meridian-passkey";
const TIMEOUT = 120_000;
const random = (size: number) => crypto.getRandomValues(new Uint8Array(size));

export const passkeysWork = () => typeof window.PublicKeyCredential === "function" && !!navigator.credentials;

function explain(error: unknown): Error {
  const name = (error as Error | undefined)?.name;
  if (name === "NotAllowedError" || name === "AbortError") return new Error("It was cancelled or took too long. Nothing changed.");
  if (name === "InvalidStateError") return new Error("That phone or password manager already holds a key to this wallet. Pick a different one.");
  if (name === "NotSupportedError" || name === "SecurityError") return new Error("This browser can't use passkeys here. Open this page in Safari or Chrome.");
  return error instanceof Error && error.message ? error : new Error("The passkey did not work. Try again.");
}

async function ask(challenge: Uint8Array<ArrayBuffer>, id?: string): Promise<Assertion & { id: string }> {
  if (!passkeysWork()) throw explain({ name: "NotSupportedError" });
  let answer: PublicKeyCredential | null;
  try {
    answer = await navigator.credentials.get({
      publicKey: {
        challenge, timeout: TIMEOUT, userVerification: "required",
        allowCredentials: id ? [{ type: "public-key", id: new Uint8Array(getBytes(id)) }] : [],
      },
    }) as PublicKeyCredential | null;
  } catch (error) {
    throw explain(error);
  }
  if (!answer) throw explain({ name: "NotAllowedError" });
  const response = answer.response as AuthenticatorAssertionResponse;
  const authData = new Uint8Array(response.authenticatorData);
  if (!personChecked(authData)) throw new Error("Your password manager did not check that it was you. Turn on its screen lock, then try again.");
  return {
    id: hexlify(new Uint8Array(answer.rawId)), authData,
    clientData: new Uint8Array(response.clientDataJSON), signature: new Uint8Array(response.signature),
  };
}

const withSigner = (saved: Saved): Passkey => ({
  ...saved,
  sign: async (hash) => encodeAssertion(await ask(new Uint8Array(getBytes(hash)), saved.id)),
});

let current: Saved | null = null; // also works when the browser blocks storage

/** Makes this the wallet that the browser opens by itself. */
export function keepPasskey({ id, synced, x, y }: Saved): Passkey {
  const saved: Saved = { id, synced, x, y };
  current = saved;
  try {
    localStorage.setItem(SLOT, JSON.stringify(saved));
  } catch { /* the person opens the wallet again next time */ }
  return withSigner(saved);
}

/** The wallet this browser used last, if any. */
export function savedPasskey(): Passkey | null {
  if (!current) {
    try {
      const saved = JSON.parse(localStorage.getItem(SLOT) ?? "null") as Saved | null;
      if (saved && isHexString(saved.id) && isHexString(saved.x, 32) && isHexString(saved.y, 32)) current = saved;
    } catch { /* nothing usable is saved */ }
  }
  return current && withSigner(current);
}

/** Makes this browser forget the wallet. The passkey stays on the device, so the wallet can be opened again. */
export function forgetPasskey(): void {
  current = null;
  try {
    localStorage.removeItem(SLOT);
  } catch { /* nothing was saved */ }
}

/**
 * Makes a passkey, without opening a wallet with it. `existing` is one the wallet already has. The same phone or
 * password manager then refuses, because a second copy there would be lost together with the first.
 */
export async function makePasskey(label = "Orchid", existing?: string): Promise<Passkey> {
  if (!passkeysWork()) throw explain({ name: "NotSupportedError" });
  // The date tells two wallets apart in the phone's list.
  const name = `${label}, ${new Date().toLocaleDateString("en-US", { dateStyle: "medium" })}`;
  let made: PublicKeyCredential | null;
  try {
    made = await navigator.credentials.create({
      publicKey: {
        rp: { name: "Orchid" }, user: { id: random(16), name, displayName: name }, challenge: random(32),
        pubKeyCredParams: [{ type: "public-key", alg: -7 }], // P-256, the only kind the contract checks
        authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
        excludeCredentials: existing ? [{ type: "public-key", id: new Uint8Array(getBytes(existing)) }] : [],
        attestation: "none", timeout: TIMEOUT,
      },
    }) as PublicKeyCredential | null;
  } catch (error) {
    throw explain(error);
  }
  if (!made) throw explain({ name: "NotAllowedError" });
  const response = made.response as AuthenticatorAttestationResponse;
  const spki = response.getPublicKey(), authData = new Uint8Array(response.getAuthenticatorData());
  const key = spki && readPublicKey(new Uint8Array(spki));
  // Checked now, because a wallet with a passkey that the contract refuses could receive MRD and never send it.
  if (!key || !personChecked(authData)) throw new Error("This password manager can't hold an Orchid wallet. Choose another one, or try Safari or Chrome.");
  return withSigner({ ...key, id: hexlify(new Uint8Array(made.rawId)), synced: canSync(authData) });
}

/** Opens a wallet that was made earlier, here or on another device. `inUse` says which of the keys has a wallet. */
export async function openPasskey(inUse: (keys: PublicPoint[]) => Promise<PublicPoint[]>): Promise<Passkey | Unclear> {
  const answer = await ask(random(32));
  const keys = possibleKeys(answer), found = await inUse(keys);
  const rest = { id: answer.id, synced: canSync(answer.authData) };
  return found.length === 1 ? keepPasskey({ ...found[0], ...rest }) : { ...rest, keys };
}

export async function confirmPasskey({ id, synced, keys }: Unclear): Promise<Passkey> {
  const key = commonKey(keys, possibleKeys(await ask(random(32), id)));
  if (!key) throw new Error("That was a different passkey. Try again.");
  return keepPasskey({ ...key, id, synced });
}
