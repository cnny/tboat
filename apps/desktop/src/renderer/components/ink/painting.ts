import type { SkinPreference } from '../../../shared/types'
import amber from '@tboat/design-system/assets/ink/amber.webp'
import coral from '@tboat/design-system/assets/ink/coral.webp'
import graphite from '@tboat/design-system/assets/ink/graphite.webp'
import harbor from '@tboat/design-system/assets/ink/harbor.webp'
import ink from '@tboat/design-system/assets/ink/ink.webp'
import iris from '@tboat/design-system/assets/ink/iris.webp'
import pine from '@tboat/design-system/assets/ink/pine.webp'
import river from '@tboat/design-system/assets/ink/river.webp'
import rose from '@tboat/design-system/assets/ink/rose.webp'
import summit from '@tboat/design-system/assets/ink/summit.webp'
import terracotta from '@tboat/design-system/assets/ink/terracotta.webp'
import { prepareBirds } from './birds'
import { prepareVessel } from './boats'
import { prepareKoi } from './koi'
import { prepareSeasons } from './seasons'
import { atmosphere } from './weather'

export type Painting = Exclude<SkinPreference, 'shuimo'> | 'river' | 'summit'

// Pigment is applied to the daylight painting. The same night filter covers the full scene.
export const paintings: Record<Painting, [url: string, pigment: string]> = {
  river: [river, '#53676b'],
  summit: [summit, '#53676b'],
  harbor: [harbor, '#226473'],
  iris: [iris, '#63558f'],
  coral: [coral, '#b4492f'],
  rose: [rose, '#9f435e'],
  terracotta: [terracotta, '#914d31'],
  pine: [pine, '#246752'],
  ink: [ink, '#355c87'],
  amber: [amber, '#8b5c13'],
  graphite: [graphite, '#414e59']
}

interface Ripple {
  x: number
  y: number
  start: number
  radius: number
}

function drawRipples(ctx: CanvasRenderingContext2D, drops: Ripple[], time: number, pigment: string) {
  while (drops.length && time - drops[0].start > 2.1) drops.shift()
  if (!drops.length) return
  ctx.save()
  for (const drop of drops) {
    for (let i = 0; i < 3; i++) {
      const age = (time - drop.start - 0.24 * i) / 1.62
      if (age <= 0 || age >= 1) continue
      const radius = drop.radius * (1 - (1 - age) ** 2)
      ctx.lineWidth = 1.25 - age * 0.72
      ctx.strokeStyle = pigment
      ctx.globalAlpha = (1 - age) * 0.56
      ctx.beginPath()
      ctx.ellipse(drop.x, drop.y, radius, radius * 0.154, 0, -0.35, 2.9)
      ctx.stroke()
      ctx.beginPath()
      ctx.ellipse(drop.x, drop.y, radius, radius * 0.154, 0, 3.3, 5.8)
      ctx.stroke()
      ctx.strokeStyle = '#fff'
      ctx.globalAlpha = (1 - age) * 0.87
      ctx.beginPath()
      ctx.ellipse(drop.x, drop.y + 0.85, radius, radius * 0.154, 0, 0.3, 2.93)
      ctx.stroke()
    }
  }
  ctx.restore()
}

export function preparePainting(ctx: CanvasRenderingContext2D, image: HTMLImageElement, painting: Painting) {
  const { width, height } = ctx.canvas
  const source = new OffscreenCanvas(width, height)
  const scene = source.getContext('2d', { willReadFrequently: true })!
  const scale = width / 864
  const pigment = paintings[painting][1]
  const drops: Ripple[] = []

  // Extract foreground subjects and paint in the exposed paper once, before the first frame.
  scene.scale(scale, scale)
  scene.drawImage(image, 0, 0, 864, height / scale)
  ctx.setTransform(scale, 0, 0, scale, 0, 0)
  const birds = prepareBirds(scene, ctx, painting)
  const boat = prepareVessel(scene, ctx, painting)
  const koi = prepareKoi(scene, ctx, painting)
  const season = prepareSeasons(scene, ctx, painting)
  const wind = atmosphere(ctx, painting, pigment)
  const base = source.transferToImageBitmap()

  function draw(time: number) {
    ctx.drawImage(base, 0, 0, 864, height / scale)
    wind(time)
    boat(time)
    birds(time)
    season(time)
    koi(time)
    drawRipples(ctx, drops, time, pigment)
  }

  function ripple(event: PointerEvent, time: number) {
    if (painting === 'summit') return
    const click = event.type === 'pointerdown'
    const prev = drops.at(-1)
    if (prev && !click && time - prev.start < 0.18) return
    const rect = ctx.canvas.getBoundingClientRect()
    const x = (event.clientX - rect.left) / rect.width * 864
    const y = (event.clientY - rect.top) / rect.height * 288
    if (x < 0 || x > 864 || y < (painting === 'coral' ? 105 : 211) || y > 288) return
    if (prev && !click && Math.hypot(prev.x - x, prev.y - y) < 24) return
    drops.push({ x, y, start: time, radius: click ? 64 : 32 })
    if (drops.length > 6) drops.shift()
  }

  return { draw, ripple, dispose: () => base.close() }
}
