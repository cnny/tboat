import type { Painting } from './painting'

type Hull = [
  left: number,
  top: number,
  right: number,
  keel: number,
  depth: number,
  travel: number,
  roll: number,
  pigment: string
]

const hulls: Partial<Record<Painting, Hull>> = {
  // left, top, right, keel, reflection depth, drift, natural roll, wake pigment
  river: [405, 229, 561, 259, 12, 98, 0.011, '#526264'],
  pine: [344, 225, 432, 252, 23, 68, 0.009, '#337c68'],
  amber: [195, 215, 284, 237, 18, 59, 0.014, '#796041'],
  terracotta: [345, 236, 410, 261, 11, 38, 0.012, '#815235'],
  ink: [283, 165, 331, 206, 20, 50, 0.052, '#264f8c'],
  harbor: [510, 146, 601, 238, 0, 18, 0.021, '#206573']
}

export function prepareVessel(
  scene: OffscreenCanvasRenderingContext2D,
  ctx: CanvasRenderingContext2D,
  skin: Painting
): (time: number) => void {
  const hull = hulls[skin]
  if (!hull) return () => {}
  const [left, top, right, keel, depth, travel, roll, pigment] = hull
  const width = right - left,
    height = keel - top,
    scale = scene.canvas.width / 864
  const boat = new OffscreenCanvas(Math.ceil(width * scale), Math.ceil((height + depth) * scale))
  const brush = boat.getContext('2d', { willReadFrequently: true })!
  brush.scale(scale, scale)
  brush.translate(-left, -top)
  const isHarbor = skin === 'harbor'
  const river = skin === 'river'
  const outline = new Path2D()
  if (isHarbor) {
    // The yellow isHarbor meets the cliff. Trace its edge before separating the pigments.
    const points = [
      [514, 217],
      [521, 217],
      [555, 149],
      [560, 149],
      [558, 157],
      [580, 146],
      [586, 146],
      [586, 152],
      [594, 168],
      [595, 187],
      [592, 202],
      [588, 212],
      [592, 216],
      [596, 216],
      [597, 221],
      [601, 222],
      [596, 231],
      [585, 238],
      [532, 238],
      [523, 231],
      [518, 230]
    ]
    points.forEach(([x, y], i) => (i ? outline.lineTo(x, y) : outline.moveTo(x, y)))
    outline.closePath()
  } else {
    outline.rect(left, top, width, height + depth)
  }
  brush.clip(outline)
  brush.drawImage(scene.canvas, 0, 0, 864, 288)
  // The ferryman's pole swings from the hand, independently of the hull.
  if (river) {
    brush.strokeStyle = '#fcfcfc'
    brush.lineCap = 'round'
    brush.lineWidth = 3
    brush.beginPath()
    brush.moveTo(522, 245)
    brush.lineTo(541, 258)
    brush.moveTo(505, 233)
    brush.lineTo(512, 238)
    brush.stroke()
  }
  const sprite = brush.getImageData(0, 0, boat.width, boat.height)
  for (let i = 0; i < sprite.data.length; i += 4) {
    const rgba = sprite.data,
      amount = 1 - Math.min(rgba[i], rgba[i + 1], rgba[i + 2]) / 252
    if (isHarbor) {
      const x = left + ((i / 4) % boat.width) / scale,
        y = top + Math.floor(i / 4 / boat.width) / scale
      if (
        (rgba[i + 2] - rgba[i] > 11 && (y < 215 || x > 596)) ||
        (x > 585 && y < 214 && rgba[i] < rgba[i + 1] - 5)
      ) {
        rgba[i + 3] = 0
        continue
      }
      if (rgba[i] > rgba[i + 2] + 12) continue
    }
    if (amount < 0.021) {
      rgba[i + 3] = 0
      continue
    }
    const opacity = Math.min(1, 1.2 * amount)
    for (let k = 0; k < 3; k++) rgba[i + k] = (rgba[i + k] - 252 * (1 - opacity)) / opacity
    rgba[i + 3] *= opacity
  }
  brush.putImageData(sprite, 0, 0)
  const paper = scene.getImageData(110, 48, 1, 1).data[0]
  // Restrict the pixel transfer to the boat, its reflection and the adjacent water.
  const originX = Math.floor((left - 74) * scale)
  const originY = Math.floor((top - 8) * scale)
  const plate = scene.getImageData(
    originX,
    originY,
    Math.ceil((width + 150) * scale),
    scene.canvas.height - originY
  )
  const pixels = plate.data,
    stride = plate.width
  const clamp = (v: number) => Math.max(0, Math.min(1, v))
  const index = (i: number, j: number) => 4 * ((j - originY) * stride + i - originX)
  const sample = (x: number, y: number) => index(Math.round(x * scale), Math.round(y * scale))
  // Preserve the shoreline behind the moving junk and continue the horizontal washes.
  if (isHarbor) {
    for (let j = Math.floor(143 * scale); j < scene.canvas.height; j++)
      for (let i = Math.floor(509 * scale); i < 609 * scale; i++) {
        const x = i / scale,
          y = j / scale,
          offset = index(i, j)
        const alpha = clamp((x - 509) / 6) * clamp((607 - x) / 6)
        const grain = Math.sin(x * 494.58 + y * 275.4) * 1.3
        const bank = 612 - 0.51 * (y - 140) + 2.6 * Math.sin(y * 0.34) + 1.6 * Math.sin(y * 0.71) + grain
        const mountain = clamp((x - bank + 4) / 9) * clamp((y - 148) / 21) * clamp((221 - y) / 28)
        const cliff = sample(609 + (606 - x) * 0.72, Math.min(222, y + Math.sin(x * 0.2) * 2))
        const water = clamp((y - 217) / 6)
        const port = sample(505 - (x - 509) * 0.53, y),
          starboard = sample(609 + (607 - x) * 0.7, y)
        const wave = clamp((x - 534) / 57 + 0.19 * Math.sin(y * 2) + 0.04 * grain) * clamp((y - 220) / 11)
        const wake = clamp((y - 235) / 5)
        const sunset = pixels[offset] - pixels[offset + 2]
        for (let k = 0; k < 3; k++) {
          const land = paper + (pixels[cliff + k] - paper) * mountain
          const sea = pixels[port + k] * (1 - wave) + pixels[starboard + k] * wave
          const original =
            y > 236
              ? pixels[offset + k] + clamp((sunset + 31) / 47) * (sea - pixels[offset + k])
              : pixels[offset + k]
          const fill = (land * (1 - water) + sea * water) * (1 - wake) + original * wake
          pixels[offset + k] += alpha * (fill - pixels[offset + k])
        }
      }
  } else {
    for (let j = Math.floor(top * scale); j < (keel + depth) * scale; j++)
      for (let i = Math.floor(left * scale); i < right * scale; i++) {
        const x = i / scale,
          y = j / scale,
          offset = index(i, j),
          progress = (x - left) / width
        const leftSample = sample(left - 1 - (x - left) * 0.38, y),
          rightSample = sample(right + 1 + (right - x) * 0.38, y)
        const fade = clamp((x - left) / 5) * clamp((right - x) / 5) * clamp((keel + depth - y) / 4)
        for (let k = 0; k < 3; k++) {
          const ink = skin === 'ink' && y > 199 ? 0.96 : 0.14
          const row = pixels[leftSample + k] * (1 - progress) + pixels[rightSample + k] * progress
          pixels[offset + k] += fade * (paper + (row - paper) * ink - pixels[offset + k])
        }
      }
  }
  scene.putImageData(plate, originX, originY)
  function wakeArc(x: number, y: number, radius: number, alpha: number, color: string) {
    ctx.strokeStyle = color
    ctx.globalAlpha = alpha
    ctx.lineWidth = 0.64
    ctx.beginPath()
    ctx.ellipse(x, y, radius, radius * 0.082, 0, 0.17, 2.92)
    ctx.stroke()
    ctx.lineWidth = 0.4
    ctx.beginPath()
    ctx.ellipse(x - 1, y, radius * 0.87, radius * 0.084, 0, 3.51, 5.58)
    ctx.stroke()
  }
  return (t) => {
    const swell = Math.sin(t * 2.2) + 0.34 * Math.sin(t * 3.1 + 0.4)
    const x =
      (left + right) / 2 -
      travel * Math.sin(t * (isHarbor ? 0.2 : skin === 'terracotta' ? 0.167 : 0.097)) -
      (isHarbor ? 16 : 0)
    const y = keel + (isHarbor || skin === 'ink' ? 1.38 : 0.68) * swell + 1.25 * Math.sin(t * 0.57)
    ctx.save()
    ctx.translate(x, y)
    if (isHarbor) {
      ctx.save()
      ctx.scale(1, -1)
      for (let i = 0; i < 16; i++) {
        ctx.globalAlpha = 0.55 - 0.022 * i
        const bandOffset = (i + 0.3) * 5.3
        ctx.drawImage(
          boat,
          0,
          (height - bandOffset - 4) * scale,
          width * scale,
          4 * scale,
          -width / 2 + 3.8 * Math.sin(i * 1.4 + 3 * t),
          -i * 3.1 - 2.5,
          width,
          2.5
        )
      }
      ctx.restore()
    }
    for (let i = 0; i < 3; i++) {
      const phase = (t * 0.52 + i / 3) % 1
      wakeArc(0, 0.45 + 1.1 * phase, (0.32 + phase * 0.32) * width, Math.sin(phase * Math.PI) * 0.32, pigment)
    }
    if (depth) {
      const bands = 6
      for (let j = 0; j < bands; j++) {
        ctx.globalAlpha = 0.92 - j * 0.068
        ctx.drawImage(
          boat,
          0,
          (height + (depth * j) / bands) * scale,
          width * scale,
          (depth * scale) / bands,
          -width / 2 + Math.sin(j * 2.6 + t * 3.2) * (0.6 + j * 0.45),
          -0.5 + (depth * j) / bands,
          width,
          depth / bands + 0.35
        )
      }
    }
    ctx.rotate(roll * (Math.sin(1.62 * t) + 0.42 * Math.sin(2.64 * t)))
    ctx.globalAlpha = 1
    ctx.drawImage(boat, 0, 0, width * scale, height * scale, -width / 2, -height, width, height)
    if (river) {
      ctx.translate(34, -17.9)
      const angle = 0.76 + 0.22 * Math.sin(1.17 * t - 0.55)
      const dx = Math.cos(angle),
        dy = Math.sin(angle)
      ctx.lineCap = 'round'
      ctx.strokeStyle = '#333535'
      ctx.lineWidth = 0.83
      ctx.globalAlpha = 0.79
      ctx.beginPath()
      ctx.moveTo(-13 * dx, -13 * dy)
      ctx.lineTo(29 * dx, 29 * dy)
      ctx.stroke()
      const length = Math.min(29, 18.5 / dy)
      wakeArc(length * dx, length * dy, 4 + (1 - Math.cos(1.17 * t)) * 5, 0.26, pigment)
    }
    ctx.restore()
  }
}
