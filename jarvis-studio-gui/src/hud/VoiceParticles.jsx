import { useEffect, useRef } from "react";

// Fine, offset contours form a continuous ribbon. The hollow centre leaves
// the mic legible at every animation phase. All drawing stays on the device.
const SPEED = { idle: 0.36, listening: 0.94, working: 0.68, thinking: 0.8, speaking: 0.86 };
const PALETTES = {
  listening: ["#35dcff", "#4affcc", "#4285ff"],
  speaking: ["#73daff", "#ad7aff", "#fc71dd"],
  idle: ["#34faff", "#408bff", "#a563ff"],
};
const TAU = 2 * Math.PI;
const curve = Array.from({ length: 151 }, (_, i) => {
  const t = (TAU * i) / 150;
  return [t, Math.cos(t), Math.sin(t)];
});

function paint(ctx, size, phase, status) {
  const [a, b, c] = PALETTES[status] || PALETTES.idle;
  const active = status === "speaking" || status === "listening";
  const amp = active ? 0.053 + Math.sin(phase * 4) * 0.015 : 0.036;
  ctx.clearRect(0, 0, size, size);
  ctx.save();
  ctx.translate(size / 2, size / 2);
  ctx.scale(size, size);
  const wash = ctx.createRadialGradient(0, 0, 0.11, 0, 0, 0.5);
  wash.addColorStop(0, b + "06");
  wash.addColorStop(0.54, b + "32");
  wash.addColorStop(0.77, b + "16");
  wash.addColorStop(1, b + "00");
  ctx.fillStyle = wash;
  ctx.fillRect(-0.5, -0.5, 1, 1);
  const gradient = ctx.createLinearGradient(-0.21, -0.32, 0.21, 0.32);
  gradient.addColorStop(0, a);
  gradient.addColorStop(0.47, b);
  gradient.addColorStop(1, c);
  ctx.globalCompositeOperation = "lighter";
  ctx.strokeStyle = gradient;
  for (let i = 0; i <= 72; i++) {
    const u = i / 72;
    ctx.beginPath();
    for (const [t, x, y] of curve) {
      const r =
        0.289 +
        0.076 * u +
        amp * Math.sin(3 * t + 5 * u + phase) +
        0.022 * Math.cos(2 * t - 4 * u - phase * 0.7) +
        0.011 * Math.sin(5 * t + 2 * u - phase);
      ctx.lineTo(r * x, r * y);
    }
    ctx.closePath();
    ctx.globalAlpha = 0.28 + 0.21 * Math.cos(u * 6.28) ** 2;
    ctx.lineWidth = 0.0021;
    ctx.stroke();
    if (i % 6 === 0) {
      ctx.globalAlpha = 0.035;
      ctx.lineWidth = 0.029;
      ctx.stroke();
    }
  }
  // Scattered pinpoints move slowly outside the ribbon.
  ctx.fillStyle = gradient;
  for (let i = 0; i < 300; i++) {
    const t = i * 2.39996 + phase * 0.16;
    const r = 0.3 + (0.184 * ((i * 71) % 301)) / 301;
    ctx.globalAlpha = 0.6 * (1 - (r - 0.3) / 0.19);
    ctx.beginPath();
    ctx.arc(Math.cos(t) * r, Math.sin(t) * r, 0.001 + (i % 7) * 0.00034, 0, TAU);
    ctx.fill();
  }
  ctx.restore();
}

export default function VoiceParticles({ status, paused }) {
  const canvasRef = useRef(null);
  const phase = useRef(0.82);

  useEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    if (!context) return undefined;

    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let frame = 0;
    let last = 0;
    let size = 0;

    function render() {
      if (size) paint(context, size, phase.current, status);
    }

    function resize() {
      size = canvas.getBoundingClientRect().width;
      const density = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = canvas.height = Math.round(size * density);
      context.setTransform(density, 0, 0, density, 0, 0);
      render();
    }

    function update(now) {
      if (!last) last = now;
      if (now - last >= 1000 / (status === "idle" ? 20 : 30)) {
        phase.current += Math.min((now - last) / 1000, 0.08) * (SPEED[status] || SPEED.idle);
        last = now;
        render();
      }
      frame = window.requestAnimationFrame(update);
    }

    function refreshMotion() {
      window.cancelAnimationFrame(frame);
      last = 0;
      render();
      if (!paused && !document.hidden && !motion.matches)
        frame = window.requestAnimationFrame(update);
    }

    resize();
    refreshMotion();
    const observer = new ResizeObserver(resize);
    observer.observe(canvas);
    motion.addEventListener("change", refreshMotion);
    document.addEventListener("visibilitychange", refreshMotion);
    return () => {
      window.cancelAnimationFrame(frame);
      observer.disconnect();
      motion.removeEventListener("change", refreshMotion);
      document.removeEventListener("visibilitychange", refreshMotion);
    };
  }, [paused, status]);

  return (
    <div className="ph-signal" data-paused={paused || undefined} aria-hidden="true">
      <canvas className="ph-particles" ref={canvasRef} />
    </div>
  );
}
