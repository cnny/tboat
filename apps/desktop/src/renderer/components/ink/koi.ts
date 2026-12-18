import type { Painting } from './painting'

const { sin, cos, atan2, PI } = Math
const fullTurn = 2 * PI
const halfWidths = [1, 8, 12, 13, 13, 11.5, 9, 7, 5, 3.4]
const sides = [-1, 1]

function swimPhase(time: number): number {
  return 0.09 + time * 0.268 + 0.036 * sin(1.47 * time) + 0.03 * sin(2.14 * time)
}

function headPosition(time: number, phase: number): [number, number] {
  return [
    372 + 128 * sin(phase) + 2 * sin(time * 4.5),
    145 + 79 * cos(phase) + 1.25 * sin(time * 4.9)
  ]
}

export function prepareKoi(
  scene: OffscreenCanvasRenderingContext2D,
  ctx: CanvasRenderingContext2D,
  skin: Painting
): (time: number) => void {
  if (skin !== 'coral') return () => {}

  // Cover just the small carp and its wake on the unpainted paper between the lotus leaves.
  scene.save()
  scene.fillStyle = '#fefefe'
  scene.fill(new Path2D('M212 148H422V257L382 265H240V206L212 183Z'))
  scene.restore()

  // Make the pigment patches once so they keep the same edges as the fish turns.
  let seed = 16
  function random(): number {
    seed = (seed * 16807) % 2147483647
    return seed / 2147483647
  }

  function wash(x: number, y: number, rx: number, ry: number): Path2D {
    const path = new Path2D()
    for (let i = 0; i < 35; i++) {
      const angle = fullTurn * random()
      const radius = Math.sqrt(random())
      const cx = x + cos(angle) * rx * radius
      const cy = y + sin(angle) * ry * radius
      path.moveTo(cx, cy)
      path.ellipse(cx, cy, 1 + random() * rx * 0.53, random() * ry * 0.56, angle * 0.09, 0, fullTurn)
    }
    return path
  }

  const marks = [wash(-2, -1, 10, 7), wash(-2, 2, 8, 6), wash(1, -1, 9, 6), wash(0, 1, 5, 4)]
  const patches = [
    { joint: 2, mark: marks[0], color: '#ea522acc' },
    { joint: 2, mark: marks[1], color: '#e43817bc' },
    { joint: 4, mark: marks[2], color: '#ef5022c6' },
    { joint: 5, mark: marks[3], color: '#5b4c48cb' },
    { joint: 7, mark: marks[1], color: '#f55f2fc0' },
    { joint: 8, mark: marks[3], color: '#c7371dbd' }
  ]
  const fin = new Path2D('M0 0Q-15 22 -43 19Q-32 16 -25 8L-36 10Q-25 -6 0 -3Z')
  const tail = new Path2D('M0 -4 C-17 -5 -19 -23 -50 -18Q-32 -13 -24 -3Q-37 -9 -59 10Q-37 4 -25 8Q-7 10 0 4Z')
  const highlight = new Path2D('M16 -2Q-9 -5 -29 1Q-13 0 16 -2')
  const joints = halfWidths.map(() => ({ x: 0, y: 0, angle: 0 }))
  const outline = Array.from({ length: joints.length * 2 }, () => ({ x: 0, y: 0 }))

  function drawFin(shape: Path2D, rays: number, width: number): void {
    const shade = ctx.createLinearGradient(0, 0, -width, 0)
    shade.addColorStop(0, '#62524f77')
    shade.addColorStop(0.48, '#a5988770')
    shade.addColorStop(1, '#8d787017')
    ctx.fillStyle = shade
    ctx.fill(shape)
    ctx.save()
    ctx.clip(shape)
    ctx.beginPath()
    for (let i = 0; i < rays; i++) {
      const y = shape === tail ? i * 2.3 - 20 : i * 1.9
      ctx.moveTo(0, y * 0.13)
      ctx.bezierCurveTo(-width * 0.4, y * 0.2, -width * 0.55, y * 1.26, -width, y)
    }
    ctx.lineWidth = 0.55
    ctx.strokeStyle = 'rgba(60,43,39,.34)'
    ctx.stroke()
    ctx.restore()
  }

  function drawWake(x: number, y: number, progress: number, radius: number, opacity: number): void {
    ctx.save()
    ctx.translate(x, y)
    const size = radius * (0.07 + 0.93 * Math.sqrt(progress))
    ctx.globalAlpha = opacity * (1 - progress)
    for (let i = 0; i < 4; i++) {
      const start = i * 1.53 + sin(i * 7.8)
      const rx = size * (1 - i * 0.06)
      const ry = size * (0.24 - i * 0.014)
      ctx.beginPath()
      ctx.ellipse(i - 2, i * 0.5, rx, ry, -0.055, start, start + 1.25)
      ctx.strokeStyle = i % 2 ? '#837b69' : '#739092'
      ctx.lineWidth = i % 2 ? 0.6 : 1.25
      ctx.stroke()
    }
    ctx.restore()
  }

  function drawBubbles(time: number): void {
    drawWake(583, 178, (time * 0.35) % 1, 104, 0.46)
    drawWake(587, 179, (time * 0.35 + 0.73) % 1, 94, 0.3)
    drawWake(696, 177, (time * 0.41 + 0.25) % 1, 53, 0.32)
    for (let i = 0; i < 9; i++) {
      const progress = (time * 0.35 + i * 0.282) % 1
      const x = (i < 5 ? 579 : 690) + 14 * sin(i * 7.3) + sin(7 * progress + i) * 4 - 7 * progress
      const y = 176 - progress * (40 + i * 4)
      const radius = (1.1 + (i % 3)) * sin(PI * progress)
      ctx.beginPath()
      ctx.arc(x, y, radius, 0, fullTurn)
      ctx.fillStyle = '#95a8a427'
      ctx.fill()
      ctx.beginPath()
      ctx.arc(x, y, radius, -3.2, -0.48)
      ctx.strokeStyle = '#70716a78'
      ctx.lineWidth = 0.7
      ctx.stroke()
    }
  }

  function updateSpine(time: number, beat: number): void {
    const phase = swimPhase(time)
    let [x, y] = headPosition(time, phase)
    // Each joint follows the head with a delay. Lateral motion grows towards the tail.
    for (let i = 0; i < joints.length; i++) {
      const lag = phase - 0.14 - i * 0.094
      const angle = atan2(-79 * sin(lag), 128 * cos(lag)) + 0.005 * i * i * sin(beat - 0.52 * i) + 0.033 * sin(beat)
      const joint = joints[i]
      joint.x = x
      joint.y = y
      joint.angle = angle
      const dx = cos(angle)
      const dy = sin(angle)
      const width = halfWidths[i]
      const left = outline[joints.length - 1 - i]
      const right = outline[joints.length + i]
      left.x = x + dy * width
      left.y = y - dx * width
      right.x = x - dy * width
      right.y = y + dx * width
      x -= dx * 9.6
      y -= dy * 9.6
    }
  }

  function saveAtJoint(index: number): void {
    const { x, y, angle } = joints[index]
    ctx.save()
    ctx.translate(x, y)
    ctx.rotate(angle)
  }

  function drawFins(time: number, beat: number): void {
    saveAtJoint(9)
    ctx.rotate(0.28 * sin(beat - 5.26))
    drawFin(tail, 16, 54)
    ctx.restore()
    for (const side of sides) {
      saveAtJoint(3)
      ctx.scale(1, side)
      ctx.translate(0, 8)
      ctx.rotate(0.13 * sin(2.45 * time + side * 0.53))
      ctx.scale(0.82, 0.84)
      drawFin(fin, 11, 42)
      ctx.restore()

      saveAtJoint(6)
      ctx.scale(0.49, side * 0.43)
      ctx.translate(0, 15)
      drawFin(fin, 8, 42)
      ctx.restore()
    }
  }

  function drawBody(): void {
    const body = new Path2D()
    body.moveTo(joints[9].x, joints[9].y)
    for (let i = 0; i < outline.length; i++) {
      const point = outline[i]
      const next = outline[(i + 1) % outline.length]
      body.quadraticCurveTo(point.x, point.y, (point.x + next.x) * 0.5, (point.y + next.y) * 0.5)
    }
    body.closePath()

    ctx.save()
    ctx.clip(body)
    const { x, y, angle } = joints[4]
    const dx = -sin(angle) * 13
    const dy = cos(angle) * 13
    const shade = ctx.createLinearGradient(x - dx, y - dy, x + dx, y + dy)
    shade.addColorStop(0, '#dfd4c9')
    shade.addColorStop(0.34, '#fffaf4')
    shade.addColorStop(0.67, '#f6f0ed')
    shade.addColorStop(1, '#bab4af')
    ctx.fillStyle = shade
    ctx.fill(body)
    for (const { joint, color, mark } of patches) {
      saveAtJoint(joint)
      ctx.fillStyle = color
      ctx.fill(mark)
      ctx.restore()
    }
    saveAtJoint(4)
    ctx.fillStyle = '#fff6eb88'
    ctx.fill(highlight)
    ctx.restore()
    ctx.restore()

    ctx.strokeStyle = '#90786654'
    ctx.lineWidth = 0.65
    ctx.stroke(body)
  }

  function drawEyesAndWhiskers(beat: number): void {
    saveAtJoint(0)
    for (const side of sides) {
      ctx.save()
      ctx.scale(1, side)
      ctx.beginPath()
      ctx.ellipse(-12, 8.4, 2.4, 1.65, -0.25, 0, fullTurn)
      ctx.fillStyle = '#35211a'
      ctx.fill()
      ctx.beginPath()
      ctx.arc(-11.4, 7.99, 0.65, 0, fullTurn)
      ctx.fillStyle = '#fff3e1'
      ctx.fill()
      ctx.beginPath()
      ctx.moveTo(-3, 3)
      ctx.quadraticCurveTo(5, 10, -6 + 3 * sin(beat * 0.5), 15)
      ctx.strokeStyle = '#9c61468c'
      ctx.lineWidth = 0.6
      ctx.stroke()
      ctx.restore()
    }
    ctx.restore()
  }

  return (time) => {
    ctx.save()
    drawBubbles(time)
    const beat = 4.85 * time + 0.34 * sin(2 * time)
    updateSpine(time, beat)
    drawFins(time, beat)
    drawBody()
    drawEyesAndWhiskers(beat)

    // Each ripple stays at the surface position where the fish first disturbed it.
    for (let i = 0; i < 2; i++) {
      const progress = (time / 2.78 + i * 0.5) % 1
      const start = time - progress * 2.78
      const [x, y] = headPosition(start, swimPhase(start))
      drawWake(x, y, progress, 65, 0.37)
    }
    ctx.restore()
  }
}
