// Names for wallet addresses. They stay in this browser. Nothing here touches the browser directly, so the tests can
// run it.
import { getAddress } from "ethers";

export interface Person { name: string; address: string }

/** A function, because a browser that blocks storage throws as soon as it is touched. */
type Store = () => Pick<Storage, "getItem" | "setItem">;

export const NAME_LENGTH = 24;
const KEEP = 100;
const slot = (deployment: string, owner: string) => `meridian-people:${deployment}:${owner}`;

const isPerson = (p: Partial<Person> | null): p is Person => {
  if (typeof p !== "object" || p === null || typeof p.name !== "string" || !p.name.trim() || typeof p.address !== "string") return false;
  try {
    return getAddress(p.address) === p.address;
  } catch {
    return false;
  }
};

export function savedPeople(store: Store, deployment: string, owner: string): Person[] {
  try {
    const list: unknown = JSON.parse(store().getItem(slot(deployment, owner)) ?? "[]");
    return Array.isArray(list) ? list.filter(isPerson) : [];
  } catch {
    return [];
  }
}

/** Reads the list again before it changes it, because another tab may have changed it too. Throws if it cannot save. */
export function updatePeople(store: Store, deployment: string, owner: string, change: (list: Person[]) => Person[]): void {
  store().setItem(slot(deployment, owner), JSON.stringify(change(savedPeople(store, deployment, owner)).slice(0, KEEP)));
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Adds someone, or gives a saved address a new name. Two people cannot share a name, or the wrong one could get paid. */
export function withPerson(list: Person[], { name, address }: Person): Person[] {
  const clean = name.trim().replace(/\s+/g, " ").slice(0, NAME_LENGTH).trim();
  if (!clean) throw new Error("Enter a name.");
  if (list.some((p) => same(p.name, clean) && !same(p.address, address))) throw new Error(`You already have someone called ${clean}.`);
  const others = list.filter((p) => !same(p.address, address));
  if (others.length >= KEEP) throw new Error(`You can save up to ${KEEP} people.`);
  return [...others, { name: clean, address: getAddress(address) }].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * True when two different addresses look the same once shortened. Thieves make such addresses and send a tiny payment
 * from them, hoping that they get copied later.
 */
export function alike(a: string, b: string): boolean {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  return x !== y && x.slice(2, 6) === y.slice(2, 6) && x.slice(-4) === y.slice(-4);
}

/** Who this address imitates, in words for the person, or null when it imitates nobody. */
export function imitates(address: string, own: string, people: Person[], paid: string[]): string | null {
  if (alike(address, own)) return "your own address";
  if (people.some((p) => same(p.address, address))) return null;
  const person = people.find((p) => alike(p.address, address));
  if (person) return `${person.name}'s address`;
  if (paid.some((p) => same(p, address))) return null;
  return paid.some((p) => alike(p, address)) ? "an address you paid before" : null;
}
