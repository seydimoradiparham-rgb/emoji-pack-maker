declare module "imagetracerjs" {
  const ImageTracer: {
    imagedataToSVG(imageData: {width:number;height:number;data:Uint8ClampedArray}, options?: string | Record<string,unknown>): string;
  };
  export default ImageTracer;
}
