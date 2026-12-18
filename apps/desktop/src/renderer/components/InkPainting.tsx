import { createContext, useContext, useEffect, useRef } from 'react'
import type { SkinPreference } from '../../shared/types'
import { paintings, preparePainting } from './ink/painting'

export const InkSkin = createContext<SkinPreference>('shuimo')

const FRAME_MS = 1000 / 20

/** One painting per backdrop. The enclosing page owns scrolling, clicks and focus. */
export function InkPainting({ layout = 'landscape' }: { layout?: 'landscape' | 'side' | 'header' }) {
  const skin = useContext(InkSkin)
  const painting = skin === 'shuimo' ? (layout === 'landscape' ? 'river' : 'summit') : skin
  const ref = useRef<HTMLCanvasElement>(null)
  const [url] = paintings[painting]
  // The settings header is only 240 CSS pixels wide, even on a large display.
  const width = layout === 'header' ? 480 : painting === 'summit' ? 1008 : 1152

  useEffect(() => {
    const canvas = ref.current!
    const host = canvas.parentElement!.parentElement!
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')
    if (document.documentElement.classList.contains('tboat-screenshot')) return

    const image = new Image()
    let animation: ReturnType<typeof preparePainting> | undefined
    let visible = false
    let time = 0
    let lastFrame = 0
    let timer = 0

    function tick() {
      const now = performance.now()
      time += Math.min(0.15, (now - lastFrame) / 1000)
      lastFrame = now
      animation!.draw(time)
      timer = window.setTimeout(tick, Math.max(1, FRAME_MS - (performance.now() - now)))
    }

    function updatePlayback() {
      window.clearTimeout(timer)
      timer = 0
      if (reduced.matches && animation) {
        animation.dispose()
        animation = undefined
        canvas.getContext('2d')!.reset()
      }
      if (!visible || document.hidden || reduced.matches) return
      if (!image.src) {
        image.src = url
        return
      }
      if (!image.complete || !image.naturalWidth) return
      animation ??= preparePainting(canvas.getContext('2d')!, image, painting)
      lastFrame = performance.now()
      tick()
    }

    function disturbWater(event: PointerEvent) {
      if (timer && event.target === host) animation?.ripple(event, time)
    }

    // A scrolled-away page can still touch the viewport at a zero-area edge.
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.intersectionRatio > 0
      updatePlayback()
    }, { threshold: 0.001 })
    observer.observe(canvas)
    image.onload = updatePlayback
    document.addEventListener('visibilitychange', updatePlayback)
    reduced.addEventListener('change', updatePlayback)
    host.addEventListener('pointermove', disturbWater, { passive: true })
    host.addEventListener('pointerdown', disturbWater, { passive: true })
    return () => {
      window.clearTimeout(timer)
      image.onload = null
      observer.disconnect()
      animation?.dispose()
      document.removeEventListener('visibilitychange', updatePlayback)
      reduced.removeEventListener('change', updatePlayback)
      host.removeEventListener('pointermove', disturbWater)
      host.removeEventListener('pointerdown', disturbWater)
    }
  }, [painting, url, width])

  return (
    <div className="ink-painting" aria-hidden="true">
      <canvas
        key={painting}
        ref={ref}
        width={width}
        height={painting === 'summit' ? width * 2 / 3 : width / 3}
        style={{ backgroundImage: `url("${url}")` }}
      />
    </div>
  )
}
