import { MORPH_BRAND_PATH } from "./brand";

/**
 * Live favicon gauge: the tab itself shows how much is left, so you can check the
 * dashboard while it sits in the background without switching to it.
 */
export function paintFavicon(pct: number | null, tone: "ok" | "warn" | "empty") {
  if (typeof document === "undefined") return;

  const size = 64;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const cx = size / 2;
  const cy = size / 2;
  const radius = 24;
  const width = 10;

  // Track — visible on both light and dark tab strips.
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.strokeStyle = "rgba(128,128,128,0.35)";
  ctx.lineWidth = width;
  ctx.stroke();

  if (pct !== null) {
    const value = Math.max(0, Math.min(100, pct));
    const color = tone === "ok" ? "#059669" : tone === "warn" ? "#d97706" : "#a1a1aa";
    ctx.beginPath();
    ctx.arc(cx, cy, radius, -Math.PI / 2, -Math.PI / 2 + (Math.PI * 2 * value) / 100);
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.lineCap = "round";
    ctx.stroke();
  }

  // The filled official Morph mark stays visible inside the live quota ring.
  const scale = 0.38;
  ctx.save();
  ctx.translate(cx - (48 * scale) / 2, cy - (57 * scale) / 2);
  ctx.scale(scale, scale);
  ctx.fillStyle = document.documentElement.classList.contains("dark") ? "#f4f4f5" : "#09090b";
  ctx.fill(new Path2D(MORPH_BRAND_PATH));
  ctx.restore();

  const href = canvas.toDataURL("image/png");
  let link = document.querySelector<HTMLLinkElement>('link[rel~="icon"]');
  if (!link) {
    link = document.createElement("link");
    link.rel = "icon";
    document.head.appendChild(link);
  }
  link.type = "image/png";
  link.href = href;
}
