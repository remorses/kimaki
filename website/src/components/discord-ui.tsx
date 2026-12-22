/**
 * Reusable Discord-like UI for the homepage demos. Pure view: it renders one
 * scene (sidebar, header, messages, composer) and keeps no state of its own.
 * Sizes are em-based, so the font-size of the window scales everything.
 *
 * Every row shares one alignment line: icons sit in a 2.5em column (avatars,
 * the header channel icon, the composer plus), text starts right after it.
 */
'use client'

import type { CSSProperties, ReactNode } from 'react'

export type DiscordUser = {
  name: string
  color: string
  avatar?: string
  bot?: boolean
}

export type DiscordImage = {
  width: number
  height: number
  src?: string
  // Rendered instead of `src`, for mock screenshots made of HTML.
  node?: ReactNode
}

export type DiscordButton = {
  label: string
  style?: 'primary' | 'secondary' | 'success' | 'danger'
}

export type DiscordReaction = { emoji: string; count: number; me?: boolean }

export type DiscordMessage = {
  id: string
  author: DiscordUser
  time?: string
  // Discord markdown subset: **bold**, *italic*, _italic_, `code`, <#channel>,
  // <~thread>, <@user>. Lines starting with `-# ` are subtext.
  text?: string
  replyTo?: { author: DiscordUser; text: string }
  images?: DiscordImage[]
  video?: { poster: string; duration: string }
  callout?: { accent: string; text: string }
  buttons?: DiscordButton[]
  pressed?: string
  reactions?: DiscordReaction[]
  // Date separator shown above the message, like Discord's day dividers.
  dayBefore?: string
}

export type SidebarThread = {
  id: string
  name: string
  unread?: boolean
  mentions?: number
}

export type SidebarChannel = {
  id: string
  name: string
  unread?: boolean
  threads?: SidebarThread[]
}

export type Autocomplete = {
  title: string
  items: { kind: 'channel' | 'thread'; name: string; hint?: string }[]
  selected: number
}

export type DiscordScene = {
  channels: SidebarChannel[]
  sidebar: boolean
  active: string
  messages: Record<string, DiscordMessage[]>
  typing: string[]
  draft: string
  autocomplete: Autocomplete | null
}

const CSS = `
@keyframes kd-in { from { opacity: 0; transform: translateY(0.45em) } to { opacity: 1; transform: none } }
@keyframes kd-pop { 0% { opacity: 0; transform: scale(0.3) } 65% { opacity: 1; transform: scale(1.18) } 100% { transform: scale(1) } }
@keyframes kd-caret { 50% { opacity: 0 } }
@keyframes kd-dot { 0%, 70%, 100% { opacity: 0.35; transform: none } 35% { opacity: 1; transform: translateY(-0.15em) } }
@keyframes kd-zoom { from { transform: scale(1) } to { transform: scale(1.14) translate(-2%, -1.5%) } }
@keyframes kd-play { from { width: 0 } to { width: 100% } }
.kd-in { animation: kd-in 320ms cubic-bezier(0.2, 0.8, 0.2, 1) both }
.kd-pop { animation: kd-pop 380ms cubic-bezier(0.2, 0.8, 0.2, 1) both }
@keyframes kd-progress { from { transform: scaleX(var(--from)) } to { transform: scaleX(var(--to)) } }
.kd-progress { animation: kd-progress linear forwards }
@media (prefers-reduced-motion: no-preference) {
  .kd-zoom { animation: kd-zoom 6s ease-in-out infinite alternate }
  .kd-play { animation: kd-play 5s linear infinite }
}
@media (prefers-reduced-motion: reduce) { .kd-in, .kd-pop { animation: none } }
`

function findConversation(scene: DiscordScene, id: string) {
  for (const channel of scene.channels) {
    if (channel.id === id) return { channel, thread: null }
    const thread = channel.threads?.find((item) => item.id === id)
    if (thread) return { channel, thread }
  }
  return null
}

// One window of Discord. The parent sets the width; `height` is in em.
export function DiscordWindow({ scene, height, fontSize, className = '' }: {
  scene: DiscordScene
  height: string
  fontSize: string
  className?: string
}) {
  const found = findConversation(scene, scene.active)
  const channelName = found?.channel.name ?? scene.active
  const threadName = found?.thread?.name
  const messages = scene.messages[scene.active] ?? []
  const style: CSSProperties = {
    fontFamily: 'Inter, "Inter Variable", system-ui, -apple-system, "Segoe UI", sans-serif',
    fontSynthesis: 'none',
    fontSize,
    height,
  }
  return (
    <div
      aria-hidden='true'
      className={`flex w-full select-none overflow-hidden rounded-[0.75em] bg-[#313338] text-[#dbdee1] shadow-[0_1em_3em_rgba(0,0,0,0.3)] ring-1 ring-white/10 ${className}`}
      style={style}
    >
      <style href='kimaki-discord-ui' precedence='default'>{CSS}</style>
      {scene.sidebar && <Sidebar scene={scene} />}
      <div className='flex min-w-0 flex-1 flex-col'>
        <Header channel={channelName} thread={threadName} />
        <MessageList key={scene.active} messages={messages} intro={<Intro channel={channelName} thread={threadName} />} />
        <Composer
          placeholder={threadName ? `Message ${threadName}` : `Message #${channelName}`}
          draft={scene.draft}
          typing={scene.typing}
          autocomplete={scene.autocomplete}
        />
      </div>
    </div>
  )
}

function Sidebar({ scene }: { scene: DiscordScene }) {
  return (
    <div className='hidden w-[12.5em] shrink-0 flex-col bg-[#2b2d31] @min-[34rem]:flex'>
      <div className='flex h-[3em] shrink-0 items-center justify-between px-[1em] font-semibold text-white shadow-[0_1px_0_rgba(0,0,0,0.25)]'>
        Kimaki
        <span className='text-[#b5bac1]'><ChevronIcon /></span>
      </div>
      <div className='min-h-0 flex-1 overflow-hidden px-[0.5em] pt-[0.9em]'>
        <div className='mb-[0.3em] flex items-center gap-[0.2em] px-[0.25em] text-[0.72em] font-semibold tracking-[0.03em] text-[#949ba4] uppercase'>
          <ChevronIcon />
          Projects
        </div>
        {scene.channels.map((channel) => (
          <div key={channel.id} className='mb-[0.15em]'>
            <div
              className={[
                'relative flex h-[2.15em] items-center gap-[0.45em] rounded-[0.3em] px-[0.5em] font-medium',
                channel.id === scene.active ? 'bg-[#404249] text-white' : channel.unread ? 'font-semibold text-[#f2f3f5]' : 'text-[#949ba4]',
              ].join(' ')}
            >
              {channel.unread && channel.id !== scene.active && (
                <span className='absolute top-1/2 -left-[0.5em] h-[0.5em] w-[0.25em] -translate-y-1/2 rounded-r-full bg-white' />
              )}
              <span className='shrink-0 text-[#80848e]'><HashIcon /></span>
              <span className='truncate'>{channel.name}</span>
            </div>
            {(channel.threads ?? []).map((thread, index, threads) => (
              <ThreadRow
                key={thread.id}
                thread={thread}
                active={thread.id === scene.active}
                last={index === threads.length - 1}
              />
            ))}
          </div>
        ))}
      </div>
    </div>
  )
}

// Discord draws the thread tree as one spine under the channel icon, with a
// rounded branch into each thread row. Same path as Discord's own spine svg.
function ThreadRow({ thread, active, last }: { thread: SidebarThread; active: boolean; last: boolean }) {
  const unread = !active && (thread.unread || Boolean(thread.mentions))
  return (
    <div className='kd-in relative flex h-[2.15em] items-center pl-[1.95em] text-[#4e5058]'>
      {unread && <span className='kd-pop absolute top-1/2 -left-[0.5em] h-[0.5em] w-[0.25em] -translate-y-1/2 rounded-r-full bg-white' />}
      <span className={`absolute top-0 left-[1.07em] w-[0.125em] bg-current ${last ? 'h-[calc(50%-0.55em)]' : 'bottom-0'}`} />
      <svg className='absolute top-[calc(50%-0.625em)] left-[1.07em]' width='0.75em' height='0.6875em' viewBox='0 0 12 11' fill='none' aria-hidden='true'>
        <path
          fill='currentColor'
          d='M11 9H4C2.9 9 2 8.1 2 7V1C2 .45 1.55 0 1 0S0 .45 0 1v6c0 2.2 1.8 4 4 4h7c.55 0 1-.45 1-1s-.45-1-1-1Z'
        />
      </svg>
      <div
        className={[
          'flex h-[1.95em] min-w-0 flex-1 items-center gap-[0.4em] rounded-[0.3em] px-[0.5em] font-medium',
          active ? 'bg-[#404249] text-white' : unread ? 'font-semibold text-[#f2f3f5]' : 'text-[#949ba4]',
        ].join(' ')}
      >
        <span className='min-w-0 flex-1 truncate'>{thread.name}</span>
        {!active && Boolean(thread.mentions) && (
          <span className='kd-pop flex h-[1.15em] min-w-[1.15em] shrink-0 items-center justify-center rounded-full bg-[#f23f43] px-[0.3em] text-[0.75em] leading-none font-bold text-white'>
            {thread.mentions}
          </span>
        )}
      </div>
    </div>
  )
}

function Header({ channel, thread }: { channel: string; thread?: string }) {
  return (
    <div className='flex h-[3em] shrink-0 items-center gap-[0.9em] px-[1em] shadow-[0_1px_0_rgba(0,0,0,0.25)]'>
      <span className='flex w-[2.5em] shrink-0 justify-center text-[#80848e]'>
        {thread ? <ThreadIcon size='1.3em' /> : <HashIcon size='1.4em' />}
      </span>
      <div className='flex min-w-0 flex-1 items-center gap-[0.45em] font-semibold text-[#f2f3f5]'>
        {thread ? (
          <>
            <span className='shrink-0 font-medium text-[#949ba4]'>{channel}</span>
            <span className='shrink-0 text-[#4e5058]'>›</span>
            <span className='truncate'>{thread}</span>
          </>
        ) : (
          <span className='truncate'>{channel}</span>
        )}
      </div>
      <div className='hidden shrink-0 items-center gap-[0.9em] text-[#b5bac1] @min-[34rem]:flex'>
        <BellIcon />
        <MembersIcon />
      </div>
    </div>
  )
}

function MessageList({ messages, intro }: { messages: DiscordMessage[]; intro: ReactNode }) {
  // Anchored to the bottom: new messages push old ones out of the top, like a live chat.
  return (
    <div className='flex min-h-0 flex-1 flex-col justify-end overflow-hidden pb-[0.6em] [mask-image:linear-gradient(to_bottom,transparent,black_3em)]'>
      {intro}
      {messages.map((message, index) => {
        const previous = messages[index - 1]
        // A message with its own time starts a new group, like Discord after a pause.
        const grouped = Boolean(
          previous && previous.author.name === message.author.name && !message.replyTo && !message.dayBefore && !message.time,
        )
        return <MessageRow key={message.id} message={message} grouped={grouped} />
      })}
    </div>
  )
}

function Intro({ channel, thread }: { channel: string; thread?: string }) {
  return (
    <div className='flex shrink-0 gap-[0.9em] px-[1em] pb-[0.4em]'>
      <span className='flex size-[2.5em] shrink-0 items-center justify-center rounded-full bg-[#41434a] text-[#dbdee1]'>
        {thread ? <ThreadIcon size='1.35em' /> : <HashIcon size='1.5em' />}
      </span>
      <div className='min-w-0'>
        <div className='truncate text-[1.35em] leading-[1.3] font-bold text-white'>{thread ?? `Welcome to #${channel}`}</div>
        <div className='text-[0.875em] text-[#b5bac1]'>
          {thread ? `A Kimaki session in #${channel}` : `The ${channel} project. Kimaki works in its folder.`}
        </div>
      </div>
    </div>
  )
}

function MessageRow({ message, grouped }: { message: DiscordMessage; grouped: boolean }) {
  const { author } = message
  return (
    <div className={`kd-in shrink-0 ${grouped ? 'pt-[0.2em]' : 'pt-[1em]'}`}>
      {message.dayBefore && <DayDivider label={message.dayBefore} />}
      {message.replyTo && <ReplyPreview author={message.replyTo.author} text={message.replyTo.text} />}
      <div className='flex gap-[0.9em] px-[1em]'>
        <div className='w-[2.5em] shrink-0'>{!grouped && <Avatar user={author} size='2.5em' />}</div>
        <div className='min-w-0 flex-1'>
          {!grouped && (
            <div className='flex items-baseline gap-[0.4em] leading-[1.4]'>
              <span className='font-semibold' style={{ color: author.bot ? '#f2f3f5' : author.color }}>
                {author.name}
              </span>
              {author.bot && (
                <span className='relative -top-[0.1em] rounded-[0.25em] bg-[#5865f2] px-[0.3em] text-[0.62em] leading-[1.5] font-semibold text-white'>
                  APP
                </span>
              )}
              {message.time && <span className='text-[0.75em] text-[#949ba4]'>{message.time}</span>}
            </div>
          )}
          {message.text && <MessageText text={message.text} />}
          {message.images && <Gallery images={message.images} />}
          {message.video && <Video poster={message.video.poster} duration={message.video.duration} />}
          {message.callout && (
            <div
              className='kd-in mt-[0.4em] max-w-[28em] rounded-[0.5em] border-l-[0.25em] bg-[#2b2d31] px-[0.85em] py-[0.6em] leading-[1.45]'
              style={{ borderColor: message.callout.accent }}
            >
              <Inline text={message.callout.text} />
            </div>
          )}
          {message.buttons && <Buttons buttons={message.buttons} pressed={message.pressed} />}
          {message.reactions && message.reactions.length > 0 && <Reactions reactions={message.reactions} />}
        </div>
      </div>
    </div>
  )
}

function DayDivider({ label }: { label: string }) {
  return (
    <div className='mx-[1em] mb-[0.6em] flex items-center gap-[0.6em] text-[0.72em] font-semibold text-[#949ba4]'>
      <span className='h-px flex-1 bg-[#3f4147]' />
      {label}
      <span className='h-px flex-1 bg-[#3f4147]' />
    </div>
  )
}

function ReplyPreview({ author, text }: { author: DiscordUser; text: string }) {
  return (
    <div className='flex h-[1.45em] items-center pr-[1em] pl-[2.55em] text-[0.875em]'>
      <span className='mt-[0.65em] mr-[0.3em] h-[0.6em] w-[2.15em] shrink-0 self-start rounded-tl-[0.4em] border-t-2 border-l-2 border-[#4e5058]' />
      <Avatar user={author} size='1.1em' />
      <span className='ml-[0.3em] shrink-0 font-semibold' style={{ color: author.bot ? '#f2f3f5' : author.color }}>
        {author.name}
      </span>
      <span className='ml-[0.35em] truncate text-[#b5bac1]'>
        <Inline text={text.replace(/^-# /gm, '').split('\n')[0]} />
      </span>
    </div>
  )
}

function Avatar({ user, size }: { user: DiscordUser; size: string }) {
  if (user.avatar) {
    return <img src={user.avatar} alt='' className='m-0 shrink-0 rounded-full object-cover' style={{ width: size, height: size }} />
  }
  return (
    <span
      className='flex shrink-0 items-center justify-center rounded-full font-semibold text-white'
      style={{ width: size, height: size, backgroundColor: user.color }}
    >
      <span style={{ fontSize: `calc(${size} * 0.42)` }}>{user.name[0]}</span>
    </span>
  )
}

function MessageText({ text }: { text: string }) {
  return (
    <div className='leading-[1.45]'>
      {text.split('\n').map((line, index) => {
        if (line.startsWith('-# ')) {
          return (
            <div key={index} className='text-[0.8125em] leading-[1.6] text-[#949ba4]'>
              <Inline text={line.slice(3)} />
            </div>
          )
        }
        if (!line) return <div key={index} className='h-[0.45em]' />
        return (
          <div key={index}>
            <Inline text={line} />
          </div>
        )
      })}
    </div>
  )
}

export const INLINE_TOKEN = /(\*\*[^*]+\*\*|\*[^*]+\*|\b_[^_]+_\b|`[^`]+`|<[#~@][^>]+>)/g

function Inline({ text }: { text: string }) {
  return (
    <>
      {text.split(INLINE_TOKEN).map((part, index) => {
        if (!part) return null
        if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
          return <strong key={index} className='font-semibold text-[#f2f3f5]'>{part.slice(2, -2)}</strong>
        }
        if ((part.startsWith('*') && part.endsWith('*')) || (part.startsWith('_') && part.endsWith('_'))) {
          return part.length > 2 ? <em key={index} className='italic'>{part.slice(1, -1)}</em> : part
        }
        if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
          return (
            <code key={index} className='rounded-[0.25em] bg-[#1e1f22] px-[0.3em] py-[0.08em] font-mono text-[0.86em] text-[#dbdee1]'>
              {part.slice(1, -1)}
            </code>
          )
        }
        if (part.startsWith('<') && part.endsWith('>')) return <Mention key={index} token={part} />
        return <span key={index}>{part}</span>
      })}
    </>
  )
}

function Mention({ token }: { token: string }) {
  const kind = token[1]
  const name = token.slice(2, -1)
  return (
    <span className='inline-flex items-baseline gap-[0.15em] rounded-[0.25em] bg-[#5865f2]/30 px-[0.2em] font-medium whitespace-nowrap text-[#c9cdfb]'>
      {kind === '#' && <span className='self-center'><HashIcon size='0.95em' /></span>}
      {kind === '~' && <span className='self-center'><ThreadIcon size='0.95em' /></span>}
      {kind === '@' ? `@${name}` : name}
    </span>
  )
}

function Gallery({ images }: { images: DiscordImage[] }) {
  const single = images.length === 1
  return (
    <div
      className='mt-[0.4em] grid max-w-[30em] gap-[0.3em]'
      style={{ gridTemplateColumns: `repeat(${images.length}, minmax(0, 1fr))`, maxWidth: single ? '24em' : undefined }}
    >
      {images.map((image, index) => (
        <div
          key={index}
          className='kd-in relative overflow-hidden rounded-[0.5em] bg-[#2b2d31]'
          style={{ aspectRatio: `${image.width} / ${image.height}`, animationDelay: `${index * 110}ms` }}
        >
          {image.node ?? <img src={image.src} alt='' className='m-0 block size-full object-cover' />}
        </div>
      ))}
    </div>
  )
}

function Video({ poster, duration }: { poster: string; duration: string }) {
  return (
    <div className='kd-in relative mt-[0.4em] aspect-video w-full max-w-[24em] overflow-hidden rounded-[0.5em] bg-black'>
      <img
        src={poster}
        alt=''
        className='kd-zoom m-0 block size-full object-cover'
      />
      <div className='absolute inset-x-0 bottom-0 flex items-center gap-[0.6em] bg-gradient-to-t from-black/80 to-transparent px-[0.7em] pt-[1.5em] pb-[0.5em] text-white'>
        <PlayIcon />
        <span className='relative h-[0.25em] flex-1 overflow-hidden rounded-full bg-white/25'>
          <span className='kd-play absolute inset-y-0 left-0 w-1/3 rounded-full bg-white' />
        </span>
        <span className='text-[0.75em] font-medium tabular-nums'>{duration}</span>
      </div>
    </div>
  )
}

const BUTTON_COLORS = {
  primary: 'bg-[#5865f2]',
  secondary: 'bg-[#4e5058]',
  success: 'bg-[#248046]',
  danger: 'bg-[#da373c]',
} as const

function Buttons({ buttons, pressed }: { buttons: DiscordButton[]; pressed?: string }) {
  return (
    <div className='kd-in mt-[0.5em] flex flex-wrap gap-[0.5em]'>
      {buttons.map((button) => {
        const isPressed = pressed === button.label
        return (
          <span
            key={button.label}
            className={[
              'flex h-[2.25em] items-center rounded-[0.5em] px-[1em] text-[0.875em] font-medium text-white transition-[transform,opacity,box-shadow] duration-200',
              BUTTON_COLORS[button.style ?? 'secondary'],
              isPressed ? 'scale-95 ring-2 ring-white/70' : '',
              pressed && !isPressed ? 'opacity-45' : '',
            ].join(' ')}
          >
            {button.label}
          </span>
        )
      })}
    </div>
  )
}

function Reactions({ reactions }: { reactions: DiscordReaction[] }) {
  return (
    <div className='mt-[0.35em] flex flex-wrap gap-[0.3em]'>
      {reactions.map((reaction) => (
        <span
          key={reaction.emoji}
          className={[
            'kd-pop flex h-[1.7em] items-center gap-[0.35em] rounded-[0.5em] border px-[0.45em]',
            reaction.me ? 'border-[#5865f2] bg-[#5865f2]/20' : 'border-transparent bg-[#2b2d31]',
          ].join(' ')}
        >
          <span className='text-[0.95em]'>{reaction.emoji}</span>
          <span className='text-[0.8em] font-semibold text-[#dbdee1]'>{reaction.count}</span>
        </span>
      ))}
    </div>
  )
}

function Composer({ placeholder, draft, typing, autocomplete }: {
  placeholder: string
  draft: string
  typing: string[]
  autocomplete: Autocomplete | null
}) {
  return (
    <div className='relative shrink-0 px-[0.75em]'>
      {autocomplete && <AutocompleteMenu menu={autocomplete} />}
      <div className='flex min-h-[2.9em] items-center gap-[0.9em] rounded-[0.5em] bg-[#383a40] pr-[0.9em] pl-[0.25em]'>
        <span className='flex w-[2.5em] shrink-0 justify-center text-[#b5bac1]'><PlusCircleIcon /></span>
        <div className='min-w-0 flex-1 py-[0.7em] leading-[1.45]'>
          {draft ? (
            <>
              <Inline text={draft} />
              <span className='ml-px inline-block h-[1.1em] w-[2px] translate-y-[0.2em] bg-[#dbdee1]' style={{ animation: 'kd-caret 1s steps(1) infinite' }} />
            </>
          ) : (
            <span className='block truncate text-[#6d6f78]'>{placeholder}</span>
          )}
        </div>
        <span className='flex shrink-0 items-center gap-[0.8em] text-[#b5bac1]'>
          <GifIcon />
          <EmojiIcon />
        </span>
      </div>
      <div className='flex h-[1.75em] items-center pl-[0.35em] text-[0.8em]'>
        {typing.length > 0 && (
          <>
            <span className='mr-[0.45em] inline-flex gap-[0.2em]'>
              {[0, 1, 2].map((dot) => (
                <span
                  key={dot}
                  className='size-[0.4em] rounded-full bg-[#dbdee1]'
                  style={{ animation: `kd-dot 1.2s ${dot * 160}ms ease-in-out infinite` }}
                />
              ))}
            </span>
            <span className='font-semibold text-[#dbdee1]'>{typing.join(' and ')}</span>
            <span className='ml-[0.3em] text-[#b5bac1]'>{typing.length > 1 ? 'are' : 'is'} typing...</span>
          </>
        )}
      </div>
    </div>
  )
}

function AutocompleteMenu({ menu }: { menu: Autocomplete }) {
  return (
    <div className='kd-in absolute inset-x-[0.75em] bottom-full z-10 mb-[0.4em] rounded-[0.5em] bg-[#2b2d31] p-[0.4em] shadow-[0_0.5em_1.5em_rgba(0,0,0,0.4)] ring-1 ring-black/30'>
      <div className='px-[0.5em] pt-[0.2em] pb-[0.35em] text-[0.72em] font-semibold tracking-[0.03em] text-[#949ba4] uppercase'>
        {menu.title}
      </div>
      {menu.items.map((item, index) => (
        <div
          key={item.name}
          className={`flex h-[2.1em] items-center gap-[0.5em] rounded-[0.3em] px-[0.5em] ${index === menu.selected ? 'bg-[#404249] text-white' : 'text-[#b5bac1]'}`}
        >
          <span className='text-[#80848e]'>{item.kind === 'thread' ? <ThreadIcon size='1.1em' /> : <HashIcon />}</span>
          <span className='flex-1 truncate font-medium'>{item.name}</span>
          {item.hint && <span className='text-[0.8em] text-[#949ba4]'>{item.hint}</span>}
        </div>
      ))}
    </div>
  )
}

function HashIcon({ size = '1.2em' }: { size?: string }) {
  return (
    <svg width={size} height={size} viewBox='0 0 24 24' fill='none' aria-hidden='true'>
      <path
        fill='currentColor'
        fillRule='evenodd'
        clipRule='evenodd'
        d='M10.99 3.16A1 1 0 1 0 9 2.84L8.15 8H4a1 1 0 0 0 0 2h3.82l-.67 4H3a1 1 0 1 0 0 2h3.82l-.8 4.84a1 1 0 0 0 1.97.32L8.85 16h4.97l-.8 4.84a1 1 0 0 0 1.97.32l.86-5.16H20a1 1 0 1 0 0-2h-3.82l.67-4H21a1 1 0 1 0 0-2h-3.82l.8-4.84a1 1 0 1 0-1.97-.32L15.15 8h-4.97l.8-4.84ZM14.15 14H9.18l.67-4h4.97l-.67 4Z'
      />
    </svg>
  )
}

function ThreadIcon({ size = '1em' }: { size?: string }) {
  return (
    <svg width={size} height={size} viewBox='0 0 24 24' fill='none' aria-hidden='true'>
      <path
        fill='currentColor'
        d='M12 2.81a1 1 0 0 1 0-1.41l.36-.36a1 1 0 0 1 1.41 0l9.2 9.2a1 1 0 0 1 0 1.4l-.7.7a1 1 0 0 1-1.3.13l-9.54-6.72a1 1 0 0 1-.08-1.58l1-1L12 2.8ZM12 21.2a1 1 0 0 1 0 1.41l-.35.35a1 1 0 0 1-1.41 0l-9.2-9.19a1 1 0 0 1 0-1.41l.7-.7a1 1 0 0 1 1.3-.12l9.54 6.72a1 1 0 0 1 .07 1.58l-1 1 .35.36ZM15.66 16.8a1 1 0 0 1-1.38.28l-8.49-5.66A1 1 0 1 1 6.9 9.76l8.49 5.65a1 1 0 0 1 .27 1.39ZM17.1 14.25a1 1 0 1 0 1.11-1.66L9.73 6.93a1 1 0 0 0-1.11 1.66l8.49 5.66Z'
      />
    </svg>
  )
}

function ChevronIcon() {
  return (
    <svg width='1em' height='1em' viewBox='0 0 24 24' fill='none' aria-hidden='true'>
      <path fill='currentColor' d='M5.3 9.3a1 1 0 0 1 1.4 0l5.3 5.29 5.3-5.3a1 1 0 1 1 1.4 1.42l-6 6a1 1 0 0 1-1.4 0l-6-6a1 1 0 0 1 0-1.42Z' />
    </svg>
  )
}

function BellIcon() {
  return (
    <svg width='1.25em' height='1.25em' viewBox='0 0 24 24' fill='none' aria-hidden='true'>
      <path
        fill='currentColor'
        d='M9.2 21.05a2.99 2.99 0 0 0 5.6 0H9.2ZM12 2a1 1 0 0 1 1 1v.18A7 7 0 0 1 19 10v5.76l1.7 2.55A1 1 0 0 1 19.87 20H4.13a1 1 0 0 1-.83-1.69L5 15.76V10a7 7 0 0 1 6-6.82V3a1 1 0 0 1 1-1Z'
      />
    </svg>
  )
}

function MembersIcon() {
  return (
    <svg width='1.25em' height='1.25em' viewBox='0 0 24 24' fill='none' aria-hidden='true'>
      <path
        fill='currentColor'
        d='M14.5 8a3 3 0 1 0-3-3 3 3 0 0 0 3 3ZM7 9a2.5 2.5 0 1 0-2.5-2.5A2.5 2.5 0 0 0 7 9Zm7.5 3c-3.05 0-5.5 2.2-5.5 5v2h14v-2c0-2.8-2.45-5-5.5-5ZM6.5 14c-.54 0-1.05.08-1.54.24A4.9 4.9 0 0 0 3 19v2h3v-2c0-1.77.7-3.37 1.84-4.55A6.3 6.3 0 0 0 6.5 14Z'
      />
    </svg>
  )
}

function PlusCircleIcon() {
  return (
    <svg width='1.45em' height='1.45em' viewBox='0 0 24 24' fill='none' aria-hidden='true'>
      <circle cx='12' cy='12' r='11' fill='currentColor' />
      <path d='M12 7v10M7 12h10' stroke='#383a40' strokeWidth='2.2' strokeLinecap='round' />
    </svg>
  )
}

function GifIcon() {
  return (
    <svg width='1.3em' height='1.3em' viewBox='0 0 24 24' fill='none' aria-hidden='true'>
      <path
        fill='currentColor'
        fillRule='evenodd'
        clipRule='evenodd'
        d='M5 4a3 3 0 0 0-3 3v10a3 3 0 0 0 3 3h14a3 3 0 0 0 3-3V7a3 3 0 0 0-3-3H5Zm2.5 5.5H9V11H7.5v2H9v1.5H7.25A1.75 1.75 0 0 1 5.5 12.75v-1.5A1.75 1.75 0 0 1 7.25 9.5h.25Zm4 0H13v5h-1.5v-5Zm3 0H19V11h-2.5v1H18v1.5h-1.5V16H15v-6.5Z'
      />
    </svg>
  )
}

function EmojiIcon() {
  return (
    <svg width='1.3em' height='1.3em' viewBox='0 0 24 24' fill='none' aria-hidden='true'>
      <path
        fill='currentColor'
        fillRule='evenodd'
        clipRule='evenodd'
        d='M12 23a11 11 0 1 0 0-22 11 11 0 0 0 0 22ZM6.5 12.5a1 1 0 0 1 1 1c0 2.3 2.02 4 4.5 4s4.5-1.7 4.5-4a1 1 0 1 1 2 0c0 3.4-2.92 6-6.5 6s-6.5-2.6-6.5-6a1 1 0 0 1 1-1ZM10 10a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0Zm7 0a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0Z'
      />
    </svg>
  )
}

function PlayIcon() {
  return (
    <svg width='1em' height='1em' viewBox='0 0 24 24' fill='none' aria-hidden='true'>
      <path fill='currentColor' d='M8 5.14v13.72a1 1 0 0 0 1.5.86l11-6.86a1 1 0 0 0 0-1.72l-11-6.86A1 1 0 0 0 8 5.14Z' />
    </svg>
  )
}
