// The only shared mutable in-memory state of the bot (spec 27.4). One zustand
// atom. The event loop writes bindings and views; /verbosity writes verbosity,
// /toggle-coordinator writes coordinator.
// State private to one module (held events, wizard picks, upload waits) stays
// in that module's closure.

import { createStore } from 'zustand/vanilla'

import type { Verbosity } from './db.ts'
import type { ThreadView } from './thread-reducer.ts'

export type State = {
  // threadId -> root session, from thread_sessions (SQLite) and new bindings.
  roots: Readonly<Record<string, string>>
  // sessionId (roots, btws and their subagent children) -> threadId, for routing.
  sessionThreads: Readonly<Record<string, string>>
  // btw sessionId -> the thread (or coordinator channel) it answers in, from btw_sessions (SQLite).
  // Kept when the thread is unbound, so a rebound thread still routes its btws.
  btws: Readonly<Record<string, string>>
  // threadId -> view, created at bind or when a thread of an earlier run gets its first event.
  threads: Readonly<Record<string, ThreadView>>
  // channelId -> verbosity, from channel_verbosity (SQLite). Missing: the default.
  verbosity: Readonly<Record<string, Verbosity>>
  // channelId -> coordinator mode, from channel_coordinator (SQLite). Missing: bot.coordinatorDefault.
  coordinator: Readonly<Record<string, boolean>>
}

export function createBotStore() {
  return createStore<State>(() => ({ roots: {}, sessionThreads: {}, btws: {}, threads: {}, verbosity: {}, coordinator: {} }))
}

export type BotStore = ReturnType<typeof createBotStore>
