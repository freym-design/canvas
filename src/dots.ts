import { savedSwitch, writeSettings } from "./switches.js";

export const canvasDots = (): boolean => savedSwitch("canvasDots", "dots");
export const setCanvasDots = (on: boolean) => writeSettings({ canvasDots: on });
