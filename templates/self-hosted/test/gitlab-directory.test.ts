import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { collectDirectory, updateSecret } from '../bin/gitlab-directory.ts'

const SOURCE = 'https://gitlab.example.com/api/v4'

function human(id: number, email = 'Ada@Example.com') {
  return { id, username: `user-${id}`, email, state: 'active', bot: false, confirmed_at: '2025-12-26T09:59:00.000Z', identities: [{ provider: 'google_oauth2', extern_uid: String(id + 10) }] }
}

test('checks every keyset page and publishes only confirmed allowlisted human accounts', async () => {
  let pages = 0
  const snapshot = await collectDirectory({
    apiUrl: SOURCE + '/', domains: ['example.com'], token: 'reader',
    fetch: async (input, init) => {
      const url = new URL(String(input))
      assert.equal(init?.redirect, 'error')
      assert.equal(new Headers(init.headers).get('private-token'), 'reader')
      assert.equal(url.searchParams.get('humans'), 'true')
      if (++pages === 1) {
        url.searchParams.set('id_after', '2')
        return Response.json([human(1), { ...human(2), confirmed_at: null }], { headers: { link: `<${url}>; rel="next"` } })
      }
      assert.equal(url.searchParams.get('id_after'), '2')
      return Response.json([human(3, 'visitor@another.example'), { ...human(4), bot: true }, human(5)])
    },
  })
  assert.equal(pages, 2)
  assert.equal(snapshot.version, 2)
  assert.equal(snapshot.source, SOURCE)
  assert.deepEqual(snapshot.users, [
    { id: 1, username: 'user-1', email: 'ada@example.com', googleSubject: '11' },
    { id: 5, username: 'user-5', email: 'ada@example.com', googleSubject: '15' },
  ])

  const calls: RequestInit[] = []
  await updateSecret(snapshot, new URL('https://kubernetes.default.svc/secret'), async (_input, init) => {
    calls.push(init!)
    return init?.method === 'PATCH'
      ? new Response(null, { status: 200 })
      : Response.json({ metadata: { resourceVersion: '115' }, data: { 'directory.json': Buffer.from('malformed').toString('base64') } })
  }, 'writer')
  assert.equal(calls[1]?.method, 'PATCH')
  const patch = JSON.parse(String(calls[1]?.body))
  assert.equal(patch.metadata.resourceVersion, '115')
  assert.deepEqual(JSON.parse(Buffer.from(patch.data['directory.json'], 'base64').toString()), snapshot)
})

test('rejects a partial private snapshot or a redirected keyset', async () => {
  for (const later of [
    () => Response.json([{ ...human(2), email: undefined, public_email: 'ada@example.com' }]),
    () => Response.json([human(2)], { headers: { link: '<https://other.example/api/v4/users>; rel="next"' } }),
    () => Response.json([human(2)], { headers: { 'x-next-page': '3' } }),
    () => Response.json([human(1)]),
    () => Response.json([{ ...human(2), identities: undefined }]),
  ]) {
    let pages = 0
    await assert.rejects(collectDirectory({
      apiUrl: SOURCE + '/', domains: ['example.com'], token: 'reader',
      fetch: async (input) => {
        const next = new URL(String(input))
        next.searchParams.set('id_after', '1')
        return ++pages === 1 ? Response.json([human(1)], { headers: { link: `<${next}>; rel="next"` } }) : later()
      },
    }))
    assert.equal(pages, 2)
  }
})

test('checks the numeric cursor when a full page lacks pagination headers', async () => {
  const first = Array.from({ length: 100 }, (_, at) => human(at + 1))
  for (const finish of [[], [human(101)]]) {
    const seen: (string | null)[] = []
    const exporting = collectDirectory({
      apiUrl: SOURCE, domains: ['example.com'], token: 'reader',
      fetch: async (input) => {
        seen.push(new URL(String(input)).searchParams.get('id_after'))
        return Response.json(seen.length === 1 ? first : finish)
      },
    })
    if (finish.length) await assert.rejects(exporting, /could not confirm/)
    else assert.equal((await exporting).users.length, 100)
    assert.deepEqual(seen, [null, '100'])
  }
})

test('a token file containing a newline produces a fixed diagnostic', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'board-directory-token-'))
  try {
    const file = join(dir, 'token')
    await writeFile(file, 'test-value-first\ntest-value-second')
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('../bin/gitlab-directory.ts', import.meta.url))], {
      encoding: 'utf8',
      env: {
        GITLAB_API_URL: SOURCE, GITLAB_DIRECTORY_ALLOWED_DOMAINS: 'example.com',
        GITLAB_DIRECTORY_TOKEN_FILE: file, GITLAB_DIRECTORY_SECRET_NAME: 'release-gitlab-directory',
      },
    })
    assert.equal(result.status, 1)
    assert.equal(result.stderr.trim(), 'Invalid GitLab directory exporter credentials')
    assert.equal(result.stdout, '')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
