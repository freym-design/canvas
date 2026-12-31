// Pictures and SVGs imported by the canvas (Vite gives their built address).
declare module "*.png" {
  const src: string;
  export default src;
}
declare module "*.svg" {
  const src: string;
  export default src;
}
