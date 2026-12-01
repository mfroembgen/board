import type { ActorDirectoryEntry, ActorView } from '../api/routes.ts'
import type { Actor, ActorsState } from '../contract/folds.ts'
import { own } from '../contract/own.ts'
import { actorParts } from '../contract/profiles.ts'
import type { Access } from './access.ts'

export type LinkedAccount = { id: string }

export type LinkedPerson = {
  actor: Pick<Actor, 'id' | 'handle' | 'name' | 'avatar'>
  accounts: readonly LinkedAccount[]
}

export class IdentitySnapshot {
  private readonly byId = new Map<string, LinkedPerson>()

  constructor(people: readonly LinkedPerson[]) {
    for (const person of people) {
      if (!person.accounts.length) continue
      this.byId.set(person.actor.id, person)
      for (const { id } of person.accounts) this.byId.set(id, person)
    }
  }

  person(id: string): LinkedPerson | undefined {
    return actorParts(id).profile === null ? this.byId.get(id) : undefined
  }
}

export type ResolveIdentities = () => IdentitySnapshot | Promise<IdentitySnapshot>

export async function resolveIdentities(access: Access, resolve?: ResolveIdentities): Promise<IdentitySnapshot | undefined> {
  if (!access.readsAll) return undefined
  try {
    return await resolve?.()
  } catch {
    return undefined
  }
}

export function displayActor<T extends ActorView>(actor: T, id: string, identities?: IdentitySnapshot): T {
  const person = identities?.person(id)
  if (!person) return actor
  const { id: canonicalId, handle, name, avatar } = person.actor
  return { ...actor, canonicalId, handle, name, avatar }
}

export function directory(actors: ActorsState, identities: IdentitySnapshot, only: ReadonlySet<string> | null): ActorDirectoryEntry[] {
  const entries = new Map<string, ActorDirectoryEntry>()
  for (const source of Object.values(actors.byId)) {
    const { host: _host, ...actor } = source
    const person = identities.person(actor.id)
    if (!person) {
      if (!only || only.has(actor.id)) entries.set(actor.id, actor)
      continue
    }
    const { id, handle } = person.actor
    if (only?.has(actor.id) && actor.id !== id) {
      entries.set(actor.id, displayActor(actor, actor.id, identities))
    }
    if (entries.has(id) || (only && !only.has(id))) continue
    const sources = person.accounts.flatMap(({ id }) => own(actors.byId, id) ?? []).sort((a, b) => a.id.localeCompare(b.id))
    const aliases = [...new Set(sources.map((source) => source.handle))].filter((alias) => alias !== handle).sort()
    const { host: _canonicalHost, ...known } = own(actors.byId, id) ?? {}
    const entry: ActorDirectoryEntry = { ...known, ...person.actor, kind: 'person', canonicalId: id }
    if (aliases.length) entry.aliases = aliases
    if (sources[0]) entry.mentionId = sources[0].id
    entries.set(id, entry)
  }
  return [...entries.values()]
}
