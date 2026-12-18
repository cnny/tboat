import type { Painting } from './painting'

const { sin, cos, PI } = Math
const fullCircle = 2 * PI

// The mist follows the valleys and the glints stay on the water in each painting.
type MistBand = [centerX: number, centerY: number, width: number, height: number]
type Water = [left: number, right: number, top: number, bottom: number]

const valleys: Partial<Record<Painting, MistBand[]>> = {
  river: [[319, 208, 340, 65], [662, 204, 315, 47], [472, 177, 260, 46], [785, 150, 204, 66]],
  summit: [
    [543, 322, 516, 173], [607, 449, 418, 122], [736, 182, 280, 117],
    [411, 284, 360, 105], [628, 517, 457, 127]
  ],
  pine: [[245, 148, 348, 77], [487, 163, 278, 69], [713, 88, 205, 67]],
  harbor: [[243, 179, 225, 44], [708, 146, 160, 42]],
  iris: [[153, 190, 349, 63]],
  rose: [[175, 171, 270, 69]],
  amber: [[112, 173, 268, 52]],
  ink: [[453, 174, 144, 38]],
  graphite: [[142, 159, 266, 76], [368, 210, 276, 53]],
  terracotta: [[155, 133, 322, 62], [416, 166, 289, 43], [382, 214, 188, 36], [681, 132, 247, 61]]
}

const water: Partial<Record<Painting, Water>> = {
  river: [263, 637, 243, 288],
  pine: [128, 513, 234, 288],
  amber: [43, 490, 222, 280],
  terracotta: [291, 487, 235, 288],
  harbor: [90, 707, 232, 288],
  ink: [62, 478, 210, 274],
  graphite: [160, 642, 242, 285],
  rose: [74, 378, 225, 286],
  iris: [65, 378, 222, 288]
}

// Build one soft-edged noise texture and fixed particle distributions for all scenes.
function createWeather() {
  let seed = 457
  function random() {
    seed = (seed * 16807) % 2147483647
    return seed / 2147483647
  }
  const dots = Array.from({ length: 4096 }, random)
  function noise(x: number, y: number) {
    const i = Math.floor(x)
    const j = Math.floor(y)
    let u = x - i
    let v = y - j
    u *= u * (3 - 2 * u)
    v *= v * (3 - 2 * v)
    const index = (i + 64 * j) & 4095
    const top = dots[index] * (1 - u) + dots[(index + 1) & 4095] * u
    const bottom = dots[(index + 64) & 4095] * (1 - u) + dots[(index + 65) & 4095] * u
    return top * (1 - v) + bottom * v
  }

  const haze = new OffscreenCanvas(384, 112)
  const pen = haze.getContext('2d')
  if (!pen) throw new Error('Unable to create ink mist canvas')
  const density = pen.createImageData(haze.width, haze.height)
  density.data.fill(255)
  for (let row = 0; row < haze.height; row++) {
    const y = row / haze.height
    for (let column = 0; column < haze.width; column++) {
      const x = column / haze.width
      const bend = y * 3 + 2 + sin(x * 10) * 0.2
      let value = 0
      for (let scale = 1; scale < 40; scale *= 2) {
        value += noise(x * scale * 3 + 7, scale * bend + 2) / scale
      }
      const edge = (sin(x * PI) * sin(y * PI)) ** 1.45
      density.data[4 * (row * haze.width + column) + 3] = Math.max(0, value - 0.51) * 340 * edge
    }
  }
  pen.putImageData(density, 0, 0)
  const particle = () => [random(), random(), random(), random()]
  const sheen = Array.from({ length: 73 }, particle)
  const spray = Array.from({ length: 126 }, particle)
  return { haze, sheen, spray }
}

let weather: ReturnType<typeof createWeather> | undefined

export function atmosphere(
  ctx: CanvasRenderingContext2D,
  skin: Painting,
  color: string
): (time: number) => void {
  const mist = valleys[skin]
  if (!mist) return () => {}
  weather ??= createWeather()
  const { haze, sheen, spray } = weather
  const bounds = water[skin]
  const lightWaves = skin === 'harbor' || skin === 'ink'
  const opacity = skin === 'river' ? 0.83 : 0.75

  return time => {
    ctx.save()
    for (let i = 0; i < mist.length; i++) {
      const [x, y, width, height] = mist[i]
      ctx.save()
      ctx.translate(x, y)
      ctx.rotate(skin === 'summit' ? -0.48 : skin === 'pine' ? -0.2 : i % 2 ? -0.069 : 0.057)
      for (let layer = 0; layer < 3; layer++) {
        const progress = (time / (14 + i * 2) + layer / 3 + i * 0.51) % 1
        const left = -width * 0.5 + (progress - 0.5) * width * 0.96
        const top = -height * (0.49 + 0.135 * cos(progress * 6.28 + i + layer * 5))
        ctx.globalAlpha = opacity * sin(PI * progress) ** 1.8
        ctx.drawImage(haze, left, top, width, height)
      }
      ctx.restore()
    }
    if (bounds) {
      const [left, right, top, bottom] = bounds
      for (const [position, phase, strength, depth] of sheen) {
        const pulse = (time * (0.27 + strength * 0.18) + phase * 7) % 1
        const x = left + (right - left) * position + 10 * sin(time * 0.51 + 9 * phase) - pulse * 8
        const y = top + (bottom - top) * depth + 1.35 * sin(time * 2.4 + 33 * strength)
        const highlight = lightWaves && strength > 0.24
        const glow = sin(pulse * PI)
        ctx.fillStyle = highlight ? '#fff' : color
        ctx.globalAlpha = (highlight ? 0.9 : 0.19) * glow ** 2
        ctx.beginPath()
        ctx.ellipse(x, y, (3 + strength * 18) * glow, 0.31 + depth * 0.52, 0, 0, fullCircle)
        ctx.fill()
      }
    }
    if (skin === 'river') {
      ctx.fillStyle = '#d88b64'
      for (let i = 0; i < 22; i++) {
        const pulse = (i * 0.37 + time * 0.32) % 1
        const x = 602 + 16 * sin(i * 7.4) + 4 * sin(time * 3 + i)
        ctx.globalAlpha = 0.29 * sin(PI * pulse) ** 2
        ctx.fillRect(x, 249 + i * 1.82 + sin(time * 1.8 + i), 4 + pulse * 14, 0.65)
      }
    } else if (skin === 'pine') {
      drawWaterfall(ctx, spray, time)
    } else if (skin === 'ink') {
      drawSurf(ctx, spray, time)
    }
    ctx.restore()
  }
}

function drawWaterfall(ctx: CanvasRenderingContext2D, spray: number[][], time: number) {
  ctx.lineCap = 'round'
  for (let i = 0; i < 54; i++) {
    const [speed, offset, strength, phase] = spray[i]
    const progress = (time * (0.86 + speed * 0.45) + phase) % 1
    const drop = progress * progress
    const x = 785 + 14 * (offset - 0.5) - 12 * progress + 2 * sin(5 * progress + i)
    ctx.globalAlpha = sin(progress * PI) * 0.76
    ctx.strokeStyle = strength > 0.28 ? '#ffffff' : '#b7e2dc'
    ctx.lineWidth = 0.45 + strength * 1.55
    ctx.beginPath()
    ctx.moveTo(x, 75 + drop * 65)
    ctx.lineTo(x - 0.3, 80 + drop * 66 + strength * 8)
    ctx.stroke()
  }
  ctx.fillStyle = '#ffffff'
  for (const [phase, offset, height, size] of spray) {
    const progress = (phase + time * 1.1) % 1
    const x = 770 + (offset - 0.5) * (26 + 52 * progress)
    const y = 144 - 41 * height * progress + 43 * progress * progress
    ctx.globalAlpha = 0.8 * (1 - progress)
    ctx.beginPath()
    ctx.arc(x, y, 1.4 * size + 0.38, 0, fullCircle)
    ctx.fill()
  }
}

function drawSurf(ctx: CanvasRenderingContext2D, spray: number[][], time: number) {
  for (const [phase, spread, speed, offset] of spray) {
    const progress = (phase + time * (0.5 + 0.3 * speed)) % 1
    const x = 707 + 85 * (offset - 0.55) - progress * (47 + spread * 103)
    const y = 111 + 27 * sin(offset * 4.12) - (84 + speed * 133) * progress + 232 * progress * progress
    ctx.fillStyle = spread * offset > 0.45 ? '#447bb7' : '#ffffff'
    ctx.globalAlpha = sin(PI * progress) ** 0.65 * 0.84
    ctx.beginPath()
    ctx.ellipse(x, y, 0.56 + 1.8 * spread, 0.58 + 1.86 * offset, 0.22, 0, fullCircle)
    ctx.fill()
  }
  ctx.strokeStyle = '#ffffff'
  for (let i = 0; i < 9; i++) {
    const progress = (time * 0.47 + i * 0.34) % 1
    const x = 813 - 116 * progress - i * 3
    const y = 162 - 51 * sin(progress * 2.8) + i * 4
    ctx.lineWidth = 0.41 + i * 0.095
    ctx.globalAlpha = 0.91 * sin(PI * progress) ** 2
    ctx.beginPath()
    ctx.moveTo(x, y)
    ctx.quadraticCurveTo(x - 9, y - 12 + 14 * progress, x - 17 - i * 0.9, y - 15 + 19 * progress)
    ctx.stroke()
  }
}
