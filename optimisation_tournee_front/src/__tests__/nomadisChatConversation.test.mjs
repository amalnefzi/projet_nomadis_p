import test from 'node:test'
import assert from 'node:assert/strict'
import { prepareChatTurn } from '../nomadisChatConversation.js'

test('editing an older question replaces its answer and all later turns', () => {
  const original = [
    { role: 'user', content: 'first' }, { role: 'assistant', content: 'first reply', sources: ['guide'] },
    { role: 'user', content: 'old question' }, { role: 'assistant', content: 'old reply' },
    { role: 'user', content: 'later' }, { role: 'assistant', content: 'later reply' }
  ]
  const turn = prepareChatTurn(original, 'corrected question', 2)
  assert.deepEqual(turn.history.map(message => message.content), ['first', 'first reply', 'corrected question'])
  assert.deepEqual(turn.requestMessages, [
    { role: 'user', content: 'first' }, { role: 'assistant', content: 'first reply' },
    { role: 'user', content: 'corrected question' }
  ])
  assert.equal(original.length, 6)
})

test('retrying a stopped pending question does not duplicate it', () => {
  const turn = prepareChatTurn([{ role: 'user', content: 'pending question' }], 'new question', 0)
  assert.deepEqual(turn.requestMessages, [{ role: 'user', content: 'new question' }])
  assert.equal(turn.history.length, 1)
})
