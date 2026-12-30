import * as UPNG from "@lvcabral/upng";
import ImageTracer from "imagetracerjs";

export type VectorizeResult = { svg: string; width: number; height: number; inputBytes: number; outputBytes: number };

const PNG_SIGNATURE = [137,80,78,71,13,10,26,10];

/** Decode a real PNG raster and trace its pixels into vector paths (not an embedded PNG wrapper). */
export function vectorizePng(bytes: Uint8Array): VectorizeResult {
  if (bytes.byteLength < 32 || bytes.byteLength > 5 * 1024 * 1024) {
    throw new Error("حجم PNG باید بین ۳۲ بایت تا ۵ مگابایت باشد.");
  }
  if (!PNG_SIGNATURE.every((value,index) => bytes[index] === value)) {
    throw new Error("فایل ارسالی PNG معتبر نیست.");
  }
  const buffer = bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength) as ArrayBuffer;
  let image: ReturnType<typeof UPNG.decode>;
  try { image = UPNG.decode(buffer); } catch { throw new Error("خواندن ساختار PNG ناموفق بود."); }
  const {width,height}=image;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width<1 || height<1 || width>512 || height>512 || width*height>262144) {
    throw new Error("ابعاد تصویر باید حداکثر ۵۱۲ در ۵۱۲ پیکسل باشد.");
  }
  if (image.frames?.length > 1) throw new Error("PNG متحرک/APNG فعلاً پشتیبانی نمی‌شود؛ یک PNG ثابت بفرست.");
  const rgba=UPNG.toRGBA8(image)[0];
  if (!rgba) throw new Error("دادهٔ تصویری قابل استخراج نیست.");
  const data=new Uint8ClampedArray(rgba);
  let svg: string;
  try {
    svg=ImageTracer.imagedataToSVG({width,height,data},"posterized2");
  } catch {
    throw new Error("بردارسازی تصویر انجام نشد؛ یک PNG ساده‌تر امتحان کن.");
  }
  if (!svg.startsWith("<svg") && !svg.startsWith("<?xml")) throw new Error("خروجی برداری معتبر تولید نشد.");
  if (svg.length>1024*1024) throw new Error("خروجی SVG از سقف ۱ مگابایت بزرگ‌تر شد؛ تصویر ساده‌تری بفرست.");
  if (!/<path\b/.test(svg)) throw new Error("هیچ مسیر برداری از تصویر استخراج نشد.");
  return {svg,width,height,inputBytes:bytes.byteLength,outputBytes:new TextEncoder().encode(svg).byteLength};
}
