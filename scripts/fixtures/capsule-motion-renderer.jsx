import '../../src/renderer/src/assets/main.css'
import '../../src/renderer/src/assets/themes.css'
import './memory-renderer.jsx'

const recordRequest = window.codexStatus.setCapsuleMinimal
window.codexStatus.setCapsuleMinimal = async (payload) => {
  await recordRequest(payload)
  return window.motionWindow.resize(payload)
}

const opacity = (node) => Number(getComputedStyle(node).opacity)
function readFrame(originalBall) {
  const ball = document.querySelector('.capsule__minimal')
  if (!ball) return { full: true }
  const rect = ball.getBoundingClientRect()
  const native = window.motionWindow.bounds()
  const region = native.region
  const value = ball.querySelector('.capsule__minimal-value')
  const layers = [...ball.querySelectorAll('svg')]
  const progress = [...ball.querySelectorAll('circle[stroke-dashoffset]')]
  return {
    width: rect.width,
    positioned: ball.closest('.capsule')?.hasAttribute('data-drawing-anchor'),
    regionOverflow:
      region &&
      Math.max(
        region.x - rect.left,
        region.y - rect.top,
        rect.right - region.x - region.width,
        rect.bottom - region.y - region.height
      ),
    nativeWidth: native.width,
    nativeBounds: [native.x, native.y, native.width, native.height],
    center: [native.x + rect.x + rect.width / 2, native.y + rect.y + rect.height / 2],
    overflow: Math.max(-rect.left, -rect.top, rect.right - innerWidth, rect.bottom - innerHeight),
    nativeDelta: Math.max(
      Math.abs(native.width - innerWidth),
      Math.abs(native.height - innerHeight)
    ),
    stableBall: ball === originalBall && opacity(ball) > 0.99,
    text: value.textContent,
    valueOpacity: opacity(value),
    hasOldNumber: [...ball.querySelectorAll('.capsule__minimal-value-exit')].some(
      (node) => /\d/.test(node.textContent) && opacity(node) > 0
    ),
    hasArc: progress.some((node) => parseFloat(getComputedStyle(node).strokeDashoffset) < 99.99),
    fadingTrack: layers.some((node) => opacity(node) > 0.001 && opacity(node) < 0.999),
    activeTracks: ball.querySelectorAll('.capsule__minimal-ring-track').length,
    activeMotion: ball.parentElement.getAnimations({ subtree: true }).length
  }
}

window.sampleCapsuleMotion = (changes, duration = 300) =>
  new Promise((resolve) => {
    const ball = document.querySelector('.capsule__minimal')
    const frames = [readFrame(ball)]
    const start = performance.now()
    let next = 0
    function sample(now) {
      while (next < changes.length && now - start >= changes[next].at) {
        const change = changes[next++]
        if (change.hover) {
          document.querySelector('.capsule').dispatchEvent(
            new PointerEvent('pointerover', {
              bubbles: true,
              pointerType: 'mouse'
            })
          )
        } else {
          window.memoryFixture.emit('snapshot', change.snapshot)
        }
      }
      frames.push(readFrame(ball))
      if (now - start < duration) requestAnimationFrame(sample)
      else resolve(frames)
    }
    requestAnimationFrame(sample)
  })
