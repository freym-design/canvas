import { savedSwitch, writeSettings } from "./switches.js";

export const panFull = (): boolean => savedSwitch("panFull", "pan");
export const setPanFull = (on: boolean) => writeSettings({ panFull: on });
