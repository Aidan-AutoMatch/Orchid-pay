"use client";
// The people someone pays, by name. Other wallets show codes such as 0x12…, which nobody can tell apart.
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { getAddress } from "ethers";
import { short } from "@/lib/format";
import { NAME_LENGTH, imitates, savedPeople, updatePeople, withPerson, type Person } from "@/lib/people";
import { readCode } from "@/lib/requests";
import { ScanButton } from "./scan";
import { Button, Field, Problem, Sheet } from "./ui";
import { messageOf, useWallet } from "./wallet";

const CHANGED = "meridian-people";
const storage = () => window.localStorage;

export function usePeople() {
  const { config, address, live } = useWallet();
  const [people, setPeople] = useState<Person[]>([]);
  const deployment = config?.deployedAt ?? "";
  useEffect(() => {
    const read = () => setPeople(deployment && address ? savedPeople(storage, deployment, address) : []);
    read();
    window.addEventListener(CHANGED, read);
    window.addEventListener("storage", read); // another tab
    return () => {
      window.removeEventListener(CHANGED, read);
      window.removeEventListener("storage", read);
    };
  }, [deployment, address]);
  const activity = live?.activity;
  return useMemo(() => {
    const paid = [...new Set((activity ?? []).filter((a) => a.who && a.amount < 0n).map((a) => a.who!))];
    const change = (next: (list: Person[]) => Person[]) => {
      updatePeople(storage, deployment, address, next);
      window.dispatchEvent(new Event(CHANGED));
    };
    const nameOf = (who: string) => people.find((p) => p.address === who)?.name;
    return {
      people, nameOf,
      /** The name, or the short address of someone without one. */
      call: (who: string) => nameOf(who) ?? short(who),
      /** Whether this wallet has paid the address before. */
      known: (who: string) => paid.includes(who),
      imitates: (who: string) => imitates(who, address, people, paid),
      save: (person: Person) => change((list) => withPerson(list, person)),
      remove: (who: string) => change((list) => list.filter((p) => p.address !== who)),
    };
  }, [people, activity, deployment, address]);
}

/** Reads an address or a wallet link that someone typed or pasted. */
export function useReadAddress() {
  const { contracts } = useWallet();
  return (text: string): string | null => {
    const code = contracts && readCode(text, window.location.origin, String(contracts.token.target));
    return code && "address" in code ? code.address : null;
  };
}

export const trick = (whose: string) =>
  `Stop. This looks like ${whose}, but it is a different one. Thieves use this trick. Ask the person for their code again.`;

export function Face({ name, className = "" }: { name: string; className?: string }) {
  return (
    <span aria-hidden className={`flex size-13 shrink-0 items-center justify-center rounded-full bg-blue text-xl font-semibold text-white ${className}`}>
      {[...name][0]?.toUpperCase()}
    </span>
  );
}

/** Adds someone, or names an address that is already on screen. */
export function PersonSheet({ known = "", onClose }: { known?: string; onClose(): void }) {
  const { address: own, contracts } = useWallet();
  const { save, imitates: copies, nameOf } = usePeople();
  const read = useReadAddress();
  const [name, setName] = useState(() => (known && nameOf(known)) ?? "");
  const [text, setText] = useState(known);
  const [error, setError] = useState<{ name?: string; address?: string }>({});
  function submit(event: FormEvent) {
    event.preventDefault();
    const address = known || read(text), whose = address && copies(address);
    if (!address) return setError({ address: "Paste their whole code or link, or scan it." });
    if (address === own) return setError({ address: "That is your own wallet." });
    if (address === contracts?.token.target) return setError({ address: "That is not a person's wallet." });
    if (whose) return setError({ address: trick(whose) });
    try {
      save({ name, address: getAddress(address) });
      onClose();
    } catch (e) {
      setError({ name: messageOf(e) });
    }
  }
  return (
    <Sheet title={known ? "Give this person a name" : "Add a person"} onClose={onClose}>
      <form onSubmit={submit} noValidate className="mt-4 space-y-4">
        <Field id="person-name" label="Name" placeholder="Dad" maxLength={NAME_LENGTH} value={name} error={error.name}
          hint="Only this phone sees the name." onChange={(e) => setName(e.target.value)} />
        {known ? <p className="text-sm break-all text-soft">{known}{error.address && <Problem>{error.address}</Problem>}</p> : (
          <>
            <ScanButton label="Scan their code" onAddress={(found) => { setText(found); setError({}); }} />
            <Field id="person-address" label="Or paste their code" placeholder="0x…" value={text} error={error.address}
              hint="They find it under Get paid." onChange={(e) => setText(e.target.value)} />
          </>
        )}
        <div className="grid grid-cols-2 gap-3">
          <Button kind="quiet" onClick={onClose}>Close</Button>
          <Button type="submit">Save</Button>
        </div>
      </form>
    </Sheet>
  );
}

/** The faces on the home screen. One tap starts a payment. */
export function PeopleRow({ onPick, onAll }: { onPick(address: string): void; onAll(): void }) {
  const { people } = usePeople();
  if (!people.length) return null;
  return (
    <section className="mt-8">
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-semibold">Send to</h2>
        <button type="button" onClick={onAll} className="press -mr-1 min-h-11 px-1 font-semibold text-blue-text">All people</button>
      </div>
      <ul className="mt-1 grid grid-cols-4 gap-2">
        {people.slice(0, 4).map((person) => (
          <li key={person.address}>
            <button type="button" onClick={() => onPick(person.address)} aria-label={`Send to ${person.name}`}
              className="press flex w-full flex-col items-center gap-1.5 rounded-xl py-2">
              <Face name={person.name} />
              <span className="w-full truncate text-center text-sm font-medium">{person.name}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function PeopleScreen({ onPick }: { onPick(address: string): void }) {
  const { people, remove } = usePeople();
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<Person | null>(null);
  const [removing, setRemoving] = useState<Person | null>(null);
  return (
    <>
      {people.length === 0 && <p className="text-soft">Add the people you pay. Then you tap their name instead of copying a long code.</p>}
      <ul className="divide-y divide-line">
        {people.map((person) => (
          <li key={person.address} className="py-4">
            <div className="flex items-center gap-3">
              <Face name={person.name} />
              <div className="min-w-0 flex-1">
                <p className="truncate text-lg font-semibold">{person.name}</p>
                <p className="text-sm text-soft">{short(person.address)}</p>
              </div>
            </div>
            <div className="mt-3 grid grid-cols-3 gap-2">
              <Button className="px-2" onClick={() => onPick(person.address)}>Send</Button>
              <Button kind="quiet" className="px-2" onClick={() => setEditing(person)}>Rename</Button>
              <Button kind="quiet" className="px-2" onClick={() => setRemoving(person)}>Remove</Button>
            </div>
          </li>
        ))}
      </ul>
      <Button kind={people.length ? "quiet" : "main"} className="mt-5" onClick={() => setAdding(true)}>Add a person</Button>
      {adding && <PersonSheet onClose={() => setAdding(false)} />}
      {editing && <PersonSheet known={editing.address} onClose={() => setEditing(null)} />}
      {removing && (
        <Sheet title={`Remove ${removing.name}?`} onClose={() => setRemoving(null)}>
          <p className="mt-2 text-soft">This only removes the name from this phone. It does not change any payments.</p>
          <div className="mt-5 grid grid-cols-2 gap-3">
            <Button kind="quiet" onClick={() => setRemoving(null)}>Keep</Button>
            <Button onClick={() => { remove(removing.address); setRemoving(null); }}>Remove</Button>
          </div>
        </Sheet>
      )}
    </>
  );
}
