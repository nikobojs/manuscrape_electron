import jpeg from "jpeg-js";
import {
  BrowserWindow,
  ipcMain,
  type BrowserWindowConstructorOptions,
  screen,
  session,
} from "electron";
import path from "path";
import { defaultSettings } from "./settings";
import { getMainIconPathBasedOnOS } from "./icons";
import fs from "fs";
import { isMac, isWindows } from "./os";

// clamp a requested content size so the window fits the primary display's
// work area (leave room for the window title bar and a small margin)
const fitToWorkArea = (width: number, height: number) => {
  const workArea = screen.getPrimaryDisplay().workArea;
  return {
    width: Math.min(width, workArea.width - 16),
    height: Math.min(height, workArea.height - 48),
  };
};

// generic nuxt app window factory - not meant to be exported
// pass existingWindow to reuse a pre-warmed BrowserWindow instead of creating a new one
export const createNuxtAppWindow = (
  url: string,
  onClose: () => void,
  onReady = () => { },
  minWidth: number,
  minHeight: number,
  maxWidth?: number | undefined,
  existingWindow?: BrowserWindow | undefined,
): BrowserWindow => {
  let win: BrowserWindow;

  const size = fitToWorkArea(minWidth, minHeight);

  if (existingWindow && !existingWindow.isDestroyed()) {
    win = existingWindow;
    win.removeAllListeners("show");
    win.removeAllListeners("ready-to-show");
    win.removeAllListeners("close");
    // Apply size constraints — the warm window was created with default dimensions
    win.setMinimumSize(minWidth, minHeight);
    win.setSize(size.width, size.height);
    win.setMaximumSize(typeof maxWidth === "number" ? maxWidth : 0, 0);
  } else {
    win = new BrowserWindow({
      title: "ManuScrape",
      autoHideMenuBar: true,
      minimizable: false,
      closable: true,
      movable: true,
      show: false,
      icon: getMainIconPathBasedOnOS(),
      webPreferences: {
        preload: path.join(__dirname, "../preload.js"),
        session: session.defaultSession,
      },
      useContentSize: true,
      backgroundColor: "#1c1b22",
      ...(typeof minWidth === "number" ? { minWidth, width: size.width } : {}),
      ...(typeof minHeight === "number"
        ? { minHeight, height: size.height }
        : {}),
      ...(typeof maxWidth === "number" ? { maxWidth } : {}),
    });
  }

  win.loadURL(url);

  win.once("show", () => {
    onReady();
    win.focus();
    if (isMac()) {
      win.setMinimumSize(minWidth, minHeight); // should help enforce bounds on some macs
    }
  });

  win.once("close", () => onClose());

  // ready-to-show is unreliable on some setups (Linux + disabled hardware
  // acceleration) and may not re-fire on reused warm windows, so also show
  // on did-finish-load — same trick the tray window already uses.
  const showWhenLoaded = () => {
    if (!win.isDestroyed() && !win.isVisible()) {
      win.show();
    }
  };
  win.on("ready-to-show", showWhenLoaded);
  win.webContents.removeAllListeners("did-finish-load");
  win.webContents.on("did-finish-load", showWhenLoaded);

  return win;
};

export function createTrayWindow(): BrowserWindow {
  const trayWindow = new BrowserWindow({
    title: "ManuScrape",
    width: 0,
    height: 0,
    show: false,
    frame: false,
    autoHideMenuBar: true,
    darkTheme: true,
    skipTaskbar: true,
    hasShadow: false,
    webPreferences: {
      session: session.defaultSession,
    },
  });
  return trayWindow;
}

// Creates the overlay window pre-loaded with markArea.html.
// p5 is injected once on ready-to-show. On mac the window is created hidden
// and shown/hidden by openMarkAreaOverlay()/cancelOverlay(). Linux uses the
// same hide/show lifecycle — setIgnoreMouseEvents is unreliable on linux in
// electron 43+ (see #51769/#51808/#52456), so the parked approach cannot be
// used there. On windows it is shown right away in a parked state (fully
// transparent + click-through) and never hidden or re-shown — showing a
// hidden transparent frameless window both flashes (OS fade animation) and
// loses all mouse input on windows.
export const createPrewarmedOverlayWindow = (
  initialDisplay: Electron.Display,
  p5Content: string,
  p5SketchContent: string,
): BrowserWindow => {
  const win = new BrowserWindow({
    title: "ManuScrape - Mark area overlay",
    frame: false,
    autoHideMenuBar: true,
    transparent: true,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    minimizable: false,
    alwaysOnTop: true,
    closable: false,
    movable: false,
    focusable: false,
    hiddenInMissionControl: true,
    thickFrame: false,
    // electron >= 43 rounds frameless window corners by default (all
    // platforms) — the overlay must cover the display edge-to-edge
    roundedCorners: false,
    x: initialDisplay.workArea.x,
    y: initialDisplay.workArea.y,
    width: initialDisplay.workArea.width,
    height: initialDisplay.workArea.height,
    webPreferences: {
      preload: path.join(__dirname, "../preload.js"),
      backgroundThrottling: false,
      webgl: false,
      session: session.defaultSession,
    },
  });

  if (isMac()) {
    win.setMenu(null);
    win.setAlwaysOnTop(true, "screen-saver");
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  } else if (isWindows()) {
    // windows: the overlay is never hidden (re-showing a hidden transparent
    // frameless window both flashes and loses all mouse input) and show() is
    // never called at screenshot time either — the OS plays a fade animation
    // on show(), so the window is shown right here while parked (fully
    // transparent + click-through, invisible to the user) and woken in place
    // by openMarkAreaOverlay() from then on
    win.setIgnoreMouseEvents(true);
  }
  // linux: created hidden, shown/hidden at screenshot time like on mac —
  // parking is not an option there, setIgnoreMouseEvents does not reliably
  // make a window click-through on linux (electron 43+)

  win.loadFile("windows/markArea.html");

  // fires on initial load
  win.on("ready-to-show", () => {
    win.webContents.send("inject-p5-script", p5Content);
    win.webContents.send("inject-p5-sketch", p5SketchContent);
    if (isWindows() && !win.isVisible()) {
      // park the fresh sketch before its first frame is drawn (the tint
      // must never flash at startup), then show the parked window so the
      // fade animation plays here instead of at screenshot time.
      // Skipped when the window is already visible: that means
      // openMarkAreaOverlay() won a race against pre-warming and showed it
      // while still loading — parking now would hide the tint under the
      // user's feet
      win.webContents.send("reset-sketch", { idle: true });
      win.show();
    }
  });

  return win;
};

// Creates a hidden Nuxt window pre-loaded at warmUrl (typically the app root).
// The renderer process is alive and the JS bundle is parsed before it is needed.
export const createWarmNuxtWindow = (warmUrl: string): BrowserWindow => {
  const win = new BrowserWindow({
    title: "ManuScrape",
    autoHideMenuBar: true,
    minimizable: false,
    closable: true,
    movable: true,
    show: false,
    icon: getMainIconPathBasedOnOS(),
    webPreferences: {
      preload: path.join(__dirname, "../preload.js"),
      session: session.defaultSession,
    },
    useContentSize: true,
    backgroundColor: "#1c1b22",
  });

  win.loadURL(warmUrl);
  return win;
};

export const createChooseServerWindow = (): BrowserWindow => {
  const opts: BrowserWindowConstructorOptions = {
    title: "ManuScrape",
    autoHideMenuBar: true,
    minimizable: false,
    closable: true,
    movable: true,
    show: true,
    resizable: false,
    icon: path.join(__dirname, "../../assets/icons/desktop-icon.png"),
    width: 320,
    height: 400,
    webPreferences: {
      preload: path.join(__dirname, "../preload.js"),
      session: session.defaultSession,
    },
  };

  const win = new BrowserWindow(opts);
  win.loadFile("windows/chooseServer.html");
  return win;
};

export const createSettingsWindow = (
  apiHost: string,
  getSettings: () => ISettings,
  updateHandler: (
    event: Electron.IpcMainEvent,
    patch: ISettings,
  ) => Promise<void>,
  warmWindow?: BrowserWindow,
) => {
  // cleanup and use best ipc practices
  ipcMain.removeAllListeners("update-settings");
  ipcMain.removeAllListeners("get-settings-request");
  ipcMain.removeAllListeners("get-default-settings-request");
  ipcMain.removeAllListeners("ask-for-default-host-value");
  ipcMain.removeAllListeners("ask-for-error-message");

  // attach new event listeners
  ipcMain.on(
    "update-settings", // TODO: use enum
    (event, body) => updateHandler(event, body),
  );
  ipcMain.on(
    "get-settings-request", // TODO: use enum
    (event) => {
      const settings = getSettings();
      event.reply("get-settings-response", settings);
    },
  );
  ipcMain.on(
    "get-default-settings-request", // TODO: use enum
    (event) => {
      event.reply("get-default-settings-response", defaultSettings);
    },
  );

  const win = createNuxtAppWindow(
    `${apiHost}/user?electron=1`,
    () => {
      // onClose event
    },
    () => {
      // onReady event
    },
    402,
    560,
    492,
    warmWindow,
  );

  return win;
};

export const createAddObservationWindow = async (
  apiHost: string,
  projectId: number,
  observationId: number,
  onClose: () => void,
  electronTheme: boolean = true,
  imgFile?: string | Buffer<ArrayBufferLike> | undefined,
  projectFieldId?: number | undefined,
  warmWindow?: BrowserWindow | undefined,
): Promise<BrowserWindow> => {
  const flags: Record<string, boolean> = {
    electron: electronTheme,
  };

  // add flags to query
  let query = Object.entries(flags)
    .reduce((params, [key, val]) => {
      if (val) params.push(`${key}=1`);
      return params;
    }, [] as string[])
    .join("&");

  if ((imgFile && !projectFieldId) || (!imgFile && projectFieldId)) {
    console.warn(
      "Expected `imgFile` and `projectFieldId` to be both defined or undefined",
      { imgFile, projectFieldId },
    );
    console.warn("Not opening image window");
  }

  // image is not provided, just open the normal observation detail view
  let beginOpen = Date.now();
  const onReady = () => {
    const openWindowTook = Date.now() - beginOpen;
    if (imgFile && projectFieldId) {
      console.log("open edit-image-new window took:", openWindowTook, "ms");
    } else {
      console.log(
        "open create empty observaiton window took:",
        openWindowTook,
        "ms",
      );
    }
  };

  if (!imgFile || !projectFieldId) {
    const win = createNuxtAppWindow(
      `${apiHost}/projects/${projectId}/observations/${observationId}?${query}`,
      onClose,
      onReady,
      1200,
      790,
      undefined,
      warmWindow,
    );
    return win;
    // if img is provided, open /edit-image-new to provide image editing before upload
  } else {
    // add projectFieldId to query
    query += `&projectFieldId=${projectFieldId}`;

    // load file
    let buffer: Buffer<ArrayBufferLike>;
    if (typeof imgFile === "string") {
      const readFileBegin = Date.now();
      buffer = await fs.promises.readFile(imgFile);
      console.log(
        "reading file imgFile took",
        Date.now() - readFileBegin,
        "ms (not using direct file buffer because is scrollshot)",
      );
    } else {
      buffer = imgFile as Buffer<ArrayBufferLike>;
    }

    let jpgImg;
    try {
      const decodingStart = Date.now();
      jpgImg = jpeg.decode(buffer, {});
      console.log("decoding jpg buffer took", Date.now() - decodingStart, "ms");
    } catch (e) {
      // image is not jpg, dont try to read it but provide defaults for scrollshot (which is png)
    }
    const imgBase64Start = Date.now();
    const imgBase64 = buffer.toString("base64");
    console.log(
      "conversion of image to base64 took",
      Date.now() - imgBase64Start,
      "ms",
    );
    const url = `${apiHost}/projects/${projectId}/observations/${observationId}/edit-image-new?${query}`;
    beginOpen = Date.now();
    const askedBegin = Date.now();
    const win = createNuxtAppWindow(
      url,
      onClose,
      () => {
        onReady();
      },
      jpgImg ? Math.max(jpgImg.width - 200, 1080) : 790,
      jpgImg ? Math.min(jpgImg.height + 300, 760) : 1200,
      undefined,
      warmWindow,
    );
    // win.webContents.openDevTools();
    // send the image directly to the window when asked for (without requiring upload before editing)
    win.webContents.ipc.once("ask-for-image", () => {
      console.log(
        "overlay frontend asked for image",
        Date.now() - askedBegin,
        "after overlay started to open",
      );
      win.webContents.send("load-image", imgBase64);
    });

    return win;
  }
};

export const createAddProjectWindow = (
  apiHost: string,
  onClose: () => void,
): BrowserWindow => {
  const win = createNuxtAppWindow(
    `${apiHost}/projects/new?electron=1`,
    onClose,
    () => { },
    1280,
    800,
  );

  return win;
};

export const createDraftsWindow = (
  apiHost: string,
  projectId: number,
  onClose: () => void,
  warmWindow?: BrowserWindow,
): BrowserWindow => {
  const win = createNuxtAppWindow(
    `${apiHost}/projects/${projectId}/drafts?electron=1`,
    onClose,
    () => { },
    1280,
    760,
    undefined,
    warmWindow,
  );

  return win;
};
