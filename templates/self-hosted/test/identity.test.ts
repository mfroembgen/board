import assert from 'node:assert/strict'
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { DIRECTORY_MAX_AGE, type DirectoryUser } from '../src/directory.ts'
import { createIdentityDb, resetGitLabDirectory } from '../src/identity.ts'

const ADA = 'authkit:user:user_ada'
const GITLAB = 'gitlab:user:7'
const GOOGLE = 'gchat:user:users/8'
const SOURCE = 'https://gitlab.example.com/api/v4'
const email = 'ada@example.com'
const user = { id: 7, username: 'older-ada', email, googleSubject: '8' }

test('requires a Google subject proof and drops GitLab projection after the snapshot expires', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'board-identities-'))
  const directoryFile = join(dir, 'directory.json')
  let now = Date.now() - 1000
  const publish = async (users: DirectoryUser[], source = SOURCE, generatedAt = new Date(now).toISOString()) => {
    const staged = directoryFile + '.next'
    await writeFile(staged, JSON.stringify({ version: 2, source, generatedAt, users }))
    await rename(staged, directoryFile)
    now++
  }
  const open = (gitlabApiUrl = SOURCE + '/') =>
    createIdentityDb({ dir, domain: 'example.com', directoryFile, gitlabApiUrl, clock: () => now })
  let db = open()
  try {
    await db.authkit(ADA, email, 'ada')
    assert.equal(db.googleLinked(ADA), false)
    await publish([user])
    assert.equal((await db.snapshot()).person(GITLAB), undefined)
    assert.equal(db.linkGoogle(ADA, '8', email), true)
    let snapshot = await db.snapshot()
    assert.equal(snapshot.person(GITLAB)?.actor.id, ADA)
    assert.equal(snapshot.person(GOOGLE)?.actor.id, ADA)
    now += DIRECTORY_MAX_AGE + 1
    snapshot = await db.snapshot()
    assert.equal(snapshot.person(GITLAB), undefined)
    assert.equal(snapshot.person(GOOGLE)?.actor.id, ADA)

    await publish([user], SOURCE, new Date(now - DIRECTORY_MAX_AGE - 1).toISOString())
    assert.equal((await db.snapshot()).person(GITLAB), undefined)
    await publish([])
    assert.equal((await db.snapshot()).person(GITLAB), undefined)
    await publish([user])
    assert.equal((await db.snapshot()).person(GITLAB), undefined)
  } finally {
    db.close()
    await rm(dir, { recursive: true, force: true })
  }
})

for (const change of ['snapshot', 'configuration'] as const) {
  test(`latches a GitLab ${change} change across restarts until the pinned instance is reset`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'board-instance-pin-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const directoryFile = join(dir, 'directory.json')
    const other = 'https://another.example.com/api/v4'
    const prior = new DatabaseSync(join(dir, 'identity.db'))
    prior.exec('CREATE TABLE gitlab_directory_v2 (source TEXT PRIMARY KEY, generated INTEGER) STRICT')
    prior.prepare('INSERT INTO gitlab_directory_v2 (source) VALUES (?)').run(SOURCE)
    prior.close()
    let clock = Date.now()
    const publish = async (source: string, username = user.username) => {
      const staged = directoryFile + '.next'
      await writeFile(staged, JSON.stringify({
        version: 2, source, generatedAt: new Date(clock++).toISOString(), users: [{ ...user, username }],
      }))
      await rename(staged, directoryFile)
    }
    const open = (gitlabApiUrl = SOURCE + '/', file: string | null = directoryFile) =>
      createIdentityDb({ dir, domain: 'example.com', directoryFile: file ?? undefined, gitlabApiUrl, clock: () => clock })
    let db = open()
    try {
      await publish(SOURCE)
      await db.authkit(ADA, email, 'ada')
      assert.equal(db.linkGoogle(ADA, '8', email), true)
      assert.equal((await db.snapshot()).person(GITLAB)?.actor.id, ADA)
      const renamed = 'current-ada'
      await publish(SOURCE, renamed)
      const linked = (await db.snapshot()).person(GITLAB)
      assert.deepEqual(linked?.accounts.find(({ id }) => id === GITLAB), { id: GITLAB, handle: renamed })
      if (change === 'snapshot') {
        await publish(other)
        assert.equal((await db.snapshot()).person(GITLAB), undefined)
        assert.match(await db.metrics(), /board_gitlab_directory_rejected_total 1/)
      } else {
        db.close()
        db = open(other, null)
      }
      assert.equal((await db.snapshot()).person(GITLAB), undefined)
      assert.match(await db.metrics(), /board_gitlab_directory_disabled 1/)
      await publish(SOURCE)
      assert.equal((await db.snapshot()).person(GITLAB), undefined)
      db.close()
      db = open()
      assert.equal((await db.snapshot()).person(GITLAB), undefined)
      assert.equal((await db.snapshot()).person(GOOGLE)?.actor.id, ADA)
      assert.throws(() => resetGitLabDirectory(dir, other), /No disabled GitLab directory/)
      db.close()
      resetGitLabDirectory(dir, SOURCE + '/')
      db = open()
      assert.equal((await db.snapshot()).person(GITLAB)?.actor.id, ADA)
      assert.match(await db.metrics(), /board_gitlab_directory_disabled 0/)
    } finally {
      db.close()
    }
  })
}

test('leaves a recycled address unbound and quarantines inconsistent claims for the same subject', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'board-subjects-'))
  const directoryFile = join(dir, 'directory.json')
  const db = createIdentityDb({ dir, domain: 'example.com', directoryFile, gitlabApiUrl: SOURCE })
  const publish = (users: DirectoryUser[]) =>
    writeFile(directoryFile, JSON.stringify({ version: 2, source: SOURCE, generatedAt: new Date().toISOString(), users }))
  try {
    await publish([user, { id: 9, username: 'other', email: 'other@example.com', googleSubject: '9' }])
    await db.authkit(ADA, email, 'ada')
    assert.equal(db.linkGoogle(ADA, '9', email), true)
    const snapshot = await db.snapshot()
    assert.equal(snapshot.person(GITLAB), undefined)
    assert.equal(snapshot.person('gitlab:user:9'), undefined)
    assert.equal(snapshot.person('gchat:user:users/9')?.actor.id, ADA)
    assert.match(await db.metrics(), /board_identity_bindings_total\{status="pending"\} 3/)
    assert.match(await db.metrics(), /board_identity_bindings_total\{status="quarantined"\} 1/)
    assert.doesNotMatch(await db.metrics(), /ada|example\.com|older-ada/)
  } finally {
    db.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('a recycled AuthKit principal needs the original Google subject after proof expires', async () => {
  let now = Date.now()
  const db = createIdentityDb({ dir: null, domain: 'example.com', clock: () => now })
  try {
    await db.authkit(ADA, email, 'ada')
    assert.equal(db.linkGoogle(ADA, '8', email), true)
    now += 31 * 24 * 60 * 60 * 1000
    await db.authkit(ADA, email, 'ada')
    assert.equal(db.googleLinked(ADA), false)
    assert.equal((await db.snapshot()).person(GOOGLE), undefined)
    assert.equal(db.linkGoogle(ADA, '8', email), true)
    assert.equal((await db.snapshot()).person(GOOGLE)?.actor.id, ADA)
    now += 31 * 24 * 60 * 60 * 1000
    await db.authkit(ADA, email, 'ada')
    assert.equal(db.linkGoogle(ADA, '9', email), false)
    assert.equal(db.googleLinked(ADA), false)
    assert.equal((await db.snapshot()).person(GOOGLE), undefined)
    assert.equal(db.linkGoogle(ADA, '8', email), true)
    assert.equal(db.googleLinked(ADA), true)
    assert.equal(db.linkGoogle(ADA, '8', 'other@example.com'), false)
    assert.equal(db.googleLinked(ADA), false)
    assert.match(await db.metrics(), /board_identity_bindings_total\{status="quarantined"\} 1/)
  } finally {
    db.close()
  }
})


test('counts and removes a still-valid binding when the same email proves a different Google subject', async () => {
  const db = createIdentityDb({ dir: null, domain: 'example.com' })
  try {
    await db.authkit(ADA, email, 'ada')
    assert.equal(db.linkGoogle(ADA, '8', email), true)
    assert.equal(db.linkGoogle(ADA, '9', 'other@example.com'), false)
    assert.equal((await db.snapshot()).person(GOOGLE)?.actor.id, ADA)
    assert.equal(db.linkGoogle(ADA, '9', email), false)
    assert.equal((await db.snapshot()).person(GOOGLE), undefined)
    assert.match(await db.metrics(), /board_identity_bindings_total\{status="quarantined"\} 1/)
  } finally {
    db.close()
  }
})
