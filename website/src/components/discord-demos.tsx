/**
 * Self-playing Discord demos for the homepage, like short videos.
 *
 * A demo is a start scene plus a list of steps. Each step waits, then maps the
 * scene to the next one with a pure function. The player only advances an
 * index on a timer, so every frame is derived from the script:
 *
 *   scene0 ──step──▶ scene1 ──step──▶ ... ──▶ last scene ──hold──▶ scene0 (loop)
 *
 * Small helpers (type, send, stream, addThread, open, ...) expand into steps.
 * Playback runs only while the demo is on screen. With reduced motion the
 * last scene is shown without animation.
 */
'use client'

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  DiscordWindow,
  INLINE_TOKEN,
  type DiscordMessage,
  type DiscordScene,
  type DiscordUser,
  type SidebarThread,
} from './discord-ui.tsx'

type Scene = DiscordScene & { caption: string }
type Step = { wait: number; apply: (scene: Scene) => Scene }
type Demo = { scene: Scene; steps: Step[] }

const LOOP_HOLD_MS = 5000
const TYPE_MS = 32
const WORD_MS = 55

// --- the player ---

function useDemo(demo: Demo) {
  const ref = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(false)
  const [reduced, setReduced] = useState(false)
  const [frame, setFrame] = useState({ index: 0, scene: demo.scene })

  useEffect(() => {
    setReduced(window.matchMedia('(prefers-reduced-motion: reduce)').matches)
    const element = ref.current
    if (!element) return
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting), { threshold: 0.35 })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (!visible || reduced) return
    const wait = frame.index < demo.steps.length ? demo.steps[frame.index].wait : LOOP_HOLD_MS
    const id = window.setTimeout(
      () => {
        setFrame((current) => {
          if (current.index >= demo.steps.length) return { index: 0, scene: demo.scene }
          return { index: current.index + 1, scene: demo.steps[current.index].apply(current.scene) }
        })
      },
      wait,
    )
    return () => window.clearTimeout(id)
  }, [visible, reduced, frame, demo])

  const final = useMemo(() => (reduced ? demo.steps.reduce((scene, step) => step.apply(scene), demo.scene) : null), [reduced, demo])
  const restart = () => setFrame({ index: 0, scene: demo.scene })
  return { ref, scene: final ?? frame.scene, restart, animated: !final }
}

function DiscordDemo({ demo, height, fontSize, label }: { demo: Demo; height: string; fontSize: string; label: string }) {
  const { ref, scene, restart, animated } = useDemo(demo)
  return (
    <figure ref={ref} className='not-prose @container w-full' aria-label={label}>
      <DiscordWindow scene={scene} height={height} fontSize={fontSize} />
      <figcaption className='mt-3 flex items-center justify-between gap-3 text-[13px] leading-snug text-foreground/60'>
        <span key={scene.caption} className='kd-in min-w-0'>{scene.caption}</span>
        <button
          type='button'
          hidden={!animated}
          onClick={restart}
          aria-label='Replay demo'
          className='flex size-7 shrink-0 items-center justify-center rounded-full border border-foreground/15 text-foreground/70 transition-colors hover:bg-foreground/10 hover:text-foreground'
        >
          <ReplayIcon />
        </button>
      </figcaption>
    </figure>
  )
}

function ReplayIcon() {
  return (
    <svg width='13' height='13' viewBox='0 0 24 24' fill='none' stroke='currentColor' strokeWidth='2.4' strokeLinecap='round' strokeLinejoin='round' aria-hidden='true'>
      <path d='M3 12a9 9 0 1 0 3-6.7' />
      <path d='M3 3v6h6' />
    </svg>
  )
}

// --- script helpers: each returns steps ---

let nextId = 0
const uid = () => `m${nextId++}`

function script(scene: Partial<Scene> & Pick<Scene, 'channels' | 'active'>, ...parts: (Step | Step[])[]): Demo {
  return {
    scene: { sidebar: false, messages: {}, typing: [], draft: '', autocomplete: null, caption: '', ...scene },
    steps: parts.flat(),
  }
}

const step = (wait: number, apply: (scene: Scene) => Scene = (scene) => scene): Step => ({ wait, apply })

const caption = (text: string) => step(0, (scene) => ({ ...scene, caption: text }))

const typing = (...names: string[]) => step(0, (scene) => ({ ...scene, typing: names }))

function append({ scene, to, message }: { scene: Scene; to: string; message: DiscordMessage }): Scene {
  return { ...scene, messages: { ...scene.messages, [to]: [...(scene.messages[to] ?? []), message] } }
}

function mapMessages({ scene, id, fn }: { scene: Scene; id: string; fn: (message: DiscordMessage) => DiscordMessage }): Scene {
  const messages = Object.fromEntries(
    Object.entries(scene.messages).map(([key, list]) => [key, list.map((message) => (message.id === id ? fn(message) : message))]),
  )
  return { ...scene, messages }
}

function mapThread({ scene, id, fn }: { scene: Scene; id: string; fn: (thread: SidebarThread) => SidebarThread }): Scene {
  const channels = scene.channels.map((channel) => ({
    ...channel,
    threads: channel.threads?.map((thread) => (thread.id === id ? fn(thread) : thread)),
  }))
  return { ...scene, channels }
}

// Markdown tokens and mentions stay whole; plain text splits into words.
function chunks(text: string, by: 'word' | 'char'): string[] {
  return text.split(INLINE_TOKEN).flatMap((part, index) => {
    if (!part) return []
    if (index % 2 === 1) return [part]
    return by === 'char' ? [...part] : part.match(/\S+\s*|\s+/g) ?? []
  })
}

// Types into the composer, one character at a time.
function type(text: string, { speed = TYPE_MS }: { speed?: number } = {}): Step[] {
  return chunks(text, 'char').map((chunk) =>
    step(chunk.length > 1 ? speed * 4 : speed, (scene) => ({ ...scene, draft: scene.draft + chunk })),
  )
}

type NewMessage = Omit<DiscordMessage, 'id'> & { id?: string }

// Posts the composer draft as a message of the viewer.
function submit(message: Omit<NewMessage, 'text'>, wait = 380) {
  const id = message.id ?? uid()
  return step(wait, (scene) => append({ scene: { ...scene, draft: '' }, to: scene.active, message: { ...message, id, text: scene.draft.trim() } }))
}

// Types the text into the composer, then sends it.
function send(message: NewMessage & { text: string }, wait = 380): Step[] {
  return [...type(message.text), submit(message, wait)]
}

function post(message: NewMessage, { wait = 600, to }: { wait?: number; to?: string } = {}) {
  const id = message.id ?? uid()
  return step(wait, (scene) => append({ scene, to: to ?? scene.active, message: { ...message, id } }))
}

// Posts a message and reveals its text like a live answer: subtext lines
// (tool calls) appear whole, prose appears word by word.
function stream(
  message: Omit<DiscordMessage, 'id'> & { id?: string; text: string },
  { wait = 500, to, line = 520 }: { wait?: number; to?: string; line?: number } = {},
): Step[] {
  const id = message.id ?? uid()
  const { images, video, callout, buttons, ...rest } = message
  const steps: Step[] = [step(wait, (scene) => append({ scene, to: to ?? scene.active, message: { ...rest, id, text: '' } }))]
  let text = ''
  message.text.split('\n').forEach((source, index) => {
    const prefix = index === 0 ? '' : '\n'
    if (source.startsWith('-# ') || !source) {
      text += prefix + source
      const value = text
      steps.push(step(index === 0 ? 0 : line, (scene) => mapMessages({ scene, id, fn: (item) => ({ ...item, text: value }) })))
      return
    }
    text += prefix
    chunks(source, 'word').forEach((chunk, chunkIndex) => {
      text += chunk
      const value = text
      steps.push(step(chunkIndex === 0 && index > 0 ? line : WORD_MS, (scene) => mapMessages({ scene, id, fn: (item) => ({ ...item, text: value }) })))
    })
  })
  const extras = { images, video, callout, buttons }
  for (const [key, value] of Object.entries(extras)) {
    if (value) steps.push(step(650, (scene) => mapMessages({ scene, id, fn: (item) => ({ ...item, [key]: value }) })))
  }
  return steps
}

const patch = ({ id, wait = 600 }: { id: string; wait?: number }, fn: (message: DiscordMessage) => DiscordMessage) =>
  step(wait, (scene) => mapMessages({ scene, id, fn }))

const react = ({ id, emoji, wait = 500, me = false }: { id: string; emoji: string; wait?: number; me?: boolean }) =>
  patch({ id, wait }, (message) => {
    const reactions = message.reactions ?? []
    const found = reactions.find((item) => item.emoji === emoji)
    if (found) return { ...message, reactions: reactions.map((item) => (item === found ? { ...item, count: item.count + 1, me: me || item.me } : item)) }
    return { ...message, reactions: [...reactions, { emoji, count: 1, me }] }
  })

const unreact = ({ id, emoji, wait = 0 }: { id: string; emoji: string; wait?: number }) =>
  patch({ id, wait }, (message) => ({ ...message, reactions: message.reactions?.filter((item) => item.emoji !== emoji) }))

const press = ({ id, label, wait = 700 }: { id: string; label: string; wait?: number }) =>
  patch({ id, wait }, (message) => ({ ...message, pressed: label }))

const addThread = ({ channel: channelId, thread, wait = 220 }: { channel: string; thread: SidebarThread; wait?: number }) =>
  step(wait, (scene) => ({
    ...scene,
    channels: scene.channels.map((channel) =>
      channel.id === channelId ? { ...channel, threads: [...(channel.threads ?? []), thread] } : channel,
    ),
  }))

const markUnread = (id: string, wait = 0) => step(wait, (scene) => mapThread({ scene, id, fn: (thread) => ({ ...thread, unread: true }) }))

// Switches the visible conversation and clears its unread state.
const open = (id: string, wait = 700) =>
  step(wait, (scene) => {
    const read = mapThread({ scene, id, fn: (thread) => ({ ...thread, unread: false, mentions: 0 }) })
    const channels = read.channels.map((channel) => (channel.id === id ? { ...channel, unread: false } : channel))
    return { ...read, channels, active: id, typing: [], autocomplete: null }
  })

// --- people ---

const TOMMY: DiscordUser = { name: 'Tommy', color: '#5865f2' }
const SARA: DiscordUser = { name: 'Sara', color: '#eb459e' }
const KIMAKI: DiscordUser = { name: 'Kimaki', color: '#5865f2', avatar: '/logo.jpeg', bot: true }

const footer = (duration: string, context: string) => `-# *${duration} ⋅ ${context} ⋅ claude-opus-4-6*`

// --- mock screenshots of pricing directions, drawn in HTML ---

function PricingMock({ variant }: { variant: 'a' | 'b' | 'c' }): ReactNode {
  const shell = 'flex size-full flex-col gap-[6%] p-[9%] text-left'
  const bar = (width: string, color: string) => <span className='block h-[0.32em] rounded-full' style={{ width, backgroundColor: color }} />
  if (variant === 'a') {
    return (
      <div className={`${shell} bg-[#f7f7f5]`}>
        {bar('55%', '#1e1f22')}
        {bar('80%', '#c4c4c0')}
        {['#ffffff', '#ffffff', '#ffffff'].map((color, index) => (
          <div key={index} className='flex flex-1 items-center justify-between rounded-[0.3em] border border-[#e2e2de] px-[8%]' style={{ backgroundColor: color }}>
            {bar('35%', '#1e1f22')}
            {bar('18%', index === 1 ? '#5865f2' : '#9a9a96')}
          </div>
        ))}
      </div>
    )
  }
  if (variant === 'b') {
    return (
      <div className={`${shell} bg-[#111216]`}>
        {bar('40%', '#8b8ef8')}
        <span className='block text-[1.5em] leading-none font-extrabold text-white'>$19</span>
        {bar('75%', '#3a3c44')}
        {bar('60%', '#3a3c44')}
        {bar('68%', '#3a3c44')}
        <span className='mt-auto block h-[1.3em] rounded-[0.35em] bg-[#5865f2]' />
      </div>
    )
  }
  return (
    <div className={`${shell} bg-gradient-to-b from-[#ffe27a] to-[#ffb4d0]`}>
      <span className='flex h-[1.2em] w-[70%] self-center rounded-full bg-white/70 p-[0.15em]'>
        <span className='w-1/2 rounded-full bg-[#1e1f22]' />
      </span>
      <div className='flex flex-1 flex-col justify-center gap-[0.35em] rounded-[0.5em] bg-white px-[9%]'>
        {bar('45%', '#1e1f22')}
        {bar('70%', '#d0d0d0')}
        {bar('55%', '#d0d0d0')}
      </div>
      <span className='block h-[1.3em] rounded-full bg-[#1e1f22]' />
    </div>
  )
}

const PRICING_SHOTS = (['a', 'b', 'c'] as const).map((variant) => ({
  width: 3,
  height: 4,
  node: (
    <div className='relative size-full text-[0.62em]'>
      <PricingMock variant={variant} />
      <span className='absolute top-[0.5em] right-[0.5em] rounded-[0.3em] bg-black/65 px-[0.4em] text-[1.1em] font-bold text-white'>
        {variant.toUpperCase()}
      </span>
    </div>
  ),
}))

// --- the demos ---

const HERO = (() => {
  const report = uid()
  return script(
    {
      sidebar: true,
      active: 'web-app',
      channels: [
        { id: 'web-app', name: 'web-app', threads: [] },
        { id: 'api', name: 'api', threads: [{ id: 'h-rate', name: 'add rate limits' }] },
      ],
      messages: {
        'web-app': [
          { id: uid(), author: KIMAKI, time: 'Today at 9:00 AM', text: 'Morning report: mobile signups are **down 18%** since the pricing redesign. Desktop is flat.\n' + footer('1m 40s', '3%') },
          { id: uid(), author: SARA, time: 'Today at 4:02 PM', text: 'the pricing page is a wall of text on phones' },
        ],
      },
    },
    caption('One message in a project channel...'),
    step(900),
    send({ author: TOMMY, time: 'Today at 4:03 PM', text: 'try 3 pricing page directions for mobile so we can a/b test them. also fix the flaky checkout test' }),
    typing('Kimaki'),
    caption('...and the coordinator starts a thread for each task'),
    // A dispatch turn answers IDLE: only its tool line shows, no text and no footer.
    stream({ author: KIMAKI, time: 'Today at 4:03 PM', text: '-# ┣ shell _Start 4 worker threads_' }, { wait: 900 }),
    // The coordinator adds you to each thread it starts: Discord pings you for it.
    addThread({ channel: 'web-app', thread: { id: 'h-a', name: 'pricing A', mentions: 1 }, wait: 400 }),
    addThread({ channel: 'web-app', thread: { id: 'h-b', name: 'pricing B', mentions: 1 } }),
    addThread({ channel: 'web-app', thread: { id: 'h-c', name: 'pricing C', mentions: 1 } }),
    addThread({ channel: 'web-app', thread: { id: 'h-test', name: 'checkout test', mentions: 1 } }),
    typing(),
    caption('You are added to every thread, so each one pings you'),
    step(2600),
    caption('Four agents work in parallel'),
    typing('Sara'),
    post({ author: SARA, time: 'Today at 4:07 PM', text: 'done? which one is best' }, { wait: 1600 }),
    typing('Kimaki'),
    caption('The coordinator knows the result of every thread'),
    stream(
      {
        id: report,
        author: KIMAKI,
        time: 'Today at 4:07 PM',
        replyTo: { author: SARA, text: 'done? which one is best' },
        text: 'All 3 are ready. B reads best on phones. The checkout test raced the session cookie, fixed in <~checkout test>.',
        images: PRICING_SHOTS,
        buttons: [{ label: 'Ship B', style: 'success' }, { label: 'A/B test all 3', style: 'primary' }],
      },
      { wait: 1000 },
    ),
    post({ author: KIMAKI, text: footer('9s', '21%') }, { wait: 300 }),
    caption('Teammates join the same conversation'),
    react({ id: report, emoji: '🔥', wait: 900 }),
    react({ id: report, emoji: '🔥', wait: 600, me: true }),
    caption('Buttons send your choice back to the agent'),
    press({ id: report, label: 'A/B test all 3', wait: 1300 }),
    typing('Kimaki'),
    stream({ author: KIMAKI, time: 'Today at 4:09 PM', text: '-# ┣ shell _Add a 3-way split flag_\nLive behind `pricing-split`: each direction gets a third of mobile traffic. I will post the numbers on Monday.\n' + footer('48s', '23%') }, { wait: 900 }),
    typing(),
  )
})()

const COORDINATOR = (() => {
  const pages = ['install', 'auth', 'webhooks', 'deploy', 'billing']
  return script(
    {
      sidebar: true,
      active: 'docs',
      channels: [{ id: 'docs', name: 'docs', threads: [] }],
      messages: {
        docs: [{ id: uid(), author: KIMAKI, time: 'Today at 9:14 AM', text: 'Weekly check done: **5 docs pages** have code samples that no longer compile.\n' + footer('1m 02s', '4%') }],
      },
    },
    caption('Ask for parallel work in the channel'),
    step(800),
    send({ author: TOMMY, time: 'Today at 9:20 AM', text: 'fix them, one thread per page' }),
    typing('Kimaki'),
    stream({ author: KIMAKI, time: 'Today at 9:20 AM', text: '-# ┣ shell _Start 5 worker threads_' }, { wait: 800 }),
    ...pages.map((page, index) =>
      addThread({ channel: 'docs', thread: { id: `c-${page}`, name: `fix docs: ${page}`, mentions: 1 }, wait: index === 0 ? 350 : 160 }),
    ),
    caption('Five agents work at the same time, each one pings you'),
    step(1800),
    caption('Every thread is a normal session you can open and steer'),
    post(
      { author: KIMAKI, time: 'Today at 9:21 AM', text: '-# » **CLI:** fix the code samples in docs/auth.mdx\n-# ◼︎ edit *docs/auth.mdx* (+14-9)\nFixed 3 samples that still used the old `signIn()` API.\n' + footer('52s', '7%') },
      { wait: 0, to: 'c-auth' },
    ),
    open('c-auth', 900),
    step(700),
    send({ author: TOMMY, time: 'Today at 9:23 AM', text: 'also add a passkeys example' }),
    typing('Kimaki'),
    stream({ author: KIMAKI, time: 'Today at 9:23 AM', text: '-# ◼︎ edit *docs/auth.mdx* (+22)\nAdded a passkeys section with a working `signIn.passkey()` sample.\n' + footer('31s', '9%') }, { wait: 900 }),
    typing(),
    open('docs', 1300),
    step(500),
    send({ author: TOMMY, time: 'Today at 9:25 AM', text: 'status?' }),
    typing('Kimaki'),
    caption('The coordinator knows what happened in each thread'),
    stream(
      {
        author: KIMAKI,
        time: 'Today at 9:25 AM',
        replyTo: { author: TOMMY, text: 'status?' },
        text: 'All 5 pages compile again. <~fix docs: auth> also got the passkeys example you asked for. Deploy preview is up.\n' + footer('6s', '5%'),
      },
      { wait: 900 },
    ),
    typing(),
  )
})()

const OUTPUT = (() => {
  const result = uid()
  return script(
    { active: 'o-teaser', channels: [{ id: 'website', name: 'website', threads: [{ id: 'o-teaser', name: 'launch teaser' }] }] },
    caption('Agents answer with more than text'),
    step(700),
    send({ author: TOMMY, time: 'Today at 2:41 PM', text: 'make a launch teaser for the pricing page: two stills and a 5s clip' }),
    typing('Kimaki'),
    caption('Tool calls stream in as short lines'),
    stream({ author: KIMAKI, time: 'Today at 2:41 PM', text: '-# ┣ shell _Generate two stills_\n-# ┣ shell _Render a 5s clip with egaki_\n-# ◼︎ write *teaser/clip.mdx* (+48)' }, { wait: 900 }),
    caption('Images and videos land in the thread'),
    stream({ author: KIMAKI, text: 'Two stills, same palette as the hero:', images: [{ src: '/playground/gen-1.jpg', width: 800, height: 448 }, { src: '/playground/gen-3.jpg', width: 800, height: 448 }] }, { wait: 700 }),
    stream({ author: KIMAKI, text: 'And the clip:', video: { poster: '/playground/gen-2.jpg', duration: '0:05' } }, { wait: 1500 }),
    caption('Buttons let you pick the next step'),
    stream(
      {
        id: result,
        author: KIMAKI,
        text: 'Which still goes on the social card?',
        callout: { accent: '#f59e0b', text: 'The clip has no sound yet. Pick a still and I will add music next.' },
        buttons: [{ label: 'Still 1', style: 'secondary' }, { label: 'Still 2', style: 'secondary' }, { label: 'Make new ones', style: 'secondary' }],
      },
      { wait: 1500 },
    ),
    typing(),
    press({ id: result, label: 'Still 2', wait: 2200 }),
    typing('Kimaki'),
    stream({ author: KIMAKI, text: '-# ◼︎ edit *app/pricing/page.tsx* (+2-1)\nStill 2 is now the `og:image` of /pricing.\n' + footer('1m 38s', '12%') }, { wait: 900 }),
    typing(),
  )
})()

const COLLAB = (() => {
  const source = uid()
  const verdict = uid()
  return script(
    { active: 'k-button', channels: [{ id: 'web-app', name: 'web-app', threads: [{ id: 'k-button', name: 'signup button color' }] }] },
    caption('Two people, one thread'),
    step(700),
    send({ author: TOMMY, time: 'Today at 11:02 AM', text: 'make the signup button green' }),
    typing('Kimaki'),
    stream({ author: KIMAKI, time: 'Today at 11:02 AM', text: '-# ◼︎ edit *Hero.tsx* (+1-1)' }, { wait: 800 }),
    typing('Kimaki', 'Sara'),
    caption('A new message interrupts the agent, so the latest wins'),
    post({ author: SARA, time: 'Today at 11:02 AM', text: 'NO. PURPLE. green looks like a bank app' }, { wait: 1200 }),
    typing('Kimaki'),
    stream({ author: KIMAKI, text: '-# ◼︎ edit *Hero.tsx* (+1-1)' }, { wait: 700 }),
    send({ author: TOMMY, time: 'Today at 11:03 AM', text: 'GREEN CONVERTS BETTER. EVERYONE KNOWS THIS', id: source }, 300),
    typing('Sara'),
    post({ author: SARA, time: 'Today at 11:03 AM', text: 'SOURCE??' }, { wait: 900 }),
    typing(),
    send({ author: TOMMY, time: 'Today at 11:03 AM', text: 'source: trust me' }, 250),
    react({ id: source, emoji: '🤡', wait: 800 }),
    typing('Sara'),
    post({ author: SARA, time: 'Today at 11:04 AM', text: '<@Kimaki> settle this. OBJECTIVELY.' }, { wait: 1100 }),
    typing('Kimaki'),
    caption('The agent sees the whole argument and settles it'),
    stream(
      {
        id: verdict,
        author: KIMAKI,
        time: 'Today at 11:04 AM',
        text: '-# ┣ shell _Read 30 days of signup experiments_\nGreen converted at 4.1%, purple at 4.0%. That is a tie, so the **brand color wins**: the button stays purple. I made the hover state green so nobody leaves empty-handed.\n' + footer('41s', '8%'),
      },
      { wait: 1000 },
    ),
    typing(),
    react({ id: verdict, emoji: '⚖️', wait: 900 }),
    send({ author: TOMMY, time: 'Today at 11:05 AM', text: 'i accept this ruling' }, 300),
    react({ id: verdict, emoji: '🤝', wait: 600, me: true }),
  )
})()

const BTW = (() => {
  const question = uid()
  const answer = uid()
  const followUp = uid()
  const answer2 = uid()
  const answerText = 'Drizzle has typed relations and its own migrations. Kysely only builds queries, so you would keep Prisma just for migrations.'
  return script(
    {
      active: 'b-drizzle',
      channels: [{ id: 'api', name: 'api', threads: [{ id: 'b-drizzle', name: 'migrate to drizzle' }] }],
      messages: {
        'b-drizzle': [
          { id: uid(), author: TOMMY, time: 'Today at 3:10 PM', text: 'migrate the api from prisma to drizzle' },
          { id: uid(), author: KIMAKI, time: 'Today at 3:10 PM', text: '-# ┣ shell _pnpm add drizzle-orm_\n-# ◼︎ write *src/db/schema.ts* (+84)' },
        ],
      },
      typing: ['Kimaki'],
    },
    caption('The agent is busy with a long task'),
    step(900),
    post({ author: KIMAKI, text: '-# ◼︎ edit *src/routes/users.ts* (+12-15)' }, { wait: 700 }),
    caption('End a message with ". btw" to ask on the side'),
    send({ id: question, author: TOMMY, time: 'Today at 3:12 PM', text: 'wait, why drizzle and not kysely? btw' }),
    caption('A fork answers right away, as a reply'),
    post({ id: answer, author: KIMAKI, time: 'Today at 3:12 PM', replyTo: { author: TOMMY, text: 'wait, why drizzle and not kysely? btw' }, text: '-# starting side chat...' }, { wait: 450 }),
    post({ author: KIMAKI, time: 'Today at 3:12 PM', text: '-# ◼︎ edit *src/routes/posts.ts* (+9-11)' }, { wait: 900 }),
    patch({ id: answer, wait: 900 }, (message) => ({ ...message, text: answerText })),
    caption('The main run never stops'),
    post({ author: KIMAKI, text: '-# ◼︎ edit *src/routes/billing.ts* (+21-24)' }, { wait: 1100 }),
    caption('Reply to the answer to keep the side chat going'),
    send({ id: followUp, author: TOMMY, time: 'Today at 3:13 PM', replyTo: { author: KIMAKI, text: answerText }, text: 'is it slower?' }),
    post({ id: answer2, author: KIMAKI, time: 'Today at 3:13 PM', replyTo: { author: TOMMY, text: 'is it slower?' }, text: '-# starting side chat...' }, { wait: 450 }),
    patch({ id: answer2, wait: 1000 }, (message) => ({ ...message, text: 'No. Both send plain SQL. Drizzle adds no query engine at runtime.' })),
    caption('The main session finishes as if nothing happened'),
    stream({ author: KIMAKI, time: 'Today at 3:14 PM', text: 'Moved all 14 queries to Drizzle and removed Prisma.\n' + footer('4m 51s', '31%') }, { wait: 1300 }),
    typing(),
  )
})()

const FORK = (() =>
  script(
    {
      sidebar: true,
      active: 'f-checkout',
      channels: [{ id: 'api', name: 'api', threads: [{ id: 'f-limits', name: 'add rate limits' }, { id: 'f-checkout', name: 'add stripe checkout' }] }],
      messages: {
        'f-checkout': [
          { id: uid(), author: TOMMY, time: 'Today at 5:31 PM', text: 'add stripe checkout for the pro plan' },
          { id: uid(), author: KIMAKI, time: 'Today at 5:31 PM', text: '-# ┣ shell _pnpm add stripe_\n-# ◼︎ write *src/billing/checkout.ts* (+62)' },
        ],
      },
      typing: ['Kimaki'],
    },
    caption('The agent is building checkout'),
    step(900),
    caption('End a message with ". fork" to split off related work'),
    send({ author: TOMMY, time: 'Today at 5:33 PM', text: 'also write a test for refund webhooks. fork' }),
    post({ author: KIMAKI, time: 'Today at 5:33 PM', replyTo: { author: TOMMY, text: 'also write a test for refund webhooks. fork' }, text: '-# Session forked! Continue in <~fork: also write a test for refund webhooks>' }, { wait: 500 }),
    addThread({ channel: 'api', thread: { id: 'f-fork', name: 'fork: also write a test for refund webhooks', mentions: 1 }, wait: 200 }),
    post(
      { author: KIMAKI, time: 'Today at 5:33 PM', text: '-# Reusing context from <~add stripe checkout>\n-# » **Tommy:** also write a test for refund webhooks' },
      { wait: 0, to: 'f-fork' },
    ),
    caption('The fork has the full context, in its own thread'),
    open('f-fork', 1100),
    typing('Kimaki'),
    stream({ author: KIMAKI, text: '-# ◼︎ write *test/refund.test.ts* (+47)\n-# ┣ shell _pnpm test refund_\nThe test replays a signed `charge.refunded` event and checks the order flips to refunded. Passes.\n' + footer('1m 12s', '24%') }, { wait: 800 }),
    typing(),
    markUnread('f-checkout', 600),
    caption('Meanwhile the original thread kept going'),
    post({ author: KIMAKI, time: 'Today at 5:35 PM', text: '-# ◼︎ edit *app/pricing/page.tsx* (+18-3)\nCheckout is live on /pricing for the pro plan.\n' + footer('3m 40s', '27%') }, { wait: 0, to: 'f-checkout' }),
    open('f-checkout', 1100),
  ))()

const REFERENCES = (() =>
  script(
    {
      sidebar: true,
      active: 'r-client',
      channels: [
        { id: 'web-app', name: 'web-app', threads: [{ id: 'r-client', name: 'update api client' }] },
        { id: 'api', name: 'api', threads: [{ id: 'r-rename', name: 'rename user endpoints' }] },
      ],
    },
    caption('Type # to mention another project or a past session'),
    step(700),
    ...type('<#api> renamed getUser to fetchUser in #ren'),
    step(250, (scene) => ({
      ...scene,
      autocomplete: {
        title: 'Matching #ren',
        selected: 0,
        items: [{ kind: 'thread', name: 'rename user endpoints', hint: 'in api' }, { kind: 'channel', name: 'release-notes' }],
      },
    })),
    step(1300, (scene) => ({ ...scene, autocomplete: null, draft: scene.draft.replace(/#ren$/, '<~rename user endpoints>') })),
    ...type('. update this app to match'),
    submit({ author: TOMMY, time: 'Today at 10:12 AM' }),
    typing('Kimaki'),
    caption('The agent reads that thread and finds the other project'),
    stream(
      {
        author: KIMAKI,
        time: 'Today at 10:12 AM',
        text: '-# ┣ shell _Read the rename user endpoints thread_\n-# ┣ shell _Find the api project folder_\n-# ◼︎ edit *src/lib/client.ts* (+6-6)\nUpdated 6 calls to `fetchUser`, the same rename <~rename user endpoints> made in <#api>.\n' + footer('58s', '11%'),
      },
      { wait: 800 },
    ),
    typing(),
    caption('It can also start work in another project'),
    send({ author: TOMMY, time: 'Today at 10:14 AM', text: 'ask <#api> to publish the sdk with this change' }),
    typing('Kimaki'),
    stream({ author: KIMAKI, time: 'Today at 10:14 AM', text: '-# ┣ shell _Start a thread in #api_' }, { wait: 800 }),
    addThread({ channel: 'api', thread: { id: 'r-sdk', name: 'publish sdk 2.1', mentions: 1 }, wait: 300 }),
    stream({ author: KIMAKI, text: 'Started <~publish sdk 2.1> in <#api>. It publishes once the tests pass.\n' + footer('12s', '12%') }, { wait: 500 }),
    typing(),
  ))()

const QUEUE = (() => {
  const queued = uid()
  return script(
    {
      active: 'q-auth',
      channels: [{ id: 'api', name: 'api', threads: [{ id: 'q-auth', name: 'move auth into a module' }] }],
      messages: {
        'q-auth': [
          { id: uid(), author: TOMMY, time: 'Today at 6:02 PM', text: 'move auth into its own module' },
          { id: uid(), author: KIMAKI, time: 'Today at 6:02 PM', text: '-# ◼︎ write *src/auth/index.ts* (+38)' },
        ],
      },
      typing: ['Kimaki'],
    },
    caption('A plain message would interrupt the run'),
    step(800),
    caption('End it with ". queue" to send it when the run ends'),
    send({ id: queued, author: TOMMY, time: 'Today at 6:03 PM', text: 'then run the tests and commit. queue' }),
    react({ id: queued, emoji: '⏳', wait: 350 }),
    caption('⏳ means it waits in the queue'),
    post({ author: KIMAKI, time: 'Today at 6:03 PM', text: '-# ◼︎ edit *src/auth/session.ts* (+40-2)' }, { wait: 1100 }),
    post({ author: KIMAKI, text: '-# ◼︎ edit *src/routes/login.ts* (+3-9)' }, { wait: 900 }),
    stream({ author: KIMAKI, text: 'Auth lives in `src/auth/` now. Routes import it from one place.\n' + footer('2m 05s', '18%') }, { wait: 800 }),
    unreact({ id: queued, emoji: '⏳', wait: 900 }),
    react({ id: queued, emoji: '▶️', wait: 0 }),
    caption('▶️ means it was sent: the queued run starts'),
    stream({ author: KIMAKI, time: 'Today at 6:05 PM', text: '-# ┣ shell _pnpm test_\n-# ┣ shell _git commit -m "move auth into src/auth"_\nAll 212 tests pass. Committed `4f2a9c1`.\n' + footer('47s', '20%') }, { wait: 700 }),
    typing(),
  )
})()

const ROUTINES = (() =>
  script(
    {
      sidebar: true,
      active: 's-setup',
      channels: [{ id: 'web-app', name: 'web-app', threads: [{ id: 's-setup', name: 'nightly e2e' }] }],
      messages: {
        's-setup': [
          { id: uid(), author: TOMMY, time: 'Today at 7:40 PM', dayBefore: 'December 15, 2026', text: 'every night at 2am run the e2e suite and fix what breaks' },
          {
            id: uid(),
            author: KIMAKI,
            time: 'Today at 7:40 PM',
            text: "-# ┣ shell _kimaki send --send-at '0 2 * * *'_\nDone. A routine starts a new thread every night at 02:00 UTC.\n" + footer('14s', '3%'),
          },
        ],
      },
    },
    caption('A routine runs a prompt on a schedule'),
    step(1800),
    caption('Every night it starts a fresh thread'),
    addThread({ channel: 'web-app', thread: { id: 's-run1', name: 'nightly e2e: Dec 16' }, wait: 400 }),
    post(
      {
        author: KIMAKI,
        time: '2:00 AM',
        dayBefore: 'December 16, 2026',
        text: '-# » **CLI:** Read routines/nightly-e2e.md and follow instructions\n-# ┣ shell _pnpm e2e_\n-# ◼︎ edit *src/cart.ts* (+4-2)\nCheckout failed twice: a race in `cart.ts`. Fixed it and pushed PR #212.',
      },
      { wait: 0, to: 's-run1' },
    ),
    open('s-run1', 900),
    caption('The agent can sleep and wake up hours later'),
    post({ author: KIMAKI, text: "-# ┣ shell _kimaki sleep --duration 2h --reason 'waiting for CI'_\nCI is running, I will check back in 2 hours.\n" + footer('6m 10s', '19%') }, { wait: 1400 }),
    post({ author: KIMAKI, time: '4:00 AM', text: "-# Woke after sleeping until 2026-12-16 04:00 UTC. Reason: waiting for CI\nCI is green. Merged #212, <@Tommy> it's in.\n" + footer('22s', '20%') }, { wait: 2000 }),
    caption('Same session, full context, no tokens spent while it slept'),
    step(1500),
    addThread({ channel: 'web-app', thread: { id: 's-run2', name: 'nightly e2e: Dec 17' }, wait: 600 }),
    post({ author: KIMAKI, time: '2:00 AM', dayBefore: 'December 17, 2026', text: '-# » **CLI:** Read routines/nightly-e2e.md and follow instructions\n-# ┣ shell _pnpm e2e_\nAll 148 tests pass. Nothing to fix.\n' + footer('3m 02s', '9%') }, { wait: 0, to: 's-run2' }),
    caption('Night after night, with no one around'),
    open('s-run2', 900),
    caption('It mentions you only when there is something to review'),
    addThread({ channel: 'web-app', thread: { id: 's-run3', name: 'nightly e2e: Dec 18', mentions: 1 }, wait: 2200 }),
  ))()

// --- exported demos, used in index.mdx ---

const FONT = 'clamp(12px, 2.25cqw, 15px)'

export function HeroDemo() {
  return <DiscordDemo demo={HERO} height='33em' fontSize='clamp(12px, 1.6cqw, 15.5px)' label='Kimaki demo: one message starts parallel agent threads' />
}

export function CoordinatorDemo() {
  return <DiscordDemo demo={COORDINATOR} height='28em' fontSize={FONT} label='Coordinator demo' />
}

export function OutputDemo() {
  return <DiscordDemo demo={OUTPUT} height='30em' fontSize={FONT} label='Rich output demo' />
}

export function CollabDemo() {
  return <DiscordDemo demo={COLLAB} height='28em' fontSize={FONT} label='Collaboration demo' />
}

export function BtwDemo() {
  return <DiscordDemo demo={BTW} height='28em' fontSize={FONT} label='btw side questions demo' />
}

export function ForkDemo() {
  return <DiscordDemo demo={FORK} height='26em' fontSize={FONT} label='fork demo' />
}

export function ReferencesDemo() {
  return <DiscordDemo demo={REFERENCES} height='26em' fontSize={FONT} label='References demo' />
}

export function QueueDemo() {
  return <DiscordDemo demo={QUEUE} height='26em' fontSize={FONT} label='Queue demo' />
}

export function RoutinesDemo() {
  return <DiscordDemo demo={ROUTINES} height='28em' fontSize={FONT} label='Routines and sleep demo' />
}
