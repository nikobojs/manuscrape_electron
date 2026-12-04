import {
  app,
  Notification,
  screen,
  Tray,
  dialog,
  ipcMain,
  Menu,
  globalShortcut,
  nativeTheme,
  BrowserWindow,
  type IpcMainEvent,
} from "electron";
import path from "path";
import {
  quickScreenshot,
  captureScrollshot,
  processScrollshot,
} from "./helpers/screenshots";
import {
  createPrewarmedOverlayWindow,
  createWarmNuxtWindow,
  createSettingsWindow,
  createAddProjectWindow,
  createAddObservationWindow,
  createDraftsWindow,
  createNuxtAppWindow,
  createChooseServerWindow,
} from "./helpers/browserWindows";
import {
  trayIcon,
  trayLoadingIcon,
  successIcon,
  errorIcon,
} from "./helpers/icons";
import {
  fetchUser,
  logout,
  addObservation,
  parseHostUrl,
  isClientDeprecationError,
  getProject,
  getObservation,
  deleteObservation,
} from "./helpers/api";
import {
  selectProjectField,
  warnIfScreenIsNotAccessible,
  yesOrNo,
} from "./helpers/utils";
import {
  authCookieExistsForHost,
  restoreAuthCookie,
  rememberAuthCookie,
  forgetAuthCookie,
  removeAuthCookie,
  removeOtherHostAuthCookies,
  onAuthCookieChanged,
} from "./helpers/cookies";
import { generateContextMenu } from "./helpers/contextMenu";

import {
  fileExists,
  readFile,
  saveFile,
  deleteFile,
} from "./helpers/safeStorage";
import {
  defaultSettings,
  initializeSettings,
  saveSettingsToFile,
  validateSettings,
} from "./helpers/settings";
import fs from "fs";
import { isMac, isLinux, isWindows } from "./helpers/os";
import { execFile, spawn } from "child_process";
import {
  getScrcpyRuntimePaths,
  getAdbEnv,
  parseAdbDevices,
  type AndroidDevice,
} from "./helpers/scrcpyRuntime";

export class ManuScrapeController {
  public isMarkingArea: boolean;
  // reference count of in-flight operations that show the loading tray icon
  // (app init, adb scan, screenshot processing) — see setTrayLoading()
  private trayLoadingCount: number;
  public allDisplays: Array<Electron.Display>;
  public activeProjectId: number | undefined;
  public activeObservationId: number | undefined;
  public activeDisplayIndex: number;
  public p5Cache: string | null;
  public p5SketchCache: string | null;
  public version: string;

  private app: Electron.App;
  private trayWindow: Electron.BrowserWindow | undefined;
  private authWindow: Electron.BrowserWindow | undefined;
  private nuxtWindow: Electron.BrowserWindow | undefined;
  private pendingAuthIntent: "login" | "signup" = "login";
  private settingsWindow: Electron.BrowserWindow | undefined;
  private overlayWindow: Electron.BrowserWindow | undefined;
  private nuxtWarmWindow: Electron.BrowserWindow | undefined;
  private nuxtWarmWindowNext: Electron.BrowserWindow | undefined;
  private settingsWarmWindow: Electron.BrowserWindow | undefined;
  private draftsWarmWindow: Electron.BrowserWindow | undefined;
  private onAreaMarkedListener:
    ((event: IpcMainEvent, ...args: any[]) => Promise<void>) | undefined;
  private tray: Tray | undefined;
  private apiHost: string | undefined;
  private hostPath: string;
  private projectPath: string;
  private settingsPath: string;
  private user: IUser | undefined;
  private contextMenu: Menu | undefined;
  // tiny placeholder menu shown on linux while the loading badge is on —
  // see setTrayLoading()
  private busyTrayMenu: Menu;
  private useEncryption: boolean;
  private cancelOperation: boolean;
  private settings: ISettings;
  private onReady: (() => void) | undefined;
  private connectedDevices: AndroidDevice[];
  private deviceIdentityCache: Map<
    string,
    Pick<AndroidDevice, "displayName" | "description">
  >;
  private deviceScanInProgress: boolean;
  private authResetInProgress: boolean;

  constructor(
    trayWindow: BrowserWindow,
    useEncryption: boolean,
    version: string,
    onReady?: () => void,
  ) {
    this.app = app;
    this.allDisplays = screen.getAllDisplays();

    // keep the display list fresh when the monitor setup changes,
    // so the overlay does not open with stale bounds
    screen.on("display-added", () => this.refreshDisplays());
    screen.on("display-removed", () => this.refreshDisplays());
    screen.on("display-metrics-changed", () => this.refreshDisplays());

    // regenerate the tray menu when the OS switches between light and
    // dark mode, so the menu icons always match the menu background
    nativeTheme.on("updated", () => {
      if (this.tray) {
        this.refreshContextMenu();
      }
    });

    this.activeDisplayIndex = 0;
    this.isMarkingArea = false;
    this.trayLoadingCount = 0;
    this.cancelOperation = false;
    this.hostPath = path.join(app.getPath("userData"), "host.txt.enc");
    this.projectPath = path.join(app.getPath("userData"), "project.txt.enc");
    this.settingsPath = path.join(app.getPath("userData"), "settings.txt.enc");
    this.useEncryption = useEncryption;
    // persisted settings are loaded asynchronously in init() — safeStorage is
    // async-only since electron 45, and the constructor cannot await
    this.settings = defaultSettings;
    this.version = version;
    this.activeObservationId = undefined;
    this.activeProjectId = undefined;
    this.onReady = onReady;
    this.connectedDevices = [];
    this.deviceIdentityCache = new Map();
    this.deviceScanInProgress = false;
    this.authResetInProgress = false;

    // define p5 file cache
    this.p5Cache = null;
    this.p5SketchCache = null;

    console.info(`Initializing ManuScrape Client v${version}...\n`);

    // sign out when the auth cookie disappears from chromium's cookie jar,
    // e.g. when the user logs out or the session expires inside a nuxt window
    onAuthCookieChanged((_cookie, removed) => {
      if (removed) {
        this.onAuthCookieRemoved();
      }
    });

    ipcMain.on("get-version-request", (event) => {
      event.reply("get-version-response", this.version);
    });

    ipcMain.on("observation-image-uploaded", () => {
      this.cancelActiveObservation();
    });

    // the web app reports that a project's parameters changed (e.g. in the
    // parameters window). Refetch the user so project fields, tray menu and
    // screenshot guards reflect the change immediately — even while the
    // parameters window is still open
    ipcMain.on("project-updated", (_event, projectId: unknown) => {
      if (typeof projectId !== "number") {
        console.warn(
          "Ignoring project-updated event with invalid payload:",
          projectId,
        );
        return;
      }
      void this.syncAuthStateAndMenu();
    });

    // disable proxy (can disable weird long loading time in some cases)
    app.commandLine.appendSwitch("auto-detect", "false");
    app.commandLine.appendSwitch("no-proxy-server");

    // load p5 file early
    const p5FilePath = path.join(__dirname, "../assets/p5.min.js");
    const p5LoadBegin = Date.now();
    const p5Promise = fs.promises
      .readFile(p5FilePath, "utf8")
      .then((content) => {
        this.p5Cache = content;
        const p5LoadTook = Date.now() - p5LoadBegin;
        console.log("initial loading of p5 file into ram took", p5LoadTook);
      });

    // load markAreaP5Sketch file early
    const p5SketchFilePath = path.join(
      __dirname,
      "../renderers/markAreaP5Sketch.js",
    );
    const p5SketchLoadBegin = Date.now();
    const p5SketchPromise = fs.promises
      .readFile(p5SketchFilePath, "utf8")
      .then((content) => {
        this.p5SketchCache = content;
        const p5SketchLoadTook = Date.now() - p5SketchLoadBegin;
        console.log(
          "initial loading of p5 sketch file into ram took",
          p5SketchLoadTook,
        );
      });

    // Save tray window reference immediately to prevent garbage collection
    this.trayWindow = trayWindow;
    this.busyTrayMenu = Menu.buildFromTemplate([
      { label: "Working…", enabled: false },
    ]);

    // Load tray window AFTER setting up event listeners to avoid race condition
    trayWindow.loadFile("windows/tray.html");

    // Use 'did-finish-load' instead of 'ready-to-show' for hidden windows
    // as 'ready-to-show' may not fire reliably for 0x0 windows
    trayWindow.webContents.on("did-finish-load", async () => {
      console.log("✅ trayWindow.webContents.on('did-finish-load') triggered!");
      // setup tray app
      this.tray = new Tray(trayIcon);
      this.tray.setToolTip("ManuScrape");
      this.tray.setIgnoreDoubleClickEvents(true);

      // add open menu event listeners
      // NOTE: these are ignored on linux, at least GNOME/Wayland (2026-07-30)
      if (process.platform !== "linux") {
        this.tray.on("click", () => this.openMenu());
        this.tray.on("right-click", () => this.openMenu());
      }

      // make sure p5 is loaded
      await p5Promise;

      // make sure p5 sketch is loaded
      await p5SketchPromise;

      // try sign in and populate context menu
      this.init();
    });
  }

  // returns the full p5 script
  public getP5Script(): string {
    if (!this.p5Cache) {
      throw new Error("p5Cache is not defined on instance");
    }
    return this.p5Cache;
  }
  // returns the full p5 script
  public getP5Sketch(): string {
    if (!this.p5SketchCache) {
      throw new Error("p5SketchCache is not defined on instance");
    }
    return this.p5SketchCache;
  }

  // create the overlay window ahead of time so the renderer process is alive
  // before the hotkey fires — hidden on mac, shown-parked on windows (see
  // createPrewarmedOverlayWindow)
  private preWarmOverlay(): void {
    if (this.overlayWindow && !this.overlayWindow.isDestroyed()) return;
    this.overlayWindow = createPrewarmedOverlayWindow(
      this.getActiveDisplay(),
      this.getP5Script(),
      this.getP5Sketch(),
    );
  }

  // create hidden Nuxt window so the JS bundle is parsed before the observation ID is known
  private preWarmNuxtWindow(): void {
    if (!this.apiHost) return;
    if (this.nuxtWarmWindow && !this.nuxtWarmWindow.isDestroyed()) return;
    // promote the second slot if it is already warm, otherwise create fresh
    if (this.nuxtWarmWindowNext && !this.nuxtWarmWindowNext.isDestroyed()) {
      this.nuxtWarmWindow = this.nuxtWarmWindowNext;
      this.nuxtWarmWindowNext = undefined;
    } else {
      this.nuxtWarmWindow = createWarmNuxtWindow(`${this.apiHost}/?electron=1`);
    }
  }

  private preWarmSettingsWindow(): void {
    if (!this.apiHost) return;
    if (this.settingsWarmWindow && !this.settingsWarmWindow.isDestroyed())
      return;
    this.settingsWarmWindow = createWarmNuxtWindow(
      `${this.apiHost}/?electron=1`,
    );
  }

  private preWarmDraftsWindow(): void {
    if (!this.apiHost) return;
    if (this.draftsWarmWindow && !this.draftsWarmWindow.isDestroyed()) return;
    this.draftsWarmWindow = createWarmNuxtWindow(`${this.apiHost}/?electron=1`);
  }

  // swap the tray icon to (or back from) its loading variant. Reference
  // counted, because the states that show it can overlap (e.g. an adb scan
  // while a screenshot is being processed). No-op when the tray is missing
  // or the loading asset failed to load — the normal icon just stays.
  // On linux, the tray menu is attached to the tray and opened by the OS on
  // click — openMenu() and its busy check never run there — so the menu is
  // detached while busy and re-attached when idle again.
  private setTrayLoading(loading: boolean): void {
    const previous = this.trayLoadingCount;
    if (loading) {
      this.trayLoadingCount++;
    } else {
      this.trayLoadingCount = Math.max(0, this.trayLoadingCount - 1);
    }
    const becameBusy = previous === 0 && this.trayLoadingCount > 0;
    const becameIdle = previous > 0 && this.trayLoadingCount === 0;
    if (!becameBusy && !becameIdle) {
      return; // no transition (unbalanced false with nothing loading)
    }
    if (!this.tray) {
      return;
    }
    if (!trayLoadingIcon.isEmpty()) {
      this.tray.setImage(becameBusy ? trayLoadingIcon : trayIcon);
    }
    if (isLinux()) {
      // linux opens the attached tray menu natively on click — openMenu()
      // and its busy check never run there — so the menu must be kept
      // closed while busy. NOTE: never detach with setContextMenu(null) —
      // re-attaching afterwards does not reliably restore the menu on
      // linux app indicators. Swap in a placeholder menu instead; plain
      // setContextMenu swaps are the documented way to update tray menus
      // there and refreshContextMenu already relies on them.
      if (becameBusy) {
        this.tray.setContextMenu(this.busyTrayMenu);
      } else if (this.contextMenu) {
        this.tray.setContextMenu(this.contextMenu);
      }
    }
  }

  // scan for adb devices, then pop up the tray context menu. Skipped
  // entirely while the loading badge is on (app init, an adb scan or
  // screenshot processing in flight) — the app is busy and the menu should
  // stay closed. The badge state is re-checked after the scan, because the
  // app can become busy while the scan is running (e.g. a screenshot flow
  // started via hotkey and is now waiting on the project-field dialog).
  // NOTE: the busy check must run before scanAdbDevices(), which turns the
  // badge on itself and would otherwise keep the menu closed forever.
  // Not used on linux, where the menu is attached to the tray and opened
  // by the OS instead — setTrayLoading() swaps in a disabled placeholder
  // menu there while the app is busy (see refreshContextMenu).
  private async openMenu(): Promise<void> {
    if (this.trayLoadingCount > 0) {
      return;
    }
    await this.scanAdbDevices();
    if (this.trayLoadingCount > 0) {
      return;
    }
    this.refreshContextMenu();
    this.tray?.popUpContextMenu(this.contextMenu);
  }

  // open context menu
  public async scanAdbDevices(): Promise<void> {
    if (this.deviceScanInProgress) {
      console.warn("adb device scan in progress, not starting a new scan");
      return;
    }

    console.log("scanning for adb devices..");
    this.deviceScanInProgress = true;
    this.setTrayLoading(true);
    try {
      await this.refreshConnectedDevices();
    } catch (error) {
      console.error(
        "Could not retrieve ADB devices; using the last known device list:",
        error,
      );
    } finally {
      this.deviceScanInProgress = false;
      this.setTrayLoading(false);
    }
  }

  // choose display where the overlay will appear
  public useDisplay(displayIndex: number): void {
    this.activeDisplayIndex = displayIndex;
    this.refreshContextMenu();
  }

  // helper function that returns the active display
  public getActiveDisplay(): Electron.Display {
    // fall back to the primary display if the cached index is out of range
    const activeDisplay = this.allDisplays[this.activeDisplayIndex];
    return activeDisplay ?? screen.getPrimaryDisplay();
  }

  // re-read displays after monitor setup changes and fix a stale index
  private refreshDisplays(): void {
    this.allDisplays = screen.getAllDisplays();
    if (this.activeDisplayIndex >= this.allDisplays.length) {
      this.activeDisplayIndex = 0;
    }
  }

  public getSettings(): ISettings {
    return this.settings;
  }

  // logged in helper
  public isLoggedIn(): boolean {
    return !!this.user;
  }

  // log out function
  public async logOut(): Promise<void> {
    if (!this.trayWindow) {
      throw new Error("Tray window is not defined");
    }

    const yes = yesOrNo("Are you sure you want to log out?");
    if (yes) {
      return this.resetAuth();
    }
  }

  // update activeProjectId and refresh menu
  public chooseProject(id: number) {
    this.activeProjectId = id;
    if (this.useEncryption) {
      // fire-and-forget: chooseProject is called synchronously from the
      // tray menu, and the save is a best-effort persistence
      saveFile(id.toString(), this.projectPath).catch((err) =>
        console.warn("Unable to persist active project:", err),
      );
    }
    this.activeObservationId = undefined;
    this.refreshContextMenu();
  }

  public getActiveProject():
    { role: string; project: IGetProjectResponse } | undefined {
    if (!this.user || !this.activeProjectId) return undefined;
    return this.user.projectAccess.find(
      (p) => p.project.id === this.activeProjectId,
    );
  }

  // returns true if the active project has at least one image field
  public activeProjectHasImageField(): boolean {
    const projectAccess = this.getActiveProject();
    if (!projectAccess) return false;
    return !!projectAccess.project.fields
      .map((f) => f.type)
      .find((t) => t.includes("IMAGE"));
  }

  // blocks screenshots when the active project has no image fields,
  // explaining why in a modal dialog. Returns false when the request
  // should be dropped.
  private async guardProjectHasImageField(): Promise<boolean> {
    const projectAccess = this.getActiveProject();
    // no active project: keep existing error path (requireActiveProjectId)
    if (!projectAccess) return true;

    if (!this.activeProjectHasImageField()) {
      const response = dialog.showMessageBoxSync({
        title: "ManuScrape",
        type: "warning",
        message: `The project "${projectAccess.project.name}" has no image field(s), so there is nowhere to store screenshots.`,
        detail:
          "Add an image field to the project to enable screen- and scrollshots.",
        buttons: ["Show parameters", "Cancel"],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      });

      // open the project in the web app so the user can add an image field
      if (response === 0) {
        await this.openParametersWindow(projectAccess.project.id);
      }
      return false;
    }
    return true;
  }

  public async openParametersWindow(projectId: number): Promise<void> {
    const apiHost = this.requireApiHost();

    // close existing nuxt window if any
    const confirmed = await this.confirmCloseNuxtWindowIfAny();
    if (!confirmed) {
      return;
    }

    const win = createNuxtAppWindow(
      `${apiHost}/projects/${projectId}/parameters?electron=1`,
      () => {
        // refresh user + tray menu when the window closes, so newly
        // added image fields re-enable screenshots without a restart
        this.syncAuthStateAndMenu();
      },
      () => {},
      1200,
      790,
    );
    this.nuxtWindow = win;
  }

  // create new quick screenshot
  public async createQuickScreenshot(): Promise<void> {
    // drop request when the active project cannot store screenshots
    if (!(await this.guardProjectHasImageField())) {
      return;
    }

    // ensure there is not already an observation being made
    const confirmed = await this.confirmCloseNuxtWindowIfAny();
    if (!confirmed) {
      return;
    }

    // screen recording permission check (mac/windows) — notifies on failure.
    // the overlay is transparent on mac, so without this check users without
    // permission would mark an area that can never be captured
    if (!warnIfScreenIsNotAccessible()) {
      return;
    }

    // generate callback function that utilizes quickScreenshot
    this.useOnMarkedAreaCallback(quickScreenshot);

    // now once listeners are attached, open mark area overlay
    this.openMarkAreaOverlay();
  }

  // create new scroll screenshot
  public async createScrollScreenshot(): Promise<void> {
    // drop request when the active project cannot store screenshots
    if (!(await this.guardProjectHasImageField())) {
      return;
    }

    // ensure there is not already an observation being made
    const confirmed = await this.confirmCloseNuxtWindowIfAny();
    if (!confirmed) {
      return;
    }

    // screen recording permission check (mac/windows) — notifies on failure
    if (!warnIfScreenIsNotAccessible()) {
      return;
    }

    // define callback function
    const scrollshotHandler = async (event: IpcMainEvent, area: any) => {
      // define here so we can delete it after upload in the finally block
      let filePath: undefined | string;

      // make mouse events "go through" this current window (always-on-top)
      this.overlayWindow?.setIgnoreMouseEvents?.(true);

      // call the cleanup and refresh context function
      this.onMarkAreaDone();

      // show the loading badge while the scrollshot is recorded and stitched
      this.setTrayLoading(true);

      try {
        const apiHost = this.requireApiHost();
        const activeProjectId = this.requireActiveProjectId();

        // shift the area to display-relative coordinates if macOS clamped
        // the overlay below the system bar (see correctAreaForOverlayOrigin)
        this.correctAreaForOverlayOrigin(area);

        // emit primary status text
        this.overlayWindow?.webContents.send("mark-area-status", {
          statusText: "Recording scrollshot...",
          statusDescription: "Cancel: Alt+C   Save: Alt+S",
          hideArea: true,
        });

        const { dirname, lastSavePath, totalScreenshots } =
          await captureScrollshot(
            area,
            this.getActiveDisplay(),
            this.activeDisplayIndex,
            () => this.cancelOperation,
          );

        this.overlayWindow?.webContents.send("mark-area-status", {
          statusText: "Processing scrollshot...",
          statusDescription: "This will take a few seconds",
          hideArea: true,
        });

        // NOTE: no const — assign the outer filePath so the finally block
        // can clean the file up after the observation window closes
        filePath = await processScrollshot(
          dirname,
          lastSavePath,
          totalScreenshots,
          this.settings.scrollshot,
          () => this.cancelOperation,
        );

        // close overlay now that saving is done
        this.cancelOverlay();

        // create new observation draft, to obtain observation id, unless there is an active observation id
        const reusedActiveObservation = !!this.activeObservationId;
        let obsId = this.activeObservationId;
        if (!obsId) {
          const newObs = await addObservation(apiHost, activeProjectId);
          obsId = newObs.id;
        }

        // open observation form window
        await this.openCreateObservationWindow(
          obsId,
          filePath,
          false,
          !reusedActiveObservation,
        );
      } catch (e: any) {
        this.handleScreenshotError(e);
      } finally {
        this.setTrayLoading(false);
        this.wrapUpScreenshot(filePath);
      }
    };

    // add listener to state so it can be removed later
    // NOTE: removeEventListener requires a reference to the function
    this.setOnAreaMarkedListener(scrollshotHandler);

    // now once listeners are attached, open mark area overlay
    this.openMarkAreaOverlay();
  }

  public cancelActiveObservation() {
    this.activeObservationId = undefined;
    this.refreshContextMenu();
  }

  private handleScreenshotError(e: any) {
    // TODO: report errors
    // TODO: handle errors better
    if (e?.message !== "Cancelled") {
      console.error(e);
      new Notification({
        title: "ManuScrape",
        body: e?.message || "Unknown error :(",
        icon: errorIcon,
      }).show();
    }

    this.cancelOperation = true;
    this.cancelNuxtWindow();
    this.cancelOverlay();
  }

  private wrapUpScreenshot(filePath?: string) {
    // remove temp file
    if (filePath) {
      fs.rmSync(filePath);
    }
    this.cancelOperation = false;
    this.refreshShortcuts();
  }

  // The overlay reports its marked area in window-relative coordinates, but
  // the screenshot is cropped from a full-screen capture. Those match whenever
  // the overlay is placed at the display origin (which openMarkAreaOverlay
  // requests on macOS). If macOS (e.g. Tahoe / 26+) clamps the overlay below
  // the system bar instead, the window's real y origin lies below the display
  // origin and the whole area must be shifted down by that distance. When the
  // overlay does cover the full display, the offset is zero and the area is
  // already display-relative — no shift is applied.
  private correctAreaForOverlayOrigin(area: Square): void {
    if (!isMac()) {
      return;
    }
    const overlay = this.overlayWindow;
    if (!overlay || overlay.isDestroyed()) {
      return;
    }
    const topEdgeOffset =
      overlay.getBounds().y - this.getActiveDisplay().bounds.y;
    if (topEdgeOffset > 0) {
      area.y += topEdgeOffset;
    }
  }

  private useOnMarkedAreaCallback(
    callback: (
      area: any,
      activeDisplay: Electron.Display,
      activeDisplayIndex: number,
      isCancelled: () => boolean,
    ) => Promise<string | Buffer<ArrayBufferLike>>,
    statusText?: string,
    statusDescription?: string,
    hideArea = false,
  ): void {
    const handler = async (event: IpcMainEvent, area: any) => {
      // define here so we can delete it after upload in the finally block
      let filePath: undefined | string;

      // make mouse events "go through" this current window (always-on-top)
      this.overlayWindow?.setIgnoreMouseEvents?.(true);

      // call the cleanup and refresh context function
      this.onMarkAreaDone();

      // show the loading badge while the screenshot is captured and saved
      this.setTrayLoading(true);

      try {
        const apiHost = this.requireApiHost();
        const activeProjectId = this.requireActiveProjectId();

        // shift the area to display-relative coordinates if macOS clamped
        // the overlay below the system bar (see correctAreaForOverlayOrigin)
        this.correctAreaForOverlayOrigin(area);

        if (!this.overlayWindow || this.overlayWindow?.isDestroyed?.())
          throw new Error("Overlay window does not exist");

        // emit the status text if its defined
        if (statusText) {
          this.overlayWindow?.webContents.send("mark-area-status", {
            statusText,
            statusDescription,
            hideArea,
          });
        }

        // create new observation draft, to obtain observation id, unless there is an active observation id
        const reusedActiveObservation = !!this.activeObservationId;
        let obsId = this.activeObservationId;
        if (!obsId) {
          const newObs = await addObservation(apiHost, activeProjectId);
          obsId = newObs.id;
        }

        // take scrollshot/screenshot ('callback' argument)
        const callbackBegin = Date.now();
        const res = await callback(
          area,
          this.getActiveDisplay(),
          this.activeDisplayIndex,
          () => this.cancelOperation,
        );

        // only set filePath if provided file was not a binary already (skipping hd reads/writes)
        if (typeof res === "string") {
          filePath = res;
        }

        const callbackTook = Date.now() - callbackBegin;
        console.log("onMarkedArea callback took", callbackTook, "ms");

        // close overlay now that saving is done
        this.cancelOverlay();

        // open observation form window
        await this.openCreateObservationWindow(
          obsId,
          res,
          false,
          !reusedActiveObservation,
        );
      } catch (e: any) {
        console.log(e);
        this.handleScreenshotError(e);
      } finally {
        this.setTrayLoading(false);
        if (filePath) {
          this.wrapUpScreenshot(filePath);
        }
      }
    };

    // add listener to state so it can be removed later
    // NOTE: removeEventListener requires a reference to the function
    this.setOnAreaMarkedListener(handler);
  }

  public async openEmptyDraftWindow() {
    const apiHost = this.requireApiHost();
    const activeProjectId = this.requireActiveProjectId();

    // return early if user mistakenly opens one more window
    const confirmed = await this.confirmCloseNuxtWindowIfAny();
    if (!confirmed) {
      return;
    }

    // add empty observation and use returned id to modify observation
    const res = await addObservation(apiHost, activeProjectId);
    const observationId = res.id;

    // open observation window without waiting for manual image upload
    return this.openCreateObservationWindow(
      observationId,
      undefined,
      true,
      true,
    );
  }

  private async openCreateObservationWindow(
    observationId: number,
    imgFile: string | Buffer<ArrayBufferLike> | undefined,
    forceEmpty = false,
    // true only when the observation was created for this window via
    // addObservation; false when an existing active observation id was reused
    createdNewDraft: boolean,
  ) {
    const apiHost = this.requireApiHost();
    const activeProjectId = this.requireActiveProjectId();

    // TODO: create project field parameter window
    const project = await getProject(apiHost, activeProjectId);

    const imageProjectFields = project.fields.filter((f) =>
      ["IMAGE_SINGLE", "IMAGE_MULTIPLE"].includes(f.type),
    );

    let chosenField: SmallProjectFieldResponse | null = null;
    if (!forceEmpty && imageProjectFields.length === 0) {
      const errMsg =
        "Internal project error: forceEmpty is false and imageProjectFields.length is zero";
      console.error(errMsg);
      // TODO: report error
      return;
    } else if (!forceEmpty && imageProjectFields.length === 1) {
      chosenField = imageProjectFields[0];
    } else if (!forceEmpty && imageProjectFields.length > 1) {
      chosenField = selectProjectField(
        "Select which project field you want to add the image to.",
        imageProjectFields,
      );
    }

    if (imageProjectFields.length && !forceEmpty) {
      if (!chosenField) {
        // only delete the draft when this window created it AND it is empty;
        // a reused active observation predates this flow and must be kept
        if (createdNewDraft) {
          await this.deleteObservationIfEmpty(
            apiHost,
            activeProjectId,
            observationId,
          );
        }
        console.error("deleting observation, chosenField is not defined");
        // TODO: report error
        return;
      }
    }

    // window-local state used to decide whether the draft observation should
    // be deleted when the window closes without being submitted
    let observationSubmitted = false;
    let observationKeptForNext = false;
    let observationImageUploaded = false;

    // NOTE: the global "observation-image-uploaded" listener registered in
    // the constructor must survive, so only this one is removed on close
    const onImageUploaded = () => {
      observationImageUploaded = true;
    };
    ipcMain.once("observation-image-uploaded", onImageUploaded);

    // add observation-created listener
    ipcMain.once("observation-created", (event) => {
      observationSubmitted = true;

      // This ensures that the window of the event closes
      const webContents = event.sender;
      webContents.close();

      // I think this can be safely removed
      if (!this.nuxtWindow?.isDestroyed()) {
        this.nuxtWindow?.webContents.close();
      }
      if (
        this.overlayWindow &&
        !this.overlayWindow.isDestroyed() &&
        this.overlayWindow.isVisible()
      ) {
        this.cancelOverlay();
      }

      new Notification({
        title: "ManuScrape",
        body: "Observation created successfully",
        icon: successIcon,
      }).show();

      // reset active observation id if any
      this.cancelActiveObservation();
    });

    ipcMain.once(
      "prepare-next-screenshot", // TODO: use enum
      (event, obsId: number) => {
        observationKeptForNext = true;

        // make sure observation id is a number
        if (typeof obsId !== "number") {
          // TODO: report error
          new Notification({
            title: "ManuScrape",
            body: "Unable to use this feature",
            icon: errorIcon,
          }).show();
          return;
        }

        // close existing stuff
        if (!this.nuxtWindow?.isDestroyed()) {
          this.nuxtWindow?.webContents.close();
        }
        if (
          this.overlayWindow &&
          !this.overlayWindow.isDestroyed() &&
          this.overlayWindow.isVisible()
        ) {
          this.cancelOverlay();
        }

        // save observation id to the next screenshot
        this.activeObservationId = obsId;
        this.refreshContextMenu();
      },
    );

    const onWindowClose = () => {
      ipcMain.removeAllListeners("observation-created");
      ipcMain.removeAllListeners("prepare-next-screenshot");
      ipcMain.removeListener("observation-image-uploaded", onImageUploaded);

      // closing the window should behave like clicking "Discard": delete the
      // draft observation created for this window, unless it was submitted,
      // kept for the next screenshot, or had content uploaded to it;
      // a reused active observation predates this window and is never deleted,
      // and even a fresh draft is only deleted if it is completely empty
      // (no images, file uploads, tags, or filled-in data)
      if (
        createdNewDraft &&
        !observationSubmitted &&
        !observationKeptForNext &&
        !observationImageUploaded
      ) {
        this.deleteObservationIfEmpty(apiHost, activeProjectId, observationId);
      }

      this.syncAuthStateAndMenu();
    };

    // consume the pre-warmed Nuxt window (avoids spawning a new renderer process)
    const warmWindow = this.nuxtWarmWindow;
    this.nuxtWarmWindow = undefined;

    // create add observation window using observation id
    const win = await createAddObservationWindow(
      apiHost,
      activeProjectId,
      observationId,
      onWindowClose,
      true,
      imgFile,
      chosenField?.id,
      warmWindow,
    );

    // pre-warm a replacement now that loadURL has been called on the handed-off
    // window — runs in parallel while the user works inside the edit window so
    // it is ready before they close it and take another screenshot
    this.preWarmNuxtWindow();

    // safe window in instance state
    this.nuxtWindow = win;
  }

  // delete the observation only if it is completely empty: no images, no
  // file uploads, no tags, and no filled-in data; if the observation cannot
  // be fetched, do not delete — err on the side of preserving data
  private async deleteObservationIfEmpty(
    apiHost: string,
    projectId: number,
    observationId: number,
  ): Promise<void> {
    let obs: IObservationResponse;
    try {
      obs = await getObservation(apiHost, projectId, observationId);
    } catch (e) {
      console.error("Unable to fetch draft observation before deletion:", e);
      return;
    }

    const isEmpty =
      (obs.images?.length ?? 0) === 0 &&
      (obs.fileUploads?.length ?? 0) === 0 &&
      (obs.tags?.length ?? 0) === 0 &&
      (obs.data === null || Object.keys(obs.data).length === 0);

    if (!isEmpty) {
      return;
    }

    try {
      await deleteObservation(apiHost, projectId, observationId);
    } catch (e) {
      console.error("Unable to delete draft observation:", e);
    }
  }

  // ensure not more than one app window
  private async confirmCloseNuxtWindowIfAny(): Promise<boolean> {
    if (this.nuxtWindow && !this.nuxtWindow.isDestroyed()) {
      this.nuxtWindow.webContents.focus();
      const yes = yesOrNo(
        "Are you sure you want to close the existing window?",
      );
      if (yes) {
        this.cancelNuxtWindow();
        await new Promise((r) => setTimeout(r, 200));
      }
      return yes;
    } else {
      return true;
    }
  }

  // function that tries to authorize using the saved host and the auth cookie
  // that chromium persists in its cookie jar
  private async init() {
    // show the loading badge while restoring the session (settings, host,
    // sign-in, pre-warm) — the tray is already created at this point
    this.setTrayLoading(true);

    // load persisted settings (async since electron 45 — see constructor)
    this.settings = await initializeSettings(this.settingsPath);

    const hostExists = fileExists(this.hostPath);
    const projectExists = fileExists(this.projectPath);

    // define initial values to be used for authorization
    let host: string | undefined;
    let projectId: number | undefined;

    // delete leftover token file from versions before cookie auth
    // NOTE: the token is not used for authorization anymore
    const staleTokenPath = path.join(app.getPath("userData"), "token.txt.enc");
    if (fileExists(staleTokenPath)) {
      deleteFile(staleTokenPath);
    }

    try {
      if (hostExists) {
        this.apiHost = await readFile(this.hostPath);
        host = this.apiHost;
      }

      // choose last project if exists, else first project
      if (projectExists) {
        projectId = parseInt(await readFile(this.projectPath));
        if (isNaN(projectId)) {
          projectId = undefined;
          // TODO: report error
          console.error("Unable to parse projectPath contents as number");
        }
      }
    } catch (err: any) {
      // TODO: report errors?
      // TODO: test for specific errors
      console.warn("Ignoring error when authorizing intially:");
      console.warn(err);

      // TODO: report specific errors to user (os notifications?)
      if (/fetch\ failed/i.test(err?.message)) {
        console.error("Unable to connect to host");
      }
    } finally {
      if (process.platform === "linux") {
        this.scanAdbDevices();
      }
      this.refreshContextMenu();
      this.refreshShortcuts();

      try {
        // sign in with the auth cookie if a valid one exists for the host
        if (host && !(await authCookieExistsForHost(host))) {
          // the api session cookie may be lost between app restarts, so
          // restore the remembered login into chromium's cookie jar first
          await restoreAuthCookie(host);
        }
        if (host && (await authCookieExistsForHost(host))) {
          console.info("signing in with saved host and auth cookie");
          const user = await this.refreshUser(host);

          if (user) {
            // pre-warm all windows now that login is confirmed
            this.preWarmOverlay();
            this.preWarmNuxtWindow();
            this.preWarmSettingsWindow();
            this.preWarmDraftsWindow();

            if (projectId) {
              console.log("choosing last used project", projectId);
              this.chooseProject(projectId);
            } else {
              const firstProjectId = user.projectAccess[0]?.project?.id;
              if (firstProjectId) {
                this.chooseProject(firstProjectId);
              }
            }
            this.refreshContextMenu();
          }
        }
        if (!this.isLoggedIn()) {
          this.showServerChooser(false);
        } else if (this.user?.projectAccess.length === 0) {
          await this.openCreateProjectWindow();
        }
      } catch (e: any) {
        console.error("Unable to login automatically:", e);
        const tooOld = isClientDeprecationError(e);
        this.showServerChooser(tooOld);
      }

      // tray and auth state are fully set up
      this.setTrayLoading(false);
      this.onReady?.();
    }
  }

  // try to reset state by removing listeners and deactivating the overlay.
  // mac + linux: hides the pre-warmed window. windows: parks the still-shown
  // window as a transparent click-through overlay — see the NOTE in
  // openMarkAreaOverlay() for why hide() must never be used there. The
  // resident renderer is kept alive either way, so the next open is as fast
  // as the first (no reload required).
  public cancelOverlay() {
    if (this.overlayWindow && !this.overlayWindow.isDestroyed()) {
      globalShortcut.unregister("Esc");
      globalShortcut.unregister("Alt+C");
      ipcMain.removeAllListeners("area-marked");
      this.onMarkAreaDone();
      if (isWindows()) {
        // park the overlay: click-through mouse events plus a fully
        // transparent canvas (idle sketch) keeps it invisible while the
        // window itself stays shown
        this.overlayWindow.setIgnoreMouseEvents(true);
        this.overlayWindow.webContents.send("reset-sketch", { idle: true });
      } else {
        // mac + linux: hide the window. Linux keeps this separate from the
        // mac branch so it can branch per desktop environment later —
        // parking cannot be used there, setIgnoreMouseEvents does not
        // reliably make a window click-through on linux (electron 43+)
        if (this.overlayWindow.isVisible()) {
          this.overlayWindow.hide();
        }
        // restore mouse event handling for the next use (was set to true
        // after area selection)
        this.overlayWindow.setIgnoreMouseEvents(false);
        // reset the resident sketch over IPC — keeps the pre-warmed renderer
        // alive so the next open is as fast as the first (no reload required)
        this.overlayWindow.webContents.send("reset-sketch", { idle: false });
      }
    }
  }

  // try to reset state by removing listeners and closing overlay
  public cancelNuxtWindow() {
    if (this.nuxtWindow && !this.nuxtWindow.isDestroyed()) {
      ipcMain.removeAllListeners("area-marked");
      this.onMarkAreaDone();
      this.nuxtWindow.webContents.close();
    }
  }

  // function that will always be called after an area has been marked
  private onMarkAreaDone() {
    this.isMarkingArea = false;
    this.refreshContextMenu();
  }

  // fetch fresh user object using the auth cookie and save it to state
  private async refreshUser(host: string) {
    const wasLoggedIn = !!this.user;

    // try fetch user using the auth cookie
    try {
      // always refresh user and save to instance
      const user = await fetchUser(host);
      this.user = user;

      // save host and notify if this is a new login
      if (!wasLoggedIn) {
        this.apiHost = host;
        new Notification({
          title: "ManuScrape",
          body: "Signed in with " + user?.email + ".",
          icon: successIcon,
        }).show();

        // save host for future sessions if encryption is available
        if (this.useEncryption) {
          await saveFile(host, this.hostPath);
        }
      }

      return user;
    } catch (e) {
      console.error(e);
      // TODO: report error
      // ignore expired/bad cookie — the user will be asked to sign in again
    }
  }

  // destroy pre-warmed windows so no window keeps stale authenticated state
  private destroyWarmWindows(): void {
    if (this.overlayWindow && !this.overlayWindow.isDestroyed()) {
      this.overlayWindow.destroy();
      this.overlayWindow = undefined;
    }
    if (this.nuxtWarmWindow && !this.nuxtWarmWindow.isDestroyed()) {
      this.nuxtWarmWindow.destroy();
      this.nuxtWarmWindow = undefined;
    }
    if (this.nuxtWarmWindowNext && !this.nuxtWarmWindowNext.isDestroyed()) {
      this.nuxtWarmWindowNext.destroy();
      this.nuxtWarmWindowNext = undefined;
    }
    if (this.settingsWarmWindow && !this.settingsWarmWindow.isDestroyed()) {
      this.settingsWarmWindow.destroy();
      this.settingsWarmWindow = undefined;
    }
    if (this.draftsWarmWindow && !this.draftsWarmWindow.isDestroyed()) {
      this.draftsWarmWindow.destroy();
      this.draftsWarmWindow = undefined;
    }
  }

  // clear local auth state after the session has been invalidated
  private clearAuthState(): void {
    this.user = undefined;
    this.activeProjectId = undefined;
    this.activeObservationId = undefined;
    deleteFile(this.projectPath);
    this.refreshContextMenu();
  }

  // called when the auth cookie disappears from chromium's cookie jar,
  // e.g. when the user logs out or the session expires inside a nuxt window
  private async onAuthCookieRemoved(): Promise<void> {
    // ignore while an intentional logout is already in progress
    if (this.authResetInProgress || !this.user || !this.apiHost) {
      return;
    }

    // a cookie rotation fires a removed event quickly followed by an
    // added event for the new value, so give chromium a moment to settle
    await new Promise((r) => setTimeout(r, 500));
    if (await authCookieExistsForHost(this.apiHost)) {
      return;
    }

    console.info("caught signed out in browser window");
    this.authResetInProgress = true;
    try {
      this.cancelOverlay();
      this.cancelNuxtWindow();
      this.destroyWarmWindows();
      this.clearAuthState();

      // the api session is gone, so do not restore it on next launch
      forgetAuthCookie();

      new Notification({
        title: "ManuScrape",
        body: "Signed out successfully.",
        icon: successIcon,
      }).show();
    } finally {
      this.authResetInProgress = false;
    }
  }

  // reset auth session and update UI accordingly
  private async resetAuth(): Promise<void> {
    // ask for confirmation for closing open window if any
    const confirmed = await this.confirmCloseNuxtWindowIfAny();
    if (!confirmed) {
      return;
    }

    this.authResetInProgress = true;
    try {
      // call logout api, which expires the auth cookie
      if (this.apiHost) {
        try {
          await logout(this.apiHost);
        } catch (e) {
          // TODO: report error
          console.error("Unable to log out using the api");
          console.error(e);
        }
      }

      // destroy pre-warmed windows — user is logging out
      this.destroyWarmWindows();

      // update context menu and state
      this.clearAuthState();

      // remove auth cookie in case the api could not be reached
      // NOTE: it skips silently if there is none
      if (this.apiHost) {
        await removeAuthCookie(this.apiHost);
      }

      // forget the remembered login on disk
      forgetAuthCookie();
    } finally {
      this.authResetInProgress = false;
    }

    // create delicious notification
    new Notification({
      title: "ManuScrape",
      body: "Signed out successfully.",
      icon: successIcon,
    }).show();
  }

  // open markArea overlay. IPC listeners should have been added beforehand
  private async openMarkAreaOverlay() {
    // guard: already marking (shouldn't happen in normal flow). Window
    // visibility must not be used here: on windows the overlay stays visible
    // while parked (see cancelOverlay), so isMarkingArea is the source of truth
    if (this.isMarkingArea) {
      return;
    }

    // ensure a pre-warmed window exists (fallback if pre-warm was skipped)
    if (!this.overlayWindow || this.overlayWindow.isDestroyed()) {
      this.preWarmOverlay();
    }

    this.isMarkingArea = true;

    // Re-apply bounds to the currently active display before showing.
    // The pre-warmed window may have stale bounds if the user switched monitors.
    const activeDisplay = this.getActiveDisplay();
    const beginOpen = Date.now();
    if (isWindows()) {
      // NOTE: this window is never hidden or re-shown on windows. Showing a
      // transparent frameless window again after hide() both flashes (OS fade
      // animation) and silently drops all mouse input (reproducible on
      // electron 42 and 45), so the pre-warmed window is shown once in a
      // parked state right after login (see createPrewarmedOverlayWindow)
      // and this wake path just activates it in place.
      // Also never use setFullScreen() here. Fullscreen transitions toggle
      // window styles and force a DWM recomposition, which is slow and
      // flickery on Windows — especially for transparent windows. A frameless
      // topmost window sized to the full display achieves the same coverage
      // (taskbar included) without any style transition.
      //
      // Skip redundant windowing calls: every setBounds/setAlwaysOnTop is a
      // SetWindowPos that can force a DWM recomposition of the full-screen
      // transparent window, which is felt as lag when waking the overlay.
      const bounds = this.overlayWindow!.getBounds();
      if (
        bounds.x !== activeDisplay.bounds.x ||
        bounds.y !== activeDisplay.bounds.y ||
        bounds.width !== activeDisplay.bounds.width ||
        bounds.height !== activeDisplay.bounds.height
      ) {
        this.overlayWindow!.setBounds({
          x: activeDisplay.bounds.x,
          y: activeDisplay.bounds.y,
          width: activeDisplay.bounds.width,
          height: activeDisplay.bounds.height,
        });
      }
      // the overlay cannot raise itself via focus (focusable: false) —
      // make sure it stays above the current foreground window
      if (!this.overlayWindow!.isAlwaysOnTop()) {
        this.overlayWindow!.setAlwaysOnTop(true);
      }
      if (!this.overlayWindow!.isVisible()) {
        // safety net: the window should always be visible here (it is shown
        // while parked at pre-warm time), but if it is not — e.g. after an
        // unexpected hide — the first-show rules apply (see NOTE above)
        this.overlayWindow!.once("show", () => {
          console.log(
            "open overlay took",
            Date.now() - beginOpen,
            "ms - (pre-warmed)",
          );
        });
        this.overlayWindow!.show();
      } else {
        console.log(
          "open overlay took",
          Date.now() - beginOpen,
          "ms - (parked)",
        );
      }
      // re-assert z-order within the topmost band — other always-on-top
      // windows may have been raised above the parked overlay
      this.overlayWindow!.moveTop();
      // stop passing mouse events through (parked by cancelOverlay) so the
      // user can mark an area again
      this.overlayWindow!.setIgnoreMouseEvents(false);
      // wake the parked sketch: reset its state and draw the marking tint
      this.overlayWindow!.webContents.send("reset-sketch", { idle: false });
    } else if (isLinux()) {
      // linux: classic show/hide lifecycle, like mac — parking is not an
      // option here because setIgnoreMouseEvents does not reliably make a
      // window click-through on linux (electron 43+, see
      // electron#51769/#51808/#52456). Kept as a separate branch so it can
      // split per desktop environment (e.g. gnome/kde) later.
      this.overlayWindow!.setBounds({
        x: activeDisplay.bounds.x,
        y: activeDisplay.bounds.y,
        width: activeDisplay.bounds.width,
        height: activeDisplay.bounds.height,
      });
      this.overlayWindow!.setAlwaysOnTop(true);
      this.overlayWindow!.once("show", () => {
        console.log(
          "open overlay took",
          Date.now() - beginOpen,
          "ms - (pre-warmed)",
        );
      });
      this.overlayWindow!.show();
      // raise above other windows without stealing focus (focusable: false)
      this.overlayWindow!.moveTop();
    } else {
      this.overlayWindow!.setBounds({
        x: activeDisplay.bounds.x,
        y: activeDisplay.bounds.y,
        width: activeDisplay.size.width,
        height: activeDisplay.size.height,
      });
      this.overlayWindow!.setAlwaysOnTop(true, "screen-saver");
      this.overlayWindow!.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
      });
      this.overlayWindow!.once("show", () => {
        console.log(
          "open overlay took",
          Date.now() - beginOpen,
          "ms - (pre-warmed)",
        );
      });
      this.overlayWindow!.show();
    }

    // start warming the second observation slot while the user is marking an area —
    // by the time they confirm and the edit window opens, AV scanning will be done
    if (
      this.apiHost &&
      (!this.nuxtWarmWindowNext || this.nuxtWarmWindowNext.isDestroyed())
    ) {
      this.nuxtWarmWindowNext = createWarmNuxtWindow(
        `${this.apiHost}/?electron=1`,
      );
    }

    this.refreshContextMenu();
    globalShortcut.unregister("Alt+C");
    globalShortcut.unregister("Esc");
    globalShortcut.register("Alt+C", () => {
      this.cancelOverlay();
      this.cancelOperation = true;
    });
    globalShortcut.register("Esc", () => {
      this.cancelOverlay();
      this.cancelOperation = true;
    });
  }

  private async chooseServerHandler(
    event: Electron.IpcMainEvent,
    { host }: { host: string },
  ): Promise<void> {
    try {
      host = parseHostUrl(host);
      this.apiHost = host;

      // Save host for future sessions
      if (this.useEncryption) {
        await saveFile(host, this.hostPath);
      }

      // Clear existing auth listeners
      // this.clearAuthIpcListeners();

      // Open the appropriate Nuxt window based on stored intent
      if (this.pendingAuthIntent === "signup") {
        this.openNuxtSignupWindow(host, event);
      } else {
        this.openNuxtLoginWindow(host, event);
      }
    } catch (err: any) {
      return event.reply("choose-server-error", err?.message || "Invalid host");
    }
  }

  private openNuxtLoginWindow(
    host: string,
    event: Electron.IpcMainEvent,
  ): void {
    // Clear any stale auth cookie from previous sessions
    void removeAuthCookie(host);

    // Keep the chooseServer window open ("Connecting...") while the Nuxt
    // window loads hidden; it is only destroyed once the Nuxt window shows
    const chooseServerWin = this.authWindow;

    const nuxtWin = createNuxtAppWindow(
      `${host}/login?electron=1`,
      () => {
        // onClose callback
        this.syncAuthStateAndMenu();
      },
      () => {
        // onReady callback
        console.log(
          "Nuxt login window ready, waiting for frontend IPC events...",
        );
      },
      400,
      600,
      undefined,
    );

    this.attachNuxtAuthWindowLifecycle(nuxtWin, chooseServerWin, event, host);
  }

  private openNuxtSignupWindow(
    host: string,
    event: Electron.IpcMainEvent,
  ): void {
    // Clear any stale auth cookie from previous sessions
    void removeAuthCookie(host);

    // Keep the chooseServer window open ("Connecting...") while the Nuxt
    // window loads hidden; it is only destroyed once the Nuxt window shows
    const chooseServerWin = this.authWindow;

    const nuxtWin = createNuxtAppWindow(
      `${host}/user/new?electron=1`,
      () => {
        // onClose callback
        this.syncAuthStateAndMenu();
      },
      () => {
        // onReady callback
        console.log(
          "Nuxt signup window ready, waiting for frontend IPC events...",
        );
      },
      400,
      600,
      undefined,
    );

    this.attachNuxtAuthWindowLifecycle(nuxtWin, chooseServerWin, event, host);
  }

  // Swap the chooseServer window for the Nuxt auth window once it has
  // actually loaded; on load failure keep the chooser so the user can retry
  private attachNuxtAuthWindowLifecycle(
    nuxtWin: Electron.BrowserWindow,
    chooseServerWin: Electron.BrowserWindow | undefined,
    event: Electron.IpcMainEvent,
    host: string,
  ): void {
    nuxtWin.webContents.once("did-finish-load", () => {
      if (nuxtWin.isDestroyed()) return;
      nuxtWin.webContents.removeAllListeners("did-fail-load");

      // promote the Nuxt window and show it
      this.authWindow = nuxtWin;
      nuxtWin.show();

      // tell the chooser form it succeeded, then retire the chooser
      if (!event.sender.isDestroyed()) {
        event.reply("choose-server-ok");
      }
      if (chooseServerWin && !chooseServerWin.isDestroyed()) {
        chooseServerWin.destroy();
      }
    });

    nuxtWin.webContents.on(
      "did-fail-load",
      (_e, errorCode, errorDescription, _validatedURL, isMainFrame) => {
        // ignore subframe failures and aborted loads (errorCode -3)
        if (!isMainFrame || errorCode === -3) return;

        // drop the failed Nuxt window; the chooser stays as this.authWindow
        if (!nuxtWin.isDestroyed()) {
          nuxtWin.destroy();
        }

        // let chooseServer.html re-enable the form and show the error
        if (!event.sender.isDestroyed()) {
          const description = errorDescription || `error ${errorCode}`;
          event.reply(
            "choose-server-error",
            `Could not connect to ${host} (${description})`,
          );
        }
      },
    );
  }

  // handle login and signup success events from the nuxt auth window.
  // the auth cookie has already been set by the nuxt window using chromium's
  // cookie handling, so all that is left is confirming it and syncing state
  private async handleAuthSuccess(
    event: Electron.IpcMainEvent,
    successChannel: "login-success-ok" | "signup-success-ok",
    errorChannel: "login-success-error" | "signup-success-error",
  ): Promise<void> {
    // Get the current auth window (login or signup window)
    const authWin = this.authWindow;

    // Get the host from the current state
    const host = this.apiHost;

    if (!host) {
      console.error("No host available for auth success");
      if (!event.sender.isDestroyed()) {
        event.reply(errorChannel, "No host available");
      }
      return;
    }

    try {
      // Check if the auth cookie exists (should be set by Nuxt)
      if (await authCookieExistsForHost(host)) {
        console.log("Auth cookie detected after auth success!");

        // Fetch the user and update the local session state
        await this.updateAuthSession(host);

        // Reply while the window is still alive — replying to a destroyed
        // webContents throws on Electron 41
        if (!event.sender.isDestroyed()) {
          event.reply(successChannel);
        }

        // Only now tear the auth window down
        if (authWin && !authWin.isDestroyed()) {
          authWin.destroy();
        }
        if (this.authWindow === authWin) {
          this.authWindow = undefined;
        }
      } else {
        console.error("Auth cookie not found after auth success");
        if (!event.sender.isDestroyed()) {
          event.reply(errorChannel, "Auth cookie not found");
        }
      }
    } catch (err) {
      console.error("Failed to handle auth success:", err);
      if (!event.sender.isDestroyed()) {
        event.reply(errorChannel, "Authentication failed");
      }
    }
  }

  // Show server chooser instead of sign-in/up
  public showServerChooser(
    clientIsTooOld = false,
    intent: "login" | "signup" = "login",
  ): void {
    console.log(
      `[showServerChooser] START - intent=${intent}, authWindow=${this.authWindow?.isDestroyed()}, nuxtWindow=${this.nuxtWindow?.isDestroyed()}`,
    );

    if (this.authWindow && !this.authWindow.isDestroyed()) {
      // honor the new intent even though a window is already open
      this.pendingAuthIntent = intent;

      const currentUrl = this.authWindow.webContents.getURL();
      if (/^https?:/.test(currentUrl) && this.apiHost) {
        // Nuxt auth window: navigate it if it is showing the other auth page
        // NOTE: keep the ?electron=1 param on these URLs for now
        const targetPath = intent === "signup" ? "/user/new" : "/login";
        if (new URL(currentUrl).pathname !== targetPath) {
          this.authWindow.loadURL(`${this.apiHost}${targetPath}?electron=1`);
        }
      }
      // the chooser window just gets focused; the updated intent is used
      // when the server is chosen
      this.authWindow.focus();
      console.log(`[showServerChooser] Window already exists, focusing`);
      return;
    }

    // Clear existing auth listeners
    this.clearAuthIpcListeners();

    // Attach new event listeners
    ipcMain.on("choose-server", (event, body) => {
      void this.chooseServerHandler(event, body);
    });
    ipcMain.on("ask-for-default-host-value", (event) => {
      event.reply("default-host-value", this?.apiHost || "");
    });
    ipcMain.on("ask-client-is-deprecated", (event) => {
      if (clientIsTooOld) {
        event.reply("client-is-deprecated");
      }
    });
    ipcMain.on("login-success", (event) => {
      void this.handleAuthSuccess(
        event,
        "login-success-ok",
        "login-success-error",
      );
    });
    ipcMain.on("signup-success", (event) => {
      void this.handleAuthSuccess(
        event,
        "signup-success-ok",
        "signup-success-error",
      );
    });

    // Store the intent for when the server is chosen
    this.pendingAuthIntent = intent;

    // Create new choose server window
    this.authWindow = createChooseServerWindow();
    console.log(
      `[showServerChooser] Created chooseServer window: ${!this.authWindow.isDestroyed()}`,
    );
  }

  // update local settings based on patch event via ipc
  private async updateSettingsHandler(
    event: Electron.IpcMainEvent,
    patch: ISettings,
  ): Promise<void> {
    // TODO: use deep merge instead
    const patchedSettings = {
      ...this.settings,
      scrollshot: {
        ...this.settings.scrollshot,
        ...patch.scrollshot,
      },
    };
    const errors = validateSettings(patchedSettings);

    if (errors.length > 0) {
      return event.reply("update-settings-error", errors.join("\n")); // TODO: use enum
    }

    // no errors, lets patch it
    this.settings = patchedSettings;

    // TODO: save to disk???
    await saveSettingsToFile(this.settingsPath, this.settings);

    // show success notification
    new Notification({
      title: "ManuScrape",
      body: "Settings updated successfully",
      icon: successIcon,
    }).show();

    // reply to frontend that the patch went well
    event.reply("update-settings-ok", patchedSettings);
  }

  private clearAuthIpcListeners() {
    // clear existing relevant ipcMain listeners
    ipcMain.removeAllListeners("choose-server");
    ipcMain.removeAllListeners("ask-for-default-host-value");
    ipcMain.removeAllListeners("ask-client-is-deprecated");
    ipcMain.removeAllListeners("login-success");
    ipcMain.removeAllListeners("signup-success");
  }

  // fetch the user using the auth cookie and update all local session state
  private async updateAuthSession(host: string) {
    // try fetch user using the auth cookie
    // NOTE: this confirms that the cookie works
    await this.refreshUser(host);

    if (this.user) {
      // remember the login so it survives app restarts, and make sure only
      // the login for this host is remembered (not logins for other hosts)
      await rememberAuthCookie(host);
      await removeOtherHostAuthCookies(host);
    }

    // clear existing relevant ipcMain listeners
    this.clearAuthIpcListeners();

    // refresh context menu, now that we are logged in
    this.refreshContextMenu();

    // pre-warm all windows now that login is confirmed
    this.preWarmOverlay();
    this.preWarmNuxtWindow();
    this.preWarmSettingsWindow();
    this.preWarmDraftsWindow();

    if (this.user?.projectAccess.length === 0) {
      // if no projects available for user, open createProjects window
      await this.openCreateProjectWindow();
    }
    // TODO: also close existing open windows? maybe a reset windows method?
  }

  public openSettingsWindow() {
    const apiHost = this.requireApiHost();

    // navigate automatically if window is open
    if (this.settingsWindow && !this.settingsWindow.isDestroyed()) {
      // focus the authWindow if its already open
      this.settingsWindow.focus();
    } else {
      const warmWindow = this.settingsWarmWindow;
      this.settingsWarmWindow = undefined;
      this.settingsWindow = createSettingsWindow(
        apiHost,
        () => this.getSettings(),
        (event, patch) => this.updateSettingsHandler(event, patch),
        warmWindow,
      );
      this.preWarmSettingsWindow();
    }
  }

  // opens webapp (hopefully authorized always!)
  // TODO: refactor
  public async openCreateProjectWindow(): Promise<void> {
    const apiHost = this.requireApiHost();

    // Destroy any existing nuxtWindow to ensure clean state
    if (this.nuxtWindow && !this.nuxtWindow.isDestroyed()) {
      this.nuxtWindow.destroy();
      this.nuxtWindow = undefined;
    }

    const confirmed = await this.confirmCloseNuxtWindowIfAny();
    if (!confirmed) {
      return;
    }

    // handle when frontend emits project-created event, with a project id
    ipcMain.once("project-created", async (_event, data: { id: number }) => {
      if (this.nuxtWindow && !this.nuxtWindow.isDestroyed()) {
        this.nuxtWindow.webContents.close();

        new Notification({
          title: "ManuScrape",
          body: "Project created successfully",
          icon: successIcon,
        }).show();

        const apiHost = this.requireApiHost();
        await this.refreshUser(apiHost);

        // choose the project
        if (typeof data?.id === "number") {
          this.chooseProject(data.id); // also refreshes context manu
        } else {
          console.error("project-created event did not return a project id");
          // TODO: report error
        }
      }
    });

    const onWindowClose = () => {
      this.syncAuthStateAndMenu();
      ipcMain.removeAllListeners("project-created");
    };

    const win = createAddProjectWindow(apiHost, onWindowClose);
    this.nuxtWindow = win;
  }

  // opens observation drafts window
  public async openObservationDraftsWindow(): Promise<void> {
    this.activeObservationId = undefined;
    const apiHost = this.requireApiHost();
    const activeProjectId = this.requireActiveProjectId();

    // close nuxt window if existing
    const confirmed = await this.confirmCloseNuxtWindowIfAny();
    if (!confirmed) {
      return;
    }

    // close the window when an observation is submitted and locked ("submit
    // and lock"), matching the behavior of the screenshot observation flow
    ipcMain.once("observation-created", (event) => {
      if (!event.sender.isDestroyed()) {
        event.sender.close();
      }

      new Notification({
        title: "ManuScrape",
        body: "Observation created successfully",
        icon: successIcon,
      }).show();

      this.cancelActiveObservation();
    });

    // support "take another" from the drafts window, same as the
    // screenshot observation window flow
    ipcMain.once("prepare-next-screenshot", (event, obsId: number) => {
      if (typeof obsId !== "number") {
        new Notification({
          title: "ManuScrape",
          body: "Unable to use this feature",
          icon: errorIcon,
        }).show();
        return;
      }

      if (!event.sender.isDestroyed()) {
        event.sender.close();
      }

      // save observation id to the next screenshot
      this.activeObservationId = obsId;
      this.refreshContextMenu();
    });

    const onWindowClose = () => {
      ipcMain.removeAllListeners("observation-created");
      ipcMain.removeAllListeners("prepare-next-screenshot");
      this.syncAuthStateAndMenu();
    };

    const warmWindow = this.draftsWarmWindow;
    this.draftsWarmWindow = undefined;
    const win = createDraftsWindow(
      apiHost,
      activeProjectId,
      onWindowClose,
      warmWindow,
    );
    this.preWarmDraftsWindow();
    this.nuxtWindow = win;
  }

  // overwrites area-marked listener if it is already defined
  private setOnAreaMarkedListener(
    listener: (event: IpcMainEvent, ...args: any[]) => Promise<void>,
  ) {
    if (this.onAreaMarkedListener) {
      ipcMain.removeListener("area-marked", this.onAreaMarkedListener);
    }

    this.onAreaMarkedListener = listener;
    ipcMain.addListener("area-marked", listener);
  }

  // sync auth state with the api session after a nuxt window closes
  private async syncAuthStateAndMenu() {
    if (!this.apiHost) return;

    // logouts and session expiries happening inside browser windows are
    // caught by the auth cookie watcher registered in the constructor
    if (this.isLoggedIn()) {
      await this.refreshUser(this.apiHost);
      this.refreshContextMenu();
      this.refreshShortcuts();
    }
  }

  // refresh the context menu ui based on state of current ManuController instance
  public refreshContextMenu(): void {
    if (!this.tray) {
      throw new Error(
        "Cannot refresh contextmenu, when tray app is not running",
      );
    }

    this.contextMenu = generateContextMenu(this, this.user);
    console.debug(
      `[refreshContextMenu] setting context menu — items=${this.contextMenu.items.length}`,
    );
    // On macOS and Windows, attaching the menu makes the OS open the stale
    // menu before our asynchronous ADB refresh completes. Those platforms
    // receive the freshly generated menu via popUpContextMenu() in openMenu().
    // Linux does not support that explicit tray popup API, so keep it
    // attached — but never while the loading badge is on: the OS opens the
    // attached menu without going through openMenu(), so setTrayLoading()
    // keeps a disabled placeholder menu attached until the app is idle
    // again (never detach — re-attaching after null does not work reliably
    // on linux app indicators).
    if (isLinux() && this.trayLoadingCount === 0) {
      this.tray.setContextMenu(this.contextMenu);
    }
    console.debug("[refreshContextMenu] tray menu updated");
  }

  // reset hardcoded global shortcuts
  private refreshShortcuts(): void {
    globalShortcut.unregisterAll();
    globalShortcut.register("Alt+Q", () => {
      console.info("caught exit shortcut. will exit now");
      this.app.exit(0);
    });

    globalShortcut.register("Alt+N", async () => {
      const confirmed = await this.confirmCloseNuxtWindowIfAny();
      if (!confirmed) {
        return;
      }
      if (this.isMarkingArea) {
        this.cancelOverlay();
      }
      return this.createQuickScreenshot();
    });

    globalShortcut.register("Alt+S", async () => {
      const confirmed = await this.confirmCloseNuxtWindowIfAny();
      if (!confirmed) {
        return;
      }
      if (this.isMarkingArea) {
        this.cancelOverlay();
      }
      return this.createScrollScreenshot();
    });
  }

  private requireActiveProjectId: () => number = () => {
    if (!this.activeProjectId) {
      console.error("No active project id");
      throw new Error("activeProjectId is not set");
    } else {
      return this.activeProjectId;
    }
  };
  private requireApiHost: () => string = () => {
    if (!this.apiHost) {
      console.error("No api host");
      throw new Error("apiHost is not set");
    } else {
      return this.apiHost;
    }
  };

  // ==========================================
  // REFRESH CONNECTED ANDROID DEVICES VIA ADB
  // ==========================================
  public getConnectedDevices(): AndroidDevice[] {
    return this.connectedDevices;
  }

  private async refreshConnectedDevices(): Promise<void> {
    const runtime = getScrcpyRuntimePaths();
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(
        runtime.adb,
        ["devices", "-l"],
        {
          encoding: "utf8",
          env: getAdbEnv(),
          windowsHide: true,
        },
        (error, stdout) => {
          if (error) {
            console.error(error);
            reject(error);
            return;
          }

          resolve(stdout);
        },
      );
    });

    const devices = await this.enrichDeviceIdentities(
      runtime.adb,
      parseAdbDevices(stdout),
    );
    devices.sort((a, b) => a.serial.localeCompare(b.serial));

    const devicesChanged =
      JSON.stringify(devices) !== JSON.stringify(this.connectedDevices);

    if (devicesChanged) {
      this.connectedDevices = devices;
      console.info("Connected Android devices changed:", devices);
    }
  }

  private async enrichDeviceIdentities(
    adbPath: string,
    devices: AndroidDevice[],
  ): Promise<AndroidDevice[]> {
    const readySerials = new Set(
      devices
        .filter((device) => device.status === "device")
        .map((device) => device.serial),
    );

    this.deviceIdentityCache.forEach((_identity, serial) => {
      if (!readySerials.has(serial)) {
        this.deviceIdentityCache.delete(serial);
      }
    });

    return Promise.all(
      devices.map(async (device) => {
        if (device.status !== "device") {
          return device;
        }

        let identity = this.deviceIdentityCache.get(device.serial);
        if (!identity) {
          identity = await this.loadDeviceIdentity(adbPath, device);
          this.deviceIdentityCache.set(device.serial, identity);
        }

        return {
          ...device,
          ...identity,
        };
      }),
    );
  }

  private async loadDeviceIdentity(
    adbPath: string,
    device: AndroidDevice,
  ): Promise<Pick<AndroidDevice, "displayName" | "description">> {
    const [deviceName, marketName, manufacturer, productModel] =
      await Promise.all([
        this.readDeviceProperty(adbPath, device.serial, [
          "shell",
          "settings",
          "get",
          "global",
          "device_name",
        ]),
        this.readDeviceProperty(adbPath, device.serial, [
          "shell",
          "getprop",
          "ro.product.marketname",
        ]),
        this.readDeviceProperty(adbPath, device.serial, [
          "shell",
          "getprop",
          "ro.product.manufacturer",
        ]),
        this.readDeviceProperty(adbPath, device.serial, [
          "shell",
          "getprop",
          "ro.product.model",
        ]),
      ]);

    const technicalModel = productModel || device.model;
    const normalizedDeviceName = deviceName.toLowerCase();
    const hasCustomDeviceName =
      !!deviceName &&
      normalizedDeviceName !== technicalModel.toLowerCase() &&
      normalizedDeviceName !== device.model.toLowerCase() &&
      normalizedDeviceName !== "android device";
    const displayName =
      (hasCustomDeviceName ? deviceName : "") ||
      marketName ||
      [manufacturer, technicalModel].filter(Boolean).join(" ") ||
      device.model ||
      device.serial;
    const descriptionParts = [manufacturer, technicalModel].filter(
      (value, index, values) =>
        !!value &&
        value.toLowerCase() !== displayName.toLowerCase() &&
        values.indexOf(value) === index,
    );

    return {
      displayName,
      description: descriptionParts.join(" · "),
    };
  }

  private readDeviceProperty(
    adbPath: string,
    serial: string,
    args: string[],
  ): Promise<string> {
    return new Promise((resolve) => {
      execFile(
        adbPath,
        ["-s", serial, ...args],
        {
          encoding: "utf8",
          env: getAdbEnv(),
          windowsHide: true,
          timeout: 3000,
        },
        (error, stdout) => {
          if (error) {
            resolve("");
            return;
          }

          const value = stdout.trim();
          resolve(value === "null" || value === "unknown" ? "" : value);
        },
      );
    });
  }

  // ==========================================
  // START SCRCPY FOR A SPECIFIC DEVICE
  // ==========================================
  public startScrcpy(deviceSerial: string): void {
    try {
      const runtime = getScrcpyRuntimePaths();

      console.log(`Starting scrcpy for device: ${deviceSerial}`);

      // tell scrcpy exactly where to find the bundled ADB executable
      const env = {
        ...getAdbEnv(),
        ADB: runtime.adb,
        SCRCPY_SERVER_PATH: runtime.server,
      };

      // run scrcpy in the background without blocking the Electron app
      const executable =
        process.platform === "win32" && runtime.noConsoleClient
          ? path.join(
              process.env.SystemRoot || "C:\\Windows",
              "System32",
              "wscript.exe",
            )
          : runtime.client;
      const args =
        process.platform === "win32" && runtime.noConsoleClient
          ? [runtime.noConsoleClient, "-s", deviceSerial]
          : ["-s", deviceSerial];

      const child = spawn(executable, args, {
        cwd: runtime.directory,
        env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        windowsVerbatimArguments: true,
        shell: true,
      });

      child.stderr?.on("data", (data: Buffer) => {
        console.error(`[scrcpy stderr] ${data.toString().trim()}`);
      });
      child.stdout?.on("data", (data: Buffer) => {
        console.log(`[scrcpy stdout] ${data.toString().trim()}`);
      });

      child.on("error", (error) => {
        console.error("Could not start the scrcpy process:", error);
      });

      child.on("exit", (code: number) => {
        if (code) {
          // TODO: report error
          console.error(
            "There was an error opening the android mirror window (scrcpy error)",
          );
        } else {
          console.log("scrpy exit code ok");
        }
      });

      child.unref(); // allow the process to continue independently
    } catch (error) {
      console.error("Could not start scrcpy:", error);
    }
  }
}
