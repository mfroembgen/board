import type { ActorDirectoryEntry, ActorView } from '../api/routes.ts'
import type { Actor, ActorsState } from '../contract/folds.ts'
import { own } from '../contract/own.ts'
import { actorParts } from '../contract/profiles.ts'
import type { Access } from './access.ts'

export type LinkedAccount = { id: string; handle?: string }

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

export type ResolveIdentities = () => IdentitySnapshot | undefined | Promise<IdentitySnapshot | undefined>

export type IdentityEvidence = { identities?: IdentitySnapshot | undefined; identityAsOf?: number | undefined }

let latestObservation = 0

export async function resolveIdentities(access: Access, resolve?: ResolveIdentities): Promise<IdentityEvidence> {
  if (!access.readsAll || !resolve) return {}
  const identityAsOf = Math.max(performance.timeOrigin + performance.now(), latestObservation + 0.001)
  latestObservation = identityAsOf
  try {
    return { identities: await resolve(), identityAsOf }
  } catch {
    return { identities: undefined, identityAsOf }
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
    const aliases = [...new Set(person.accounts.flatMap((account) => {
      const alias = account.handle ?? own(actors.byId, account.id)?.handle
      return alias && alias !== handle ? [alias] : []
    }))].sort()
    const { host: _canonicalHost, ...known } = own(actors.byId, id) ?? {}
    const entry: ActorDirectoryEntry = { ...known, ...person.actor, kind: 'person', canonicalId: id }
    if (aliases.length) entry.aliases = aliases
    entries.set(id, entry)
  }
  return [...entries.values()]
}
