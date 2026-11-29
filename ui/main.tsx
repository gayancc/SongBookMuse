import "@fontsource-variable/dm-sans";

import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles.css";
import "./settings/settings.css";
import "./editor/editor.css";

// A desktop app has no browser menu: right-click does nothing unless a control handles it.
document.addEventListener("contextmenu", event => event.preventDefault());

// Android and iPad builds keep the desktop layout but need finger-sized menus. Emulators and tablets with a
// mouse or stylus can report a fine pointer, so the platform counts as well as the media query.
if (/Android|iPad|iPhone/i.test(navigator.userAgent) || matchMedia("(pointer: coarse)").matches) {
  document.documentElement.dataset.touch = "true";
}

createRoot(document.getElementById("root")!).render(<App/>);
