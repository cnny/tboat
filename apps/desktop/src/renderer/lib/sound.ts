import type { NotificationSoundPreference } from '../../shared/types'

let sharedAudioCtx: AudioContext | null = null

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null
  if (sharedAudioCtx) return sharedAudioCtx
  const Ctor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!Ctor) return null
  sharedAudioCtx = new Ctor()
  return sharedAudioCtx
}

/**
 * Play a subtle, non-intrusive studio notification chime using lazy Web Audio API.
 * Safe in headless/muted environments — never throws.
 */
export function playNotificationChime(style: NotificationSoundPreference): void {
  if (style === 'none') return
  try {
    const ctx = getAudioContext()
    if (!ctx) return
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => {})
    }

    const now = ctx.currentTime

    if (style === 'subtle') {
      // Soft 2-note sine chime: ~520Hz -> ~660Hz, gentle gain 0.06
      const notes = [
        { freq: 523.25, start: 0, dur: 0.14 },
        { freq: 659.25, start: 0.11, dur: 0.22 }
      ]
      for (const n of notes) {
        const osc = ctx.createOscillator()
        const gain = ctx.createGain()
        osc.type = 'sine'
        osc.frequency.setValueAtTime(n.freq, now + n.start)

        gain.gain.setValueAtTime(0.0001, now + n.start)
        gain.gain.linearRampToValueAtTime(0.06, now + n.start + 0.018)
        gain.gain.exponentialRampToValueAtTime(0.0001, now + n.start + n.dur)

        osc.connect(gain)
        gain.connect(ctx.destination)
        osc.start(now + n.start)
        osc.stop(now + n.start + n.dur + 0.02)
      }
      return
    }

    if (style === 'glass') {
      // Crisp harmonic bell: ~880Hz + ~1320Hz overtone, gain 0.07
      const partials = [
        { freq: 880, peak: 0.07, dur: 0.36 },
        { freq: 1318.5, peak: 0.038, dur: 0.26 }
      ]
      for (const p of partials) {
        const osc = ctx.createOscillator()
        const gain = ctx.createGain()
        osc.type = 'sine'
        osc.frequency.setValueAtTime(p.freq, now)

        gain.gain.setValueAtTime(0.0001, now)
        gain.gain.linearRampToValueAtTime(p.peak, now + 0.01)
        gain.gain.exponentialRampToValueAtTime(0.0001, now + p.dur)

        osc.connect(gain)
        gain.connect(ctx.destination)
        osc.start(now)
        osc.stop(now + p.dur + 0.02)
      }
    }
  } catch {
    // Ignore errors in headless / autoplay-blocked environments
  }
}
