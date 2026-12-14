// Every text input shape and the Route it becomes (spec 9.4).

import { expect, test } from 'vitest'

import { parseTextMessage } from './routes.ts'

test('suffixes, shell and commands', () => {
  const inputs = [
    'fix the test',
    'fix the test. queue',
    'fix the test\nqueue',
    'fix the test. q',
    'fix the test! Q',
    'fix the test\nq',
    'fix the test. Q.',
    'read the faq',
    'tell me about Iraq',
    'queue',
    'q',
    'what is this? btw',
    'what is this\nbtw',
    'what is this. btw queue',
    'what is this. btw q',
    'btw fix this',
    'hello btw',
    'add a logout test. fork',
    'add a logout test\nFork.',
    'fork this repo',
    '!pnpm test',
    '!',
    '/review the auth module',
    '/review. queue',
    '/review. Q',
    '   ',
  ]
  expect(Object.fromEntries(inputs.map((content) => [content, parseTextMessage({ content })]))).toMatchInlineSnapshot(`
    {
      "   ": null,
      "!": null,
      "!pnpm test": {
        "command": "pnpm test",
        "kind": "shell",
      },
      "/review the auth module": {
        "arguments": "the auth module",
        "kind": "command",
        "name": "review",
        "queue": false,
      },
      "/review. Q": {
        "arguments": "",
        "kind": "command",
        "name": "review",
        "queue": true,
      },
      "/review. queue": {
        "arguments": "",
        "kind": "command",
        "name": "review",
        "queue": true,
      },
      "add a logout test
    Fork.": {
        "kind": "fork",
        "text": "add a logout test",
      },
      "add a logout test. fork": {
        "kind": "fork",
        "text": "add a logout test",
      },
      "btw fix this": {
        "kind": "steer",
        "text": "btw fix this",
      },
      "fix the test": {
        "kind": "steer",
        "text": "fix the test",
      },
      "fix the test
    q": {
        "kind": "queue",
        "text": "fix the test",
      },
      "fix the test
    queue": {
        "kind": "queue",
        "text": "fix the test",
      },
      "fix the test! Q": {
        "kind": "queue",
        "text": "fix the test",
      },
      "fix the test. Q.": {
        "kind": "queue",
        "text": "fix the test",
      },
      "fix the test. q": {
        "kind": "queue",
        "text": "fix the test",
      },
      "fix the test. queue": {
        "kind": "queue",
        "text": "fix the test",
      },
      "fork this repo": {
        "kind": "steer",
        "text": "fork this repo",
      },
      "hello btw": {
        "kind": "steer",
        "text": "hello btw",
      },
      "q": null,
      "queue": null,
      "read the faq": {
        "kind": "steer",
        "text": "read the faq",
      },
      "tell me about Iraq": {
        "kind": "steer",
        "text": "tell me about Iraq",
      },
      "what is this
    btw": {
        "kind": "btw",
        "text": "what is this",
      },
      "what is this. btw q": {
        "kind": "btw",
        "text": "what is this",
      },
      "what is this. btw queue": {
        "kind": "btw",
        "text": "what is this",
      },
      "what is this? btw": {
        "kind": "btw",
        "text": "what is this",
      },
    }
  `)
})
