/**
 * Animated dithered dot field behind the homepage hero.
 * Started as a port of Mintlify's DitherContent. Dot clouds drift with time-based
 * noise, cloud cores glow in a blue, light blue and pink palette.
 */
'use client'

import { useEffect, useRef } from 'react'

type RGB = [number, number, number]

type Dot = {
  x: number
  y: number
  twinkle: boolean
  nextFlipAt: number
  pulseWindows: { startAt: number; endAt: number }[]
}

const PITCH = 14
const FEATHER = 0.06
const SCALE = 110
const THRESHOLD = 0.54
const BASE_ALPHA_LIGHT = 0.12
const BASE_ALPHA_DARK = 0.9
const LIGHT_BASE: RGB = [0, 0, 0]
const DARK_BASE: RGB = [72, 76, 84]
// Gradient the glowing dots sample from, by slow noise.
const PALETTE: RGB[] = [
  [102, 136, 255],
  [40, 214, 255],
  [120, 228, 255],
  [190, 140, 255],
  [255, 102, 214],
]
// Drift speeds in noise units per second.
const DRIFT = { x: 0.07, y: 0.03 }

function hashNoise(x: number, y: number) {
  let n = Math.imul(x, 0x165667b1) + Math.imul(y, 0x27d4eb2f)
  n = Math.imul(n ^ (n >>> 13), 0x4bf19f61)
  return ((n ^= n >>> 16) >>> 0) / 0xffffffff
}

function smoothstep(t: number) {
  return t * t * (3 - 2 * t)
}

function clamp01(t: number) {
  return t < 0 ? 0 : t > 1 ? 1 : t
}

function valueNoise(x: number, y: number) {
  const x0 = Math.floor(x)
  const y0 = Math.floor(y)
  const sx = smoothstep(x - x0)
  const sy = smoothstep(y - y0)
  const n00 = hashNoise(x0, y0)
  const n10 = hashNoise(x0 + 1, y0)
  const n01 = hashNoise(x0, y0 + 1)
  const n11 = hashNoise(x0 + 1, y0 + 1)
  const ix0 = n00 + (n10 - n00) * sx
  return ix0 + (n01 + (n11 - n01) * sx - ix0) * sy
}

function isDarkMode() {
  return document.documentElement.classList.contains('dark')
}

function mix({ a, b, t }: { a: RGB; b: RGB; t: number }): RGB {
  return [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ]
}

function paletteAt(t: number): RGB {
  const position = clamp01(t) * (PALETTE.length - 1)
  const index = Math.min(PALETTE.length - 2, Math.floor(position))
  return mix({ a: PALETTE[index], b: PALETTE[index + 1], t: position - index })
}

export function HeroDither({ offsetX = 0 }: { offsetX?: number }) {
  const canvasRef = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    const parent = canvas?.parentElement
    if (!canvas || !parent) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    let dark = isDarkMode()
    let width = 0
    let height = 0
    let dots: Dot[] = []
    let frame = 0
    let visible = false
    let ripples: { x: number; y: number; time: number }[] = []
    let lastRippleAt = 0
    const reducedMotion = window.matchMedia(
      '(prefers-reduced-motion: reduce)',
    ).matches

    const edgeY = (y: number) => {
      const fade = Math.min(FEATHER * window.innerHeight, height / 2)
      if (fade <= 0) return 1
      return Math.max(
        0,
        Math.min(Math.min(1, y / fade), Math.min(1, (height - y) / fade)),
      )
    }
    const edgeX = (x: number) => {
      const fade = Math.min(48, width / 8)
      if (fade <= 0) return 1
      return Math.max(
        0,
        Math.min(Math.min(1, x / fade), Math.min(1, (width - x) / fade)),
      )
    }
    const draw = (now: number) => {
      ctx.clearRect(0, 0, width, height)
      const time = reducedMotion ? 0 : now / 1000
      ripples = ripples.filter((ripple) => now - ripple.time <= 600)
      const base = dark ? DARK_BASE : LIGHT_BASE
      const baseAlpha = dark ? BASE_ALPHA_DARK : BASE_ALPHA_LIGHT
      const driftX = time * DRIFT.x
      const driftY = time * DRIFT.y
      for (const dot of dots) {
        const edge = edgeY(dot.y) * edgeX(dot.x)
        if (edge <= 0) continue
        let rippleStrength = 0
        for (const ripple of ripples) {
          const dist = Math.hypot(dot.x - ripple.x, dot.y - ripple.y)
          if (dist < 42) {
            const next = smoothstep(1 - dist / 42)
            if (next > rippleStrength) rippleStrength = next
          }
        }
        const nx = (dot.x + offsetX) / SCALE
        const ny = dot.y / SCALE
        const field =
          0.65 * valueNoise(nx + driftX, ny + driftY) +
          0.35 * valueNoise(2.3 * nx + 11.7 - 1.4 * driftX, 2.3 * ny + 5.1 + driftY)
        // Dots fade in and out at the cloud border instead of popping.
        const presence = Math.max(clamp01((field - THRESHOLD + 0.03) / 0.06), rippleStrength)
        if (presence <= 0) continue
        const pulsing = dot.pulseWindows.some(
          (window) => now >= window.startAt && now <= window.endAt,
        )
        const core = 0.85 * smoothstep(clamp01((field - 0.62) / 0.16))
        const lit = Math.max(core, +dot.twinkle, +pulsing, rippleStrength)
        const hue = valueNoise(0.004 * dot.x + 0.05 * time + 40, 0.006 * dot.y - 0.03 * time)
        const accent = paletteAt((hue - 0.2) / 0.6)
        const color = mix({ a: base, b: accent, t: lit })
        ctx.fillStyle = `rgb(${color[0]}, ${color[1]}, ${color[2]})`
        ctx.globalAlpha = (baseAlpha + (0.9 - baseAlpha) * lit) * edge * presence
        const half = lit > 0.5 ? 1.25 : 1
        ctx.fillRect(dot.x - half, dot.y - half, half * 2, half * 2)
      }
      ctx.globalAlpha = 1
    }

    const tick = (now: number) => {
      for (const dot of dots) {
        dot.pulseWindows = dot.pulseWindows.filter((window) => window.endAt >= now)
        if (now >= dot.nextFlipAt) {
          dot.twinkle = Math.random() < 0.05
          dot.nextFlipAt = now + 2200 + 3800 * Math.random()
        }
      }
      draw(now)
      frame = requestAnimationFrame(tick)
    }

    const stop = () => {
      if (frame) {
        cancelAnimationFrame(frame)
        frame = 0
      }
    }

    const layout = () => {
      const box = parent.getBoundingClientRect()
      width = window.innerWidth
      height = parent.clientHeight
      if (width <= 0 || height <= 0) return
      canvas.style.left = `${-box.left}px`
      canvas.style.top = '0px'
      canvas.style.width = `${width}px`
      canvas.style.height = `${height}px`
      const dpr = window.devicePixelRatio || 1
      canvas.width = width * dpr
      canvas.height = height * dpr
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      const next: Dot[] = []
      const now = performance.now()
      for (let x = PITCH / 2; x < width; x += PITCH) {
        for (let y = PITCH / 2; y < height; y += PITCH) {
          next.push({
            x,
            y,
            twinkle: Math.random() < 0.05,
            nextFlipAt: now + 6000 * Math.random(),
            pulseWindows: [],
          })
        }
      }
      dots = next
      draw(now)
    }

    const toLocal = (clientX: number, clientY: number) => {
      const box = canvas.getBoundingClientRect()
      return { x: clientX - box.left, y: clientY - box.top }
    }

    const onMove = (event: PointerEvent) => {
      if (reducedMotion || !visible) return
      const now = performance.now()
      const { x, y } = toLocal(event.clientX, event.clientY)
      if (x < -42 || x > width + 42 || y < -42 || y > height + 42) return
      if (now - lastRippleAt >= 16 || ripples.length === 0) {
        ripples.push({ x, y, time: now })
        if (ripples.length > 60) ripples.shift()
        lastRippleAt = now
      } else {
        ripples[ripples.length - 1] = { x, y, time: now }
      }
    }

    const onClick = (event: MouseEvent) => {
      if (reducedMotion || !visible) return
      const target = event.target
      if (
        target instanceof Element &&
        target.closest(
          'a, button, input, select, textarea, label, [role="button"], [role="link"]',
        )
      ) {
        return
      }
      const now = performance.now()
      const { x, y } = toLocal(event.clientX, event.clientY)
      if (x < 0 || x > width || y < 0 || y > height) return
      for (const dot of dots) {
        const startAt = now + 1.4 * Math.hypot(dot.x - x, dot.y - y)
        dot.pulseWindows.push({ startAt, endAt: startAt + 160 })
        if (dot.pulseWindows.length > 8) dot.pulseWindows.shift()
      }
    }

    layout()
    const resizeObserver = new ResizeObserver(layout)
    resizeObserver.observe(parent)
    const intersection = new IntersectionObserver(
      ([entry]) => {
        visible = entry.isIntersecting
        if (visible) {
          if (!frame && !reducedMotion) frame = requestAnimationFrame(tick)
        } else {
          stop()
        }
      },
      { rootMargin: '20% 0px' },
    )
    intersection.observe(canvas)
    const mutation = new MutationObserver(() => {
      dark = isDarkMode()
      draw(performance.now())
    })
    mutation.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
    })
    window.addEventListener('pointermove', onMove, { passive: true })
    window.addEventListener('click', onClick)
    window.addEventListener('resize', layout)
    return () => {
      stop()
      resizeObserver.disconnect()
      intersection.disconnect()
      mutation.disconnect()
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('click', onClick)
      window.removeEventListener('resize', layout)
    }
  }, [offsetX])

  return (
    <canvas
      ref={canvasRef}
      aria-hidden='true'
      className='pointer-events-none absolute left-0 top-0 -z-10'
    />
  )
}
