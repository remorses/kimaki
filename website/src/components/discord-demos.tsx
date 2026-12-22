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

import { useEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode } from 'react'
import {
  DiscordWindow,
  INLINE_TOKEN,
  type DiscordMessage,
  type DiscordScene,
  type DiscordUser,
  type SidebarThread,
} from './discord-ui.tsx'

type Scene = DiscordScene
type Step = { wait: number; apply: (scene: Scene) => Scene }
type Demo = { caption: string; scene: Scene; steps: Step[] }

const LOOP_HOLD_MS = 5000
const TYPE_MS = 32
const WORD_MS = 55

// --- the player ---

function useDemo(demo: Demo) {
  const ref = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(false)
  const [reduced, setReduced] = useState(false)
  const [seeking, setSeeking] = useState(false)
  const [index, setIndex] = useState(0)
  // Every frame of the script, so seeking is a lookup instead of a replay.
  const scenes = useMemo(() => demo.steps.reduce<Scene[]>((list, step) => [...list, step.apply(list[list.length - 1])], [demo.scene]), [demo])
  // Start time of each frame; the last entry is the total length.
  const times = useMemo(() => demo.steps.reduce<number[]>((list, step) => [...list, list[list.length - 1] + step.wait], [0]), [demo])
  const last = demo.steps.length
  const playing = visible && !reduced && !seeking

  useEffect(() => {
    setReduced(window.matchMedia('(prefers-reduced-motion: reduce)').matches)
    const element = ref.current
    if (!element) return
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting), { threshold: 0.35 })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const wait = index < last ? demo.steps[index].wait : LOOP_HOLD_MS
  useEffect(() => {
    if (!playing) return
    const id = window.setTimeout(() => setIndex((current) => (current >= last ? 0 : current + 1)), wait)
    return () => window.clearTimeout(id)
  }, [playing, index, last, wait])

  const total = times[last]
  const seek = (fraction: number) => {
    const time = Math.min(1, Math.max(0, fraction)) * total
    setIndex(Math.max(0, times.filter((start) => start <= time).length - 1))
  }
  return {
    ref,
    index,
    playing,
    scene: scenes[reduced ? last : index],
    animated: !reduced,
    // The bar fills from this frame's start to the next frame's start during its wait.
    progress: { from: times[index] / total, to: times[Math.min(index + 1, last)] / total, ms: wait },
    seek,
    setSeeking,
    restart: () => setIndex(0),
  }
}

function DiscordDemo({ demo, height, fontSize, label }: { demo: Demo; height: string; fontSize: string; label: string }) {
  const { ref, index, playing, scene, animated, progress, seek, setSeeking, restart } = useDemo(demo)
  const seekTo = (event: PointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect()
    seek((event.clientX - box.left) / box.width)
  }
  const fillStyle = {
    '--from': progress.from,
    '--to': progress.to,
    animationDuration: `${progress.ms}ms`,
    animationPlayState: playing ? 'running' : 'paused',
  }
  return (
    <figure ref={ref} className='not-prose @container w-full' aria-label={label}>
      <DiscordWindow scene={scene} height={height} fontSize={fontSize} />
      <figcaption className='mt-3 flex items-center gap-3 text-[13px] leading-snug text-foreground/60'>
        <span className='min-w-0 shrink'>{demo.caption}</span>
        <div
          hidden={!animated}
          role='slider'
          tabIndex={0}
          aria-label='Demo progress'
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(progress.from * 100)}
          className='group relative flex h-5 min-w-16 flex-1 cursor-pointer touch-none items-center'
          onPointerDown={(event) => {
            event.currentTarget.setPointerCapture(event.pointerId)
            setSeeking(true)
            seekTo(event)
          }}
          onPointerMove={(event) => {
            if (event.currentTarget.hasPointerCapture(event.pointerId)) seekTo(event)
          }}
          onPointerUp={() => setSeeking(false)}
          onPointerCancel={() => setSeeking(false)}
          onKeyDown={(event) => {
            const delta = event.key === 'ArrowRight' ? 0.05 : event.key === 'ArrowLeft' ? -0.05 : 0
            if (!delta) return
            event.preventDefault()
            seek(progress.from + delta)
          }}
        >
          <span className='relative h-[2px] w-full overflow-hidden rounded-full bg-foreground/10 transition-[height] group-hover:h-[4px]'>
            {/* Remounts on every frame so the fill animation restarts from that frame's position. */}
            <span
              key={index}
              className='kd-progress absolute inset-0 origin-left rounded-full bg-foreground/30'
              style={fillStyle}
            />
          </span>
        </div>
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

function script({ caption, ...scene }: Partial<Scene> & Pick<Scene, 'channels' | 'active'> & { caption: string }, ...parts: (Step | Step[])[]): Demo {
  return {
    caption,
    scene: { sidebar: false, messages: {}, typing: [], draft: '', autocomplete: null, ...scene },
    steps: parts.flat(),
  }
}

const step = (wait: number, apply: (scene: Scene) => Scene = (scene) => scene): Step => ({ wait, apply })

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

const footer = (duration: string, tokens: string) => `-# *${duration} ⋅ ${tokens} tok ⋅ claude-opus-4-6*`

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
      caption: 'One message starts four agents in parallel and gets one report back',
      sidebar: true,
      active: 'web-app',
      channels: [
        { id: 'web-app', name: 'web-app', threads: [] },
        { id: 'api', name: 'api', threads: [{ id: 'h-rate', name: 'add rate limits' }] },
      ],
      messages: {
        'web-app': [
          { id: uid(), author: KIMAKI, time: 'Today at 9:00 AM', text: 'Morning report: mobile signups are **down 18%** since the pricing redesign. Desktop is flat.\n' + footer('1m 40s', '30k') },
          { id: uid(), author: SARA, time: 'Today at 4:02 PM', text: 'the pricing page is a wall of text on phones' },
        ],
      },
    },
    step(900),
    send({ author: TOMMY, time: 'Today at 4:03 PM', text: 'try 3 pricing page directions for mobile so we can a/b test them. also fix the flaky checkout test' }),
    typing('Kimaki'),
    // A dispatch turn answers IDLE: only its tool line shows, no text and no footer.
    stream({ author: KIMAKI, time: 'Today at 4:03 PM', text: '-# ┣ shell _Start 4 worker threads_' }, { wait: 900 }),
    // The coordinator adds you to each thread it starts: Discord pings you for it.
    addThread({ channel: 'web-app', thread: { id: 'h-a', name: 'pricing A', mentions: 1 }, wait: 400 }),
    addThread({ channel: 'web-app', thread: { id: 'h-b', name: 'pricing B', mentions: 1 } }),
    addThread({ channel: 'web-app', thread: { id: 'h-c', name: 'pricing C', mentions: 1 } }),
    addThread({ channel: 'web-app', thread: { id: 'h-test', name: 'checkout test', mentions: 1 } }),
    typing(),
    step(2600),
    typing('Sara'),
    post({ author: SARA, time: 'Today at 4:07 PM', text: 'done? which one is best' }, { wait: 1600 }),
    typing('Kimaki'),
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
    post({ author: KIMAKI, text: footer('9s', '210k') }, { wait: 300 }),
    react({ id: report, emoji: '🔥', wait: 900 }),
    react({ id: report, emoji: '🔥', wait: 600, me: true }),
    press({ id: report, label: 'A/B test all 3', wait: 1300 }),
    typing('Kimaki'),
    stream({ author: KIMAKI, time: 'Today at 4:09 PM', text: '-# ┣ shell _Add a 3-way split flag_\nLive behind `pricing-split`: each direction gets a third of mobile traffic. I will post the numbers on Monday.\n' + footer('48s', '230k') }, { wait: 900 }),
    typing(),
  )
})()

const COORDINATOR = (() => {
  const pages = ['install', 'auth', 'webhooks', 'deploy', 'billing']
  return script(
    {
      caption: 'The coordinator splits a task into threads that you can open and steer',
      sidebar: true,
      active: 'docs',
      channels: [{ id: 'docs', name: 'docs', threads: [] }],
      messages: {
        docs: [{ id: uid(), author: KIMAKI, time: 'Today at 9:14 AM', text: 'Weekly check done: **5 docs pages** have code samples that no longer compile.\n' + footer('1m 02s', '40k') }],
      },
    },
    step(800),
    send({ author: TOMMY, time: 'Today at 9:20 AM', text: 'fix them, one thread per page' }),
    typing('Kimaki'),
    stream({ author: KIMAKI, time: 'Today at 9:20 AM', text: '-# ┣ shell _Start 5 worker threads_' }, { wait: 800 }),
    ...pages.map((page, index) =>
      addThread({ channel: 'docs', thread: { id: `c-${page}`, name: `fix docs: ${page}`, mentions: 1 }, wait: index === 0 ? 350 : 160 }),
    ),
    step(1800),
    post(
      { author: KIMAKI, time: 'Today at 9:21 AM', text: '-# » **CLI:** fix the code samples in docs/auth.mdx\n-# ◼︎ edit *docs/auth.mdx* (+14-9)\nFixed 3 samples that still used the old `signIn()` API.\n' + footer('52s', '70k') },
      { wait: 0, to: 'c-auth' },
    ),
    open('c-auth', 900),
    step(700),
    send({ author: TOMMY, time: 'Today at 9:23 AM', text: 'also add a passkeys example' }),
    typing('Kimaki'),
    stream({ author: KIMAKI, time: 'Today at 9:23 AM', text: '-# ◼︎ edit *docs/auth.mdx* (+22)\nAdded a passkeys section with a working `signIn.passkey()` sample.\n' + footer('31s', '90k') }, { wait: 900 }),
    typing(),
    open('docs', 1300),
    step(500),
    send({ author: TOMMY, time: 'Today at 9:25 AM', text: 'status?' }),
    typing('Kimaki'),
    stream(
      {
        author: KIMAKI,
        time: 'Today at 9:25 AM',
        replyTo: { author: TOMMY, text: 'status?' },
        text: 'All 5 pages compile again. <~fix docs: auth> also got the passkeys example you asked for. Deploy preview is up.\n' + footer('6s', '50k'),
      },
      { wait: 900 },
    ),
    typing(),
  )
})()

const OUTPUT = (() => {
  const result = uid()
  return script(
    {
      caption: 'Agents reply with tool calls, images, video and buttons',
      active: 'o-teaser',
      channels: [{ id: 'website', name: 'website', threads: [{ id: 'o-teaser', name: 'launch teaser' }] }] },
    step(700),
    send({ author: TOMMY, time: 'Today at 2:41 PM', text: 'make a launch teaser for the pricing page: two stills and a 5s clip' }),
    typing('Kimaki'),
    stream({ author: KIMAKI, time: 'Today at 2:41 PM', text: '-# ┣ shell _Generate two stills_\n-# ┣ shell _Render a 5s clip with egaki_\n-# ◼︎ write *teaser/clip.mdx* (+48)' }, { wait: 900 }),
    stream({ author: KIMAKI, text: 'Two stills, same palette as the hero:', images: [{ src: '/playground/gen-1.jpg', width: 800, height: 448 }, { src: '/playground/gen-3.jpg', width: 800, height: 448 }] }, { wait: 700 }),
    stream({ author: KIMAKI, text: 'And the clip:', video: { poster: '/playground/gen-2.jpg', duration: '0:05' } }, { wait: 1500 }),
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
    stream({ author: KIMAKI, text: '-# ◼︎ edit *app/pricing/page.tsx* (+2-1)\nStill 2 is now the `og:image` of /pricing.\n' + footer('1m 38s', '120k') }, { wait: 900 }),
    typing(),
  )
})()

const COLLAB = (() => {
  const source = uid()
  const verdict = uid()
  return script(
    {
      caption: 'Two people argue in one thread, and the agent settles it',
      active: 'k-button',
      channels: [{ id: 'web-app', name: 'web-app', threads: [{ id: 'k-button', name: 'signup button color' }] }] },
    step(700),
    send({ author: TOMMY, time: 'Today at 11:02 AM', text: 'make the signup button green' }),
    typing('Kimaki'),
    stream({ author: KIMAKI, time: 'Today at 11:02 AM', text: '-# ◼︎ edit *Hero.tsx* (+1-1)' }, { wait: 800 }),
    typing('Kimaki', 'Sara'),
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
    stream(
      {
        id: verdict,
        author: KIMAKI,
        time: 'Today at 11:04 AM',
        text: '-# ┣ shell _Read 30 days of signup experiments_\nGreen converted at 4.1%, purple at 4.0%. That is a tie, so the **brand color wins**: the button stays purple. I made the hover state green so nobody leaves empty-handed.\n' + footer('41s', '80k'),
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
      caption: 'End a message with ". btw" to ask a side question while the agent keeps working',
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
    step(900),
    post({ author: KIMAKI, text: '-# ◼︎ edit *src/routes/users.ts* (+12-15)' }, { wait: 700 }),
    send({ id: question, author: TOMMY, time: 'Today at 3:12 PM', text: 'wait, why drizzle and not kysely? btw' }),
    post({ id: answer, author: KIMAKI, time: 'Today at 3:12 PM', replyTo: { author: TOMMY, text: 'wait, why drizzle and not kysely? btw' }, text: '-# starting side chat...' }, { wait: 450 }),
    post({ author: KIMAKI, time: 'Today at 3:12 PM', text: '-# ◼︎ edit *src/routes/posts.ts* (+9-11)' }, { wait: 900 }),
    patch({ id: answer, wait: 900 }, (message) => ({ ...message, text: answerText })),
    post({ author: KIMAKI, text: '-# ◼︎ edit *src/routes/billing.ts* (+21-24)' }, { wait: 1100 }),
    send({ id: followUp, author: TOMMY, time: 'Today at 3:13 PM', replyTo: { author: KIMAKI, text: answerText }, text: 'is it slower?' }),
    post({ id: answer2, author: KIMAKI, time: 'Today at 3:13 PM', replyTo: { author: TOMMY, text: 'is it slower?' }, text: '-# starting side chat...' }, { wait: 450 }),
    patch({ id: answer2, wait: 1000 }, (message) => ({ ...message, text: 'No. Both send plain SQL. Drizzle adds no query engine at runtime.' })),
    stream({ author: KIMAKI, time: 'Today at 3:14 PM', text: 'Moved all 14 queries to Drizzle and removed Prisma.\n' + footer('4m 51s', '310k') }, { wait: 1300 }),
    typing(),
  )
})()

const FORK = (() =>
  script(
    {
      caption: 'End a message with ". fork" to split related work into a new thread',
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
    step(900),
    send({ author: TOMMY, time: 'Today at 5:33 PM', text: 'also write a test for refund webhooks. fork' }),
    post({ author: KIMAKI, time: 'Today at 5:33 PM', replyTo: { author: TOMMY, text: 'also write a test for refund webhooks. fork' }, text: '-# Session forked! Continue in <~fork: also write a test for refund webhooks>' }, { wait: 500 }),
    addThread({ channel: 'api', thread: { id: 'f-fork', name: 'fork: also write a test for refund webhooks', mentions: 1 }, wait: 200 }),
    post(
      { author: KIMAKI, time: 'Today at 5:33 PM', text: '-# Reusing context from <~add stripe checkout>\n-# » **Tommy:** also write a test for refund webhooks' },
      { wait: 0, to: 'f-fork' },
    ),
    open('f-fork', 1100),
    typing('Kimaki'),
    stream({ author: KIMAKI, text: '-# ◼︎ write *test/refund.test.ts* (+47)\n-# ┣ shell _pnpm test refund_\nThe test replays a signed `charge.refunded` event and checks the order flips to refunded. Passes.\n' + footer('1m 12s', '240k') }, { wait: 800 }),
    typing(),
    markUnread('f-checkout', 600),
    post({ author: KIMAKI, time: 'Today at 5:35 PM', text: '-# ◼︎ edit *app/pricing/page.tsx* (+18-3)\nCheckout is live on /pricing for the pro plan.\n' + footer('3m 40s', '270k') }, { wait: 0, to: 'f-checkout' }),
    open('f-checkout', 1100),
  ))()

const REFERENCES = (() =>
  script(
    {
      caption: 'Type # to point the agent at another project or a past session',
      sidebar: true,
      active: 'r-client',
      channels: [
        { id: 'web-app', name: 'web-app', threads: [{ id: 'r-client', name: 'update api client' }] },
        { id: 'api', name: 'api', threads: [{ id: 'r-rename', name: 'rename user endpoints' }] },
      ],
    },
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
    stream(
      {
        author: KIMAKI,
        time: 'Today at 10:12 AM',
        text: '-# ┣ shell _Read the rename user endpoints thread_\n-# ┣ shell _Find the api project folder_\n-# ◼︎ edit *src/lib/client.ts* (+6-6)\nUpdated 6 calls to `fetchUser`, the same rename <~rename user endpoints> made in <#api>.\n' + footer('58s', '110k'),
      },
      { wait: 800 },
    ),
    typing(),
    send({ author: TOMMY, time: 'Today at 10:14 AM', text: 'ask <#api> to publish the sdk with this change' }),
    typing('Kimaki'),
    stream({ author: KIMAKI, time: 'Today at 10:14 AM', text: '-# ┣ shell _Start a thread in #api_' }, { wait: 800 }),
    addThread({ channel: 'api', thread: { id: 'r-sdk', name: 'publish sdk 2.1', mentions: 1 }, wait: 300 }),
    stream({ author: KIMAKI, text: 'Started <~publish sdk 2.1> in <#api>. It publishes once the tests pass.\n' + footer('12s', '120k') }, { wait: 500 }),
    typing(),
  ))()

const QUEUE = (() => {
  const queued = uid()
  return script(
    {
      caption: 'End a message with ". queue" to send it when the current run ends',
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
    step(800),
    send({ id: queued, author: TOMMY, time: 'Today at 6:03 PM', text: 'then run the tests and commit. queue' }),
    react({ id: queued, emoji: '⏳', wait: 350 }),
    post({ author: KIMAKI, time: 'Today at 6:03 PM', text: '-# ◼︎ edit *src/auth/session.ts* (+40-2)' }, { wait: 1100 }),
    post({ author: KIMAKI, text: '-# ◼︎ edit *src/routes/login.ts* (+3-9)' }, { wait: 900 }),
    stream({ author: KIMAKI, text: 'Auth lives in `src/auth/` now. Routes import it from one place.\n' + footer('2m 05s', '180k') }, { wait: 800 }),
    unreact({ id: queued, emoji: '⏳', wait: 900 }),
    post({ author: KIMAKI, time: 'Today at 6:05 PM', replyTo: { author: TOMMY, text: 'then run the tests and commit. queue' }, text: '-# Queued message sent' }, { wait: 0 }),
    stream({ author: KIMAKI, time: 'Today at 6:05 PM', text: '-# ┣ shell _pnpm test_\n-# ┣ shell _git commit -m "move auth into src/auth"_\nAll 212 tests pass. Committed `4f2a9c1`.\n' + footer('47s', '200k') }, { wait: 700 }),
    typing(),
  )
})()

const ROUTINES = (() =>
  script(
    {
      caption: 'A nightly routine runs for days and mentions you only when needed',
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
            text: "-# ┣ shell _kimaki send --send-at '0 2 * * *'_\nDone. A routine starts a new thread every night at 02:00 UTC.\n" + footer('14s', '30k'),
          },
        ],
      },
    },
    step(1800),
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
    post({ author: KIMAKI, text: "-# ┣ shell _kimaki sleep --duration 2h --reason 'waiting for CI'_\nCI is running, I will check back in 2 hours.\n" + footer('6m 10s', '190k') }, { wait: 1400 }),
    post({ author: KIMAKI, time: '4:00 AM', text: "-# Woke after sleeping until 2026-12-16 04:00 UTC. Reason: waiting for CI\nCI is green. Merged #212, <@Tommy> it's in.\n" + footer('22s', '200k') }, { wait: 2000 }),
    step(1500),
    addThread({ channel: 'web-app', thread: { id: 's-run2', name: 'nightly e2e: Dec 17' }, wait: 600 }),
    post({ author: KIMAKI, time: '2:00 AM', dayBefore: 'December 17, 2026', text: '-# » **CLI:** Read routines/nightly-e2e.md and follow instructions\n-# ┣ shell _pnpm e2e_\nAll 148 tests pass. Nothing to fix.\n' + footer('3m 02s', '90k') }, { wait: 0, to: 's-run2' }),
    open('s-run2', 900),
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
