import type { ActorDirectoryEntry, ActorView } from '../api/routes.ts'
import type { ExternalAuthor } from '../contract/external.ts'
import type { Actor, ActorsState } from '../contract/folds.ts'
import { actorParts } from '../contract/profiles.ts'

export type LinkedAccount = {
  id: string
  key: string
  author: ExternalAuthor
  routable: boolean
}

export type LinkedPerson = {
  actor: Pick<Actor, 'id' | 'handle' | 'name' | 'avatar'>
  accounts: readonly LinkedAccount[]
}

export class IdentitySnapshot {
  private readonly byId = new Map<string, LinkedPerson>()
  private readonly byPerson = new Map<string, LinkedPerson>()

  constructor(people: readonly LinkedPerson[]) {
    for (const person of people) {
      this.byPerson.set(person.actor.id, person)
      this.byId.set(person.actor.id, person)
      for (const account of person.accounts) this.byId.set(account.id, person)
    }
  }

  person(id: string): LinkedPerson | undefined {
    return actorParts(id).profile === null ? this.byId.get(id) : undefined
  }

  people(): Iterable<LinkedPerson> {
    return this.byPerson.values()
  }
}

export type ResolveIdentities = () => IdentitySnapshot | Promise<IdentitySnapshot>

export function displayActor<T extends ActorView>(actor: T, id: string, identities?: IdentitySnapshot): T {
  const person = identities?.person(id)
  if (!person) return actor
  const { id: canonicalId, handle, name, avatar } = person.actor
  return { ...actor, canonicalId, handle, name, avatar }
}

export const visiblePerson = (person: LinkedPerson, allowed: (id: string) => boolean): boolean =>
  allowed(person.actor.id) || person.accounts.some(({ id }) => allowed(id))

export function directory(
  actors: ActorsState,
  identities: IdentitySnapshot,
  visible: ReadonlySet<string> | null,
  only: ReadonlySet<string> | null,
): ActorDirectoryEntry[] {
  const allowed = (id: string) => visible === null || visible.has(id)
  const entries = new Map<string, ActorDirectoryEntry>()
  const aliases = new Map<string, Set<string>>()
  for (const source of Object.values(actors.byId)) {
    if (!allowed(source.id) || (only && !only.has(source.id))) continue
    const { host: _host, ...actor } = source
    const shown = displayActor(actor, actor.id, identities)
    const canonical = identities.person(actor.id)
    if (only || !canonical) {
      entries.set(actor.id, shown)
      continue
    }
    if (!entries.has(canonical.actor.id)) entries.set(canonical.actor.id, { ...canonical.actor, kind: 'person', canonicalId: canonical.actor.id })
    if (source.handle !== shown.handle) {
      if (!aliases.has(canonical.actor.id)) aliases.set(canonical.actor.id, new Set())
      aliases.get(canonical.actor.id)!.add(source.handle)
    }
  }
  for (const person of identities.people()) {
    const { actor } = person
    if (!visiblePerson(person, allowed) || (only && !only.has(actor.id))) continue
    const { host: _host, ...known } = Object.hasOwn(actors.byId, actor.id) ? actors.byId[actor.id]! : {}
    entries.set(actor.id, { ...known, ...actor, kind: 'person', canonicalId: actor.id })
  }
  return [...entries.values()].map((entry) => {
    const handles = aliases.get(entry.id)
    return handles ? { ...entry, aliases: [...handles].sort() } : entry
  })
}
