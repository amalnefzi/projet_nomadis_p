import { useEffect, useRef } from 'react'

// Reseau de particules anime du fond de la page de connexion : points qui derivent et se
// relient quand ils sont a moins de 100 px. Couleur lue dans la variable CSS
// --lg-particle (differente en mode clair et sombre). Animation figee si l'utilisateur a
// demande moins d'animations au systeme ; arretee quand la page est quittee.
const LINK_DISTANCE = 100
const AREA_PER_PARTICLE = 15000
const SPEED = 0.8

export default function LoginParticles() {
  const canvasRef = useRef(null)

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return undefined
    const context = canvas.getContext('2d')
    if (!context) return undefined
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    let particles = []
    let width = 0
    let height = 0
    let frame = 0

    const color = () => (getComputedStyle(canvas).getPropertyValue('--lg-particle').trim() || '99, 102, 241')

    function resize() {
      const ratio = Math.min(window.devicePixelRatio || 1, 2)
      width = canvas.clientWidth
      height = canvas.clientHeight
      canvas.width = Math.round(width * ratio)
      canvas.height = Math.round(height * ratio)
      context.setTransform(ratio, 0, 0, ratio, 0, 0)
      const count = Math.round((width * height) / AREA_PER_PARTICLE)
      particles = Array.from({ length: count }, () => ({
        x: Math.random() * width,
        y: Math.random() * height,
        size: Math.random() * 2 + 1,
        speedX: (Math.random() - 0.5) * SPEED,
        speedY: (Math.random() - 0.5) * SPEED
      }))
    }

    function draw(move) {
      const rgb = color()
      context.clearRect(0, 0, width, height)
      for (let i = 0; i < particles.length; i += 1) {
        const particle = particles[i]
        if (move) {
          particle.x += particle.speedX
          particle.y += particle.speedY
          if (particle.x > width) particle.x = 0
          if (particle.x < 0) particle.x = width
          if (particle.y > height) particle.y = 0
          if (particle.y < 0) particle.y = height
        }
        context.fillStyle = `rgba(${rgb}, 0.4)`
        context.beginPath()
        context.arc(particle.x, particle.y, particle.size, 0, Math.PI * 2)
        context.fill()
        for (let j = i + 1; j < particles.length; j += 1) {
          const dx = particle.x - particles[j].x
          const dy = particle.y - particles[j].y
          const distance = Math.sqrt(dx * dx + dy * dy)
          if (distance < LINK_DISTANCE) {
            context.strokeStyle = `rgba(${rgb}, ${0.15 - distance / 700})`
            context.lineWidth = 0.8
            context.beginPath()
            context.moveTo(particle.x, particle.y)
            context.lineTo(particles[j].x, particles[j].y)
            context.stroke()
          }
        }
      }
    }

    function loop() {
      draw(true)
      frame = requestAnimationFrame(loop)
    }

    resize()
    if (reduceMotion) draw(false)
    else loop()

    const onResize = () => {
      resize()
      if (reduceMotion) draw(false)
    }
    window.addEventListener('resize', onResize)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener('resize', onResize)
    }
  }, [])

  return <canvas ref={canvasRef} className="lg-particles" aria-hidden="true" />
}
