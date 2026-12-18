import type { Painting } from './painting'

const { sin, cos, PI } = Math

function clamp(value: number) {
  return Math.max(0, Math.min(1, value))
}

function ripple(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  progress: number,
  size: number,
  ink: string
) {
  if (progress < 0 || progress >= 1) return
  ctx.strokeStyle = ink
  ctx.lineWidth = 0.84 - 0.46 * progress
  ctx.globalAlpha = 0.64 * (1 - progress) ** 1.35
  const radius = 2 + size * (1 - (1 - progress) ** 1.6)
  ctx.beginPath()
  ctx.ellipse(x, y, radius, radius * 0.134, 0, -0.34, 2.3)
  ctx.stroke()
  ctx.beginPath()
  ctx.ellipse(x, y, radius * 1.02, radius * 0.12, 0, 2.62, 5.7)
  ctx.stroke()
}

function prepareCrane(
  scene: OffscreenCanvasRenderingContext2D,
  ctx: CanvasRenderingContext2D,
  scale: number
): (time: number) => void {
  // Separate the painted head once, feathering the seam at the bend in the neck.
  // ImageData uses physical pixels even when the scene has a scaling transform.
  const left = Math.round(573 * scale)
  const top = Math.round(192 * scale)
  const width = Math.round(39 * scale)
  const height = Math.round(56 * scale)
  const head = new OffscreenCanvas(width, height)
  const pen = head.getContext('2d')
  if (!pen) throw new Error('Unable to create crane canvas')
  const plate = scene.getImageData(left, top, width, height)
  const pixels = plate.data
  const lifted = pen.createImageData(width, height)
  for (let row = 0; row < height; row++) {
    const y = (top + row) / scale
    for (let column = 0; column < width; column++) {
      const x = (left + column) / scale
      if (y < 194 || (y < 203 && x < 587) || (y > 210 && x > 597) || (y > 224 && x > 588)) continue
      const index = (row * width + column) * 4
      const dark = Math.min(pixels[index], pixels[index + 1], pixels[index + 2])
      const coverage = clamp((228 - dark) / 44)
      if (!coverage) continue
      const weight = coverage * clamp((608 - x) / 4)
      for (let channel = index; channel < index + 3; channel++) {
        lifted.data[channel] = pixels[channel]
        pixels[channel] += (247 - pixels[channel]) * weight
      }
      lifted.data[index + 3] = 255 * coverage * clamp((611 - x) / 4)
    }
  }
  pen.putImageData(lifted, 0, 0)
  scene.putImageData(plate, left, top)

  const snow = Array.from({ length: 83 }, (_, i) => ({
    startX: i * 239.6,
    startY: (i * 81.86) % 310,
    depth: 0.28 + 0.72 * ((i * 0.618) % 1),
    phase: i * 1.493
  }))
  return time => {
    ctx.save()
    const cycle = (time + 2.75) % 5.8
    const lift = clamp((cycle - 0.75) / 1.42) * clamp((5.8 - cycle) / 1.55)
    const angle = (0.188 + 0.016 * sin(4 * time)) * lift * lift * (3 - 2 * lift)
    ctx.save()
    ctx.translate(606, 201)
    ctx.rotate(angle)
    ctx.drawImage(head, left / scale - 606, top / scale - 201, width / scale, height / scale)
    ctx.restore()
    ripple(ctx, 578, 248.5, cycle / 3.12, 62, '#476480')
    ripple(ctx, 578, 248.5, (cycle - 0.44) / 2.82, 43, '#527089')
    ripple(ctx, 578, 248.5, (cycle - 1.16) / 2.27, 26, '#7892a6')
    for (const { startX, startY, depth, phase } of snow) {
      const y = (startY + time * (9 + 23 * depth)) % 310 - 10
      const wind = 14 * sin(0.73 * time + phase) + 6 * sin(1.96 * time + phase)
      const drift = startX - time * (5 + 11 * depth) + wind
      const x = ((drift % 900 + 900) % 900) - 18
      ctx.globalAlpha = (0.32 + 0.29 * depth + 0.12 * sin(phase + 1.6 * time)) * clamp((292 - y) / 40)
      ctx.fillStyle = y < 185 && x < 515 ? '#c4cfdb' : '#fcfdff'
      ctx.beginPath()
      ctx.ellipse(x, y, depth * 1.4, depth * 1.85, 0.54 + 0.45 * sin(phase + time), 0, 2 * PI)
      ctx.fill()
    }
    ctx.restore()
  }
}

export function prepareSeasons(
  scene: OffscreenCanvasRenderingContext2D,
  ctx: CanvasRenderingContext2D,
  skin: Painting
): (time: number) => void {
  const scale = scene.canvas.width / 864
  if (skin === 'graphite') return prepareCrane(scene, ctx, scale)
  if (skin !== 'rose' && skin !== 'amber') return () => {}

  const blossom = skin === 'rose'
  if (blossom) {
    // Replace the detached petals in the original with adjacent paper before animating them.
    const petals = [[339, 246, 21, 14], [387, 223, 17, 13], [450, 237, 17, 15], [462, 273, 16, 12]]
    for (const [x, y, width, height] of petals) {
      scene.drawImage(
        scene.canvas, (x - width - 3) * scale, y * scale, width * scale, height * scale,
        x, y, width, height
      )
    }
  }

  const stems = blossom
    ? [
        [344, 137], [411, 143], [530, 160], [489, 101], [642, 150],
        [579, 188], [725, 170], [475, 189], [541, 149], [761, 125]
      ]
    : [
        [420, 111], [506, 86], [563, 58], [591, 111], [459, 164], [648, 77],
        [678, 112], [560, 161], [627, 62], [778, 58], [721, 102]
      ]
  const inks = blossom
    ? ['#d52b5c', '#ec7a9a', '#ec4971', '#fc9bae']
    : ['#ffbd0d', '#eba214', '#f6b817', '#f6ca28']
  const vein = blossom ? '#a71842' : '#b36e03'
  const drift = stems.map(([x, y], i) => {
    const depth = (i * 0.618 + 0.24) % 1
    const spread = (i * 0.457 + 0.5) % 1
    const endX = Math.max(165, x - 115 - 109 * spread - (x > 610 ? 78 : 0))
    const endY = (blossom ? 227 : 239) + depth * 40
    const air = 2.6 + 0.021 * (endY - y) + 1.1 * spread
    return {
      x, y, endX, endY, air,
      cycle: air + 2.55 + 0.8 * spread,
      offset: (i * 0.758 + 0.22) % 1,
      size: 0.53 + 0.64 * depth,
      phase: spread * 2 * PI,
      color: inks[i % inks.length]
    }
  })
  const silhouette = new Path2D(blossom
    ? 'M-6 2Q-4 -4 .5 -3.7Q4 -3 6 -1L4.6 -.6Q5 2 2 3Q-2 4 -6 2'
    : 'M0 3Q-2 1 -6 -1Q-6 -5 -3 -5.7L-2.4 -5L-1.2 -6L.2 -4L1.5 -6.2Q4 -6 6 -3Q7 -1 5 0Q1 1 0 3')
  const wash = new Path2D(blossom
    ? 'M-5 1.5Q1 1 6 -1L4.6 -.6Q4 3 -5 1.5'
    : 'M-5 -2L0 3L-2 -4M-1 -6L0 3L2 -4M3 -5L0 3L6 -2')

  return time => {
    ctx.save()
    for (const leaf of drift) {
      const clock = (time + leaf.offset * leaf.cycle) % leaf.cycle
      const progress = Math.min(clock / leaf.air, 1)
      const wet = Math.max(0, clock - leaf.air)
      const arc = sin(PI * progress)
      const wind = 1.4 * time + leaf.phase
      const x = leaf.x + (leaf.endX - leaf.x) * progress
        + arc * (18 * sin(wind) + 8 * cos(0.64 * wind)) - 6 * wet
      const y = leaf.y + (leaf.endY - leaf.y) * (0.49 * progress + 0.51 * progress * progress)
        + arc * (10 * cos(1.44 * wind) + 4 * sin(0.8 * wind)) + 0.46 * sin(5 * wet)
      if (wet) {
        ripple(ctx, leaf.endX, leaf.endY, wet / 1.85, 26 * leaf.size, '#7d7771')
        ripple(ctx, leaf.endX, leaf.endY, (wet - 0.31) / 1.6, 19 * leaf.size, '#938983')
      }

      // Flatten the tumbling silhouette onto the water and let it drift downstream.
      const settle = clamp(wet * 3.8)
      const angle = 0.45 + 0.67 * sin(wind) + 2.4 * cos(0.53 * wind)
      const tilt = 0.18 + 0.82 * Math.abs(sin(2.41 * time + leaf.phase))
      ctx.save()
      ctx.translate(x, y)
      ctx.rotate(angle * (1 - settle) + settle * 0.08)
      ctx.scale(leaf.size, leaf.size * (tilt * (1 - settle) + 0.31 * settle))
      ctx.globalAlpha = (0.8 + 0.16 * sin(wind)) * clamp(clock / 0.45) * clamp((leaf.cycle - clock) / 1.65)
      ctx.fillStyle = leaf.color
      ctx.fill(silhouette)
      if (!blossom) {
        ctx.strokeStyle = vein
        ctx.lineWidth = 0.66
        ctx.beginPath()
        ctx.moveTo(0, 2)
        ctx.quadraticCurveTo(0.3, 6, 2, 8)
        ctx.stroke()
      }
      ctx.globalAlpha *= 0.45
      ctx.fillStyle = vein
      ctx.fill(wash)
      ctx.restore()
    }
    ctx.restore()
  }
}
