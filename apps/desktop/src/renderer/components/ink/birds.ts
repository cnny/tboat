import type { Painting } from './painting'

type Mark = [x: number, y: number, size: number]

interface Flight {
  marks: Mark[]
  left: number
  right: number
  spacing: number
  speed: number
  pigment: string
}

// Original brush marks in the painting's logical coordinates, leader first.
const flights: Partial<Record<Painting, Flight>> = {
  river: {
    marks: [
      [674, 90, 1],
      [640, 103, 0.91],
      [608, 107, 0.94],
      [578, 118, 0.79],
      [552, 127, 0.69]
    ],
    left: 165,
    right: 880,
    spacing: 518,
    speed: 28,
    pigment: '#15171a'
  },
  summit: {
    marks: [
      [485, 148, 0.46],
      [466, 161, 0.68],
      [439, 185, 0.83],
      [412, 210, 0.76],
      [391, 224, 0.64],
      [393, 238, 0.36]
    ],
    left: 156,
    right: 574,
    spacing: 306,
    speed: 18,
    pigment: '#15171a'
  },
  harbor: {
    marks: [
      [531, 122, 0.99],
      [490, 133, 0.84],
      [506, 141, 0.87],
      [474, 150, 1],
      [435, 155, 0.84]
    ],
    left: 100,
    right: 617,
    spacing: 377,
    speed: 19,
    pigment: '#233a3c'
  },
  ink: {
    marks: [
      [272, 152, 0.72],
      [255, 154, 0.66],
      [240, 166, 1]
    ],
    left: 32,
    right: 588,
    spacing: 409,
    speed: 21,
    pigment: '#183e74'
  }
}

const { sin, cos, PI } = Math

function ease(value: number): number {
  const x = Math.max(0, Math.min(1, value))
  return x * x * (3 - 2 * x)
}

// Sample the sky just above each mark once, before caching the still painting.
function coverMarks(scene: OffscreenCanvasRenderingContext2D, skin: Painting, marks: Mark[]) {
  const transform = scene.getTransform()
  for (const [x, y, size] of marks) {
    const radiusX = skin === 'iris' ? 27 : (skin === 'river' ? 18 : 15) * size + 2
    const radiusY = skin === 'iris' ? 20 : (skin === 'river' ? 14 : 7) * size + 2
    const sampleX = Math.floor(x * transform.a + transform.e)
    const sampleY = Math.floor((y - radiusY - 2) * transform.d + transform.f)
    const [r, g, b] = scene.getImageData(sampleX, sampleY, 1, 1).data

    scene.save()
    scene.translate(x, y)
    scene.scale(radiusX, radiusY)
    const sky = scene.createRadialGradient(0, 0, 0.78, 0, 0, 1)
    sky.addColorStop(0, `rgb(${r},${g},${b})`)
    sky.addColorStop(1, `rgba(${r},${g},${b},0)`)
    scene.fillStyle = sky
    scene.fillRect(-1, -1, 2, 2)
    scene.restore()
  }
}

function drawDragonfly(ctx: CanvasRenderingContext2D, time: number) {
  // Hover by the flowers, descend, touch the water with the tail and rise again.
  const cycle = time % 16
  const descent = ease((cycle - 3) / 4.7) - ease((cycle - 8.2) / 3.5)
  const travel = ease((cycle - 1.5) / 5.8) - ease((cycle - 9) / 6.7)
  const tap = Math.exp(-((cycle - 8) ** 2) / 0.06)
  const hover = 1 - descent
  const x = 520 - 157 * travel + hover * (sin(time * 1.32) * 5 + sin(time * 0.71) * 9)
  const y =
    135 + 65 * descent + 10 * tap +
    hover * (sin(time * 1.84) * 4 + sin(time * 0.87) * 6) +
    descent * (1 - tap) * sin((cycle - 8) * 3)
  const angle = -0.53 - 0.72 * descent - 0.19 * sin(time * 1.2) * hover

  ctx.save()
  if (cycle > 7.94 && cycle < 10.7) {
    ctx.strokeStyle = '#8b5ca4'
    ctx.lineWidth = 0.75
    for (let i = 0; i < 2; i++) {
      const progress = (cycle - 7.94 - 0.35 * i) / 2.35
      if (progress <= 0 || progress >= 1) continue
      const radius = 2 + 29 * Math.sqrt(progress)
      ctx.globalAlpha = 0.5 * (1 - progress)
      ctx.beginPath()
      ctx.ellipse(357, 229, radius, radius * 0.12, 0, 0.13, PI * 1.85)
      ctx.stroke()
    }
  }

  ctx.globalAlpha = 1
  ctx.translate(x, y)
  ctx.rotate(angle)
  for (const side of [-1, 1]) {
    for (let i = 0; i < 2; i++) {
      const beat = time * 53.6 + i * 1.85 + sin(time * 3)
      ctx.save()
      ctx.rotate(side * (1.28 + i * 0.52 + 0.18 * sin(beat)))
      ctx.scale((0.83 + 0.17 * cos(beat)) * (i ? 16 : 19), 1)
      const wing = ctx.createLinearGradient(0, 0, 1, 0)
      wing.addColorStop(0, 'rgba(39,24,46,.7)')
      wing.addColorStop(0.5, 'rgba(146,113,170,.14)')
      wing.addColorStop(0.88, 'rgba(99,70,129,.37)')
      wing.addColorStop(1, 'rgba(43,23,57,.92)')
      ctx.fillStyle = wing
      ctx.beginPath()
      ctx.moveTo(0, 0)
      ctx.bezierCurveTo(0.26, -0.5, 0.81, -3.6, 1, -0.58)
      ctx.bezierCurveTo(1, 0.9, 0.74, 2.65, 0, 0)
      ctx.fill()
      ctx.restore()
    }
  }

  ctx.fillStyle = '#201724'
  ctx.beginPath()
  ctx.moveTo(-21, 0)
  ctx.quadraticCurveTo(-16, -1.25, -4, -0.59)
  ctx.quadraticCurveTo(3, -3, 3, 0)
  ctx.quadraticCurveTo(2, 2, -4, 0.5)
  ctx.lineTo(-21, 0.41)
  ctx.fill()
  ctx.beginPath()
  ctx.ellipse(3, 0, 1.23, 1.83, 0, 0, 2 * PI)
  ctx.fill()
  ctx.restore()
}

function drawBird(
  ctx: CanvasRenderingContext2D,
  sideView: boolean,
  phase: number,
  stroke: number,
  bank: number,
  alpha: number
) {
  // The wrist leads the primary feathers on each downstroke.
  const lift = (0.28 + 0.72 * stroke) * cos(phase) * stroke + (1 - stroke) * 0.24
  const elbow = cos(phase + 0.45) * stroke
  const reach = Math.sqrt(1 - 0.65 * lift * lift)
  for (const side of [-1, 1]) {
    const tipX = sideView ? -3.6 + side * 6 * reach : side * (5 + 5 * reach)
    const tipY = -(sideView ? 9 : 6.8) * lift + side * bank - (sideView ? 1 : 0.3)
    const jointX = sideView ? -0.95 + side * 3.7 * reach : side * 4.4
    const jointY = -2.8 - elbow * 2.5 + side * bank * 0.5
    ctx.globalAlpha = alpha * (side < 0 ? 0.7 : 0.92)
    ctx.beginPath()
    ctx.moveTo(-1.3, 0.35)
    ctx.quadraticCurveTo(jointX, jointY - 1.15, tipX, tipY)
    ctx.quadraticCurveTo(jointX + 0.4, jointY + 1.55, 0.7, 0.85)
    ctx.fill()
    if (sideView) {
      ctx.beginPath()
      ctx.moveTo(-1.6, 0.1)
      ctx.lineTo(tipX - 1.6, tipY * 0.86)
      ctx.lineTo(jointX - 0.4, jointY)
      ctx.lineTo(0.4, 0)
      ctx.fill()
    }
  }

  ctx.globalAlpha = alpha
  ctx.beginPath()
  if (sideView) {
    ctx.moveTo(-12, 3.8)
    ctx.bezierCurveTo(-8, 2, -3, -1.7, 1, -0.98)
    ctx.quadraticCurveTo(4, -0.42, 8, -2.7)
    ctx.quadraticCurveTo(9.6, -3.6, 11.8, -2.4)
    ctx.quadraticCurveTo(9, -2.2, 7.9, -1.7)
    ctx.quadraticCurveTo(3, 1, -2.5, 1.55)
    ctx.lineTo(-9.3, 3.9)
  } else {
    ctx.moveTo(-1.8, 0.35)
    ctx.quadraticCurveTo(0, -1.25, 2.45, 0.29)
    ctx.quadraticCurveTo(0.8, 0.4, 0.1, 1.56)
  }
  ctx.fill()
}

function leaderHeight(skin: Painting, x: number, origin: Mark): number {
  const [startX, startY] = origin
  const dx = x - startX
  if (skin === 'river') return startY - 0.05 * dx
  if (skin === 'summit') return startY - 0.065 * dx - 0.58 * Math.max(0, dx)
  if (skin === 'harbor') return startY - 25 * ((x - 415) / 315) ** 2
  return startY - 45 * ((x - 259) / 330) ** 2
}

export function prepareBirds(
  scene: OffscreenCanvasRenderingContext2D,
  ctx: CanvasRenderingContext2D,
  skin: Painting
): (time: number) => void {
  if (skin === 'iris') {
    coverMarks(scene, skin, [[518, 135, 1]])
    return (time) => drawDragonfly(ctx, time)
  }

  const flight = flights[skin]
  if (!flight) return () => {}
  const { marks, left, right, spacing, speed, pigment } = flight
  coverMarks(scene, skin, marks)
  const [startX, startY] = marks[0]
  const sideView = skin === 'river'
  const geese = sideView || skin === 'summit'
  const fadeWidth = (right - left - spacing) * 0.89

  return (time) => {
    const distance = startX - left + time * speed
    const batch = Math.floor(distance / spacing)
    ctx.save()
    ctx.fillStyle = pigment

    // Two flocks overlap briefly so the departing birds never jump back to the start.
    for (let k = 0; k < 2; k++) {
      const leadX = left + (distance % spacing) + k * spacing
      if (leadX >= right) continue
      const arrival = ease((leadX - left) / fadeWidth)
      const fade = arrival * ease((right - leadX) / fadeWidth)
      if (fade <= 0.001) continue
      const scale = 0.72 + 0.28 * arrival
      const leadY = leaderHeight(skin, leadX, marks[0])
      const group = batch - k
      const drift = time * 0.69 + group * 2.17

      for (let i = 0; i < marks.length; i++) {
        const [x, y, size] = marks[i]
        const offset = i * 1.76 + group * 3
        const phase = (geese ? 10.7 : 7.9) * time + offset + sin(drift + i) * 1.5
        const power = 0.5 + 0.5 * sin(drift * 1.71 + i * 0.77)
        const stroke = geese ? 0.61 + 0.39 * power : 0.045 + 0.955 * ease((power - 0.45) * 2)
        const birdX = leadX + (x - startX) * scale + sin(drift * 0.9 + offset) * 2.5
        const birdY =
          leadY +
          (y - startY) * scale +
          sin(drift - i * 0.33) * 4 +
          sin(drift * 1.57 + offset) * 1.9 +
          0.62 * stroke * cos(phase + 0.74)
        const bank = 1.38 * sin(drift * 0.9 + i * 1.44)
        ctx.save()
        ctx.translate(birdX, birdY)
        ctx.scale(scale * size, scale * size)
        ctx.rotate(-0.04 + 0.11 * sin(drift + 0.7 * i))
        drawBird(ctx, sideView, phase, stroke, bank, fade * (sideView ? 0.96 : 0.83))
        ctx.restore()
      }
    }
    ctx.restore()
  }
}
