import { expect, it } from 'vitest'
import { groupChannels } from '../src/inspect/app/channel-groups.ts'

it('puts standalone channels first and groups the rest by first segment and remaining parent path', () => {
  const paths = ['engineering/sdk/releases', 'test', 'engineering/ops/k8s/base', 'chat/test',
    'engineering/ops/gitops/apps', 'channels', 'engineering/backend/alerts', 'channels/notes',
    'engineering/general', 'engineering/backend/api']
  const { topLevel, groups } = groupChannels(paths.map((path) => ({ path })))
  expect(topLevel.map((channel) => channel.path)).toEqual(['channels', 'test'])
  expect([...groups.keys()]).toEqual(['channels', 'chat', 'engineering'])
  expect(groups.get('channels')).toEqual(new Map([['', [{ path: 'channels/notes' }]]]))
  expect(groups.get('chat')).toEqual(new Map([['', [{ path: 'chat/test' }]]]))
  expect(groups.get('engineering')).toEqual(new Map([
    ['', [{ path: 'engineering/general' }]],
    ['backend', [{ path: 'engineering/backend/alerts' }, { path: 'engineering/backend/api' }]],
    ['ops/gitops', [{ path: 'engineering/ops/gitops/apps' }]],
    ['ops/k8s', [{ path: 'engineering/ops/k8s/base' }]],
    ['sdk', [{ path: 'engineering/sdk/releases' }]],
  ]))
})
